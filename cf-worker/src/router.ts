import type { Env } from './cf-types.js';

const CORS_HEADERS: Record<string, string> = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, OPTIONS',
  'cache-control': 'no-store',
};

export async function handleWorkerFetch(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const { pathname } = url;

  if (pathname === '/health' || pathname === '/healthz') {
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }
    return new Response(JSON.stringify({ ok: true, runtime: 'cloudflare-workers' }), {
      status: 200,
      headers: { ...CORS_HEADERS, 'content-type': 'application/json; charset=utf-8' },
    });
  }

  if (pathname === '/ws') {
    if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
      return new Response('Upgrade Required', { status: 426, headers: CORS_HEADERS });
    }
    const stub = env.BRASS_HUB.get(env.BRASS_HUB.idFromName('global'));
    return stub.fetch(request);
  }

  if (pathname === '/') {
    return new Response(
      JSON.stringify({
        service: 'brass-birmingham-server',
        runtime: 'cloudflare-workers',
        endpoints: ['/health', '/ws'],
      }),
      {
        status: 200,
        headers: { ...CORS_HEADERS, 'content-type': 'application/json; charset=utf-8' },
      },
    );
  }

  return new Response('Not Found', { status: 404, headers: CORS_HEADERS });
}
