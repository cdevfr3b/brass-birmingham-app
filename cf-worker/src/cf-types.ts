/**
 * Minimal Cloudflare Workers & SQLite Durable Objects type declarations.
 * Avoids adding extra packages to package-lock.json while staying 100% strict TS compatible.
 */

export interface SqlStorageCursor<T = Record<string, unknown>> {
  toArray(): T[];
  [Symbol.iterator](): Iterator<T>;
}

export interface SqlStorage {
  exec<T = Record<string, unknown>>(query: string, ...bindings: unknown[]): SqlStorageCursor<T>;
}

export interface CfWebSocket {
  send(message: string): void;
  close(code?: number, reason?: string): void;
  serializeAttachment(attachment: unknown): void;
  deserializeAttachment(): unknown;
  readonly readyState?: number;
}

export interface DurableObjectStorage {
  readonly sql: SqlStorage;
  getAlarm(): Promise<number | null>;
  setAlarm(scheduledTime: number | Date): Promise<void>;
  deleteAlarm(): Promise<void>;
}

export interface DurableObjectState {
  readonly storage: DurableObjectStorage;
  acceptWebSocket(ws: CfWebSocket, tags?: string[]): void;
  getWebSockets(tag?: string): CfWebSocket[];
  setWebSocketAutoResponse(pair: WebSocketRequestResponsePair): void;
}

export interface DurableObjectStub {
  fetch(input: Request | string, init?: RequestInit): Promise<Response>;
}

export interface DurableObjectNamespace {
  idFromName(name: string): unknown;
  get(id: unknown): DurableObjectStub;
}

export interface CfResponseInit extends ResponseInit {
  webSocket?: CfWebSocket;
}

export interface Env {
  BRASS_HUB: DurableObjectNamespace;
}
