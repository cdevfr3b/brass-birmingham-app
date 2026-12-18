/**
 * 更新 UI 单测：App 全局横幅、Lobby 版本徽章/检查更新按钮、GameScreen 可选 pwaStatus 渲染。
 */
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PROTOCOL_VERSION } from '@brass/protocol';
import type { ServerMessage } from '@brass/protocol';
import { enumerateActions, newGame } from '@brass/engine';
import { filterStateFor } from '@brass/protocol';
import { App } from './App';
import { GameClient, GameStore } from './game/store';
import type { WebSocketLike } from './game/store';
import { GameScreen } from './game/GameScreen';
import { Lobby } from './lobby/Lobby';
import type { PwaStatus } from './offline/pwa';

const { mockUsePwaStatus } = vi.hoisted(() => ({ mockUsePwaStatus: vi.fn() }));
vi.mock('./offline/pwa', () => ({ usePwaStatus: () => mockUsePwaStatus() }));

class FakeWebSocket implements WebSocketLike {
  readyState = 0;
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  send(): void {}
  close(): void {}
  open(): void { this.readyState = 1; this.onopen?.(); }
  emit(msg: ServerMessage): void { this.onmessage?.({ data: JSON.stringify(msg) }); }
}

function basePwa(overrides: Partial<PwaStatus> = {}): PwaStatus {
  return {
    online: true,
    standalone: true,
    isIOS: false,
    cacheState: 'ready',
    cachedCount: 283,
    totalCount: 283,
    triggerPrecache: vi.fn(),
    appVersion: 'aaaaaaaaaaa1',
    latestVersion: null,
    updateReady: false,
    checkingUpdate: false,
    updateHint: null,
    checkForUpdate: vi.fn(async () => {}),
    applyUpdate: vi.fn(),
    ...overrides,
  };
}

function stubStore(): GameStore {
  const store = new GameStore(new GameClient('ws://test'));
  vi.spyOn(store, 'connect').mockImplementation(() => {});
  vi.spyOn(store, 'disconnect').mockImplementation(() => {});
  return store;
}

function gameStoreWithSnapshot(): GameStore {
  const sockets: FakeWebSocket[] = [];
  const client = new GameClient('ws://test', (url) => {
    const ws = new FakeWebSocket();
    void url;
    sockets.push(ws);
    return ws;
  });
  const store = new GameStore(client, { reconnectDelayMs: 0 });
  store.connect();
  const ws = sockets[0]!;
  const game = newGame(4, 42);
  const current = game.turnOrder[game.currentPlayerIdx]!;
  act(() => {
    ws.open();
    ws.emit({ type: 'credentials', protocolVersion: PROTOCOL_VERSION, seat: current, token: 'tok' });
    ws.emit({
      type: 'snapshot',
      protocolVersion: PROTOCOL_VERSION,
      seq: 1,
      state: filterStateFor(game, current),
      legalActions: enumerateActions(game, current),
    });
  });
  return store;
}

describe('<App> 全局更新横幅', () => {
  it('updateReady 时渲染横幅，点击调用 applyUpdate，关闭后消失', () => {
    const applyUpdate = vi.fn();
    mockUsePwaStatus.mockReturnValue(
      basePwa({ updateReady: true, latestVersion: 'bbbbbbbbbbb2', applyUpdate }),
    );
    render(<App store={stubStore()} />);
    const banner = screen.getByTestId('pwa-update-banner');
    expect(banner).toHaveTextContent('发现新版本');
    expect(banner).toHaveTextContent('vbbbbbbb');
    fireEvent.click(screen.getByTestId('pwa-update-apply'));
    expect(applyUpdate).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByLabelText('关闭更新提示'));
    expect(screen.queryByTestId('pwa-update-banner')).not.toBeInTheDocument();
  });

  it('未更新时不渲染横幅', () => {
    mockUsePwaStatus.mockReturnValue(basePwa());
    render(<App store={stubStore()} />);
    expect(screen.queryByTestId('pwa-update-banner')).not.toBeInTheDocument();
  });
});

describe('<Lobby> OfflinePwaCard 版本/检更 UI', () => {
  it('显示版本徽章、检查更新按钮与 updateHint', () => {
    const checkForUpdate = vi.fn(async () => {});
    render(
      <Lobby store={stubStore()} mode="offline" pwaStatus={basePwa({ checkForUpdate, updateHint: '已是最新版本' })} />,
    );
    expect(screen.getByTestId('pwa-version-badge')).toHaveTextContent('vaaaaaaa');
    const btn = screen.getByTestId('pwa-check-update');
    expect(btn).toHaveTextContent('检查更新');
    fireEvent.click(btn);
    expect(checkForUpdate).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('pwa-update-hint')).toHaveTextContent('已是最新版本');
  });
});

describe('<GameScreen> 可选 pwaStatus', () => {
  const savedWidth = window.innerWidth;
  beforeEach(() => { window.innerWidth = 500; });
  afterEach(() => {
    window.innerWidth = savedWidth;
    vi.restoreAllMocks();
  });

  it('不传 pwaStatus 时正常渲染（不破坏既有调用）', () => {
    render(<GameScreen store={stubStore()} />);
    expect(screen.getByTestId('no-snapshot')).toBeInTheDocument();
  });

  it('传入 pwaStatus 时移动端菜单显示版本与检查更新', () => {
    const checkForUpdate = vi.fn(async () => {});
    const store = gameStoreWithSnapshot();
    render(<GameScreen store={store} pwaStatus={basePwa({ checkForUpdate })} />);
    fireEvent.click(screen.getByTestId('mobile-menu-open'));
    expect(screen.getByTestId('mobile-menu-pwa')).toHaveTextContent('vaaaaaaa');
    fireEvent.click(screen.getByTestId('pwa-check-update'));
    expect(checkForUpdate).toHaveBeenCalledTimes(1);
  });
});
