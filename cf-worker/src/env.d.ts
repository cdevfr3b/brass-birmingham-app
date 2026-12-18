declare class WebSocketPair {
  0: import('./cf-types.js').CfWebSocket;
  1: import('./cf-types.js').CfWebSocket;
}

declare class WebSocketRequestResponsePair {
  constructor(request: string, response: string);
}

declare module 'cloudflare:workers' {
  export class DurableObject<E = unknown> {
    protected readonly ctx: import('./cf-types.js').DurableObjectState;
    protected readonly env: E;
    constructor(ctx: import('./cf-types.js').DurableObjectState, env: E);
  }
}
