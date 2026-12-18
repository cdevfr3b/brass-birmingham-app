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
import { usePwaStatus, type PwaStatus } from './offline/pwa';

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

/** 全局非阻塞更新横幅：覆盖大厅/房间/对局画面；本次会话关闭后不再打扰。 */
function PwaUpdateBanner({ pwa }: { pwa: PwaStatus }): ReactElement | null {
  const [dismissed, setDismissed] = useState(false);
  if (!pwa.updateReady || dismissed) return null;
  const versionText = pwa.latestVersion !== null ? `（v${pwa.latestVersion.slice(0, 7)}）` : '';
  return (
    <div className="pwa-update-banner" role="status" data-testid="pwa-update-banner">
      <span className="pwa-update-text">发现新版本{versionText} · 对局进度自动保留</span>
      <button
        type="button"
        className="pwa-update-apply"
        data-testid="pwa-update-apply"
        onClick={pwa.applyUpdate}
      >
        立即更新
      </button>
      <button
        type="button"
        className="pwa-update-close"
        aria-label="关闭更新提示"
        onClick={() => setDismissed(true)}
      >
        ×
      </button>
    </div>
  );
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

  let content: ReactElement;
  if (s.takenOver) {
    content = <TakenOverScreen store={store} />;
  } else if (s.review !== null) {
    content = <ReviewScreen store={store} />;
  } else if (s.snapshot !== null && s.seat !== null) {
    content = <GameScreen store={store} pwaStatus={pwaStatus} />;
  } else if (s.room !== null) {
    content = <RoomView store={store} />;
  } else if (injected !== undefined) {
    content = <Lobby store={store} />;
  } else {
    content = (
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

  return (
    <>
      <PwaUpdateBanner pwa={pwaStatus} />
      {content}
    </>
  );
}
