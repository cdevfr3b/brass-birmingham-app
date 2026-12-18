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
/** 在线保活心跳：4 分钟一次应用层 ping，避免 Render 免费层 15 分钟无流量休眠。 */
const ONLINE_KEEPALIVE_MS = 240_000;

/** 构建期注入的默认云端地址（CI Variables BRASS_SERVER_URL）；未配置为空串。 */
export const DEFAULT_SERVER_URL = ((import.meta.env?.VITE_DEFAULT_SERVER_URL as string | undefined) ?? '').trim();

function currentHostname(): string {
  return typeof window === 'undefined' ? '' : window.location.hostname;
}

/** 已知纯静态托管域名（其上没有同源 @brass/server，无自定义地址时绝不硬连 /ws）。 */
export function isStaticHost(hostname: string): boolean {
  const h = hostname.trim().toLowerCase();
  return h === 'github.io' || h.endsWith('.github.io');
}

/** 是否具备可用的云端联机端点：显式地址优先；否则同源部署（非静态托管）允许连同源 /ws。 */
export function hasOnlineServerEndpoint(
  customUrl: string,
  defaultUrl: string = DEFAULT_SERVER_URL,
  hostname: string = currentHostname(),
): boolean {
  if (customUrl.trim() !== '' || defaultUrl.trim() !== '') return true;
  return !isStaticHost(hostname);
}

/**
 * 把用户填的地址（https/http/ws/wss 或裸域名）规范化为健康检查 URL。
 * 危险协议（javascript:/data: 等）与非法输入返回 null；无有效地址时纯静态站点返回 null，
 * 允许同源的部署返回同源 /health。
 */
export function resolveHealthUrl(
  customUrl: string,
  defaultUrl: string = DEFAULT_SERVER_URL,
  hostname: string = currentHostname(),
): string | null {
  const raw = (customUrl.trim() !== '' ? customUrl : defaultUrl).trim();
  if (raw === '') {
    return hasOnlineServerEndpoint('', defaultUrl, hostname) ? '/health' : null;
  }
  let candidate = raw;
  if (!/^[a-z][a-z0-9+.-]*:/i.test(candidate)) candidate = `https://${candidate}`;
  try {
    const url = new URL(candidate);
    if (url.protocol === 'https:' || url.protocol === 'wss:') url.protocol = 'https:';
    else if (url.protocol === 'http:' || url.protocol === 'ws:') url.protocol = 'http:';
    else return null;
    url.pathname = '/health';
    url.search = '';
    url.hash = '';
    return url.toString();
  } catch {
    return null;
  }
}

/** 邀请链接参数白名单解析：房间号清洗、server 协议白名单、危险协议一律拒绝。 */
export function parseInviteParams(search: string): {
  mode?: 'online';
  room?: string;
  server?: string;
} {
  const params = new URLSearchParams(search);
  const result: { mode?: 'online'; room?: string; server?: string } = {};

  const room = (params.get('room') ?? '')
    .toUpperCase()
    .replace(/\s/g, '')
    .replace(/[^A-Z0-9]/g, '')
    .slice(0, 6);
  if (room !== '') result.room = room;

  const rawServer = (params.get('server') ?? '').trim();
  if (rawServer !== '') {
    // 裸域名按 https 处理；带协议时严格白名单，javascript:/data: 等直接丢弃。
    const candidate = /^[a-z][a-z0-9+.-]*:/i.test(rawServer) ? rawServer : `https://${rawServer}`;
    try {
      const url = new URL(candidate);
      if (
        url.protocol === 'http:' ||
        url.protocol === 'https:' ||
        url.protocol === 'ws:' ||
        url.protocol === 'wss:'
      ) {
        result.server = candidate;
      }
    } catch {
      // 非法 URL 丢弃
    }
  }

  if (params.get('mode') === 'online' || result.room !== undefined) result.mode = 'online';
  return result;
}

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
  // 在线才启用 4 分钟保活心跳；离线/既有单测不传，零多余定时器。
  const store = new GameStore(client, mode === 'online' ? { keepaliveIntervalMs: ONLINE_KEEPALIVE_MS } : {});
  // 按模式恢复会话：离线只读 loc_*，在线只读云端 token，杜绝跨模式串扰。
  store.restoreSession(mode);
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
  const [invite] = useState(() => parseInviteParams(typeof window === 'undefined' ? '' : window.location.search));
  const [mode, setMode] = useState<PlayMode>(() => invite.mode ?? detectInitialMode());
  const [serverUrl, setServerUrl] = useState<string>(
    () => invite.server ?? safeStorage()?.getItem(SERVER_URL_KEY) ?? '',
  );
  const [store, setStore] = useState<GameStore>(() => {
    if (injected !== undefined) {
      injected.restoreSession();
      return injected;
    }
    return createStoreForMode(mode, serverUrl !== '' ? serverUrl : DEFAULT_SERVER_URL);
  });
  const pwaStatus = usePwaStatus();

  // 邀请链接带入的 server 优先持久化，刷新后仍在。
  useEffect(() => {
    if (invite.server !== undefined) safeStorage()?.setItem(SERVER_URL_KEY, invite.server);
  }, [invite.server]);

  const effectiveServerUrl = serverUrl !== '' ? serverUrl : DEFAULT_SERVER_URL;
  const onlineConfigured = hasOnlineServerEndpoint(serverUrl, DEFAULT_SERVER_URL);

  useEffect(() => {
    // 在线但未配置服务器（如 github.io 纯静态页）时绝不发起连接：零报错、零闪烁。
    if (mode === 'offline' || onlineConfigured) {
      store.connect();
    }
    return () => store.disconnect();
  }, [store, mode, onlineConfigured]);

  const handleModeChange = (nextMode: PlayMode): void => {
    if (injected !== undefined || nextMode === mode) return;
    safeStorage()?.setItem(PLAY_MODE_KEY, nextMode);
    store.disconnect();
    setMode(nextMode);
    setStore(createStoreForMode(nextMode, serverUrl !== '' ? serverUrl : DEFAULT_SERVER_URL));
  };

  const handleServerUrlChange = (nextUrl: string): void => {
    if (injected !== undefined) return;
    const trimmed = nextUrl.trim();
    if (trimmed === '') safeStorage()?.removeItem(SERVER_URL_KEY);
    else safeStorage()?.setItem(SERVER_URL_KEY, trimmed);
    setServerUrl(trimmed);
    if (mode === 'online') {
      store.disconnect();
      setStore(createStoreForMode('online', trimmed !== '' ? trimmed : DEFAULT_SERVER_URL));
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
    content = <RoomView store={store} shareServerUrl={effectiveServerUrl} />;
  } else if (injected !== undefined) {
    // 注入 store 的单测分支：不传 mode，维持既有在线大厅渲染；新 props 均为可选且默认安全。
    content = (
      <Lobby
        store={store}
        onlineConfigured={onlineConfigured}
        effectiveServerUrl={effectiveServerUrl}
        initialJoinCode={invite.room ?? ''}
        healthUrl={resolveHealthUrl(effectiveServerUrl)}
      />
    );
  } else {
    content = (
      <Lobby
        store={store}
        mode={mode}
        onModeChange={handleModeChange}
        serverUrl={serverUrl}
        onServerUrlChange={handleServerUrlChange}
        pwaStatus={pwaStatus}
        onlineConfigured={onlineConfigured}
        effectiveServerUrl={effectiveServerUrl}
        initialJoinCode={invite.room ?? ''}
        healthUrl={resolveHealthUrl(effectiveServerUrl)}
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
