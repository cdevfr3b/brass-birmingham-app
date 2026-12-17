/**
 * PWA 离线缓存与安装状态管理（Service Worker 注册 + 资源预缓存进度 + iOS 主屏幕检测）。
 * 在非浏览器 / Vitest / 不支持 SW 的环境安全降级，不抛出任何错误。
 */
import { useEffect, useState } from 'react';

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
}

interface SwMessage {
  type?: string;
  done?: number;
  total?: number;
  state?: OfflineCacheState;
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
    const reg = await navigator.serviceWorker.register(swUrl);
    swRegistered = true;
    return reg;
  } catch {
    return null;
  }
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

  const postToSw = (payload: Record<string, unknown>): void => {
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
  };

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onOnline = (): void => setOnline(true);
    const onOffline = (): void => setOnline(false);
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);

    const onMessage = (event: MessageEvent<SwMessage>): void => {
      const data = event.data;
      if (!data || typeof data !== 'object') return;
      if (data.type === 'PRECACHE_STATUS') {
        if (typeof data.done === 'number') setCachedCount(data.done);
        if (typeof data.total === 'number') setTotalCount(data.total);
        if (data.state !== undefined) setCacheState(data.state);
      }
    };

    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.addEventListener('message', onMessage);
      const init = async (): Promise<void> => {
        const reg = swRegistered ? await navigator.serviceWorker.getRegistration() : await registerServiceWorker();
        if (reg !== null && reg !== undefined) {
          postToSw({ type: 'GET_PRECACHE_STATUS' });
        }
      };
      void init();
    }

    return () => {
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
      if ('serviceWorker' in navigator) {
        navigator.serviceWorker.removeEventListener('message', onMessage);
      }
    };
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
  };
}
