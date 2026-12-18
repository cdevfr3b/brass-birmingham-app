/**
 * Phase 1 在线联机：纯函数解析 / 邀请链接 / 连接耗尽重试 / 大厅预填。
 */
import { act, fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { PROTOCOL_VERSION } from '@brass/protocol';
import type { RoomState, ServerMessage } from '@brass/protocol';
import { hasOnlineServerEndpoint, isStaticHost, resolveHealthUrl, parseInviteParams } from './App';
import { GameClient, GameStore, type WebSocketLike } from './game/store';
import { buildInviteUrl, Lobby, RoomView } from './lobby/Lobby';

class FakeWebSocket implements WebSocketLike {
  static instances: FakeWebSocket[] = [];
  readyState = 0;
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  readonly sent: string[] = [];
  constructor(readonly url: string) {
    FakeWebSocket.instances.push(this);
  }
  send(data: string): void {
    this.sent.push(data);
  }
  close(): void {
    this.readyState = 3;
    this.onclose?.();
  }
  open(): void {
    this.readyState = 1;
    this.onopen?.();
  }
  serverClose(): void {
    this.readyState = 3;
    this.onclose?.();
  }
  emit(msg: ServerMessage): void {
    this.onmessage?.({ data: JSON.stringify(msg) });
  }
}

class FakeStorage {
  private readonly map = new Map<string, string>();
  get length(): number {
    return this.map.size;
  }
  getItem(key: string): string | null {
    return this.map.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.map.set(key, value);
  }
  removeItem(key: string): void {
    this.map.delete(key);
  }
  key(index: number): string | null {
    return [...this.map.keys()][index] ?? null;
  }
}

function newStore(maxReconnectAttempts = 6): GameStore {
  FakeWebSocket.instances = [];
  const client = new GameClient('ws://test/ws', (url) => new FakeWebSocket(url));
  return new GameStore(client, {
    reconnectDelayMs: 0,
    maxReconnectAttempts,
    storage: new FakeStorage(),
  });
}

function lastWs(): FakeWebSocket {
  const ws = FakeWebSocket.instances[FakeWebSocket.instances.length - 1];
  if (ws === undefined) throw new Error('尚未创建任何 FakeWebSocket');
  return ws;
}

function fullRoom(): RoomState {
  return {
    code: 'AB23CD',
    config: { playerCount: 2 },
    customSeed: false,
    seats: [
      { seat: 0, nickname: '甲', isAI: false, connected: true },
      { seat: 1, nickname: '乙', isAI: false, connected: true },
    ],
    started: false,
  };
}

describe('在线端点纯函数', () => {
  it('isStaticHost / hasOnlineServerEndpoint：github.io 无地址时禁用联机，同源或非静态站点允许', () => {
    expect(isStaticHost('github.io')).toBe(true);
    expect(isStaticHost('cdevfr3b.github.io')).toBe(true);
    expect(isStaticHost('localhost')).toBe(false);
    expect(hasOnlineServerEndpoint('', '', 'cdevfr3b.github.io')).toBe(false);
    expect(hasOnlineServerEndpoint('', '', 'localhost')).toBe(true);
    expect(hasOnlineServerEndpoint('', 'https://fallback.onrender.com', 'cdevfr3b.github.io')).toBe(true);
    expect(hasOnlineServerEndpoint('https://custom.onrender.com', '', 'cdevfr3b.github.io')).toBe(true);
  });

  it('resolveHealthUrl：https/wss/ws/裸域名 → /health；危险协议与静态空地址返回 null', () => {
    expect(resolveHealthUrl('https://demo.onrender.com')).toBe('https://demo.onrender.com/health');
    expect(resolveHealthUrl('wss://demo.onrender.com/ws')).toBe('https://demo.onrender.com/health');
    expect(resolveHealthUrl('ws://localhost:8420/ws')).toBe('http://localhost:8420/health');
    expect(resolveHealthUrl('demo.onrender.com')).toBe('https://demo.onrender.com/health');
    expect(resolveHealthUrl('javascript:alert(1)')).toBeNull();
    expect(resolveHealthUrl('', '', 'cdevfr3b.github.io')).toBeNull();
    expect(resolveHealthUrl('', '', 'localhost')).toBe('/health');
  });

  it('parseInviteParams：解析 mode/room/server，清洗房间号并拒绝危险协议', () => {
    expect(parseInviteParams('?mode=online&room=ab%2023cd&server=https://demo.onrender.com')).toEqual({
      mode: 'online',
      room: 'AB23CD',
      server: 'https://demo.onrender.com',
    });
    expect(parseInviteParams('?room=ab2!3cd&server=javascript:alert(1)')).toEqual({
      mode: 'online',
      room: 'AB23CD',
    });
    expect(parseInviteParams('?server=data:text/html,x')).toEqual({});
    expect(parseInviteParams('?room=ABCDEFGHIJ').room).toBe('ABCDEF');
  });

  it('buildInviteUrl：生成 mode/room，显式服务器与构建默认不同时才附加 server', () => {
    const withServer = buildInviteUrl(
      'https://cdevfr3b.github.io/brass/',
      'AB23CD',
      'https://demo.onrender.com',
    );
    const parsed = new URL(withServer);
    expect(parsed.searchParams.get('mode')).toBe('online');
    expect(parsed.searchParams.get('room')).toBe('AB23CD');
    expect(parsed.searchParams.get('server')).toBe('https://demo.onrender.com');
    expect(parsed.pathname).toBe('/brass/');

    const sameAsDefault = buildInviteUrl(
      'https://cdevfr3b.github.io/brass/',
      'AB23CD',
      'https://demo.onrender.com',
      'https://demo.onrender.com',
    );
    expect(new URL(sameAsDefault).searchParams.has('server')).toBe(false);
  });
});

describe('<Lobby> 在线故障态', () => {
  it('冷启动退避等待重连期间状态胶囊保持「连接中…」不闪烁并显示唤醒提示', () => {
    const store = newStore(6);
    store.connect();
    act(() => lastWs().serverClose());
    expect(store.getState().reconnectAttempt).toBe(1);
    expect(store.getState().reconnectExhausted).toBe(false);

    render(<Lobby store={store} mode="online" onlineConfigured />);
    expect(screen.getByTestId('connection-status')).toHaveTextContent('连接中…');
    expect(screen.getByTestId('connection-status')).toHaveClass('pending');
    expect(screen.getByTestId('online-wake-hint')).toHaveTextContent('正在唤醒云端服务器');
  });

  it('reconnectExhausted 显示静止提示与「重新连接」按钮，点击后清零计数重连', async () => {
    const store = newStore(1);
    store.connect();
    lastWs().open();
    lastWs().serverClose();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    act(() => lastWs().serverClose());
    expect(store.getState().reconnectExhausted).toBe(true);

    render(<Lobby store={store} mode="online" onlineConfigured />);
    expect(screen.getByTestId('online-retry-bar')).toHaveTextContent('暂时无法连上联机服务器');
    fireEvent.click(screen.getByTestId('online-retry-connect'));
    expect(store.getState().reconnectAttempt).toBe(0);
    expect(store.getState().reconnectExhausted).toBe(false);
  });

  it('邀请链接预填房间号并给出友好提示', () => {
    const store = newStore();
    render(<Lobby store={store} mode="online" initialJoinCode="ab23cd" />);
    expect(screen.getByTestId('invite-prefill-hint')).toHaveTextContent(
      '已从邀请链接填入房间号 AB23CD，输入昵称即可加入',
    );
    expect((screen.getByTestId('join-code') as HTMLInputElement).value).toBe('AB23CD');
  });
});

describe('<RoomView> 邀请链接分享', () => {
  it('复制邀请链接按钮把完整 URL 写入剪贴板并给出反馈', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    const store = newStore();
    store.connect();
    act(() => lastWs().open());
    act(() => {
      lastWs().emit({ type: 'credentials', protocolVersion: PROTOCOL_VERSION, seat: 0, token: 'tok-me' });
      lastWs().emit({ type: 'room_state', protocolVersion: PROTOCOL_VERSION, room: fullRoom(), yourSeat: 0 });
    });
    render(<RoomView store={store} shareServerUrl="https://demo.onrender.com" />);
    fireEvent.click(screen.getByTestId('copy-invite-link'));
    expect(writeText).toHaveBeenCalledWith(expect.stringContaining('room=AB23CD'));
    expect(writeText).toHaveBeenCalledWith(expect.stringContaining('server=https%3A%2F%2Fdemo.onrender.com'));
    await act(async () => {});
    expect(screen.getByTestId('invite-copied-badge')).toHaveTextContent('已复制邀请链接');
    delete (navigator as { clipboard?: unknown }).clipboard;
  });
});
