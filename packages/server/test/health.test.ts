/**
 * HTTP 健康检查探针（Render 免费层）：GET /health|/healthz 的 JSON+CORS，
 * 以及浏览器/平台预检 OPTIONS 的 204+CORS；顺带覆盖新增的 host 绑定选项。
 */
import { afterEach, describe, expect, it } from 'vitest';
import { createTestHarness } from './helpers.js';

const harness = createTestHarness();
afterEach(() => harness.cleanup());

describe('HTTP /health 探针', () => {
  it('GET /health 与 /healthz 返回 200 + {"ok":true} + CORS + no-store（兼容查询参数）', async () => {
    const server = await harness.startServer();
    for (const path of ['/health', '/healthz', '/health?ts=123']) {
      const res = await fetch(`http://127.0.0.1:${server.port}${path}`);
      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toMatch(/application\/json/);
      expect(res.headers.get('access-control-allow-origin')).toBe('*');
      expect(res.headers.get('cache-control')).toBe('no-store');
      expect(await res.json()).toEqual({ ok: true });
    }
  });

  it('OPTIONS /health 返回 204 + CORS 预检头', async () => {
    const server = await harness.startServer();
    const res = await fetch(`http://127.0.0.1:${server.port}/health`, { method: 'OPTIONS' });
    expect(res.status).toBe(204);
    expect(res.headers.get('access-control-allow-origin')).toBe('*');
    expect(res.headers.get('access-control-allow-methods')).toBe('GET, OPTIONS');
    expect(res.headers.get('cache-control')).toBe('no-store');
  });

  it('host 选项生效：绑定 127.0.0.1 后探针可达', async () => {
    const server = await harness.startServer({ host: '127.0.0.1' });
    const res = await fetch(`http://127.0.0.1:${server.port}/healthz`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
  });
});
