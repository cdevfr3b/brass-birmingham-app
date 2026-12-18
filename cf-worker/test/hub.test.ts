import { createRequire } from 'node:module';
import type { DatabaseSync as DatabaseSyncType } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { applyAction, enumerateActions, newGame, stableStringify, type PlayerIndex } from '@brass/engine';
import { PROTOCOL_VERSION, type GameRecord, type ServerMessage } from '@brass/protocol';
import type { Env, SqlStorage, SqlStorageCursor } from '../src/cf-types.js';
import { chooseFastAIAction } from '../src/fast-ai.js';
import { BrassHubCore, type HubHost, type HubSocket, type SocketAttachment } from '../src/hub-core.js';
import { handleWorkerFetch } from '../src/router.js';

const require = createRequire(import.meta.url);
const { DatabaseSync } = require('node:sqlite') as {
  DatabaseSync: new (path: string) => DatabaseSyncType;
};

class NodeSqliteSqlStorage implements SqlStorage {
  constructor(private readonly db: DatabaseSyncType) {}

  exec<T = Record<string, unknown>>(query: string, ...bindings: unknown[]): SqlStorageCursor<T> {
    const stmt = this.db.prepare(query);
    const trimmed = query.trimStart().toUpperCase();
    const returnsRows = trimmed.startsWith('SELECT') || /\bRETURNING\b/i.test(query);
    const rows = returnsRows ? (stmt.all(...(bindings as never[])) as T[]) : (stmt.run(...(bindings as never[])), []);
    return {
      toArray: () => rows,
      [Symbol.iterator]: () => rows[Symbol.iterator](),
    };
  }
}

class FakeHubSocket implements HubSocket {
  readonly sent: ServerMessage[] = [];
  closed = false;
  closeCode: number | undefined;
  private att: SocketAttachment = { roomCode: null, seat: null };

  send(data: string): void {
    if (this.closed) return;
    this.sent.push(JSON.parse(data) as ServerMessage);
  }

  close(code?: number): void {
    this.closed = true;
    this.closeCode = code;
  }

  getAttachment(): SocketAttachment {
    return this.att;
  }

  setAttachment(att: SocketAttachment): void {
    this.att = att;
  }

  drain(): ServerMessage[] {
    const out = [...this.sent];
    this.sent.length = 0;
    return out;
  }

  lastOf<T extends ServerMessage['type']>(type: T): Extract<ServerMessage, { type: T }> {
    const found = [...this.sent].reverse().find((m) => m.type === type);
    if (found === undefined) {
      throw new Error(`Expected message of type ${type}, got: ${this.sent.map((m) => m.type).join(', ')}`);
    }
    return found as Extract<ServerMessage, { type: T }>;
  }
}

function createHarness(db?: DatabaseSyncType, aiPaceMs = 1200) {
  const sqlite = db ?? new DatabaseSync(':memory:');
  const sockets: FakeHubSocket[] = [];
  const scheduledAlarms: number[] = [];
  let nowMs = 1_700_000_000_000;
  let randSeed = 1;

  const host: HubHost = {
    sql: new NodeSqliteSqlStorage(sqlite),
    getSockets: () => sockets.filter((s) => !s.closed),
    scheduleAlarm: (atMs: number) => {
      scheduledAlarms.push(atMs);
    },
    now: () => nowMs,
    randomBytes: (len: number) => {
      const out = new Uint8Array(len);
      for (let i = 0; i < len; i++) {
        randSeed = (randSeed * 1664525 + 1013904223) >>> 0;
        out[i] = (randSeed >>> 16) & 0xff;
      }
      return out;
    },
  };

  const core = new BrassHubCore(host, { aiPaceMs });

  const connect = (): FakeHubSocket => {
    const sock = new FakeHubSocket();
    sockets.push(sock);
    return sock;
  };

  const send = async (sock: FakeHubSocket, msg: Record<string, unknown>): Promise<void> => {
    await core.handleMessage(sock, JSON.stringify({ protocolVersion: PROTOCOL_VERSION, ...msg }));
  };

  return {
    sqlite,
    core,
    sockets,
    scheduledAlarms,
    advanceNow: (ms: number) => {
      nowMs += ms;
    },
    connect,
    send,
  };
}

describe('Cloudflare Worker HTTP router', () => {
  const dummyEnv = (onStubFetch: (req: Request) => Promise<Response>): Env => ({
    BRASS_HUB: {
      idFromName: (name: string) => ({ name }),
      get: (id: unknown) => ({
        fetch: (input: Request | string) => {
          const req = typeof input === 'string' ? new Request(input) : input;
          expect(id).toEqual({ name: 'global' });
          return onStubFetch(req);
        },
      }),
    },
  });

  it('handles /health, /healthz GET/OPTIONS CORS, /, /ws 426, and /ws forwarding', async () => {
    const env = dummyEnv(async () => new Response('forwarded-ws', { status: 200 }));

    const h1 = await handleWorkerFetch(new Request('https://brass.workers.dev/health'), env);
    expect(h1.status).toBe(200);
    expect(h1.headers.get('access-control-allow-origin')).toBe('*');
    expect(h1.headers.get('cache-control')).toBe('no-store');
    expect(await h1.json()).toEqual({ ok: true, runtime: 'cloudflare-workers' });

    const h2 = await handleWorkerFetch(new Request('https://brass.workers.dev/healthz'), env);
    expect(h2.status).toBe(200);
    expect(await h2.json()).toEqual({ ok: true, runtime: 'cloudflare-workers' });

    const opt = await handleWorkerFetch(
      new Request('https://brass.workers.dev/health', { method: 'OPTIONS' }),
      env,
    );
    expect(opt.status).toBe(204);
    expect(opt.headers.get('access-control-allow-origin')).toBe('*');
    expect(opt.headers.get('access-control-allow-methods')).toBe('GET, OPTIONS');

    const root = await handleWorkerFetch(new Request('https://brass.workers.dev/'), env);
    expect(root.status).toBe(200);
    expect(await root.json()).toMatchObject({
      service: 'brass-birmingham-server',
      runtime: 'cloudflare-workers',
      endpoints: ['/health', '/ws'],
    });

    const plainWs = await handleWorkerFetch(new Request('https://brass.workers.dev/ws'), env);
    expect(plainWs.status).toBe(426);

    const upgradeWs = await handleWorkerFetch(
      new Request('https://brass.workers.dev/ws', { headers: { Upgrade: 'websocket' } }),
      env,
    );
    expect(upgradeWs.status).toBe(200);
    expect(await upgradeWs.text()).toBe('forwarded-ws');

    const notFound = await handleWorkerFetch(new Request('https://brass.workers.dev/unknown'), env);
    expect(notFound.status).toBe(404);
  });
});

describe('BrassHubCore full online protocol', () => {
  it('runs full 2-player online lifecycle: create, join, start, draft, submit, reset, end_turn, export, leave', async () => {
    const h = createHarness();
    const hostWs = h.connect();
    const friendWs = h.connect();

    await h.send(hostWs, { type: 'ping' });
    expect(hostWs.lastOf('pong')).toEqual({ type: 'pong', protocolVersion: PROTOCOL_VERSION });

    await h.send(hostWs, { type: 'list_agent_plugins' });
    const plugins = hostWs.lastOf('agent_plugins');
    expect(plugins.defaultSpec).toBe('builtin:cf-fast-heuristic');
    expect(plugins.plugins.length).toBeGreaterThanOrEqual(1);

    await h.send(hostWs, { type: 'create_room', nickname: 'HK房主', config: { playerCount: 2, seed: 42 } });
    const hostCred = hostWs.lastOf('credentials');
    expect(hostCred.seat).toBe(0);
    expect(hostCred.token.startsWith('cf_')).toBe(true);
    expect(hostCred.token.startsWith('loc_')).toBe(false);
    const roomCode = hostWs.lastOf('room_state').room.code;
    expect(roomCode).toHaveLength(6);

    // Join using lowercase room code
    await h.send(friendWs, { type: 'join_room', code: roomCode.toLowerCase(), nickname: '美国朋友' });
    const friendCred = friendWs.lastOf('credentials');
    expect(friendCred.seat).toBe(1);
    expect(friendCred.token.startsWith('cf_')).toBe(true);
    expect(hostWs.lastOf('room_state').room.seats.filter(Boolean)).toHaveLength(2);

    hostWs.drain();
    friendWs.drain();
    await h.send(hostWs, { type: 'start_game', token: hostCred.token });

    const hostSnap0 = hostWs.lastOf('snapshot');
    const friendSnap0 = friendWs.lastOf('snapshot');
    const activeSeat = hostSnap0.state.turnOrder[hostSnap0.state.currentPlayerIdx]!;
    const activeWs = activeSeat === 0 ? hostWs : friendWs;
    const activeToken = activeSeat === 0 ? hostCred.token : friendCred.token;
    const otherWs = activeSeat === 0 ? friendWs : hostWs;
    const otherToken = activeSeat === 0 ? friendCred.token : hostCred.token;
    const activeSnap = activeSeat === 0 ? hostSnap0 : friendSnap0;
    const otherSnap = activeSeat === 0 ? friendSnap0 : hostSnap0;

    expect(activeSnap.legalActions.length).toBeGreaterThan(0);
    expect(otherSnap.legalActions).toEqual([]);

    // Draft broadcast strictly goes to OTHER socket only
    hostWs.drain();
    friendWs.drain();
    await h.send(activeWs, {
      type: 'draft_update',
      token: activeToken,
      draft: { text: '正在考虑建造…' },
    });
    expect(otherWs.sent.some((m) => m.type === 'player_draft' && m.seat === activeSeat)).toBe(true);
    expect(activeWs.sent.some((m) => m.type === 'player_draft')).toBe(false);

    // Submit action -> turnHold -> reset_turn -> re-submit -> end_turn
    const firstAction = activeSnap.legalActions.find((a) => a.type === 'pass') ?? activeSnap.legalActions[0]!;
    const handCountBefore = activeSnap.state.players[activeSeat]!.hand.kind === 'full'
      ? activeSnap.state.players[activeSeat]!.hand.cards.length
      : -1;
    expect(handCountBefore).toBe(8);

    await h.send(activeWs, { type: 'submit_action', token: activeToken, action: firstAction });
    const heldSnap = activeWs.lastOf('snapshot');
    expect(heldSnap.turnHold).toBe(activeSeat);
    expect(heldSnap.seq).toBe(1);

    await h.send(activeWs, { type: 'reset_turn', token: activeToken });
    expect(otherWs.lastOf('turn_reset').seat).toBe(activeSeat);
    const resetSnap = activeWs.lastOf('snapshot');
    expect(resetSnap.seq).toBe(0);
    expect(resetSnap.turnHold).toBeNull();

    await h.send(activeWs, { type: 'submit_action', token: activeToken, action: firstAction });
    await h.send(activeWs, { type: 'end_turn', token: activeToken });

    const afterEndActive = activeWs.lastOf('snapshot');
    const afterEndOther = otherWs.lastOf('snapshot');
    expect(afterEndActive.turnHold).toBeNull();
    expect(afterEndOther.legalActions.length).toBeGreaterThan(0);

    // Export game matches played actions
    await h.send(otherWs, { type: 'export_game', token: otherToken });
    const exported = otherWs.lastOf('export_data').record;
    expect(exported.roomCode).toBe(roomCode);
    expect(exported.actions).toHaveLength(1);
    expect(exported.actions[0]!.player).toBe(activeSeat);
  });

  it('clears seat when leaving before start and releases turnHold when leaving mid-turn', async () => {
    const h = createHarness();
    const s0 = h.connect();
    const s1 = h.connect();
    await h.send(s0, { type: 'create_room', nickname: 'P1', config: { playerCount: 2, seed: 7 } });
    const c0 = s0.lastOf('credentials');
    const code = s0.lastOf('room_state').room.code;

    await h.send(s1, { type: 'join_room', code, nickname: 'P2' });
    const c1 = s1.lastOf('credentials');
    await h.send(s1, { type: 'leave', token: c1.token });
    expect(s1.closed).toBe(true);
    expect(s0.lastOf('room_state').room.seats[1]).toBeNull();

    // Rejoin fresh socket and start game
    const s1b = h.connect();
    await h.send(s1b, { type: 'join_room', code, nickname: 'P2b' });
    const c1b = s1b.lastOf('credentials');
    await h.send(s0, { type: 'start_game', token: c0.token });

    const snap0 = s0.lastOf('snapshot');
    const curSeat = snap0.state.turnOrder[snap0.state.currentPlayerIdx]!;
    const curSock = curSeat === 0 ? s0 : s1b;
    const curTok = curSeat === 0 ? c0.token : c1b.token;
    const waitSock = curSeat === 0 ? s1b : s0;
    const act = curSock.lastOf('snapshot').legalActions[0]!;

    await h.send(curSock, { type: 'submit_action', token: curTok, action: act });
    expect(waitSock.lastOf('snapshot').turnHold).toBe(curSeat);

    // Leaving while holding turn auto-releases turnHold
    await h.send(curSock, { type: 'leave', token: curTok });
    expect(waitSock.lastOf('snapshot').turnHold).toBeNull();
    expect(waitSock.lastOf('room_state').room.seats[curSeat]?.connected).toBe(false);
  });

  it('recovers across simulated DO hibernation (fresh BrassHubCore + same SQLite) and kicks duplicate tab cleanly', async () => {
    const sharedDb = new DatabaseSync(':memory:');
    const h1 = createHarness(sharedDb);
    const s0 = h1.connect();
    const s1 = h1.connect();
    await h1.send(s0, { type: 'create_room', nickname: 'Alice', config: { playerCount: 2, seed: 99 } });
    const c0 = s0.lastOf('credentials');
    const code = s0.lastOf('room_state').room.code;
    await h1.send(s1, { type: 'join_room', code, nickname: 'Bob' });
    const c1 = s1.lastOf('credentials');
    await h1.send(s0, { type: 'start_game', token: c0.token });

    const snap = s0.lastOf('snapshot');
    const curSeat = snap.state.turnOrder[snap.state.currentPlayerIdx]!;
    const curTok = curSeat === 0 ? c0.token : c1.token;
    const curSock = curSeat === 0 ? s0 : s1;
    const act = curSock.lastOf('snapshot').legalActions[0]!;
    await h1.send(curSock, { type: 'submit_action', token: curTok, action: act });
    await h1.send(curSock, { type: 'end_turn', token: curTok });

    // Simulate DO hibernation eviction: brand-new BrassHubCore with zero JS memory, only sharedDb
    const h2 = createHarness(sharedDb);
    const resumed0 = h2.connect();
    const resumed1 = h2.connect();
    await h2.send(resumed0, { type: 'resume', token: c0.token });
    await h2.send(resumed1, { type: 'resume', token: c1.token });

    expect(resumed0.lastOf('credentials').token).toBe(c0.token);
    expect(resumed0.lastOf('snapshot').seq).toBe(1);
    expect(resumed1.lastOf('snapshot').seq).toBe(1);
    expect(resumed1.lastOf('room_state').room.seats[0]?.connected).toBe(true);

    // Multi-tab kick: third tab resumes with c0.token -> kicks resumed0 without marking seat offline
    const tab2 = h2.connect();
    resumed1.drain();
    await h2.send(tab2, { type: 'resume', token: c0.token });
    expect(resumed0.closed).toBe(true);
    expect(tab2.closed).toBe(false);

    // Simulate delayed WebSocket close callback on the kicked socket
    await h2.core.handleClose(resumed0);
    expect(tab2.lastOf('room_state').room.seats[0]?.connected).toBe(true);
    expect(resumed1.lastOf('room_state').room.seats[0]?.connected).toBe(true);
  });

  it('drives mixed Human + AI game one step per alarm tick and keeps fast-ai within CPU budget', async () => {
    const h = createHarness(undefined, 1200);
    const human = h.connect();
    await h.send(human, {
      type: 'create_room',
      nickname: '我',
      config: { playerCount: 2, seed: 101, aiSeats: { count: 1, difficulty: 'hard' } },
    });
    const cred = human.lastOf('credentials');
    await h.send(human, { type: 'start_game', token: cred.token });

    const snap0 = human.lastOf('snapshot');
    const firstTurn = snap0.state.turnOrder[snap0.state.currentPlayerIdx]!;
    if (firstTurn === 0) {
      await h.send(human, { type: 'submit_action', token: cred.token, action: snap0.legalActions[0]! });
      await h.send(human, { type: 'end_turn', token: cred.token });
    }

    expect(h.scheduledAlarms.length).toBeGreaterThanOrEqual(1);
    human.drain();

    // Run exactly 1 alarm tick -> executes exactly 1 AI action
    await h.core.handleAlarm();
    const appliedMsgs = human.sent.filter((m) => m.type === 'action_applied');
    const thinkMsgs = human.sent.filter((m) => m.type === 'ai_thinking');
    expect(appliedMsgs).toHaveLength(1);
    const applied = appliedMsgs[0] as Extract<ServerMessage, { type: 'action_applied' }>;
    expect(applied.player).toBe(1);
    expect(applied.degraded).toBe(true);
    expect(typeof applied.reason).toBe('string');
    expect(thinkMsgs.map((m) => (m as Extract<ServerMessage, { type: 'ai_thinking' }>).thinking)).toEqual([true, false]);

    // CPU benchmark for chooseFastAIAction on full 4-player opening hands (~492 actions)
    let state = newGame(4, 42);
    // Warm up JIT once
    const warmSeat = state.turnOrder[state.currentPlayerIdx]!;
    chooseFastAIAction(state, warmSeat, enumerateActions(state, warmSeat));

    const timingsMs: number[] = [];
    for (let step = 0; step < 4; step++) {
      const seat = state.turnOrder[state.currentPlayerIdx]!;
      const legal = enumerateActions(state, seat);
      const t0 = performance.now();
      const picked = chooseFastAIAction(state, seat, legal);
      const dt = performance.now() - t0;
      timingsMs.push(dt);
      expect(legal.some((a) => stableStringify(a) === stableStringify(picked.action))).toBe(true);
      state = applyAction(state, picked.action);
    }
    const maxWarmMs = Math.max(...timingsMs);
    expect(maxWarmMs).toBeLessThan(20);
  });

  it('supports import_game + open human join_room and reports clean protocol error codes', async () => {
    const h = createHarness();
    const s0 = h.connect();

    // Protocol mismatch & malformed message
    await h.core.handleMessage(s0, '{bad');
    expect(s0.lastOf('error').code).toBe('bad-message');

    await h.core.handleMessage(s0, JSON.stringify({ type: 'ping', protocolVersion: 999 }));
    expect(s0.lastOf('error').code).toBe('protocol-mismatch');

    await h.send(s0, { type: 'join_room', code: 'ZZZZZZ', nickname: '谁' });
    expect(s0.lastOf('error').code).toBe('room-not-found');

    await h.send(s0, { type: 'create_room', nickname: '房主', config: { playerCount: 2, seed: 12 } });
    const cred0 = s0.lastOf('credentials');
    const code = s0.lastOf('room_state').room.code;

    // Already in room
    await h.send(s0, { type: 'create_room', nickname: '重复', config: { playerCount: 2 } });
    expect(s0.lastOf('error').code).toBe('already-in-room');

    // Join second + third player (room full)
    const s1 = h.connect();
    await h.send(s1, { type: 'join_room', code, nickname: '玩家二' });
    const cred1 = s1.lastOf('credentials');
    const s2 = h.connect();
    await h.send(s2, { type: 'join_room', code, nickname: '挤入者' });
    expect(s2.lastOf('error').code).toBe('room-full');

    await h.send(s0, { type: 'start_game', token: cred0.token });
    const snap = s0.lastOf('snapshot');
    const curSeat = snap.state.turnOrder[snap.state.currentPlayerIdx]!;
    const wrongTok = curSeat === 0 ? cred1.token : cred0.token;
    const wrongSock = curSeat === 0 ? s1 : s0;
    const rightAction = (curSeat === 0 ? s0 : s1).lastOf('snapshot').legalActions[0]!;

    await h.send(wrongSock, { type: 'submit_action', token: wrongTok, action: rightAction });
    expect(wrongSock.lastOf('error').code).toBe('not-your-turn');

    await h.send(wrongSock, { type: 'submit_action', token: 'cf_bad_token', action: rightAction });
    expect(wrongSock.lastOf('error').code).toBe('invalid-token');

    // Import game record opens seat 1 for joining mid-game
    const record: GameRecord = {
      version: 1,
      playerCount: 2,
      seed: 12,
      seats: [
        { seat: 0, nickname: '甲', isAI: false },
        { seat: 1, nickname: '乙', isAI: false },
      ],
      actions: [],
    };
    const importer = h.connect();
    await h.send(importer, { type: 'import_game', record, seat: 0, nickname: '导入者' });
    const importedCode = importer.lastOf('room_state').room.code;

    const joiner = h.connect();
    await h.send(joiner, { type: 'join_room', code: importedCode, nickname: '补位友' });
    expect(joiner.lastOf('credentials').seat).toBe(1);
    expect(joiner.lastOf('snapshot').seq).toBe(0);
  });
});
