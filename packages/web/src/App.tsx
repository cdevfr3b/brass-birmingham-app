/**
 * 入口与路由（M2 Task 12 + PWA 离线人机双模式）：条件渲染，不引路由库。
 * - takenOver → "连接被另一标签页接管"画面（重新接管 / 返回大厅）
 * - review → ReviewScreen 对局回看画面
 * - snapshot → GameScreen 对局画面（终局后保留）
 * - room → RoomView 房间等待视图
 * - 否则 → Lobby 大厅（默认「离线 vs AI」本地引擎模式，可随时切「在线联机」）
 *
 * 启动时自动检测已存 session token 前缀：`loc_` 恢复到离线模式，其余恢复到在线模式；
 * 无存档时默认进入离线人机模式，保证 iPad/手机断网打开主屏幕 App 即可开打。
 */
import { useEffect, useState } from 'react';
import type { ReactElement } from 'react';
import { GameScreen } from './game/GameScreen';
import { ReviewScreen } from './game/ReviewScreen';
import { GameClient, GameStore, TOKEN_KEY_PREFIX, useGameStore } from './game/store';
import { Lobby, RoomView, type PlayMode } from './lobby/Lobby';
import { LocalGameSocket } from './offline/localTransport';
import { usePwaStatus } from './offline/pwa';

const PLAY_MODE_KEY = 'brass:play-mode';
const SERVER_URL_KEY = 'brass:server-url';

function safeStorage(): Storage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

/** 同源 ws 端点：默认 /ws；若用户配置了云端服务器地址（https/wss），则自动规范化为 ws 端点。 */
export function resolveWsUrl(customUrl: string): string {
  const trimmed = customUrl.trim();
  if (trimmed !== '') {
    try {
      const normalized = /^[a-z]+:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
      const url = new URL(normalized);
      if (url.protocol === 'https:') url.protocol = 'wss:';
      else if (url.protocol === 'http:') url.protocol = 'ws:';
      if (url.pathname === '' || url.pathname === '/') {
        url.pathname = '/ws';
      }
      return url.toString();
    } catch {
      // 非法输入回退同源
    }
  }
  const url = new URL('ws', window.location.href);
  url.protocol = window.location.protocol === 'https:' ? 'wss' : 'ws';
  url.search = window.location.search;
  return url.toString();
}

function detectInitialMode(): PlayMode {
  const storage = safeStorage();
  if (storage !== null) {
    for (let i = 0; i < storage.length; i++) {
      const key = storage.key(i);
      if (key === null || !key.startsWith(TOKEN_KEY_PREFIX)) continue;
      const token = storage.getItem(key);
      if (token !== null) {
        return token.startsWith('loc_') ? 'offline' : 'online';
      }
    }
    const saved = storage.getItem(PLAY_MODE_KEY);
    if (saved === 'online' || saved === 'offline') return saved;
  }
  return 'offline';
}

function createStoreForMode(mode: PlayMode, serverUrl: string): GameStore {
  const client =
    mode === 'offline'
      ? new GameClient('local://offline', () => new LocalGameSocket())
      : new GameClient(resolveWsUrl(serverUrl));
  const store = new GameStore(client);
  store.restoreSession();
  return store;
}

function TakenOverScreen({ store }: { store: GameStore }): ReactElement {
  return (
    <main className="app taken-over-screen">
      <h1>Brass: Birmingham</h1>
      <p className="error" data-testid="taken-over">
        连接被另一标签页接管
      </p>
      <p className="status">该座位已在其他标签页中恢复。可重新接管（对方将被断开），或返回大厅。</p>
      <button data-testid="reclaim" onClick={() => store.reclaim()}>
        重新接管
      </button>
      <button data-testid="back-lobby" onClick={() => store.leaveRoom()}>
        返回大厅
      </button>
    </main>
  );
}

export function App({ store: injected }: { store?: GameStore } = {}): ReactElement {
  const [mode, setMode] = useState<PlayMode>(detectInitialMode);
  const [serverUrl, setServerUrl] = useState<string>(() => safeStorage()?.getItem(SERVER_URL_KEY) ?? '');
  const [store, setStore] = useState<GameStore>(() => {
    if (injected !== undefined) {
      injected.restoreSession();
      return injected;
    }
    return createStoreForMode(mode, serverUrl);
  });
  const pwaStatus = usePwaStatus();

  useEffect(() => {
    store.connect();
    return () => store.disconnect();
  }, [store]);

  const handleModeChange = (nextMode: PlayMode): void => {
    if (injected !== undefined || nextMode === mode) return;
    safeStorage()?.setItem(PLAY_MODE_KEY, nextMode);
    store.disconnect();
    setMode(nextMode);
    setStore(createStoreForMode(nextMode, serverUrl));
  };

  const handleServerUrlChange = (nextUrl: string): void => {
    if (injected !== undefined) return;
    const trimmed = nextUrl.trim();
    if (trimmed === '') safeStorage()?.removeItem(SERVER_URL_KEY);
    else safeStorage()?.setItem(SERVER_URL_KEY, trimmed);
    setServerUrl(trimmed);
    if (mode === 'online') {
      store.disconnect();
      setStore(createStoreForMode('online', trimmed));
    }
  };

  const s = useGameStore(store);

  if (s.takenOver) {
    return <TakenOverScreen store={store} />;
  }
  if (s.review !== null) {
    return <ReviewScreen store={store} />;
  }
  if (s.snapshot !== null && s.seat !== null) {
    return <GameScreen store={store} />;
  }
  if (s.room !== null) {
    return <RoomView store={store} />;
  }
  if (injected !== undefined) {
    return <Lobby store={store} />;
  }
  return (
    <Lobby
      store={store}
      mode={mode}
      onModeChange={handleModeChange}
      serverUrl={serverUrl}
      onServerUrlChange={handleServerUrlChange}
      pwaStatus={pwaStatus}
    />
  );
}
