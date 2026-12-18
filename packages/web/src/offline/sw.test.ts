/**
 * sw.js 核心行为单测：在 vm 沙箱里 mock self / caches / fetch / clients，
 * 直接执行 public/assets/sw.js 的真实源码，验证原子 install、无痛迁移 activate、
 * 导航严格只读当前 SHELL_CACHE、消息扩展与 PRECACHE_STATUS 版本上报。
 */
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createContext, runInContext } from 'node:vm';
import { describe, expect, it, vi } from 'vitest';

// vitest 在 jsdom 下 import.meta.url 是 http URL，改用 cwd 双候选定位源码。
const SW_PATH = [
  resolve(process.cwd(), 'public/assets/sw.js'),
  resolve(process.cwd(), 'packages/web/public/assets/sw.js'),
].find(existsSync)!;
const SW_SOURCE = readFileSync(SW_PATH, 'utf-8');
const VERSION = 'abcdef123456';
const SCOPE = 'https://brass.example/app/';
const ROOT = new URL('./', SCOPE).toString();
const INDEX = new URL('./index.html', SCOPE).toString();
const MANIFEST = new URL('./manifest.webmanifest', SCOPE).toString();
const JS = new URL('./assets/index-abc.js', SCOPE).toString();
const SHELL = `brass-shell-${VERSION}`;

type AnyFn = (...args: any[]) => any;

class FakeCache {
  readonly store = new Map<string, Response>();
  async match(input: any, opts?: { ignoreSearch?: boolean }): Promise<Response | undefined> {
    let key = typeof input === 'string' ? input : (input?.url as string);
    if (opts?.ignoreSearch === true) key = key.split('?')[0]!;
    return this.store.get(key);
  }
  async put(input: any, res: Response): Promise<void> {
    const key = typeof input === 'string' ? input : (input?.url as string);
    this.store.set(key, res);
  }
  async keys(): Promise<string[]> {
    return [...this.store.keys()];
  }
  async delete(input: any): Promise<boolean> {
    const key = typeof input === 'string' ? input : (input?.url as string);
    return this.store.delete(key);
  }
}

interface Env {
  caches: Map<string, FakeCache>;
  cachesApi: any;
  self: any;
  listeners: Record<string, AnyFn[]>;
  fetchMock: any;
  windowClients: any[];
}

function okResponse(body = 'OK'): Response {
  const res = new Response(body, { status: 200 });
  Object.defineProperty(res, 'type', { value: 'basic' });
  return res;
}

function createEnv(options: {
  stamped?: boolean;
  failPaths?: Set<string>;
  manifestOffline?: boolean;
  manifest?: { version: string; core: string[]; assets: string[] };
} = {}): Env {
  const { stamped = true, failPaths = new Set(), manifestOffline = false } = options;
  const manifest = options.manifest ?? {
    version: VERSION,
    core: ['./', './index.html', './manifest.webmanifest', './assets/index-abc.js'],
    assets: ['./cards/back.png', './tiles/coal-1-orange.png'],
  };

  const cacheMap = new Map<string, FakeCache>();
  const cachesApi = {
    keys: vi.fn(async () => [...cacheMap.keys()]),
    open: vi.fn(async (name: string) => {
      let cache = cacheMap.get(name);
      if (cache === undefined) {
        cache = new FakeCache();
        cacheMap.set(name, cache);
      }
      return cache;
    }),
    delete: vi.fn(async (name: string) => cacheMap.delete(name)),
    match: vi.fn(async (input: any, opts?: { ignoreSearch?: boolean }) => {
      for (const cache of cacheMap.values()) {
        const hit = await cache.match(input, opts);
        if (hit !== undefined) return hit;
      }
      return undefined;
    }),
  };

  const listeners: Record<string, AnyFn[]> = {};
  const windowClients = [{ postMessage: vi.fn() }, { postMessage: vi.fn() }];
  const selfMock = {
    addEventListener: vi.fn((type: string, fn: AnyFn) => {
      (listeners[type] ??= []).push(fn);
    }),
    registration: { scope: SCOPE },
    location: { origin: 'https://brass.example' },
    clients: {
      matchAll: vi.fn(async () => windowClients),
      claim: vi.fn(async () => {}),
    },
    skipWaiting: vi.fn(async () => {}),
  };

  const fetchMock = vi.fn(async (input: any) => {
    const raw = typeof input === 'string' ? input : (input?.url as string | undefined) ?? String(input);
    const path = new URL(raw).pathname;
    if (path.endsWith('/precache-manifest.json')) {
      if (manifestOffline) throw new Error('offline');
      const res = new Response(JSON.stringify(manifest), { status: 200 });
      Object.defineProperty(res, 'type', { value: 'basic' });
      return res;
    }
    if (failPaths.has(path)) return new Response('missing', { status: 404 });
    return okResponse();
  });

  const source = stamped ? SW_SOURCE.replace('__BRASS_SW_VERSION__', VERSION) : SW_SOURCE;
  const context = createContext({
    self: selfMock,
    caches: cachesApi,
    fetch: fetchMock,
    Response: globalThis.Response,
    Request: globalThis.Request,
    AbortController: globalThis.AbortController,
    URL: globalThis.URL,
    setTimeout,
    clearTimeout,
    console,
    Promise,
    Error,
    JSON,
    Date,
    Math,
  });
  runInContext(source, context);

  return { caches: cacheMap, cachesApi, self: selfMock, listeners, fetchMock, windowClients };
}

async function fireLifecycle(env: Env, type: 'install' | 'activate'): Promise<void> {
  const waits: Promise<unknown>[] = [];
  for (const fn of env.listeners[type] ?? []) {
    fn({ waitUntil: (p: Promise<unknown>) => waits.push(Promise.resolve(p)) });
  }
  await Promise.all(waits);
}

async function dispatchFetch(env: Env, request: any): Promise<Response> {
  let result: Promise<Response> | undefined;
  for (const fn of env.listeners.fetch ?? []) {
    fn({
      request,
      respondWith: (p: Promise<Response>) => {
        result = Promise.resolve(p);
      },
      waitUntil: () => {},
    });
  }
  if (result === undefined) throw new Error('fetch 事件未调用 respondWith');
  return result;
}

describe('sw.js · install（原子安装）', () => {
  it('拉全 core 后同时写入 ./ 与 ./index.html 并 skipWaiting', async () => {
    const env = createEnv();
    await fireLifecycle(env, 'install');
    const shell = env.caches.get(SHELL)!;
    const keys = await shell.keys();
    expect(keys).toEqual(expect.arrayContaining([ROOT, INDEX, MANIFEST, JS]));
    expect(await (await shell.match(ROOT))!.text()).toBe('OK');
    expect(await (await shell.match(INDEX))!.text()).toBe('OK');
    expect(env.self.skipWaiting).toHaveBeenCalledTimes(1);
  });

  it('任意 core 文件 404 时抛错中止，不写壳、不激活、旧缓存不动', async () => {
    const env = createEnv({ failPaths: new Set(['/app/assets/index-abc.js']) });
    // 预置旧缓存，验证失败时丝毫不动
    const legacy = new FakeCache();
    await legacy.put(ROOT, okResponse('OLD'));
    env.caches.set('brass-pwa-v1', legacy);

    await expect(fireLifecycle(env, 'install')).rejects.toThrow(/核心壳拉取失败/);
    expect(env.caches.has(SHELL)).toBe(false);
    expect(env.self.skipWaiting).not.toHaveBeenCalled();
    expect(await env.caches.get('brass-pwa-v1')!.match(ROOT)).toBeDefined();
  });
});

describe('sw.js · activate（无痛迁移 + 精准清旧）', () => {
  it('迁移旧素材、删除 brass-pwa-*、只保留 1 个前代壳并广播 APP_UPDATED', async () => {
    const env = createEnv();
    const legacy = new FakeCache();
    for (const key of [ROOT, INDEX, MANIFEST]) await legacy.put(key, okResponse('SHELL'));
    await legacy.put(new URL('./cards/back.png', SCOPE).toString(), okResponse('IMG'));
    await legacy.put(new URL('./tiles/coal.png', SCOPE).toString(), okResponse('IMG'));
    const old1 = new FakeCache();
    await old1.put(JS, okResponse('OLD1'));
    const old2 = new FakeCache();
    await old2.put(JS, okResponse('OLD2'));
    // 按 keys() 顺序插入：旧缓存、前代 1、前代 2、当前壳
    env.caches.set('brass-pwa-v1', legacy);
    env.caches.set('brass-shell-old1', old1);
    env.caches.set('brass-shell-old2', old2);
    env.caches.set(SHELL, new FakeCache());

    await fireLifecycle(env, 'activate');

    const assets = env.caches.get('brass-assets-v1')!;
    expect(await assets.match(new URL('./cards/back.png', SCOPE).toString())).toBeDefined();
    expect(await assets.match(new URL('./tiles/coal.png', SCOPE).toString())).toBeDefined();
    expect(await assets.match(ROOT)).toBeUndefined();
    expect(await assets.match(INDEX)).toBeUndefined();
    expect(env.caches.has('brass-pwa-v1')).toBe(false);
    expect(env.caches.has('brass-shell-old1')).toBe(false);
    expect(env.caches.has('brass-shell-old2')).toBe(true);
    expect(env.caches.has(SHELL)).toBe(true);
    expect(env.self.clients.claim).toHaveBeenCalledTimes(1);
    const msgs = env.windowClients.flatMap((c) => c.postMessage.mock.calls.map((call: any[]) => call[0]));
    expect(msgs).toEqual(expect.arrayContaining([{ type: 'APP_UPDATED', version: VERSION }]));
  });
});

describe('sw.js · fetch（防旧缓存遮蔽）', () => {
  it('导航请求严格只读当前 SHELL_CACHE，不被前代壳/旧 brass-pwa-* 遮蔽', async () => {
    const env = createEnv();
    const oldGlobal = new FakeCache();
    await oldGlobal.put(ROOT, okResponse('OLD-GLOBAL'));
    const prevShell = new FakeCache();
    await prevShell.put(INDEX, okResponse('OLD-SHELL'));
    const current = new FakeCache();
    await current.put(INDEX, okResponse('NEW-SHELL'));
    env.caches.set('brass-pwa-v1', oldGlobal);
    env.caches.set('brass-shell-old2', prevShell);
    env.caches.set(SHELL, current);

    const res = await dispatchFetch(env, { method: 'GET', mode: 'navigate', url: ROOT });
    expect(await res.text()).toBe('NEW-SHELL');
    // 命中当前壳时绝不调用全局 caches.match
    expect(env.cachesApi.match).not.toHaveBeenCalled();
  });

  it('当前壳意外为空时才走网络并同时回填 ./ 与 ./index.html', async () => {
    const env = createEnv();
    const res = await dispatchFetch(env, { method: 'GET', mode: 'navigate', url: ROOT });
    expect(await res.text()).toBe('OK');
    const shell = env.caches.get(SHELL)!;
    expect(await shell.match(ROOT)).toBeDefined();
    expect(await shell.match(INDEX)).toBeDefined();
  });

  it('导航 miss 回填：两次 put 用独立 clone，返回给页面的原始响应体未被消费', async () => {
    const env = createEnv();
    const shell = await env.cachesApi.open(SHELL);
    const putSpy = vi.spyOn(shell, 'put');
    const fresh = okResponse('NEWER');
    env.fetchMock.mockImplementation(async () => fresh);

    const res = await dispatchFetch(env, { method: 'GET', mode: 'navigate', url: ROOT });
    // 原始响应原封不动返回给 respondWith
    expect(res).toBe(fresh);
    expect(res.bodyUsed).toBe(false);
    const puts = putSpy.mock.calls.map((call: any[]) => call[1] as Response);
    expect(puts).toHaveLength(2);
    expect(puts[0]).not.toBe(fresh);
    expect(puts[1]).not.toBe(fresh);
    expect(puts[0]).not.toBe(puts[1]);
    // 两个 clone 各自可独立消费，不会 "body already used"
    expect(await puts[0]!.text()).toBe('NEWER');
    expect(await puts[1]!.text()).toBe('NEWER');
    expect(await res.text()).toBe('NEWER');
  });
});

describe('sw.js · message', () => {
  it('SKIP_WAITING 调用 skipWaiting', async () => {
    const env = createEnv();
    for (const fn of env.listeners.message ?? []) fn({ data: { type: 'SKIP_WAITING' } });
    await Promise.resolve();
    expect(env.self.skipWaiting).toHaveBeenCalled();
  });

  it('离线时 GET_PRECACHE_STATUS 汇总双缓存实际条目，>=250 回报 ready 且带 version', async () => {
    const env = createEnv({ manifestOffline: true });
    const assets = new FakeCache();
    for (let i = 0; i < 260; i += 1) await assets.put(`https://brass.example/app/cards/c${i}.png`, okResponse('X'));
    env.caches.set('brass-assets-v1', assets);
    env.caches.set(SHELL, new FakeCache());

    for (const fn of env.listeners.message ?? []) fn({ data: { type: 'GET_PRECACHE_STATUS' } });
    // runFullPrecache 是 fire-and-forget，用一次宏任务清空其 microtask 链让其广播完成
    await new Promise((resolve) => setTimeout(resolve, 0));

    const msgs = env.windowClients.flatMap((c) => c.postMessage.mock.calls.map((call: any[]) => call[0]));
    const status = msgs.filter((m) => m.type === 'PRECACHE_STATUS').at(-1);
    expect(status).toBeDefined();
    expect(status.version).toBe(VERSION);
    expect(status.state).toBe('ready');
    expect(status.done).toBeGreaterThanOrEqual(250);
  });
});
