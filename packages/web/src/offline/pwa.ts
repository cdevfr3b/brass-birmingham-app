/**
 * PWA 离线缓存与安装状态管理（Service Worker 注册 + 资源预缓存进度 + 版本自动检更 + iOS 主屏幕检测）。
 * 在非浏览器 / Vitest / 不支持 SW 的环境安全降级，不抛出任何错误。
 */
import { useCallback, useEffect, useRef, useState } from 'react';

export type OfflineCacheState = 'unsupported' | 'idle' | 'caching' | 'ready' | 'error';

export interface PwaStatus {
  /** 浏览器当前网络状态（false = 飞行模式/无网）。 */
  online: boolean;
  /** 是否以独立 App（添加到主屏幕 / PWA standalone）方式打开。 */
  standalone: boolean;
  /** 是否运行在 iPad / iPhone Safari 环境下（用于显示「添加到主屏幕」引导）。 */
  isIOS: boolean;
  /** 离线资源（棋盘/卡牌/板块素材）缓存状态。 */
  cacheState: OfflineCacheState;
  /** 已缓存资源数 / 总资源数。 */
  cachedCount: number;
  totalCount: number;
  /** 触发或重新校验全量离线素材缓存。 */
  triggerPrecache: () => void;
  /** 当前页面版本（构建期注入 index.html 的 meta）。 */
  appVersion: string | null;
  /** SW/远端清单上报的最新版本。 */
  latestVersion: string | null;
  /** 是否存在可应用的更新（用于全局横幅）。 */
  updateReady: boolean;
  /** 正在手动检查更新。 */
  checkingUpdate: boolean;
  /** 手动检查/更新反馈文案。 */
  updateHint: string | null;
  /** 手动检查更新（带超时降级，绝不阻塞）。 */
  checkForUpdate: () => Promise<void>;
  /** 应用更新：让 waiting SW skipWaiting 并在接管后刷新，否则直接刷新。 */
  applyUpdate: () => void;
}

interface SwMessage {
  type?: string;
  done?: number;
  total?: number;
  state?: OfflineCacheState;
  version?: string | null;
}

const UPDATE_CHECK_THROTTLE_MS = 30_000;
const UPDATE_TIMEOUT_MS = 4_000;
const MANIFEST_TIMEOUT_MS = 3_500;
const HINT_UPDATE_READY = '发现新版本，点此立即更新';
const HINT_PREPARING = '发现新版本，正在后台准备更新…';

/** 可注入的 reload 助手：Vitest/jsdom 下换成 mock，避免 "Not implemented: navigation" 报错。 */
let reloadImpl: () => void = () => {
  if (typeof window !== 'undefined') window.location.reload();
};

export function setReloadImpl(fn: () => void): void {
  reloadImpl = fn;
}

export function resetReloadImpl(): void {
  reloadImpl = () => {
    if (typeof window !== 'undefined') window.location.reload();
  };
}

/** 读取构建期注入的当前页面版本。 */
export function readAppVersion(): string | null {
  if (typeof document === 'undefined') return null;
  return document.querySelector('meta[name="brass-app-version"]')?.getAttribute('content') ?? null;
}

function detectStandalone(): boolean {
  if (typeof window === 'undefined') return false;
  const nav = navigator as Navigator & { standalone?: boolean };
  if (nav.standalone === true) return true;
  return typeof window.matchMedia === 'function'
    ? window.matchMedia('(display-mode: standalone)').matches
    : false;
}

function detectIOS(): boolean {
  if (typeof navigator === 'undefined') return false;
  const ua = navigator.userAgent || '';
  if (/iPad|iPhone|iPod/.test(ua)) return true;
  // iPadOS 13+ Safari 上报 Macintosh + 多点触控
  return navigator.platform === 'MacIntel' && (navigator.maxTouchPoints ?? 0) > 1;
}

let swRegistered = false;

/** 注册 Service Worker（幂等；仅在生产构建或存在 sw.js 时生效）。 */
export async function registerServiceWorker(): Promise<ServiceWorkerRegistration | null> {
  if (typeof window === 'undefined' || !('serviceWorker' in navigator)) return null;
  if (window.location.protocol !== 'https:' && window.location.hostname !== 'localhost' && window.location.hostname !== '127.0.0.1') {
    return null;
  }
  try {
    const swUrl = new URL('sw.js', window.location.href).toString();
    // 绕过 GitHub Pages 默认 10 分钟 HTTP 缓存，保证 sw.js 一变化就能被发现。
    const reg = await navigator.serviceWorker.register(swUrl, { updateViaCache: 'none' });
    swRegistered = true;
    return reg;
  } catch {
    return null;
  }
}

/** 带超时的 Promise 竞速（超时不 reject，便于「连不上就降级」）。 */
function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T | null> {
  return Promise.race([
    promise,
    new Promise<null>((resolve) => setTimeout(() => resolve(null), ms)),
  ]);
}

export function usePwaStatus(): PwaStatus {
  const [online, setOnline] = useState<boolean>(() =>
    typeof navigator === 'undefined' ? true : navigator.onLine !== false,
  );
  const [standalone] = useState<boolean>(detectStandalone);
  const [isIOS] = useState<boolean>(detectIOS);
  const [cacheState, setCacheState] = useState<OfflineCacheState>(() =>
    typeof navigator !== 'undefined' && 'serviceWorker' in navigator ? 'idle' : 'unsupported',
  );
  const [cachedCount, setCachedCount] = useState(0);
  const [totalCount, setTotalCount] = useState(0);
  const [appVersion] = useState<string | null>(readAppVersion);
  const [latestVersion, setLatestVersion] = useState<string | null>(null);
  const [updateReady, setUpdateReady] = useState(false);
  const [checkingUpdate, setCheckingUpdate] = useState(false);
  const [updateHint, setUpdateHint] = useState<string | null>(null);

  const regRef = useRef<ServiceWorkerRegistration | null>(null);
  const hadControllerRef = useRef(false);
  const lastCheckRef = useRef(0);
  const updateReadyRef = useRef(false);

  const markUpdateReady = useCallback((version?: string | null): void => {
    updateReadyRef.current = true;
    setUpdateReady(true);
    if (typeof version === 'string' && version.length > 0) setLatestVersion(version);
    // 从「后台准备中」升级为「可立即更新」；函数式写入避免闭包读到旧 hint。
    setUpdateHint((prev) => (prev === HINT_UPDATE_READY ? prev : HINT_UPDATE_READY));
  }, []);

  const noteVersion = useCallback(
    (version: string | null | undefined): void => {
      if (
        appVersion !== null &&
        typeof version === 'string' &&
        version.length > 0 &&
        version !== appVersion
      ) {
        markUpdateReady(version);
      }
    },
    [appVersion, markUpdateReady],
  );

  const postToSw = useCallback((payload: Record<string, unknown>): void => {
    if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return;
    const ctrl = navigator.serviceWorker.controller;
    if (ctrl !== null) {
      ctrl.postMessage(payload);
      return;
    }
    void navigator.serviceWorker.ready
      .then((reg) => {
        (reg.active ?? reg.installing ?? reg.waiting)?.postMessage(payload);
      })
      .catch(() => {
        // ignore
      });
  }, []);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onOnline = (): void => setOnline(true);
    const onOffline = (): void => setOnline(false);
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);

    if (!('serviceWorker' in navigator)) {
      return () => {
        window.removeEventListener('online', onOnline);
        window.removeEventListener('offline', onOffline);
      };
    }

    // 进入页面时是否已有旧 controller：仅此时把 controllerchange 视作「更新完成」，首次安装不误弹。
    hadControllerRef.current = navigator.serviceWorker.controller !== null;

    const onMessage = (event: MessageEvent<SwMessage>): void => {
      const data = event.data;
      if (!data || typeof data !== 'object') return;
      if (data.type === 'PRECACHE_STATUS') {
        if (typeof data.done === 'number') setCachedCount(data.done);
        if (typeof data.total === 'number') setTotalCount(data.total);
        if (data.state !== undefined) setCacheState(data.state);
        noteVersion(data.version);
      } else if (data.type === 'APP_UPDATED') {
        // 有 meta：版本号不同即更新；无 meta（旧版页面升级）：仅当进入页面时已有 controller 才认作更新。
        if (
          (appVersion !== null &&
            typeof data.version === 'string' &&
            data.version.length > 0 &&
            data.version !== appVersion) ||
          (appVersion === null && hadControllerRef.current)
        ) {
          markUpdateReady(data.version);
        }
      }
    };

    const onControllerChange = (): void => {
      if (hadControllerRef.current) markUpdateReady();
    };

    // 30 秒节流：前台/上线/pageshow 时静默检更 + 拉取缓存状态。
    const throttledRefresh = (): void => {
      const now = Date.now();
      if (now - lastCheckRef.current < UPDATE_CHECK_THROTTLE_MS) return;
      lastCheckRef.current = now;
      if (regRef.current !== null) void regRef.current.update().catch(() => {});
      postToSw({ type: 'GET_PRECACHE_STATUS' });
    };
    const onVisibility = (): void => {
      if (document.visibilityState === 'visible') throttledRefresh();
    };

    navigator.serviceWorker.addEventListener('message', onMessage);
    navigator.serviceWorker.addEventListener('controllerchange', onControllerChange);
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('pageshow', throttledRefresh);
    window.addEventListener('online', throttledRefresh);

    let disposed = false;
    const init = async (): Promise<void> => {
      const reg = swRegistered
        ? await navigator.serviceWorker.getRegistration()
        : await registerServiceWorker();
      if (disposed || reg === null || reg === undefined) return;
      regRef.current = reg;
      lastCheckRef.current = Date.now();
      // 页面加载时已有 waiting SW（上次会话已下载好）：立即提示可更新。
      if (reg.waiting != null && navigator.serviceWorker.controller !== null) markUpdateReady();
      // 首次注册后后台静默检更一次。
      void reg.update().catch(() => {});
      postToSw({ type: 'GET_PRECACHE_STATUS' });
      reg.addEventListener('updatefound', () => {
        const installing = reg.installing;
        if (installing === null || installing === undefined) return;
        installing.addEventListener('statechange', () => {
          if (installing.state === 'installed' && navigator.serviceWorker.controller !== null) {
            markUpdateReady();
          }
        });
      });
    };
    void init();

    return () => {
      disposed = true;
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
      window.removeEventListener('online', throttledRefresh);
      window.removeEventListener('pageshow', throttledRefresh);
      document.removeEventListener('visibilitychange', onVisibility);
      navigator.serviceWorker.removeEventListener('message', onMessage);
      navigator.serviceWorker.removeEventListener('controllerchange', onControllerChange);
    };
  }, [appVersion, markUpdateReady, noteVersion, postToSw]);

  const checkForUpdate = useCallback(async (): Promise<void> => {
    const supported = typeof navigator !== 'undefined' && 'serviceWorker' in navigator;
    const isOnline = typeof navigator === 'undefined' ? true : navigator.onLine !== false;
    if (!supported || !isOnline) {
      setUpdateHint('当前无法连接更新服务器，可继续离线游玩');
      return;
    }

    setCheckingUpdate(true);
    setUpdateHint(null);
    try {
      let reg = regRef.current;
      if (reg === null) {
        const created = await registerServiceWorker();
        if (created !== null) {
          reg = created;
          regRef.current = created;
        }
      }
      if (reg !== null) {
        // 4 秒超时保护：内地连不上 github.io 时不卡死。
        await withTimeout(reg.update().catch(() => {}), UPDATE_TIMEOUT_MS);
      }
      if (reg?.waiting != null || updateReadyRef.current) {
        setUpdateHint(HINT_UPDATE_READY);
        setUpdateReady(true);
        return;
      }

      // 版本清单比对（{ cache: 'no-store' } + 3.5 秒超时）。
      try {
        const manifestUrl = new URL('./precache-manifest.json', window.location.href).toString();
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), MANIFEST_TIMEOUT_MS);
        let remoteVersion: string | null = null;
        try {
          const res = await fetch(manifestUrl, { cache: 'no-store', signal: controller.signal });
          if (res.ok) {
            const data = (await res.json()) as { version?: unknown };
            remoteVersion = typeof data.version === 'string' ? data.version : null;
          }
        } finally {
          clearTimeout(timer);
        }

        if (appVersion !== null && remoteVersion !== null && remoteVersion !== appVersion) {
          // 只记录版本并在后台准备；真正的「可更新」由 APP_UPDATED / controllerchange / updatefound 确认。
          if (reg !== null) void reg.update().catch(() => {});
          setLatestVersion(remoteVersion);
          setUpdateHint(HINT_PREPARING);
        } else {
          // 含 appVersion === null（dev / 无 meta）：不能仅凭远端有版本就误判为新版本。
          setUpdateHint('已是最新版本');
        }
      } catch {
        setUpdateHint('当前无法连接更新服务器，可继续离线游玩');
      }
    } finally {
      setCheckingUpdate(false);
    }
  }, [appVersion]);

  const applyUpdate = useCallback((): void => {
    const waiting = regRef.current?.waiting;
    if (waiting === null || waiting === undefined) {
      reloadImpl();
      return;
    }
    waiting.postMessage({ type: 'SKIP_WAITING' });
    let done = false;
    let timer: ReturnType<typeof setTimeout>;
    let finish: () => void = () => {};
    const onControllerChange = (): void => finish();
    finish = (): void => {
      if (done) return;
      done = true;
      if ('serviceWorker' in navigator) {
        navigator.serviceWorker.removeEventListener('controllerchange', onControllerChange);
      }
      clearTimeout(timer);
      reloadImpl();
    };
    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.addEventListener('controllerchange', onControllerChange);
      // SW 无旧 controller 时可能不触发 controllerchange，兜底短延时刷新。
      timer = setTimeout(finish, 1200);
    } else {
      timer = setTimeout(finish, 0);
    }
  }, []);

  const triggerPrecache = (): void => {
    if (cacheState === 'unsupported') return;
    setCacheState('caching');
    postToSw({ type: 'START_PRECACHE' });
  };

  return {
    online,
    standalone,
    isIOS,
    cacheState,
    cachedCount,
    totalCount,
    triggerPrecache,
    appVersion,
    latestVersion,
    updateReady,
    checkingUpdate,
    updateHint,
    checkForUpdate,
    applyUpdate,
  };
}
