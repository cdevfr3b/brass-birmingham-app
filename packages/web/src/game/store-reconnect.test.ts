/**
 * Phase 1 在线联机 Bug 修复：指数退避 / 重试上限 / 保活心跳 / 离线在线会话隔离。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PROTOCOL_VERSION } from '@brass/protocol';
import { GameClient, GameStore, RECONNECT_BACKOFF_MS, type WebSocketLike } from './store';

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
  pings(): unknown[] {
    return this.sent.map((raw) => JSON.parse(raw) as { type: string }).filter((m) => m.type === 'ping');
  }
  lastSent(): unknown {
    const raw = this.sent[this.sent.length - 1];
    return raw === undefined ? undefined : JSON.parse(raw);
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

function newStore(options: {
  reconnectDelayMs?: number;
  maxReconnectAttempts?: number;
  keepaliveIntervalMs?: number;
  storage?: FakeStorage;
}): GameStore {
  FakeWebSocket.instances = [];
  const client = new GameClient('ws://test/ws', (url) => new FakeWebSocket(url));
  return new GameStore(client, {
    storage: options.storage ?? new FakeStorage(),
    ...(options.reconnectDelayMs !== undefined ? { reconnectDelayMs: options.reconnectDelayMs } : {}),
    ...(options.maxReconnectAttempts !== undefined ? { maxReconnectAttempts: options.maxReconnectAttempts } : {}),
    ...(options.keepaliveIntervalMs !== undefined ? { keepaliveIntervalMs: options.keepaliveIntervalMs } : {}),
  });
}

function lastWs(): FakeWebSocket {
  const ws = FakeWebSocket.instances[FakeWebSocket.instances.length - 1];
  if (ws === undefined) throw new Error('尚未创建任何 FakeWebSocket');
  return ws;
}

afterEach(() => {
  vi.useRealTimers();
});

describe('GameStore 指数退避与重试上限', () => {
  it('未显式 reconnectDelayMs：按 1000/2000/4000/8000/15000/15000 退避，达上限后停机', () => {
    vi.useFakeTimers();
    const store = newStore({ maxReconnectAttempts: 6 });
    store.connect();
    let ws = lastWs();
    ws.open();

    for (let i = 0; i < 6; i++) {
      ws.serverClose();
      expect(store.getState().reconnectAttempt).toBe(i + 1);
      // 差 1ms 时仍不重连，到点才新建连接——逐段验证实际延时序列。
      vi.advanceTimersByTime(RECONNECT_BACKOFF_MS[i]! - 1);
      expect(FakeWebSocket.instances).toHaveLength(i + 1);
      vi.advanceTimersByTime(1);
      expect(FakeWebSocket.instances).toHaveLength(i + 2);
      ws = lastWs();
    }

    // 第 7 次断线：次数用尽，不再建连，置 reconnectExhausted。
    ws.serverClose();
    expect(store.getState().connection).toBe('disconnected');
    expect(store.getState().reconnectExhausted).toBe(true);
    expect(FakeWebSocket.instances).toHaveLength(7);
  });

  it('显式 reconnectDelayMs（含 0）保持固定延时，兼容既有单测', () => {
    vi.useFakeTimers();
    const store = newStore({ reconnectDelayMs: 50 });
    store.connect();
    let ws = lastWs();
    ws.open();
    for (let i = 0; i < 2; i++) {
      ws.serverClose();
      vi.advanceTimersByTime(49);
      expect(FakeWebSocket.instances).toHaveLength(i + 1);
      vi.advanceTimersByTime(1);
      expect(FakeWebSocket.instances).toHaveLength(i + 2);
      ws = lastWs();
    }
  });

  it('connect() 与 handleOpen() 均清零退避计数与停机标记', () => {
    vi.useFakeTimers();
    const store = newStore({ maxReconnectAttempts: 1 });
    store.connect();
    lastWs().open();
    lastWs().serverClose();
    vi.advanceTimersByTime(1000);
    lastWs().serverClose();
    expect(store.getState().reconnectExhausted).toBe(true);
    expect(store.getState().reconnectAttempt).toBe(1);

    store.connect();
    expect(store.getState().reconnectAttempt).toBe(0);
    expect(store.getState().reconnectExhausted).toBe(false);
    lastWs().open();
    expect(store.getState().reconnectAttempt).toBe(0);
  });
});

describe('GameStore 在线防休眠保活', () => {
  it('keepaliveIntervalMs>0 时 open 后定时发 ping；断线/主动断开均清 timer', () => {
    vi.useFakeTimers();
    const store = newStore({ reconnectDelayMs: 0, keepaliveIntervalMs: 1000 });
    store.connect();
    const ws1 = lastWs();
    ws1.open();

    vi.advanceTimersByTime(1000);
    expect(ws1.pings()).toHaveLength(1);
    expect(ws1.lastSent()).toEqual({ type: 'ping', protocolVersion: PROTOCOL_VERSION });
    vi.advanceTimersByTime(1000);
    expect(ws1.pings()).toHaveLength(2);

    ws1.serverClose(); // handleClose 清掉保活 timer，并 0ms 后重连
    vi.advanceTimersByTime(1);
    const ws2 = lastWs();
    vi.advanceTimersByTime(5000);
    expect(ws2.pings()).toHaveLength(0); // 未 open 不发送

    ws2.open(); // 新的保活 timer 启动
    vi.advanceTimersByTime(1000);
    expect(ws2.pings()).toHaveLength(1);

    store.disconnect();
    vi.advanceTimersByTime(5000);
    expect(ws2.pings()).toHaveLength(1); // 主动断开后彻底停止
  });

  it('keepaliveIntervalMs=0（默认）不启动任何定时器', () => {
    vi.useFakeTimers();
    const store = newStore({ reconnectDelayMs: 0 });
    store.connect();
    const ws = lastWs();
    ws.open();
    vi.advanceTimersByTime(60_000);
    expect(ws.pings()).toHaveLength(0);
  });
});

describe('GameStore 离线/在线会话隔离', () => {
  it('restoreSession("online") 绝不读取 loc_* token，也不误清离线存档', () => {
    const storage = new FakeStorage();
    storage.setItem('brass:token:LOCAL1', 'loc_abcdef');
    const store = newStore({ storage, reconnectDelayMs: 0 });

    expect(store.restoreSession('online')).toBe(false);
    expect(store.getState().token).toBeNull();
    store.connect();
    lastWs().open();
    expect(lastWs().sent).toHaveLength(0); // 不会把离线 token 发往云端 resume
    expect(storage.getItem('brass:token:LOCAL1')).toBe('loc_abcdef'); // 离线存档完好
  });

  it('restoreSession("offline") 只读 loc_*；不传 mode 保持原行为', () => {
    const offlineStorage = new FakeStorage();
    offlineStorage.setItem('brass:token:LOCAL1', 'loc_abc');
    offlineStorage.setItem('brass:token:CLOUD1', 'cloud-tok');
    const offline = newStore({ storage: offlineStorage });
    expect(offline.restoreSession('offline')).toBe(true);
    expect(offline.getState().token).toBe('loc_abc');

    const cloudStorage = new FakeStorage();
    cloudStorage.setItem('brass:token:CLOUD1', 'cloud-tok');
    const online = newStore({ storage: cloudStorage });
    expect(online.restoreSession('online')).toBe(true);
    expect(online.getState().token).toBe('cloud-tok');

    const legacy = newStore({ storage: offlineStorage });
    expect(legacy.restoreSession()).toBe(true); // 未传 mode → 扫到第一个即返回（向后兼容）
  });
});
