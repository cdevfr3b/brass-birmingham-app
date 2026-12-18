/**
 * pwa.ts 单测：注册选项、版本消息触发 updateReady、手动检更两种结果、applyUpdate 走 waiting。
 */
import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readAppVersion, registerServiceWorker, resetReloadImpl, setReloadImpl, usePwaStatus } from './pwa';

const VERSION = 'aaaaaaaaaaa1';
const NEXT = 'bbbbbbbbbbb2';

function makeReg(overrides: Record<string, unknown> = {}): any {
  return {
    installing: null,
    waiting: null,
    active: null,
    update: vi.fn(async () => {}),
    addEventListener: vi.fn(),
    ...overrides,
  };
}

function installSwMock(reg: any) {
  const listeners = new Map<string, Set<(e: any) => void>>();
  const sw = {
    controller: null as any,
    ready: Promise.resolve(reg),
    addEventListener: vi.fn((type: string, fn: (e: any) => void) => {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)!.add(fn);
    }),
    removeEventListener: vi.fn((type: string, fn: (e: any) => void) => {
      listeners.get(type)?.delete(fn);
    }),
    register: vi.fn(async () => reg),
    getRegistration: vi.fn(async () => reg),
  };
  Object.defineProperty(navigator, 'serviceWorker', { configurable: true, value: sw });
  return {
    sw,
    emit: (type: string, event: any = {}) => {
      for (const fn of listeners.get(type) ?? []) fn(event);
    },
  };
}

/** swRegistered 是模块级幂等标志；后续用例走 getRegistration，不能只等 register。 */
async function waitForInit(sw: any): Promise<void> {
  await waitFor(() =>
    expect(sw.register.mock.calls.length + sw.getRegistration.mock.calls.length).toBeGreaterThan(0),
  );
}

function setMeta(version: string | null): void {
  document.querySelector('meta[name="brass-app-version"]')?.remove();
  if (version === null) return;
  const meta = document.createElement('meta');
  meta.setAttribute('name', 'brass-app-version');
  meta.setAttribute('content', version);
  document.head.appendChild(meta);
}

describe('registerServiceWorker', () => {
  it('注册时传 { updateViaCache: none } 并读取页面版本 meta', async () => {
    const reg = makeReg();
    installSwMock(reg);
    const result = await registerServiceWorker();
    expect(result).toBe(reg);
    expect(reg && (navigator.serviceWorker as any).register).toHaveBeenCalledWith(
      expect.stringContaining('sw.js'),
      { updateViaCache: 'none' },
    );
    setMeta(VERSION);
    expect(readAppVersion()).toBe(VERSION);
    setMeta(null);
  });
});

describe('usePwaStatus', () => {
  beforeEach(() => {
    setMeta(VERSION);
  });
  afterEach(() => {
    setMeta(null);
    resetReloadImpl();
    vi.restoreAllMocks();
  });

  it('APP_UPDATED 与 PRECACHE_STATUS 携带不同 version 时置 updateReady', async () => {
    const reg = makeReg();
    const { sw, emit } = installSwMock(reg);
    const { result } = renderHook(() => usePwaStatus());
    await waitForInit(sw);

    act(() => emit('message', { data: { type: 'APP_UPDATED', version: NEXT } }));
    await waitFor(() => expect(result.current.updateReady).toBe(true));
    expect(result.current.latestVersion).toBe(NEXT);

    // 再 Advance 到另一个版本，PRECACHE_STATUS 也应更新
    act(() => emit('message', { data: { type: 'PRECACHE_STATUS', state: 'ready', version: 'ccccccccccc3' } }));
    await waitFor(() => expect(result.current.latestVersion).toBe('ccccccccccc3'));
  });

  it('checkForUpdate：版本一致回报「已是最新版本」', async () => {
    const reg = makeReg();
    const { sw } = installSwMock(reg);
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ version: VERSION }) })));
    const { result } = renderHook(() => usePwaStatus());
    await waitForInit(sw);

    await act(async () => {
      await result.current.checkForUpdate();
    });
    expect(result.current.updateHint).toBe('已是最新版本');
    expect(result.current.checkingUpdate).toBe(false);
    vi.unstubAllGlobals();
  });

  it('checkForUpdate：远端版本不同只后台准备，不提前弹「立即更新」；APP_UPDATED 到达后才可更新', async () => {
    const reg = makeReg();
    const { sw, emit } = installSwMock(reg);
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ version: NEXT }) })));
    const { result } = renderHook(() => usePwaStatus());
    await waitForInit(sw);

    await act(async () => {
      await result.current.checkForUpdate();
    });
    expect(result.current.updateHint).toBe('发现新版本，正在后台准备更新…');
    expect(result.current.latestVersion).toBe(NEXT);
    // 修正 2：reg.update 刚启动，绝不能提前置 updateReady
    expect(result.current.updateReady).toBe(false);

    act(() => emit('message', { data: { type: 'APP_UPDATED', version: NEXT } }));
    await waitFor(() => expect(result.current.updateReady).toBe(true));
    expect(result.current.updateHint).toBe('发现新版本，点此立即更新');
    vi.unstubAllGlobals();
  });

  it('checkForUpdate：网络失败降级为友好提示', async () => {
    const reg = makeReg();
    const { sw } = installSwMock(reg);
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('offline'); }));
    const { result } = renderHook(() => usePwaStatus());
    await waitForInit(sw);

    await act(async () => {
      await result.current.checkForUpdate();
    });
    expect(result.current.updateHint).toBe('当前无法连接更新服务器，可继续离线游玩');
    vi.unstubAllGlobals();
  });

  it('applyUpdate：waiting 存在时发 SKIP_WAITING，controllerchange 后刷新', async () => {
    const waiting = { postMessage: vi.fn() };
    const reg = makeReg({ waiting });
    const { sw, emit } = installSwMock(reg);
    const reload = vi.fn();
    setReloadImpl(reload);
    const { result } = renderHook(() => usePwaStatus());
    await waitForInit(sw);

    act(() => result.current.applyUpdate());
    expect(waiting.postMessage).toHaveBeenCalledWith({ type: 'SKIP_WAITING' });
    expect(reload).not.toHaveBeenCalled();
    act(() => emit('controllerchange'));
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('init：页面加载时已有 waiting SW 且存在 controller，立即置 updateReady', async () => {
    const waiting = { postMessage: vi.fn() };
    const reg = makeReg({ waiting });
    const { sw } = installSwMock(reg);
    (navigator.serviceWorker as any).controller = { postMessage: vi.fn() };
    const { result } = renderHook(() => usePwaStatus());
    await waitForInit(sw);
    await waitFor(() => expect(result.current.updateReady).toBe(true));
  });

  it('appVersion 为 null（dev/无 meta）：远端版本与 PRECACHE_STATUS 携带 version 都不误弹', async () => {
    setMeta(null);
    const reg = makeReg();
    const { sw, emit } = installSwMock(reg);
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ version: NEXT }) })));
    const { result } = renderHook(() => usePwaStatus());
    await waitForInit(sw);

    act(() => emit('message', { data: { type: 'PRECACHE_STATUS', state: 'ready', version: NEXT } }));
    await act(async () => {
      await result.current.checkForUpdate();
    });
    expect(result.current.updateReady).toBe(false);
    expect(result.current.updateHint).toBe('已是最新版本');
    vi.unstubAllGlobals();
  });
});
