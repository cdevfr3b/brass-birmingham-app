import { DurableObject } from 'cloudflare:workers';
import { PROTOCOL_VERSION } from '@brass/protocol';
import type { CfResponseInit, CfWebSocket, DurableObjectState, Env } from './cf-types.js';
import { BrassHubCore, type HubSocket, type SocketAttachment } from './hub-core.js';
import { handleWorkerFetch } from './router.js';

function readAttachment(ws: CfWebSocket): SocketAttachment {
  try {
    const raw = ws.deserializeAttachment() as Partial<SocketAttachment> | null | undefined;
    if (raw !== null && raw !== undefined) {
      return {
        roomCode: typeof raw.roomCode === 'string' ? raw.roomCode : null,
        seat: typeof raw.seat === 'number' ? raw.seat : null,
      };
    }
  } catch {
    // Ignore malformed attachment
  }
  return { roomCode: null, seat: null };
}

function wrapSocket(ws: CfWebSocket): HubSocket {
  return {
    send: (data: string) => ws.send(data),
    close: (code?: number, reason?: string) => ws.close(code, reason),
    getAttachment: () => readAttachment(ws),
    setAttachment: (att: SocketAttachment) => ws.serializeAttachment(att),
  };
}

export class BrassHubDO extends DurableObject<Env> {
  private readonly core: BrassHubCore;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    if (typeof WebSocketRequestResponsePair === 'function') {
      ctx.setWebSocketAutoResponse(
        new WebSocketRequestResponsePair(
          JSON.stringify({ type: 'ping', protocolVersion: PROTOCOL_VERSION }),
          JSON.stringify({ type: 'pong', protocolVersion: PROTOCOL_VERSION }),
        ),
      );
    }
    this.core = new BrassHubCore({
      sql: ctx.storage.sql,
      getSockets: () => ctx.getWebSockets().map(wrapSocket),
      scheduleAlarm: (atMs: number) => ctx.storage.setAlarm(atMs),
      now: () => Date.now(),
      randomBytes: (len: number) => crypto.getRandomValues(new Uint8Array(len)),
    });
  }

  async fetch(request: Request): Promise<Response> {
    if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
      return new Response('Upgrade Required', { status: 426 });
    }
    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ roomCode: null, seat: null } satisfies SocketAttachment);
    const init: CfResponseInit = { status: 101, webSocket: client };
    return new Response(null, init);
  }

  async webSocketMessage(ws: CfWebSocket, message: string | ArrayBuffer): Promise<void> {
    const text = typeof message === 'string' ? message : new TextDecoder().decode(message);
    await this.core.handleMessage(wrapSocket(ws), text);
  }

  async webSocketClose(ws: CfWebSocket, code: number, reason: string): Promise<void> {
    await this.core.handleClose(wrapSocket(ws));
    try {
      ws.close(code, reason);
    } catch {
      // Ignore already-closed socket
    }
  }

  async webSocketError(ws: CfWebSocket): Promise<void> {
    await this.core.handleClose(wrapSocket(ws));
  }

  async alarm(): Promise<void> {
    await this.core.handleAlarm();
  }
}

export default {
  fetch: handleWorkerFetch,
};
