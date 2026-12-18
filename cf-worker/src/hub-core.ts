import {
  IllegalActionError,
  applyAction,
  enumerateActions,
  incomeLevelAt,
  newGame,
  refillHand,
  settleRoundEnd,
  type Action,
  type Card,
  type GameState,
  type PlayerIndex,
} from '@brass/engine';
import {
  PROTOCOL_VERSION,
  filterStateFor,
  type AIDifficulty,
  type AgentPluginMeta,
  type ClientMessage,
  type DraftPreview,
  type GameRecord,
  type RoomConfig,
  type RoomState,
  type ServerMessage,
} from '@brass/protocol';
import type { SqlStorage } from './cf-types.js';
import { chooseFastAIAction } from './fast-ai.js';

const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const CODE_LENGTH = 6;
const MAX_CODE_RETRIES = 100;
const NICKNAME_MAX = 16;
const ROOM_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_AI_PACE_MS = 1200;

const DIFFICULTY_LABEL: Record<AIDifficulty, string> = {
  easy: '简单',
  normal: '普通',
  hard: '困难',
};

const AI_DIFFICULTIES: ReadonlySet<string> = new Set(['easy', 'normal', 'hard']);

const CF_AGENT_PLUGINS: AgentPluginMeta[] = [
  {
    name: 'cf-fast-heuristic',
    version: '1.0.0',
    description: 'Cloudflare 免费边缘极速启发式 AI（零成本）',
  },
];
const CF_DEFAULT_SPEC = 'builtin:cf-fast-heuristic';

export class HubError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'HubError';
    this.code = code;
  }
}

export interface SocketAttachment {
  roomCode: string | null;
  seat: PlayerIndex | null;
}

export interface HubSocket {
  send(data: string): void;
  close(code?: number, reason?: string): void;
  getAttachment(): SocketAttachment;
  setAttachment(att: SocketAttachment): void;
}

export interface HubHost {
  sql: SqlStorage;
  getSockets(): HubSocket[];
  scheduleAlarm(atMs: number): void | Promise<void>;
  now(): number;
  randomBytes(len: number): Uint8Array;
}

export interface BrassHubCoreOptions {
  aiPaceMs?: number;
}

interface EraActionEntry {
  action: Action;
  moneyDelta: number;
  note?: 'round-income';
}

interface StoredSeat {
  seat: PlayerIndex;
  nickname: string;
  token: string;
  isAI: boolean;
  connected: boolean;
}

interface TurnBackup {
  state: GameState;
  seq: number;
  played: Card[][];
  actions: EraActionEntry[][];
  actionLogLen: number;
}

interface PersistedGame {
  state: GameState;
  seq: number;
  playedThisEra: Card[][];
  eraActions: EraActionEntry[][];
  actionLog: { seq: number; player: PlayerIndex; action: Action }[];
  turnHold: PlayerIndex | null;
  holdEndedRound: boolean;
  pendingRefillSeat: PlayerIndex | null;
  turnBackup: TurnBackup | null;
}

interface PersistedRoom {
  code: string;
  config: RoomConfig;
  customSeed: boolean;
  seats: (StoredSeat | null)[];
  started: boolean;
  seed: number | null;
  game: PersistedGame | null;
}

function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i]!.toString(16).padStart(2, '0');
  }
  return out;
}

function sanitizeConfigForBroadcast(config: RoomConfig): RoomConfig {
  if (config.aiSeats !== undefined) {
    return {
      playerCount: config.playerCount,
      aiSeats: {
        count: config.aiSeats.count,
        difficulty: config.aiSeats.difficulty,
        ...(config.aiSeats.specs !== undefined ? { specs: [...config.aiSeats.specs] } : {}),
      },
    };
  }
  return { playerCount: config.playerCount };
}

function toRoomState(room: PersistedRoom): RoomState {
  return {
    code: room.code,
    config: sanitizeConfigForBroadcast(room.config),
    customSeed: room.customSeed,
    seats: room.seats.map((s) =>
      s === null ? null : { seat: s.seat, nickname: s.nickname, isAI: s.isAI, connected: s.connected },
    ),
    started: room.started,
  };
}

function validateNickname(nickname: unknown): string {
  if (typeof nickname !== 'string') {
    throw new HubError('bad-message', '需要 nickname(string)');
  }
  const name = nickname.trim();
  if (name.length < 1 || name.length > NICKNAME_MAX) {
    throw new HubError('invalid-nickname', `昵称长度须为 1-${NICKNAME_MAX} 字符`);
  }
  return name;
}

function normalizeConfig(raw: unknown): RoomConfig {
  if (typeof raw !== 'object' || raw === null) {
    throw new HubError('bad-message', 'create_room 需要 config(object)');
  }
  const cfg = raw as Record<string, unknown>;
  const playerCount = cfg.playerCount;
  if (playerCount !== 2 && playerCount !== 3 && playerCount !== 4) {
    throw new HubError('invalid-config', `playerCount 须为 2/3/4，收到 ${String(playerCount)}`);
  }

  let normalizedSeed: number | undefined;
  if (cfg.seed !== undefined) {
    if (typeof cfg.seed !== 'number' || !Number.isFinite(cfg.seed)) {
      throw new HubError('invalid-config', 'seed 须为有效数字');
    }
    normalizedSeed = cfg.seed >>> 0;
  }

  let normalizedAI: RoomConfig['aiSeats'];
  if (cfg.aiSeats !== undefined) {
    if (typeof cfg.aiSeats !== 'object' || cfg.aiSeats === null) {
      throw new HubError('invalid-config', 'aiSeats 须为对象');
    }
    const ai = cfg.aiSeats as Record<string, unknown>;
    if (typeof ai.count !== 'number' || !Number.isInteger(ai.count) || ai.count < 1 || ai.count > playerCount - 1) {
      throw new HubError('invalid-config', `aiSeats.count 须为 1..${playerCount - 1} 的整数`);
    }
    if (typeof ai.difficulty !== 'string' || !AI_DIFFICULTIES.has(ai.difficulty)) {
      throw new HubError('invalid-config', `aiSeats.difficulty 须为 easy/normal/hard`);
    }
    let specsCopy: string[] | undefined;
    if (ai.specs !== undefined) {
      if (!Array.isArray(ai.specs) || ai.specs.length !== ai.count) {
        throw new HubError('invalid-config', `aiSeats.specs 长度须等于 count（${ai.count}）`);
      }
      specsCopy = [];
      for (const sp of ai.specs) {
        if (typeof sp !== 'string' || sp.trim() === '') {
          throw new HubError('invalid-config', 'aiSeats.specs 项须为非空字符串');
        }
        specsCopy.push(sp.trim());
      }
    }
    normalizedAI = {
      count: ai.count,
      difficulty: ai.difficulty as AIDifficulty,
      ...(specsCopy !== undefined ? { specs: specsCopy } : {}),
    };
  }

  return {
    playerCount,
    ...(normalizedSeed !== undefined ? { seed: normalizedSeed } : {}),
    ...(normalizedAI !== undefined ? { aiSeats: normalizedAI } : {}),
  };
}

export class BrassHubCore {
  private readonly aiPaceMs: number;

  constructor(
    private readonly host: HubHost,
    options: BrassHubCoreOptions = {},
  ) {
    this.aiPaceMs = options.aiPaceMs ?? DEFAULT_AI_PACE_MS;
    this.ensureSchema();
  }

  private ensureSchema(): void {
    this.host.sql.exec(
      `CREATE TABLE IF NOT EXISTS rooms (
        code TEXT PRIMARY KEY,
        data TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      )`,
    );
    this.host.sql.exec(
      `CREATE TABLE IF NOT EXISTS tokens (
        token TEXT PRIMARY KEY,
        room_code TEXT NOT NULL,
        seat INTEGER NOT NULL
      )`,
    );
  }

  private purgeExpiredRooms(): void {
    const cutoff = this.host.now() - ROOM_TTL_MS;
    this.host.sql.exec('DELETE FROM rooms WHERE updated_at < ?', cutoff);
    this.host.sql.exec('DELETE FROM tokens WHERE room_code NOT IN (SELECT code FROM rooms)');
  }

  private loadRoom(code: string): PersistedRoom | null {
    const rows = this.host.sql.exec<{ data: string }>('SELECT data FROM rooms WHERE code = ?', code).toArray();
    const row = rows[0];
    if (row === undefined) return null;
    return JSON.parse(row.data) as PersistedRoom;
  }

  private saveRoom(room: PersistedRoom): void {
    const now = this.host.now();
    this.host.sql.exec(
      `INSERT INTO rooms (code, data, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(code) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at`,
      room.code,
      JSON.stringify(room),
      now,
    );
  }

  private findToken(token: string): { roomCode: string; seat: PlayerIndex } | null {
    const rows = this.host.sql
      .exec<{ room_code: string; seat: number }>('SELECT room_code, seat FROM tokens WHERE token = ?', token)
      .toArray();
    const row = rows[0];
    if (row === undefined) return null;
    return { roomCode: row.room_code, seat: row.seat as PlayerIndex };
  }

  private insertToken(token: string, roomCode: string, seat: PlayerIndex): void {
    this.host.sql.exec(
      `INSERT INTO tokens (token, room_code, seat) VALUES (?, ?, ?)
       ON CONFLICT(token) DO UPDATE SET room_code = excluded.room_code, seat = excluded.seat`,
      token,
      roomCode,
      seat,
    );
  }

  private deleteToken(token: string): void {
    this.host.sql.exec('DELETE FROM tokens WHERE token = ?', token);
  }

  private generateCode(): string {
    for (let attempt = 0; attempt < MAX_CODE_RETRIES; attempt++) {
      const bytes = this.host.randomBytes(CODE_LENGTH);
      let code = '';
      for (let i = 0; i < CODE_LENGTH; i++) {
        code += CODE_ALPHABET[bytes[i]! % CODE_ALPHABET.length];
      }
      const exists = this.host.sql.exec('SELECT 1 AS ok FROM rooms WHERE code = ?', code).toArray();
      if (exists.length === 0) return code;
    }
    throw new HubError('code-exhausted', '房间号分配失败（重试耗尽）');
  }

  /** Must NEVER use `loc_` prefix — frontend distinguishes offline saves via `loc_`. */
  private generateToken(): string {
    return `cf_${bytesToHex(this.host.randomBytes(18))}`;
  }

  private generateAIToken(): string {
    return `ai_${bytesToHex(this.host.randomBytes(18))}`;
  }

  private randomSeed(): number {
    const b = this.host.randomBytes(4);
    return ((b[0]! | (b[1]! << 8) | (b[2]! << 16) | (b[3]! << 24)) >>> 0);
  }

  private send(ws: HubSocket, msg: ServerMessage): void {
    try {
      ws.send(JSON.stringify(msg));
    } catch {
      // Ignore send failure on closing/closed socket
    }
  }

  private sendError(ws: HubSocket, code: string, message: string): void {
    this.send(ws, { type: 'error', protocolVersion: PROTOCOL_VERSION, code, message });
  }

  private broadcast(roomCode: string, msg: ServerMessage): void {
    const serialized = JSON.stringify(msg);
    for (const sock of this.host.getSockets()) {
      if (sock.getAttachment().roomCode !== roomCode) continue;
      try {
        sock.send(serialized);
      } catch {
        // Ignore closed socket
      }
    }
  }

  private broadcastRoomState(room: PersistedRoom): void {
    const state = toRoomState(room);
    for (const sock of this.host.getSockets()) {
      const att = sock.getAttachment();
      if (att.roomCode !== room.code) continue;
      this.send(sock, {
        type: 'room_state',
        protocolVersion: PROTOCOL_VERSION,
        room: state,
        yourSeat: att.seat,
      });
    }
  }

  private sendSnapshotToSocket(sock: HubSocket, room: PersistedRoom, seat: PlayerIndex): void {
    const game = room.game;
    if (game === null) return;
    const finished = game.state.phase === 'game-over';
    const currentSeat = game.state.turnOrder[game.state.currentPlayerIdx]!;
    this.send(sock, {
      type: 'snapshot',
      protocolVersion: PROTOCOL_VERSION,
      seq: game.seq,
      state: filterStateFor(game.state, seat),
      legalActions: !finished && seat === currentSeat ? enumerateActions(game.state, seat) : [],
      turnHold: game.turnHold,
      roundBreak: false,
      playedCards: game.playedThisEra.map((l) => [...l]),
      eraActions: game.eraActions.map((l) => [...l]),
    });
  }

  private broadcastSnapshots(room: PersistedRoom): void {
    if (room.game === null) return;
    for (const sock of this.host.getSockets()) {
      const att = sock.getAttachment();
      if (att.roomCode !== room.code || att.seat === null) continue;
      this.sendSnapshotToSocket(sock, room, att.seat);
    }
  }

  private broadcastGameOver(room: PersistedRoom): void {
    if (room.game === null) return;
    const st = room.game.state;
    this.broadcast(room.code, {
      type: 'game_over',
      protocolVersion: PROTOCOL_VERSION,
      winner: st.winner ?? [],
      finalScores: st.players.map((p) => p.vp),
    });
  }

  private assertDetached(ws: HubSocket): void {
    const att = ws.getAttachment();
    if (att.roomCode !== null) {
      throw new HubError('already-in-room', `连接已在房间 ${att.roomCode}，先断开再换房`);
    }
  }

  private kickSeatSockets(roomCode: string, seat: PlayerIndex, except: HubSocket): void {
    for (const other of this.host.getSockets()) {
      if (other === except) continue;
      const att = other.getAttachment();
      if (att.roomCode !== roomCode || att.seat !== seat) continue;
      other.setAttachment({ roomCode: null, seat: null });
      try {
        other.close(1000, 'replaced');
      } catch {
        // Ignore already-closed socket
      }
    }
  }

  private needsAITurn(room: PersistedRoom): boolean {
    if (!room.started || room.game === null) return false;
    if (room.game.state.phase === 'game-over') return false;
    if (room.game.turnHold !== null) return false;
    const currentSeat = room.game.state.turnOrder[room.game.state.currentPlayerIdx]!;
    return room.seats[currentSeat]?.isAI === true;
  }

  private async maybeScheduleAI(room: PersistedRoom): Promise<void> {
    if (this.needsAITurn(room)) {
      await this.host.scheduleAlarm(this.host.now() + this.aiPaceMs);
    }
  }

  private recordPlayed(game: PersistedGame, action: Action): void {
    const seat = game.state.turnOrder[game.state.currentPlayerIdx]!;
    const hand = game.state.players[seat]?.hand ?? [];
    const ids = action.type === 'scout' ? action.cardIds : [action.cardId];
    for (const id of ids) {
      const card = hand.find((c) => c.id === id);
      if (card !== undefined) game.playedThisEra[seat]?.push(card);
    }
  }

  private applyCore(
    room: PersistedRoom,
    seat: PlayerIndex,
    action: Action,
    opts?: { deferRoundEnd?: boolean },
  ): { seq: number; roundEndPending: boolean } {
    const game = room.game;
    if (game === null) {
      throw new HubError('not-started', '对局尚未开始');
    }
    if (game.state.phase === 'game-over') {
      throw new HubError('game-finished', '对局已结束');
    }
    const currentSeat = game.state.turnOrder[game.state.currentPlayerIdx]!;
    if (seat !== currentSeat) {
      throw new HubError('not-your-turn', `当前应由座位 ${currentSeat} 行动`);
    }

    let next: GameState;
    try {
      next = applyAction(game.state, action, opts);
    } catch (err) {
      if (err instanceof IllegalActionError) {
        throw new HubError(err.code, err.message);
      }
      throw err;
    }

    if (game.state.actionsThisTurn === 0 && opts?.deferRoundEnd === true) {
      game.turnBackup = {
        state: game.state,
        seq: game.seq,
        played: game.playedThisEra.map((l) => [...l]),
        actions: game.eraActions.map((l) => [...l]),
        actionLogLen: game.actionLog.length,
      };
    }

    this.recordPlayed(game, action);
    const actingSeat = currentSeat;
    const moneyBefore = game.state.players[actingSeat]!.money;
    const roundBefore = game.state.round;
    const eraBefore = game.state.era;

    game.state = next;
    const nextCurrentSeat = game.state.turnOrder[game.state.currentPlayerIdx]!;
    if (opts?.deferRoundEnd === true && (nextCurrentSeat !== actingSeat || game.state.roundEndPending)) {
      game.pendingRefillSeat = actingSeat;
    }

    let moneyDelta = game.state.players[actingSeat]!.money - moneyBefore;
    if (game.state.round > roundBefore || game.state.era !== eraBefore) {
      moneyDelta -= incomeLevelAt(game.state.players[actingSeat]!.incomeSpace);
    }
    game.eraActions[actingSeat]?.push({ action, moneyDelta });
    if (game.state.round > roundBefore || game.state.era !== eraBefore) {
      for (let p = 0; p < room.config.playerCount; p++) {
        game.eraActions[p]!.push({
          action: { type: 'pass', cardId: '__round-income__' },
          moneyDelta: incomeLevelAt(game.state.players[p]!.incomeSpace),
          note: 'round-income',
        });
      }
    }
    if (game.state.era !== eraBefore) {
      game.playedThisEra = game.playedThisEra.map(() => []);
      game.eraActions = game.eraActions.map(() => []);
    }

    const appliedSeq = game.seq;
    game.actionLog.push({ seq: appliedSeq, player: seat, action });
    game.seq += 1;
    return { seq: appliedSeq, roundEndPending: game.state.roundEndPending };
  }

  private settleDeferredTurnEnd(room: PersistedRoom): void {
    const game = room.game;
    if (game === null) return;
    const eraBefore = game.state.era;
    if (game.pendingRefillSeat !== null) {
      game.state = refillHand(game.state, game.pendingRefillSeat);
      game.pendingRefillSeat = null;
    }
    if (game.state.roundEndPending) {
      game.state = settleRoundEnd(game.state);
      if (game.state.phase !== 'game-over') {
        for (let p = 0; p < room.config.playerCount; p++) {
          game.eraActions[p]!.push({
            action: { type: 'pass', cardId: '__round-income__' },
            moneyDelta: incomeLevelAt(game.state.players[p]!.incomeSpace),
            note: 'round-income',
          });
        }
      }
      if (game.state.era !== eraBefore) {
        game.playedThisEra = game.playedThisEra.map(() => []);
        game.eraActions = game.eraActions.map(() => []);
      }
    }
    game.turnHold = null;
    game.holdEndedRound = false;
    game.turnBackup = null;
  }

  async handleMessage(ws: HubSocket, raw: string): Promise<void> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      this.sendError(ws, 'bad-message', '消息不是合法 JSON');
      return;
    }
    if (typeof parsed !== 'object' || parsed === null || typeof (parsed as { type?: unknown }).type !== 'string') {
      this.sendError(ws, 'bad-message', '消息缺 type 字段');
      return;
    }
    if ((parsed as { protocolVersion?: unknown }).protocolVersion !== PROTOCOL_VERSION) {
      this.sendError(
        ws,
        'protocol-mismatch',
        `协议版本不匹配：期望 ${PROTOCOL_VERSION}，收到 ${String((parsed as { protocolVersion?: unknown }).protocolVersion)}`,
      );
      return;
    }

    try {
      await this.route(ws, parsed as ClientMessage);
    } catch (err) {
      if (err instanceof HubError || err instanceof IllegalActionError) {
        this.sendError(ws, err.code, err.message);
      } else {
        this.sendError(ws, 'internal-error', '服务器内部错误');
      }
    }
  }

  private async route(ws: HubSocket, msg: ClientMessage): Promise<void> {
    switch (msg.type) {
      case 'ping':
        this.send(ws, { type: 'pong', protocolVersion: PROTOCOL_VERSION });
        break;
      case 'list_agent_plugins':
        this.send(ws, {
          type: 'agent_plugins',
          protocolVersion: PROTOCOL_VERSION,
          plugins: CF_AGENT_PLUGINS,
          defaultSpec: CF_DEFAULT_SPEC,
        });
        break;
      case 'create_room':
        this.handleCreateRoom(ws, msg.nickname, msg.config);
        break;
      case 'join_room':
        this.handleJoinRoom(ws, msg.code, msg.nickname);
        break;
      case 'start_game':
        await this.handleStartGame(msg.token);
        break;
      case 'submit_action':
        await this.handleSubmitAction(msg.token, msg.action);
        break;
      case 'end_turn':
        await this.handleEndTurn(msg.token);
        break;
      case 'reset_turn':
        this.handleResetTurn(msg.token);
        break;
      case 'draft_update':
        this.handleDraftUpdate(ws, msg.token, msg.draft);
        break;
      case 'resume':
        await this.handleResume(ws, msg.token);
        break;
      case 'leave':
        await this.handleLeave(ws, msg.token);
        break;
      case 'export_game':
        this.handleExportGame(ws, msg.token);
        break;
      case 'import_game':
        await this.handleImportGame(ws, msg.record, msg.seat, msg.nickname);
        break;
      case 'get_ai_reasoning':
        this.handleGetAIReasoning(ws, msg.token, msg.seat);
        break;
      default:
        this.sendError(ws, 'unknown-message', `未知消息类型: ${String((msg as { type: unknown }).type)}`);
    }
  }

  private handleCreateRoom(ws: HubSocket, nickname: unknown, rawConfig: unknown): void {
    this.assertDetached(ws);
    const name = validateNickname(nickname);
    const config = normalizeConfig(rawConfig);
    this.purgeExpiredRooms();

    const code = this.generateCode();
    const token = this.generateToken();
    const seats: (StoredSeat | null)[] = Array.from({ length: config.playerCount }, () => null);
    seats[0] = { seat: 0, nickname: name, token, isAI: false, connected: true };
    const room: PersistedRoom = {
      code,
      config,
      customSeed: config.seed !== undefined,
      seats,
      started: false,
      seed: null,
      game: null,
    };

    this.saveRoom(room);
    this.insertToken(token, code, 0);
    ws.setAttachment({ roomCode: code, seat: 0 });
    this.send(ws, { type: 'credentials', protocolVersion: PROTOCOL_VERSION, seat: 0, token });
    this.broadcastRoomState(room);
  }

  private handleJoinRoom(ws: HubSocket, rawCode: unknown, rawNickname: unknown): void {
    this.assertDetached(ws);
    if (typeof rawCode !== 'string') {
      throw new HubError('bad-message', 'join_room 需要 code(string)');
    }
    const name = validateNickname(rawNickname);
    const code = rawCode.trim().toUpperCase();
    const room = this.loadRoom(code);
    if (room === null) {
      throw new HubError('room-not-found', `房间不存在: ${rawCode}`);
    }

    if (!room.started) {
      const seatIdx = room.seats.indexOf(null);
      if (seatIdx === -1) {
        throw new HubError('room-full', `房间 ${room.code} 已满员`);
      }
      const seat = seatIdx as PlayerIndex;
      const token = this.generateToken();
      room.seats[seat] = { seat, nickname: name, token, isAI: false, connected: true };
      this.saveRoom(room);
      this.insertToken(token, room.code, seat);
      ws.setAttachment({ roomCode: room.code, seat });
      this.send(ws, { type: 'credentials', protocolVersion: PROTOCOL_VERSION, seat, token });
      this.broadcastRoomState(room);
      return;
    }

    const openSeat = room.seats.find((s): s is StoredSeat => s !== null && !s.isAI && !s.connected);
    if (openSeat === undefined) {
      throw new HubError('room-full', `房间 ${room.code} 已开始且没有开放座位`);
    }
    openSeat.nickname = name;
    openSeat.connected = true;
    this.saveRoom(room);
    ws.setAttachment({ roomCode: room.code, seat: openSeat.seat });
    this.send(ws, {
      type: 'credentials',
      protocolVersion: PROTOCOL_VERSION,
      seat: openSeat.seat,
      token: openSeat.token,
    });
    this.sendSnapshotToSocket(ws, room, openSeat.seat);
    this.broadcastRoomState(room);
    if (room.game?.state.phase === 'game-over') {
      this.broadcastGameOver(room);
    }
  }

  private async handleStartGame(rawToken: unknown): Promise<void> {
    if (typeof rawToken !== 'string') {
      throw new HubError('bad-message', 'start_game 需要 token');
    }
    const found = this.findToken(rawToken);
    if (found === null) {
      throw new HubError('not-in-room', 'token 不属于任何房间座位');
    }
    const room = this.loadRoom(found.roomCode);
    if (room === null) {
      throw new HubError('not-in-room', '房间不存在');
    }
    if (room.started) {
      throw new HubError('already-started', `房间 ${room.code} 已开始`);
    }

    const humanCount = room.seats.filter((s) => s !== null).length;
    const aiConfig = room.config.aiSeats;
    const full = !room.seats.includes(null);
    if (humanCount < 1 || (!full && humanCount + (aiConfig?.count ?? 0) < room.config.playerCount)) {
      throw new HubError(
        'room-not-full',
        `房间 ${room.code} 人数不足：真人 ${humanCount} + AI ${aiConfig?.count ?? 0} < ${room.config.playerCount}`,
      );
    }

    const fill = Math.min(aiConfig?.count ?? 0, room.config.playerCount - humanCount);
    if (fill > 0 && aiConfig !== undefined) {
      let n = 0;
      for (let i = 0; i < room.seats.length && n < fill; i++) {
        if (room.seats[i] !== null) continue;
        n += 1;
        const specShort = aiConfig.specs?.[n - 1]?.replace(/^builtin:/, '');
        room.seats[i] = {
          seat: i as PlayerIndex,
          nickname: `AI-${n}（${specShort ?? DIFFICULTY_LABEL[aiConfig.difficulty]}）`,
          token: this.generateAIToken(),
          isAI: true,
          connected: true,
        };
      }
    }

    const seed = room.config.seed ?? this.randomSeed();
    room.started = true;
    room.seed = seed;
    room.game = {
      state: newGame(room.config.playerCount, seed),
      seq: 0,
      playedThisEra: Array.from({ length: room.config.playerCount }, () => []),
      eraActions: Array.from({ length: room.config.playerCount }, () => []),
      actionLog: [],
      turnHold: null,
      holdEndedRound: false,
      pendingRefillSeat: null,
      turnBackup: null,
    };

    this.saveRoom(room);
    this.broadcastRoomState(room);
    this.broadcastSnapshots(room);
    await this.maybeScheduleAI(room);
  }

  private async handleSubmitAction(rawToken: unknown, rawAction: unknown): Promise<void> {
    if (typeof rawToken !== 'string') {
      throw new HubError('bad-message', 'submit_action 需要 token');
    }
    const found = this.findToken(rawToken);
    if (found === null) {
      throw new HubError('invalid-token', 'token 不属于任何进行中对局');
    }
    const room = this.loadRoom(found.roomCode);
    if (room === null) {
      throw new HubError('invalid-token', 'token 对应房间不存在');
    }
    if (!room.started || room.game === null) {
      throw new HubError('not-started', '对局尚未开始，不能提交行动');
    }
    const seatObj = room.seats[found.seat];
    if (seatObj === null || seatObj === undefined || seatObj.isAI || seatObj.token !== rawToken) {
      throw new HubError('invalid-token', 'token 无效');
    }
    if (room.game.turnHold !== null) {
      throw new HubError('awaiting-turn-confirm', '等待回合确认：先结束或重置被扣住的回合');
    }

    const action = rawAction as Action;
    const { seq, roundEndPending } = this.applyCore(room, found.seat, action, { deferRoundEnd: true });
    const nextCurrentSeat = room.game.state.turnOrder[room.game.state.currentPlayerIdx]!;
    if (room.game.state.phase !== 'game-over' && (roundEndPending || nextCurrentSeat !== found.seat)) {
      room.game.turnHold = found.seat;
      room.game.holdEndedRound = roundEndPending;
    }

    this.saveRoom(room);
    this.broadcast(room.code, {
      type: 'action_applied',
      protocolVersion: PROTOCOL_VERSION,
      seq,
      player: found.seat,
      action,
      events: room.game.state.lastEvents,
    });
    this.broadcastSnapshots(room);
    if (room.game.state.phase === 'game-over') {
      this.broadcastGameOver(room);
      return;
    }
    await this.maybeScheduleAI(room);
  }

  private async handleEndTurn(rawToken: unknown): Promise<void> {
    if (typeof rawToken !== 'string') {
      throw new HubError('bad-message', 'end_turn 需要 token');
    }
    const found = this.findToken(rawToken);
    if (found === null) {
      throw new HubError('invalid-token', 'token 不属于任何进行中对局');
    }
    const room = this.loadRoom(found.roomCode);
    if (room === null || !room.started || room.game === null || room.game.turnHold !== found.seat) {
      throw new HubError('no-turn-hold', '当前没有需要你确认的回合');
    }

    this.settleDeferredTurnEnd(room);
    this.saveRoom(room);
    this.broadcastSnapshots(room);
    if (room.game.state.phase === 'game-over') {
      this.broadcastGameOver(room);
      return;
    }
    await this.maybeScheduleAI(room);
  }

  private handleResetTurn(rawToken: unknown): void {
    if (typeof rawToken !== 'string') {
      throw new HubError('bad-message', 'reset_turn 需要 token');
    }
    const found = this.findToken(rawToken);
    if (found === null) {
      throw new HubError('invalid-token', 'token 不属于任何进行中对局');
    }
    const room = this.loadRoom(found.roomCode);
    if (room === null || !room.started || room.game === null) {
      throw new HubError('invalid-token', 'token 不属于任何进行中对局');
    }
    const game = room.game;
    const seat = found.seat;
    if (game.turnHold !== null && game.turnHold !== seat) {
      throw new HubError('awaiting-turn-confirm', '等待回合确认：先结束或重置被扣住的回合');
    }
    const currentSeat = game.state.turnOrder[game.state.currentPlayerIdx]!;
    const midTurn = game.turnHold === seat || (seat === currentSeat && game.state.actionsThisTurn > 0);
    if (!midTurn) {
      throw new HubError('no-turn-hold', '当前没有可重置的回合');
    }
    if (game.turnBackup === null) {
      throw new HubError('no-turn-backup', '回合备份不存在，无法重置');
    }

    game.state = game.turnBackup.state;
    game.seq = game.turnBackup.seq;
    game.playedThisEra = game.turnBackup.played;
    game.eraActions = game.turnBackup.actions;
    game.actionLog.length = game.turnBackup.actionLogLen;
    game.turnBackup = null;
    game.pendingRefillSeat = null;
    game.holdEndedRound = false;
    game.turnHold = null;

    this.saveRoom(room);
    this.broadcastSnapshots(room);
    this.broadcast(room.code, { type: 'turn_reset', protocolVersion: PROTOCOL_VERSION, seat });
  }

  private handleDraftUpdate(ws: HubSocket, rawToken: unknown, rawDraft: DraftPreview | null): void {
    if (typeof rawToken !== 'string') {
      throw new HubError('bad-message', 'draft_update 需要 token');
    }
    const found = this.findToken(rawToken);
    if (found === null) {
      throw new HubError('invalid-token', 'token 不属于任何进行中对局');
    }
    const room = this.loadRoom(found.roomCode);
    if (room === null || !room.started || room.game === null) {
      throw new HubError('invalid-token', '对局未开始');
    }
    const msg: ServerMessage = {
      type: 'player_draft',
      protocolVersion: PROTOCOL_VERSION,
      seat: found.seat,
      draft: rawDraft ?? null,
    };
    const payload = JSON.stringify(msg);
    for (const other of this.host.getSockets()) {
      if (other === ws || other.getAttachment().roomCode !== room.code) continue;
      try {
        other.send(payload);
      } catch {
        // Ignore closed socket
      }
    }
  }

  private async handleResume(ws: HubSocket, rawToken: unknown): Promise<void> {
    this.assertDetached(ws);
    if (typeof rawToken !== 'string') {
      throw new HubError('bad-message', 'resume 需要 token');
    }
    const found = this.findToken(rawToken);
    if (found === null) {
      throw new HubError('invalid-token', 'token 无效或已失效');
    }
    const room = this.loadRoom(found.roomCode);
    if (room === null) {
      this.deleteToken(rawToken);
      throw new HubError('session-lost', '对局不存在或已清理');
    }
    const seatObj = room.seats[found.seat];
    if (seatObj === null || seatObj === undefined || seatObj.isAI || seatObj.token !== rawToken) {
      throw new HubError('invalid-token', 'token 与对局座位不一致');
    }

    this.kickSeatSockets(room.code, found.seat, ws);
    ws.setAttachment({ roomCode: room.code, seat: found.seat });
    seatObj.connected = true;
    this.saveRoom(room);

    this.send(ws, { type: 'credentials', protocolVersion: PROTOCOL_VERSION, seat: found.seat, token: rawToken });
    if (room.started && room.game !== null) {
      this.sendSnapshotToSocket(ws, room, found.seat);
      if (room.game.state.phase === 'game-over') {
        this.send(ws, {
          type: 'game_over',
          protocolVersion: PROTOCOL_VERSION,
          winner: room.game.state.winner ?? [],
          finalScores: room.game.state.players.map((p) => p.vp),
        });
      }
    }
    this.broadcastRoomState(room);
    await this.maybeScheduleAI(room);
  }

  private async handleLeave(ws: HubSocket, rawToken: unknown): Promise<void> {
    if (typeof rawToken !== 'string') {
      throw new HubError('bad-message', 'leave 需要 token');
    }
    const att = ws.getAttachment();
    if (att.roomCode === null || att.seat === null) {
      throw new HubError('not-in-room', '当前不在任何房间');
    }
    const room = this.loadRoom(att.roomCode);
    if (room === null) {
      throw new HubError('room-not-found', '房间不存在');
    }
    const seatObj = room.seats[att.seat];
    if (seatObj === null || seatObj === undefined || seatObj.token !== rawToken) {
      throw new HubError('invalid-token', 'token 无效');
    }

    this.deleteToken(rawToken);
    let turnReleased = false;
    if (!room.started) {
      room.seats[att.seat] = null;
    } else if (room.game !== null) {
      seatObj.connected = false;
      if (room.game.turnHold === att.seat) {
        this.settleDeferredTurnEnd(room);
        turnReleased = true;
      }
    }

    this.saveRoom(room);
    this.broadcastRoomState(room);
    if (turnReleased && room.game !== null) {
      this.broadcastSnapshots(room);
      if (room.game.state.phase === 'game-over') {
        this.broadcastGameOver(room);
      } else {
        await this.maybeScheduleAI(room);
      }
    }

    ws.setAttachment({ roomCode: null, seat: null });
    try {
      ws.close(1000, 'left');
    } catch {
      // Ignore already-closed socket
    }
  }

  private handleExportGame(ws: HubSocket, rawToken: unknown): void {
    if (typeof rawToken !== 'string') {
      throw new HubError('bad-message', 'export_game 需要 token');
    }
    const found = this.findToken(rawToken);
    if (found === null) {
      throw new HubError('invalid-token', 'token 不属于任何进行中对局');
    }
    const room = this.loadRoom(found.roomCode);
    if (room === null || !room.started || room.game === null || room.seed === null) {
      throw new HubError('session-lost', '对局不存在或尚未开始');
    }
    const record: GameRecord = {
      version: 1,
      roomCode: room.code,
      playerCount: room.config.playerCount,
      seed: room.seed,
      seats: room.seats
        .filter((s): s is StoredSeat => s !== null)
        .map((s) => ({ seat: s.seat, nickname: s.nickname, isAI: s.isAI })),
      actions: room.game.actionLog.map((a) => ({ seq: a.seq, player: a.player, action: a.action })),
    };
    this.send(ws, { type: 'export_data', protocolVersion: PROTOCOL_VERSION, record });
  }

  private async handleImportGame(
    ws: HubSocket,
    rec: GameRecord,
    rawSeat: PlayerIndex,
    rawNickname: unknown,
  ): Promise<void> {
    const att = ws.getAttachment();
    if (att.roomCode !== null && att.seat !== null) {
      const oldRoom = this.loadRoom(att.roomCode);
      if (oldRoom !== null) {
        const oldSeat = oldRoom.seats[att.seat];
        if (oldSeat !== null && oldSeat !== undefined) {
          oldSeat.connected = false;
          this.saveRoom(oldRoom);
          this.broadcastRoomState(oldRoom);
        }
      }
      ws.setAttachment({ roomCode: null, seat: null });
    }

    if (
      rec === null ||
      typeof rec !== 'object' ||
      rec.version !== 1 ||
      (rec.playerCount !== 2 && rec.playerCount !== 3 && rec.playerCount !== 4) ||
      !Array.isArray(rec.seats) ||
      !Array.isArray(rec.actions) ||
      typeof rec.seed !== 'number'
    ) {
      throw new HubError('bad-message', 'import_game 记录格式非法');
    }
    if (typeof rawSeat !== 'number' || !Number.isInteger(rawSeat) || rawSeat < 0 || rawSeat >= rec.playerCount) {
      throw new HubError('invalid-seat', `座位 ${String(rawSeat)} 越界`);
    }
    const name = validateNickname(rawNickname);
    const seatIdx = rawSeat as PlayerIndex;

    const code = this.generateCode();
    const seats: StoredSeat[] = Array.from({ length: rec.playerCount }, (_, i) => {
      const orig = rec.seats.find((x) => x.seat === i);
      const isAI = i === seatIdx ? false : (orig?.isAI ?? false);
      return {
        seat: i as PlayerIndex,
        nickname: i === seatIdx ? name : (orig?.nickname ?? `玩家${i + 1}`),
        token: isAI ? this.generateAIToken() : this.generateToken(),
        isAI,
        connected: i === seatIdx || isAI,
      };
    });

    const room: PersistedRoom = {
      code,
      config: { playerCount: rec.playerCount, seed: rec.seed },
      customSeed: true,
      seats,
      started: true,
      seed: rec.seed,
      game: {
        state: newGame(rec.playerCount, rec.seed),
        seq: 0,
        playedThisEra: Array.from({ length: rec.playerCount }, () => []),
        eraActions: Array.from({ length: rec.playerCount }, () => []),
        actionLog: [],
        turnHold: null,
        holdEndedRound: false,
        pendingRefillSeat: null,
        turnBackup: null,
      },
    };

    try {
      for (const entry of rec.actions) {
        this.applyCore(room, entry.player as PlayerIndex, entry.action);
      }
    } catch (err) {
      throw new HubError('import-invalid', `行动日志无法重放: ${(err as Error).message}`);
    }

    this.purgeExpiredRooms();
    this.saveRoom(room);
    for (const s of seats) {
      if (!s.isAI) this.insertToken(s.token, code, s.seat);
    }

    ws.setAttachment({ roomCode: code, seat: seatIdx });
    this.send(ws, {
      type: 'credentials',
      protocolVersion: PROTOCOL_VERSION,
      seat: seatIdx,
      token: seats[seatIdx]!.token,
    });
    this.sendSnapshotToSocket(ws, room, seatIdx);
    this.broadcastRoomState(room);
    if (room.game!.state.phase === 'game-over') {
      this.broadcastGameOver(room);
    } else {
      await this.maybeScheduleAI(room);
    }
  }

  private handleGetAIReasoning(ws: HubSocket, rawToken: unknown, seat: PlayerIndex): void {
    if (typeof rawToken !== 'string' || typeof seat !== 'number') {
      throw new HubError('bad-message', 'get_ai_reasoning 需要 token 与 seat');
    }
    const found = this.findToken(rawToken);
    if (found === null) {
      throw new HubError('invalid-token', 'token 不属于任何对局');
    }
    const room = this.loadRoom(found.roomCode);
    if (room === null || !room.started || room.game === null) {
      throw new HubError('invalid-token', '对局不存在');
    }
    if (room.game.state.phase !== 'game-over') {
      throw new HubError('game-not-finished', '对局结束后才能查看 AI 推理');
    }
    if (room.seats[seat]?.isAI !== true) {
      throw new HubError('invalid-seat', `座位 ${String(seat)} 不是本局 AI`);
    }
    this.send(ws, { type: 'ai_reasoning', protocolVersion: PROTOCOL_VERSION, seat, entries: [] });
  }

  async handleClose(ws: HubSocket): Promise<void> {
    const att = ws.getAttachment();
    if (att.roomCode === null || att.seat === null) return;
    ws.setAttachment({ roomCode: null, seat: null });

    const stillConnectedElsewhere = this.host
      .getSockets()
      .some((other) => other !== ws && other.getAttachment().roomCode === att.roomCode && other.getAttachment().seat === att.seat);
    if (stillConnectedElsewhere) return;

    const room = this.loadRoom(att.roomCode);
    if (room === null) return;
    const seatObj = room.seats[att.seat];
    if (seatObj === null || seatObj === undefined || !seatObj.connected) return;
    seatObj.connected = false;
    this.saveRoom(room);
    this.broadcastRoomState(room);
  }

  async handleAlarm(): Promise<void> {
    const rows = this.host.sql.exec<{ data: string }>('SELECT data FROM rooms ORDER BY updated_at ASC').toArray();
    const readyRooms: PersistedRoom[] = [];
    for (const row of rows) {
      const room = JSON.parse(row.data) as PersistedRoom;
      if (this.needsAITurn(room)) {
        readyRooms.push(room);
      }
    }
    if (readyRooms.length === 0) return;

    // Run at most ONE AI decision per alarm tick to stay strictly inside Free plan's 10ms CPU limit.
    const room = readyRooms[0]!;
    const game = room.game!;
    const seat = game.state.turnOrder[game.state.currentPlayerIdx]!;
    this.broadcast(room.code, {
      type: 'ai_thinking',
      protocolVersion: PROTOCOL_VERSION,
      seat,
      thinking: true,
    });

    let action: Action;
    let reason: string;
    try {
      const legal = enumerateActions(game.state, seat);
      try {
        const picked = chooseFastAIAction(game.state, seat, legal);
        action = picked.action;
        reason = picked.reason;
      } catch {
        action = legal[0]!;
        reason = '末级兜底行动';
      }

      const { seq } = this.applyCore(room, seat, action);
      room.game!.turnBackup = null;
      this.saveRoom(room);

      this.broadcast(room.code, {
        type: 'action_applied',
        protocolVersion: PROTOCOL_VERSION,
        seq,
        player: seat,
        action,
        events: room.game!.state.lastEvents,
        reason,
        degraded: true,
      });
      this.broadcastSnapshots(room);
      if (room.game!.state.phase === 'game-over') {
        this.broadcastGameOver(room);
      }
    } finally {
      this.broadcast(room.code, {
        type: 'ai_thinking',
        protocolVersion: PROTOCOL_VERSION,
        seat,
        thinking: false,
      });
    }

    const morePending = this.needsAITurn(room) || readyRooms.length > 1;
    if (morePending) {
      await this.host.scheduleAlarm(this.host.now() + this.aiPaceMs);
    }
  }
}
