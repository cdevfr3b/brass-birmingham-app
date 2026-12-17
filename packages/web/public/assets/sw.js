/**
 * Brass: Birmingham PWA Service Worker（零外部依赖，支持 iPad / iPhone 完整离线运行）。
 *
 * 缓存策略：
 * - install：读取构建生成的 precache-manifest.json，立即预缓存核心应用壳（HTML/JS/CSS/字体/图标），秒级完成安装；
 * - activate：清理旧版本缓存并后台分批预缓存全部棋盘/卡牌/板块素材（~29MB），向页面广播缓存进度；
 * - fetch：导航请求网络优先 + 离线秒回 index.html；同源静态与图片资源缓存优先 + 动态回填；/ws 永不拦截。
 */
const CACHE_PREFIX = 'brass-pwa-';
const FALLBACK_CACHE = `${CACHE_PREFIX}v1`;

let currentCacheName = FALLBACK_CACHE;
let precacheRunning = false;
let precacheState = 'idle'; // 'idle' | 'caching' | 'ready' | 'error'
let precacheDone = 0;
let precacheTotal = 0;

async function loadManifest() {
  try {
    const res = await fetch('./precache-manifest.json', { cache: 'no-store' });
    if (!res.ok) return null;
    const data = await res.json();
    if (!data || typeof data.version !== 'string') return null;
    return data;
  } catch {
    return null;
  }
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
  precacheState = 'caching';
  try {
    const manifest = await loadManifest();
    if (!manifest) {
      // 离线打开且尚未拉到 manifest：检查现有缓存是否已存在
      const keys = await caches.keys();
      const own = keys.find((k) => k.startsWith(CACHE_PREFIX));
      if (own) {
        currentCacheName = own;
        const cache = await caches.open(own);
        const cachedReqs = await cache.keys();
        precacheDone = cachedReqs.length;
        precacheTotal = cachedReqs.length;
        precacheState = cachedReqs.length > 0 ? 'ready' : 'idle';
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

    // 先统计已命中缓存的条目，避免重复下载
    const missing = [];
    for (const u of allUrls) {
      const url = new URL(u, self.registration.scope).toString();
      const hit = await cache.match(url);
      if (hit) precacheDone += 1;
      else missing.push(url);
    }
    await broadcastStatus();

    if (missing.length === 0) {
      precacheState = 'ready';
      await broadcastStatus();
      return;
    }

    // 6 并发分批拉取，防止 iOS Safari 同时并发过多请求丢连接
    const BATCH = 6;
    let failed = 0;
    for (let i = 0; i < missing.length; i += BATCH) {
      const slice = missing.slice(i, i + BATCH);
      await Promise.all(
        slice.map(async (url) => {
          try {
            const resp = await fetch(url, { cache: 'reload' });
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
    precacheState = 'error';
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
            const resp = await fetch(url, { cache: 'reload' });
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
      }
      const keys = await caches.keys();
      await Promise.all(
        keys
          .filter((k) => k.startsWith(CACHE_PREFIX) && k !== currentCacheName)
          .map((k) => caches.delete(k)),
      );
      await self.clients.claim();
      // 后台自动预缓存全部棋盘与卡牌素材（不阻塞 activate）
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

  if (req.mode === 'navigate') {
    event.respondWith(
      (async () => {
        try {
          const fresh = await fetch(req);
          if (fresh.ok) {
            const cache = await caches.open(currentCacheName);
            void cache.put(new URL('./index.html', self.registration.scope).toString(), fresh.clone());
          }
          return fresh;
        } catch {
          const cached =
            (await caches.match(req, { ignoreSearch: true })) ||
            (await caches.match(new URL('./index.html', self.registration.scope).toString())) ||
            (await caches.match(new URL('./', self.registration.scope).toString()));
          if (cached) return cached;
          return new Response('Offline', { status: 503, statusText: 'Offline' });
        }
      })(),
    );
    return;
  }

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
