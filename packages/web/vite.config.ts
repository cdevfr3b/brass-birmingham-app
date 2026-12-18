import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import { injectVersionMeta, stampSwVersion } from './src/offline/buildStamp';

/**
 * 构建期生成 dist/precache-manifest.json（供 Service Worker 离线预缓存核心代码与全部棋盘/卡牌素材）。
 * 不引入任何第三方 PWA 依赖，保持零额外供应链风险。
 */
function brassOfflineManifestPlugin(): Plugin {
  let outDir = 'dist';
  let rootDir = process.cwd();
  return {
    name: 'brass-offline-manifest',
    apply: 'build',
    configResolved(config) {
      rootDir = config.root;
      outDir = config.build.outDir;
    },
    closeBundle() {
      const distPath = resolve(rootDir, outDir);
      const core: string[] = ['./'];
      const assets: string[] = [];
      const hash = createHash('sha256');

      const walk = (dir: string): void => {
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
          const full = join(dir, entry.name);
          if (entry.isDirectory()) {
            walk(full);
            continue;
          }
          const rel = relative(distPath, full).replace(/\\/g, '/');
          if (rel === 'sw.js' || rel === 'precache-manifest.json' || rel.endsWith('.map')) continue;
          const url = `./${rel}`;
          // 核心应用壳优先安装（HTML/JS/CSS/字体/图标/manifest）；棋盘与卡牌图片归入 assets 后台分批预缓存
          if (
            rel === 'index.html' ||
            rel === 'manifest.webmanifest' ||
            rel.startsWith('assets/') ||
            rel.startsWith('icons/')
          ) {
            core.push(url);
            // 用核心构建产物内容哈希驱动缓存版本升级
            hash.update(rel);
            hash.update(readFileSync(full));
          } else {
            assets.push(url);
            hash.update(rel);
          }
        }
      };

      walk(distPath);
      core.sort();
      assets.sort();
      const version = hash.digest('hex').slice(0, 12);
      writeFileSync(
        join(distPath, 'precache-manifest.json'),
        JSON.stringify({ version, core, assets }, null, 2),
        'utf-8',
      );

      // 1) 把版本戳写进 sw.js —— 断言替换确实发生，确保核心构建产物一变，sw.js 字节就变。
      const swPath = join(distPath, 'sw.js');
      const swSource = readFileSync(swPath, 'utf-8');
      writeFileSync(swPath, stampSwVersion(swSource, version), 'utf-8');

      // 2) 把版本写进 index.html <head>，供前端读取当前版本并与 SW 上报的最新版比对。
      const indexPath = join(distPath, 'index.html');
      const html = readFileSync(indexPath, 'utf-8');
      writeFileSync(indexPath, injectVersionMeta(html, version), 'utf-8');
    },
  };
}

/**
 * dev：vite 起静态（:5174，避开本机已占用的 5173），/ws 走 WebSocket 代理到 game server（:8420）。
 * 生产：vite build 出 dist/，由 server 以 WEB_DIST 同端口托管（静态 + /ws 共端口），或纯静态托管作离线 PWA。
 */
export default defineConfig({
  base: './',
  // 素材实际在 public/assets/，但源码全部用 `${BASE_URL}board.jpg` 这类
  // 相对根路径引用；把 assets/ 设为 publicDir 才会 serve 成 /board.jpg。
  publicDir: 'public/assets',
  plugins: [react(), brassOfflineManifestPlugin()],
  worker: {
    format: 'es',
  },
  server: {
    host: '0.0.0.0',
    port: 5174,
    proxy: {
      '/ws': {
        target: 'ws://localhost:8420',
        ws: true,
      },
    },
  },
});
