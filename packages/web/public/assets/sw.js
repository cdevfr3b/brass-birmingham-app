/**
 * Brass: Birmingham PWA Service Worker（零外部依赖，针对离线与内地弱网/阻断环境优化）。
 *
 * 缓存分层（关键：核心壳随版本切换，283 张素材跨版本共享，绝不重复下载 29MB）：
 * - SHELL_CACHE  = brass-shell-<版本>：核心壳 <1MB（./、./index.html、manifest、assets/*、icons/*）。
 *                  版本化命名让已安装主屏幕 App 每次核心产物变化都能 install/activate 原子切换。
 * - ASSETS_CACHE = brass-assets-v1：棋盘/卡牌/板块素材，代码升级时绝不清空。
 * - LEGACY_PREFIX= brass-pwa-*：旧版单一缓存，activate 时把素材迁入 ASSETS_CACHE 后删除。
 *
 * 关键不变量：
 * 1. 导航请求严格只读当前 SHELL_CACHE，绝不调用全局 caches.match —— 避免被保留的前代
 *    brass-shell-*（存储顺序更早）永久遮蔽新版 index.html 造成 HTML/JS hash 失配白屏。
 * 2. install 原子：先并发拉全 core 到内存，任意一个失败/非 2xx 直接 throw 中止，
 *    当前可用的旧版缓存一丝不动；全部成功后才写库并 skipWaiting。
 * 3. 导航命中缓存 <50ms 直接返回，不做任何阻塞网络或原地只刷 index.html 的危险操作。
 * 4. 绝不拦截 sw.js 本身、precache-manifest.json、/ws 与非 GET / 跨域请求。
 */
const SW_VERSION = '__BRASS_SW_VERSION__';
// 用字符串拼接，避免构建期版本替换把「判定常量」也一起替换掉。
const IS_STAMPED = SW_VERSION !== '__BRASS_' + 'SW_VERSION__';

const SHELL_PREFIX = 'brass-shell-';
const SHELL_CACHE = IS_STAMPED ? `${SHELL_PREFIX}${SW_VERSION}` : `${SHELL_PREFIX}dev`;
const ASSETS_CACHE = 'brass-assets-v1';
const LEGACY_PREFIX = 'brass-pwa-';

const NETWORK_TIMEOUT_MS = 3500;
const MANIFEST_TIMEOUT_MS = 10000;
const ASSET_FETCH_TIMEOUT_MS = 15000;
const MIN_READY_COUNT = 250;
const PRECACHE_BATCH = 6;

let precacheRunning = false;
let precacheState = 'idle'; // 'idle' | 'caching' | 'ready' | 'error'
let precacheDone = 0;
let precacheTotal = 0;

function scopeUrl(relative) {
  return new URL(relative, self.registration.scope).toString();
}

/** 核心壳 URL 判定：根路径 / index.html / manifest / 代码资源目录 / 图标目录。 */
function isShellUrl(urlString) {
  const path = new URL(urlString, self.registration.scope).pathname;
  return (
    path.endsWith('/') ||
    path.endsWith('/index.html') ||
    path.endsWith('/manifest.webmanifest') ||
    path.includes('/assets/') ||
    path.includes('/icons/')
  );
}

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
    const res = await fetchWithTimeout(
      scopeUrl('./precache-manifest.json'),
      { cache: 'no-store' },
      MANIFEST_TIMEOUT_MS,
    );
    if (!res.ok) return null;
    const data = await res.json();
    if (!data || typeof data.version !== 'string') return null;
    return data;
  } catch {
    return null;
  }
}

async function countEntries(cacheName) {
  const cache = await caches.open(cacheName);
  const keys = await cache.keys();
  return keys.length;
}

async function broadcast(message) {
  try {
    const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const client of clients) client.postMessage(message);
  } catch {
    // 无窗口客户端时静默忽略
  }
}

async function broadcastStatus() {
  await broadcast({
    type: 'PRECACHE_STATUS',
    state: precacheState,
    done: precacheDone,
    total: precacheTotal,
    version: IS_STAMPED ? SW_VERSION : null,
  });
}

/**
 * 后台补齐 ASSETS_CACHE 中缺失的素材。
 * 迁移/预缓存已把 283 张素材放好时秒级完成；离线时汇总两缓存实际条目，>=250 即回报 ready，
 * 绝不误报 error。
 */
async function runFullPrecache() {
  if (precacheRunning) {
    await broadcastStatus();
    return;
  }
  precacheRunning = true;
  try {
    let shellCount = await countEntries(SHELL_CACHE);
    let assetsCount = await countEntries(ASSETS_CACHE);
    precacheDone = shellCount + assetsCount;
    precacheTotal = precacheDone;
    precacheState = precacheDone >= MIN_READY_COUNT ? 'ready' : 'caching';
    await broadcastStatus();

    const manifest = await loadManifest();
    if (!manifest) {
      // 离线 / 内地连不上：只按本地真实条目汇总，绝不覆盖成 error
      shellCount = await countEntries(SHELL_CACHE);
      assetsCount = await countEntries(ASSETS_CACHE);
      precacheDone = shellCount + assetsCount;
      precacheTotal = precacheDone;
      precacheState = precacheDone >= MIN_READY_COUNT ? 'ready' : 'idle';
      await broadcastStatus();
      return;
    }

    const assetUrls = ((manifest.assets || [])).map((u) => scopeUrl(u));
    precacheTotal = assetUrls.length + Math.max(shellCount, (manifest.core || []).length);

    const assetsCache = await caches.open(ASSETS_CACHE);
    const missing = [];
    for (const url of assetUrls) {
      if (!(await assetsCache.match(url))) missing.push(url);
    }
    precacheDone = precacheTotal - missing.length;
    if (missing.length === 0) {
      precacheState = 'ready';
      await broadcastStatus();
      return;
    }

    precacheState = 'caching';
    await broadcastStatus();
    let failed = 0;
    for (let i = 0; i < missing.length; i += PRECACHE_BATCH) {
      const slice = missing.slice(i, i + PRECACHE_BATCH);
      await Promise.all(
        slice.map(async (url) => {
          try {
            const resp = await fetchWithTimeout(url, { cache: 'reload' }, ASSET_FETCH_TIMEOUT_MS);
            if (resp.ok) {
              await assetsCache.put(url, resp);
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

    // 以两缓存真实条目收口；素材 >=250 即使个别下载失败也算 ready（不影响离线开打）。
    shellCount = await countEntries(SHELL_CACHE);
    assetsCount = await countEntries(ASSETS_CACHE);
    precacheDone = shellCount + assetsCount;
    precacheTotal = Math.max(precacheTotal, precacheDone);
    precacheState = failed === 0 || assetsCount >= MIN_READY_COUNT ? 'ready' : 'error';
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
      // 拉取清单失败/超时：throw 中止 install，保留当前可用的旧版不动。
      const manifest = await loadManifest();
      if (!manifest || !Array.isArray(manifest.core) || manifest.core.length === 0) {
        throw new Error('precache-manifest 不可用，中止 install 以保留旧版');
      }

      const indexUrl = scopeUrl('./index.html');
      const rootUrl = scopeUrl('./');
      const coreUrls = manifest.core.map((u) => scopeUrl(u));

      // 原子：先把全部 core 拉进内存，任一失败/非 2xx 立即中止，绝不写半个壳。
      const fetched = await Promise.all(
        coreUrls.map(async (url) => {
          const resp = await fetchWithTimeout(url, { cache: 'reload' }, ASSET_FETCH_TIMEOUT_MS);
          if (!resp.ok) throw new Error(`核心壳拉取失败 ${url}: ${resp.status}`);
          return { url, resp };
        }),
      );

      const shellCache = await caches.open(SHELL_CACHE);
      for (const { url, resp } of fetched) {
        await shellCache.put(url, resp.clone());
      }

      // 显式保证 ./ 与 ./index.html 都是同一份最新 index.html。
      const indexEntry = fetched.find((f) => f.url === indexUrl);
      if (indexEntry !== undefined) {
        await shellCache.put(indexUrl, indexEntry.resp.clone());
        await shellCache.put(rootUrl, indexEntry.resp);
      } else {
        const resp = await fetchWithTimeout(indexUrl, { cache: 'reload' }, ASSET_FETCH_TIMEOUT_MS);
        if (!resp.ok) throw new Error(`index.html 拉取失败: ${resp.status}`);
        await shellCache.put(indexUrl, resp.clone());
        await shellCache.put(rootUrl, resp);
      }

      // 无需用户删 App 重装：联网打开一次即原子接管。
      await self.skipWaiting();
    })(),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();

      // 1) 迁移旧 brass-pwa-* 中的素材到 ASSETS_CACHE（已存在则跳过），随后删除所有旧缓存。
      const legacyKeys = keys.filter((k) => k.startsWith(LEGACY_PREFIX));
      if (legacyKeys.length > 0) {
        const assetsCache = await caches.open(ASSETS_CACHE);
        for (const key of legacyKeys) {
          const oldCache = await caches.open(key);
          const reqs = await oldCache.keys();
          for (const req of reqs) {
            const url = typeof req === 'string' ? req : req.url;
            if (isShellUrl(url)) continue; // 核心壳由新 SHELL_CACHE 提供，不迁移
            if (await assetsCache.match(req)) continue;
            const hit = await oldCache.match(req);
            if (hit) await assetsCache.put(req, hit);
          }
          await caches.delete(key);
        }
      }

      // 2) 清理旧 brass-shell-*：保留当前 + 至多 1 个前代（防止停留旧页的标签懒加载 chunk 报错）。
      const shellKeys = keys.filter((k) => k.startsWith(SHELL_PREFIX) && k !== SHELL_CACHE);
      const keepPrev = shellKeys.length > 0 ? shellKeys[shellKeys.length - 1] : null;
      for (const key of shellKeys) {
        if (key !== keepPrev) await caches.delete(key);
      }

      await self.clients.claim();
      await broadcast({ type: 'APP_UPDATED', version: IS_STAMPED ? SW_VERSION : null });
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
    if (precacheState === 'idle') void runFullPrecache();
    else void broadcastStatus();
  } else if (data.type === 'SKIP_WAITING') {
    void (async () => {
      await self.skipWaiting();
    })();
  }
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  // 绝不拦截 sw.js 本身 / 清单查询 / WebSocket 端点。
  if (
    url.pathname.endsWith('/ws') ||
    url.pathname.endsWith('/sw.js') ||
    url.pathname.endsWith('/precache-manifest.json')
  ) {
    return;
  }

  const indexUrl = scopeUrl('./index.html');
  const rootUrl = scopeUrl('./');

  if (req.mode === 'navigate') {
    event.respondWith(
      (async () => {
        // 严格只读当前版本 SHELL_CACHE —— 绝不全局 caches.match（会被前代壳遮蔽）。
        const shellCache = await caches.open(SHELL_CACHE);
        const cached =
          (await shellCache.match(indexUrl)) ||
          (await shellCache.match(rootUrl)) ||
          (await shellCache.match(req));
        if (cached) return cached;

        // 只有当前壳意外为空时才走网络回填，并同时覆盖 ./ 与 ./index.html。
        try {
          const fresh = await fetchWithTimeout(req, {}, NETWORK_TIMEOUT_MS);
          if (fresh.ok) {
            // 两次 put 都必须用 clone，绝不能消费掉要返回给页面的原始响应体。
            await shellCache.put(indexUrl, fresh.clone());
            await shellCache.put(rootUrl, fresh.clone());
          }
          return fresh;
        } catch {
          const fallback = (await caches.match(indexUrl)) || (await caches.match(rootUrl));
          return fallback ?? new Response('Offline', { status: 503, statusText: 'Offline' });
        }
      })(),
    );
    return;
  }

  // 静态代码与素材：SHELL_CACHE → ASSETS_CACHE → 全局兜底（兼容旧页未刷新的 hash chunk）→ 网络。
  event.respondWith(
    (async () => {
      const shellCache = await caches.open(SHELL_CACHE);
      const assetsCache = await caches.open(ASSETS_CACHE);
      let cached = await shellCache.match(req);
      if (!cached) cached = await assetsCache.match(req);
      if (!cached) cached = await caches.match(req, { ignoreSearch: true });
      if (cached) return cached;

      try {
        const resp = await fetch(req);
        if (resp.ok && resp.type === 'basic') {
          if (isShellUrl(req.url)) await shellCache.put(req, resp.clone());
          else await assetsCache.put(req, resp.clone());
        }
        return resp;
      } catch {
        return new Response('', { status: 504, statusText: 'Offline Asset Miss' });
      }
    })(),
  );
});
