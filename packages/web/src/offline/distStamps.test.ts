/**
 * 构建产物三方版本戳一致性校验（build:web 之后执行才有意义）。
 * 若 dist 不存在（例如 clean checkout 直接跑单测）则跳过，不影响常规测试顺序。
 */
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const DIST = [
  resolve(process.cwd(), 'dist'),
  resolve(process.cwd(), 'packages/web/dist'),
].find((p) => existsSync(resolve(p, 'sw.js')));

describe.skipIf(DIST === undefined)('dist 构建产物版本戳', () => {
  const dist = DIST!;
  const sw = readFileSync(resolve(dist, 'sw.js'), 'utf-8');
  const html = readFileSync(resolve(dist, 'index.html'), 'utf-8');
  const manifest = JSON.parse(readFileSync(resolve(dist, 'precache-manifest.json'), 'utf-8')) as {
    version: string;
    core: string[];
    assets: string[];
  };

  it('sw.js / index.html / precache-manifest.json 三处版本严格一致，且无占位符残留', () => {
    const swVersion = /const SW_VERSION = '([0-9a-f]{12})';/.exec(sw)?.[1];
    const htmlVersion = /<meta name="brass-app-version" content="([0-9a-f]{12})" \/>/.exec(html)?.[1];
    expect(swVersion).toBeDefined();
    expect(htmlVersion).toBeDefined();
    expect(swVersion).toBe(manifest.version);
    expect(htmlVersion).toBe(manifest.version);
    expect(sw).not.toContain('__BRASS_SW_VERSION__');
    expect(html.match(/brass-app-version/g)).toHaveLength(1);
  });

  it('核心壳含 ./ 与 ./index.html，素材数量正常（>=250）', () => {
    expect(manifest.core).toContain('./');
    expect(manifest.core).toContain('./index.html');
    expect(manifest.core.length).toBeGreaterThan(0);
    expect(manifest.assets.length).toBeGreaterThanOrEqual(250);
  });
});
