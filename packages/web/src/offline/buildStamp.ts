/**
 * 构建期版本戳记的纯字符串逻辑（无 Node I/O，便于 Vitest 直接单测）。
 * 被 vite.config.ts 的 brassOfflineManifestPlugin 在 closeBundle 阶段调用。
 */

/** sw.js 中的版本占位符；刻意与 IS_STAMPED 判定用的拼接字符串区分。 */
export const SW_VERSION_PLACEHOLDER = '__BRASS_SW_VERSION__';

const META_RE = /<meta\s+name=["']brass-app-version["'][^>]*\/?>/i;

/**
 * 把 sw.js 中的占位符替换为 12 位版本戳。
 * 断言替换确实发生：任何一次核心构建产物变化都会让 dist/sw.js 字节变化，
 * 已安装主屏幕 App 才会检测到 SW 更新并触发 install/activate。
 */
export function stampSwVersion(source: string, version: string): string {
  if (typeof version !== 'string' || !/^[0-9a-f]{12}$/.test(version)) {
    throw new Error(`[brass-offline-manifest] 非法版本号: ${String(version)}`);
  }
  if (!source.includes(SW_VERSION_PLACEHOLDER)) {
    throw new Error('[brass-offline-manifest] sw.js 缺少版本占位符，无法注入版本戳记');
  }
  const stamped = source.split(SW_VERSION_PLACEHOLDER).join(version);
  if (stamped.includes(SW_VERSION_PLACEHOLDER)) {
    throw new Error('[brass-offline-manifest] sw.js 版本戳记替换未完成');
  }
  return stamped;
}

/** 在 index.html </head> 前注入（或替换已有的）版本 meta，保证不重复。 */
export function injectVersionMeta(html: string, version: string): string {
  if (typeof version !== 'string' || !/^[0-9a-f]{12}$/.test(version)) {
    throw new Error(`[brass-offline-manifest] 非法版本号: ${String(version)}`);
  }
  const meta = `<meta name="brass-app-version" content="${version}" />`;
  const next = META_RE.test(html)
    ? html.replace(META_RE, meta)
    : html.includes('</head>')
      ? html.replace('</head>', `  ${meta}\n  </head>`)
      : (() => {
          throw new Error('[brass-offline-manifest] index.html 缺少 </head>');
        })();
  if (!next.includes(meta)) {
    throw new Error('[brass-offline-manifest] index.html 版本 meta 注入失败');
  }
  return next;
}
