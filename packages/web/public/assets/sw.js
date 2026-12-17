/**
 * Brass: Birmingham PWA Service Worker（零外部依赖，针对离线与内地弱网/阻断环境优化）。
 *
 * 缓存策略（关键：绝不在主屏幕启动时阻塞等 GitHub Pages 响应！）：
 * - install：读取 precache-manifest.json，预缓存核心应用壳（HTML/JS/CSS/字体/图标），秒级完成；
 * - activate：清理旧版缓存并后台分批预缓存全部棋盘/卡牌/板块素材（~29MB），向页面广播进度；
 * - fetch（导航）：**缓存优先 + 后台静默更新**——只要已缓存，哪怕在内地连着 5G/酒店 Wi-Fi
 *   且 github.io 丢包卡死，点主屏幕图标也能 <50ms 秒开，绝不白屏等待超时；
 * - fetch（静态与素材）：缓存优先 + 动态回填；/ws 永不拦截；
 * - loadManifest：带 3.5 秒超时保护，内地连不上 github.io 时直接读取本地缓存并回报「已就绪」。
 */
const CACHE_PREFIX = 'brass-pwa-';
const FALLBACK_CACHE = `${CACHE_PREFIX}v1`;
const NETWORK_TIMEOUT_MS = 3500;

let currentCacheName = FALLBACK_CACHE;
let precacheRunning = false;
let precacheState = 'idle'; // 'idle' | 'caching' | 'ready' | 'error'
let precacheDone = 0;
let precacheTotal = 0;

async function fetchWithTimeout(input, init = {}, timeoutMs = NETWORK_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(input, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function loadManifest() {
  try {
    const res = await fetchWithTimeout('./precache-manifest.json', { cache: 'no-store' });
    if (!res.ok) return null;
    const data = await res.json();
    if (!data || typeof data.version !== 'string') return null;
    return data;
  } catch {
    return null;
  }
}

async function inspectExistingCache() {
  const keys = await caches.keys();
  const own = keys.find((k) => k.startsWith(CACHE_PREFIX));
  if (!own) return { cacheName: null, count: 0 };
  const cache = await caches.open(own);
  const reqs = await cache.keys();
  return { cacheName: own, count: reqs.length };
}

async function broadcastStatus() {
  const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
  const msg = {
    type: 'PRECACHE_STATUS',
    state: precacheState,
    done: precacheDone,
    total: precacheTotal,
  };
  for (const client of clients) {
    client.postMessage(msg);
  }
}

async function runFullPrecache() {
  if (precacheRunning) {
    await broadcastStatus();
    return;
  }
  precacheRunning = true;
  try {
    // 先查本地已有缓存：在内地连不上 github.io 时也能第一时间回报本地已就绪
    const existing = await inspectExistingCache();
    if (existing.cacheName && existing.count >= 250) {
      currentCacheName = existing.cacheName;
      precacheDone = existing.count;
      precacheTotal = existing.count;
      precacheState = 'ready';
      await broadcastStatus();
    } else {
      precacheState = 'caching';
      await broadcastStatus();
    }

    const manifest = await loadManifest();
    if (!manifest) {
      // 网络离线或 github.io 超时：沿用本地缓存状态，绝不覆盖成错误
      if (existing.cacheName && existing.count > 0) {
        currentCacheName = existing.cacheName;
        precacheDone = existing.count;
        precacheTotal = existing.count;
        precacheState = existing.count >= 250 ? 'ready' : 'idle';
      } else {
        precacheState = 'idle';
      }
      await broadcastStatus();
      return;
    }

    currentCacheName = `${CACHE_PREFIX}${manifest.version}`;
    const cache = await caches.open(currentCacheName);
    const allUrls = [...(manifest.core || []), ...(manifest.assets || [])];
    precacheTotal = allUrls.length;
    precacheDone = 0;

    // 统计已命中缓存的条目，避免重复下载
    const missing = [];
    for (const u of allUrls) {
      const url = new URL(u, self.registration.scope).toString();
      const hit = await cache.match(url);
      if (hit) precacheDone += 1;
      else missing.push(url);
    }

    if (missing.length === 0) {
      precacheState = 'ready';
      await broadcastStatus();
      return;
    }

    precacheState = 'caching';
    await broadcastStatus();

    // 6 并发分批拉取，防止 iOS Safari 同时并发过多请求丢连接
    const BATCH = 6;
    let failed = 0;
    for (let i = 0; i < missing.length; i += BATCH) {
      const slice = missing.slice(i, i + BATCH);
      await Promise.all(
        slice.map(async (url) => {
          try {
            const resp = await fetchWithTimeout(url, { cache: 'reload' }, 15000);
            if (resp.ok) {
              await cache.put(url, resp);
              precacheDone += 1;
            } else {
              failed += 1;
            }
          } catch {
            failed += 1;
          }
        }),
      );
      await broadcastStatus();
    }

    precacheState = failed === 0 ? 'ready' : 'error';
    await broadcastStatus();
  } catch {
    if (precacheState !== 'ready') precacheState = 'error';
    await broadcastStatus();
  } finally {
    precacheRunning = false;
  }
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      const manifest = await loadManifest();
      if (manifest) {
        currentCacheName = `${CACHE_PREFIX}${manifest.version}`;
        const cache = await caches.open(currentCacheName);
        const coreUrls = (manifest.core || []).map((u) => new URL(u, self.registration.scope).toString());
        await Promise.allSettled(
          coreUrls.map(async (url) => {
            const resp = await fetchWithTimeout(url, { cache: 'reload' }, 15000);
            if (resp.ok) await cache.put(url, resp);
          }),
        );
      } else {
        const cache = await caches.open(FALLBACK_CACHE);
        await cache.addAll(['./', './index.html', './manifest.webmanifest']).catch(() => {});
      }
      await self.skipWaiting();
    })(),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const manifest = await loadManifest();
      if (manifest) {
        currentCacheName = `${CACHE_PREFIX}${manifest.version}`;
      } else {
        const existing = await inspectExistingCache();
        if (existing.cacheName) currentCacheName = existing.cacheName;
      }
      const keys = await caches.keys();
      await Promise.all(
        keys
          .filter((k) => k.startsWith(CACHE_PREFIX) && k !== currentCacheName)
          .map((k) => caches.delete(k)),
      );
      await self.clients.claim();
      void runFullPrecache();
    })(),
  );
});

self.addEventListener('message', (event) => {
  const data = event.data;
  if (!data || typeof data !== 'object') return;
  if (data.type === 'START_PRECACHE') {
    void runFullPrecache();
  } else if (data.type === 'GET_PRECACHE_STATUS') {
    if (precacheState === 'idle') {
      void runFullPrecache();
    } else {
      void broadcastStatus();
    }
  }
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  // 永不拦截 WebSocket 升级端点或 precache-manifest 查询
  if (url.pathname.endsWith('/ws') || url.pathname.endsWith('/precache-manifest.json')) return;

  // 导航请求：缓存优先（内地网络开着 5G/Wi-Fi 但 github.io 丢包卡死时也能 <50ms 秒开！）
  // 若有网则后台静默拉新回填，下次打开自动用新版。
  if (req.mode === 'navigate') {
    event.respondWith(
      (async () => {
        const indexUrl = new URL('./index.html', self.registration.scope).toString();
        const cached =
          (await caches.match(req, { ignoreSearch: true })) ||
          (await caches.match(indexUrl)) ||
          (await caches.match(new URL('./', self.registration.scope).toString()));

        if (cached) {
          // 后台静默尝试刷新（带短超时，绝不阻塞当前启动）
          event.waitUntil(
            (async () => {
              try {
                const fresh = await fetchWithTimeout(indexUrl, { cache: 'no-cache' });
                if (fresh.ok) {
                  const cache = await caches.open(currentCacheName);
                  await cache.put(indexUrl, fresh);
                }
              } catch {
                // 内地连不上或离线时静默忽略
              }
            })(),
          );
          return cached;
        }

        try {
          const fresh = await fetch(req);
          if (fresh.ok) {
            const cache = await caches.open(currentCacheName);
            void cache.put(indexUrl, fresh.clone());
          }
          return fresh;
        } catch {
          return new Response('Offline', { status: 503, statusText: 'Offline' });
        }
      })(),
    );
    return;
  }

  // 静态代码与棋盘/卡牌图片：严格缓存优先
  event.respondWith(
    (async () => {
      const cached = await caches.match(req, { ignoreSearch: true });
      if (cached) return cached;
      try {
        const resp = await fetch(req);
        if (resp.ok && resp.type === 'basic') {
          const cache = await caches.open(currentCacheName);
          void cache.put(req, resp.clone());
        }
        return resp;
      } catch {
        return new Response('', { status: 504, statusText: 'Offline Asset Miss' });
      }
    })(),
  );
});
