/**
 * 使用已安装的 esbuild 预编译后端入口（src/main.ts → dist/main.mjs）：
 * 消除云端部署时 vite-node 冷启动 + 实时转译 30 个 AI 插件导致的 60 秒健康检查超时，
 * 让生产启动缩短到 < 0.2 秒，且继续保留 node:sqlite shim（不依赖 better-sqlite3 原生编译）。
 */
import { build } from 'esbuild';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const pkgDir = resolve(__dirname, '..');

await build({
  entryPoints: [resolve(pkgDir, 'src/main.ts')],
  outfile: resolve(pkgDir, 'dist/main.mjs'),
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  // 运行时外置：ws（纯 JS）、node:* 内置模块（含 node:sqlite）、better-sqlite3（仅类型/drizzle 引用，运行不触发 native binary）、@anthropic-ai/sdk（可选）
  external: ['ws', 'better-sqlite3', '@anthropic-ai/sdk', 'node:*'],
  banner: {
    // 兼容部分 CJS 依赖在 ESM 产物里使用 createRequire
    js: `import { createRequire as __brassCreateRequire } from 'node:module'; const require = __brassCreateRequire(import.meta.url);`,
  },
  logLevel: 'info',
});
