/**
 * 快速启动入口：若 dist/main.mjs 已预编译则直接执行（< 0.2s 监听端口）；
 * 若未预编译则自动用 esbuild 秒级编译（~0.4s）后再启动，彻底避免 vite-node 60 秒冷启动超时。
 */
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const distEntry = resolve(__dirname, '../dist/main.mjs');

if (!existsSync(distEntry)) {
  await import('./build-server.mjs');
}

await import(pathToFileURL(distEntry).href);
