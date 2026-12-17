/**
 * 本地离线游戏传输层（LocalGameSocket implements WebSocketLike）：
 *
 * 在浏览器本地完整运行 Brass: Birmingham 规则引擎（@brass/engine）与内置 AI bot
 * （@brass/llm/browser），并完全对齐 @brass/protocol 消息协议，使现有 GameStore /
 * GameScreen / BoardSvg / ActionBar / ScoreModal 零改造即可在离线环境下对战 AI。
 *
 * 持久化（localStorage）：
 * - 开局与每步行动后自动保存确定性存档（seed + seats + actions + config）到
 *   `brass:offline:save:<token>`；
 * - 刷新页面或重新打开 iPad 主屏幕 App 后，GameStore 自动发 `resume`，本层重放恢复
 *   到精确进度并唤醒 AI 回合，断电/杀后台也不丢进度。
 */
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
  type ClientMessage,
  type GameRecord,
  type RoomConfig,
  type RoomState,
  type SeatInfo,
  type ServerMessage,
} from '@brass/protocol';
import {
  DEFAULT_BROWSER_AI_SPEC,
  listBrowserAgentPlugins,
  resolveBrowserAgentPlugin,
  specForDifficulty,
  type BrowserAIDifficulty,
} from '@brass/llm/browser';
import type { SessionStorageLike, WebSocketLike } from '../game/store';
import { createDefaultAIDecider, type LocalAIDecider } from './aiDecider';

export const OFFLINE_SAVE_PREFIX = 'brass:offline:save:';
export const OFFLINE_AI_PACE_KEY = 'brass-offline-ai-pace';

const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const DIFFICULTY_LABEL: Record<AIDifficulty, string> = {
  easy: '简单',
  normal: '普通',
  hard: '困难',
};

interface EraActionEntry {
  action: Action;
  moneyDelta: number;
  note?: 'round-income';
}

interface PersistedOfflineGame {
  version: 1;
  token: string;
  roomCode: string;
  playerCount: 2 | 3 | 4;
  seed: number;
  humanSeat: PlayerIndex;
  config: RoomConfig;
  seats: SeatInfo[];
  aiSpecs: Record<number, string>;
  aiDifficulty: BrowserAIDifficulty;
  actions: { seq: number; player: PlayerIndex; action: Action }[];
}

interface TurnBackup {
  state: GameState;
  seq: number;
  played: Card[][];
  actions: EraActionEntry[][];
  actionLogLen: number;
}

interface LocalRoom {
  code: string;
  config: RoomConfig;
  customSeed: boolean;
  seats: (SeatInfo | null)[];
  started: boolean;
  seed: number | null;
  humanSeat: PlayerIndex;
  token: string;
}

interface ActiveOfflineSession {
  gameKey: string;
  room: LocalRoom;
  state: GameState;
  seq: number;
  playedThisEra: Card[][];
  eraActions: EraActionEntry[][];
  actionLog: { seq: number; player: PlayerIndex; action: Action }[];
  aiSpecs: Map<PlayerIndex, string>;
  aiDifficulty: BrowserAIDifficulty;
  turnBackup: TurnBackup | null;
  pendingRefillSeat: PlayerIndex | null;
  turnHold: PlayerIndex | null;
  holdEndedRound: boolean;
  roundBreakTimer: ReturnType<typeof setTimeout> | null;
  driving: boolean;
}

export interface LocalGameSocketOptions {
  /** localStorage 注入（测试可用内存版）；缺省用 window.localStorage。 */
  storage?: SessionStorageLike | null;
  /** AI 行动间隔（ms）；缺省读 localStorage 或 1200ms。 */
  aiPaceMs?: number;
  /** 轮末停顿（ms）；缺省 1200ms（测试可传 0）。 */
  roundBreakMs?: number;
  /** AI 决策器注入（生产走 Web Worker，测试可传 InlineAIDecider）。 */
  decider?: LocalAIDecider;
}

function defaultStorage(): SessionStorageLike | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

function randomCode(): string {
  let code = '';
  for (let i = 0; i < 6; i++) {
    code += CODE_ALPHABET[Math.floor(Math.random() * CODE_ALPHABET.length)];
  }
  return code;
}

function randomToken(): string {
  return `loc_${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`;
}

function randomSeed(): number {
  return Math.floor(Math.random() * 0x100000000) >>> 0;
}

export function readOfflineAIPace(storage: SessionStorageLike | null): number {
  const raw = storage?.getItem(OFFLINE_AI_PACE_KEY);
  if (raw !== null && raw !== undefined) {
    const n = Number(raw);
    if (Number.isFinite(n) && n >= 0 && n <= 10_000) return n;
  }
  return 1200;
}

/**
 * 浏览器内虚拟 WebSocket：直接驱动本地规则引擎与内置 AI，完全无需网络或后端进程。
 */
export class LocalGameSocket implements WebSocketLike {
  readyState = 0; // CONNECTING
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;

  private readonly storage: SessionStorageLike | null;
  private readonly explicitAiPaceMs: number | undefined;
  private readonly roundBreakMs: number;
  private readonly decider: LocalAIDecider;
  private readonly ownsDecider: boolean;

  private closed = false;
  private openTimer: ReturnType<typeof setTimeout> | null = null;
  private paceTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingRoom: LocalRoom | null = null;
  private active: ActiveOfflineSession | null = null;

  constructor(options: LocalGameSocketOptions = {}) {
    this.storage = options.storage === undefined ? defaultStorage() : options.storage;
    this.explicitAiPaceMs = options.aiPaceMs;
    this.roundBreakMs = options.roundBreakMs ?? 1200;
    this.ownsDecider = options.decider === undefined;
    this.decider = options.decider ?? createDefaultAIDecider();

    // 异步触发 onopen，对齐真实 WebSocket 生命周期（避免 connect() 同步回调重入）
    this.openTimer = setTimeout(() => {
      this.openTimer = null;
      if (this.closed) return;
      this.readyState = 1; // OPEN
      this.onopen?.();
    }, 0);
  }

  send(data: string): void {
    if (this.closed || this.readyState !== 1) return;
    let msg: ClientMessage;
    try {
      msg = JSON.parse(data) as ClientMessage;
    } catch {
      this.emitError('bad-message', '消息不是合法 JSON');
      return;
    }
    try {
      this.route(msg);
    } catch (err) {
      if (err instanceof IllegalActionError) {
        this.emitError(err.code, err.message);
      } else if (err instanceof LocalError) {
        this.emitError(err.code, err.message);
      } else {
        this.emitError('internal-error', err instanceof Error ? err.message : String(err));
      }
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.readyState = 3; // CLOSED
    if (this.openTimer !== null) {
      clearTimeout(this.openTimer);
      this.openTimer = null;
    }
    if (this.paceTimer !== null) {
      clearTimeout(this.paceTimer);
      this.paceTimer = null;
    }
    if (this.active?.roundBreakTimer !== null && this.active?.roundBreakTimer !== undefined) {
      clearTimeout(this.active.roundBreakTimer);
      this.active.roundBreakTimer = null;
    }
    if (this.ownsDecider) {
      this.decider.dispose();
    }
    this.onclose?.();
  }

  private get aiPaceMs(): number {
    if (this.explicitAiPaceMs !== undefined) return this.explicitAiPaceMs;
    return readOfflineAIPace(this.storage);
  }

  private emit(msg: ServerMessage): void {
    if (this.closed) return;
    this.onmessage?.({ data: JSON.stringify(msg) });
  }

  private emitError(code: string, message: string): void {
    this.emit({ type: 'error', protocolVersion: PROTOCOL_VERSION, code, message });
  }

  private toRoomState(room: LocalRoom): RoomState {
    return {
      code: room.code,
      config:
        room.config.aiSeats !== undefined
          ? {
              playerCount: room.config.playerCount,
              aiSeats: {
                count: room.config.aiSeats.count,
                difficulty: room.config.aiSeats.difficulty,
                ...(room.config.aiSeats.specs !== undefined ? { specs: room.config.aiSeats.specs } : {}),
              },
            }
          : { playerCount: room.config.playerCount },
      customSeed: room.customSeed,
      seats: room.seats.map((s) => (s === null ? null : { ...s })),
      started: room.started,
    };
  }

  private emitSnapshot(s: ActiveOfflineSession): void {
    const seat = s.room.humanSeat;
    const finished = s.state.phase === 'game-over';
    const currentSeat = s.state.turnOrder[s.state.currentPlayerIdx]!;
    this.emit({
      type: 'snapshot',
      protocolVersion: PROTOCOL_VERSION,
      seq: s.seq,
      state: filterStateFor(s.state, seat),
      legalActions: !finished && seat === currentSeat ? enumerateActions(s.state, seat) : [],
      turnHold: s.turnHold,
      roundBreak: s.roundBreakTimer !== null,
      playedCards: s.playedThisEra.map((l) => [...l]),
      eraActions: s.eraActions.map((l) => [...l]),
    });
  }

  private emitGameOver(s: ActiveOfflineSession): void {
    this.emit({
      type: 'game_over',
      protocolVersion: PROTOCOL_VERSION,
      winner: s.state.winner ?? [],
      finalScores: s.state.players.map((p) => p.vp),
    });
  }

  private persist(s: ActiveOfflineSession): void {
    if (this.storage === null) return;
    const aiSpecsObj: Record<number, string> = {};
    for (const [seat, spec] of s.aiSpecs) aiSpecsObj[seat] = spec;
    const payload: PersistedOfflineGame = {
      version: 1,
      token: s.room.token,
      roomCode: s.room.code,
      playerCount: s.room.config.playerCount,
      seed: s.room.seed ?? 0,
      humanSeat: s.room.humanSeat,
      config: s.room.config,
      seats: s.room.seats.filter((x): x is SeatInfo => x !== null),
      aiSpecs: aiSpecsObj,
      aiDifficulty: s.aiDifficulty,
      actions: s.actionLog,
    };
    try {
      this.storage.setItem(OFFLINE_SAVE_PREFIX + s.room.token, JSON.stringify(payload));
    } catch {
      // 存储配额满时静默跳过持久化，不影响当前对局继续运行
    }
  }

  private removePersisted(token: string): void {
    this.storage?.removeItem(OFFLINE_SAVE_PREFIX + token);
  }

  private route(msg: ClientMessage): void {
    switch (msg.type) {
      case 'list_agent_plugins':
        this.emit({
          type: 'agent_plugins',
          protocolVersion: PROTOCOL_VERSION,
          plugins: listBrowserAgentPlugins(),
          defaultSpec: DEFAULT_BROWSER_AI_SPEC,
        });
        break;
      case 'create_room':
        this.handleCreateRoom(msg.nickname, msg.config);
        break;
      case 'join_room':
        throw new LocalError('offline-no-join', '离线模式仅支持人机对战，加入他人房间请切换到「在线联机」');
      case 'start_game':
        this.handleStartGame(msg.token);
        break;
      case 'submit_action':
        this.handleSubmitAction(msg.token, msg.action);
        break;
      case 'end_turn':
        this.handleEndTurn(msg.token);
        break;
      case 'reset_turn':
        this.handleResetTurn(msg.token);
        break;
      case 'resume':
        this.handleResume(msg.token);
        break;
      case 'leave':
        this.handleLeave(msg.token);
        break;
      case 'export_game':
        this.handleExportGame(msg.token);
        break;
      case 'import_game':
        this.handleImportGame(msg.record, msg.seat, msg.nickname);
        break;
      case 'get_ai_reasoning':
        this.emit({
          type: 'ai_reasoning',
          protocolVersion: PROTOCOL_VERSION,
          seat: msg.seat,
          entries: [],
        });
        break;
      case 'draft_update':
        break;
      case 'ping':
        this.emit({ type: 'pong', protocolVersion: PROTOCOL_VERSION });
        break;
    }
  }

  private handleCreateRoom(nickname: string, config: RoomConfig): void {
    const name = nickname.trim();
    if (name.length < 1 || name.length > 16) {
      throw new LocalError('invalid-nickname', '昵称长度须为 1-16 字符');
    }
    if (config.playerCount !== 2 && config.playerCount !== 3 && config.playerCount !== 4) {
      throw new LocalError('invalid-config', `playerCount 须为 2/3/4`);
    }
    // 离线模式自动保证其余席位全部由 AI 填满
    const aiCount = config.playerCount - 1;
    const difficulty: BrowserAIDifficulty = config.aiSeats?.difficulty ?? 'hard';
    const requestedSpecs = config.aiSeats?.specs;
    if (requestedSpecs !== undefined) {
      for (const sp of requestedSpecs) {
        try {
          resolveBrowserAgentPlugin(sp);
        } catch {
          throw new LocalError('invalid-config', `离线模式不支持该 AI 插件：${sp}`);
        }
      }
    }
    const normalizedConfig: RoomConfig = {
      playerCount: config.playerCount,
      ...(config.seed !== undefined ? { seed: config.seed } : {}),
      aiSeats: {
        count: aiCount,
        difficulty,
        ...(requestedSpecs !== undefined && requestedSpecs.length === aiCount
          ? { specs: [...requestedSpecs] }
          : {}),
      },
    };
    const code = randomCode();
    const token = randomToken();
    const seats: (SeatInfo | null)[] = Array.from({ length: config.playerCount }, () => null);
    seats[0] = { seat: 0, nickname: name, isAI: false, connected: true };
    const room: LocalRoom = {
      code,
      config: normalizedConfig,
      customSeed: config.seed !== undefined,
      seats,
      started: false,
      seed: null,
      humanSeat: 0,
      token,
    };
    this.pendingRoom = room;
    this.active = null;
    this.emit({ type: 'credentials', protocolVersion: PROTOCOL_VERSION, seat: 0, token });
    this.emit({
      type: 'room_state',
      protocolVersion: PROTOCOL_VERSION,
      room: this.toRoomState(room),
      yourSeat: 0,
    });
  }

  private handleStartGame(token: string): void {
    const room = this.pendingRoom;
    if (room === null || room.token !== token) {
      throw new LocalError('not-in-room', '当前不在本地房间中');
    }
    if (room.started) {
      throw new LocalError('already-started', '对局已经开始');
    }
    const aiConfig = room.config.aiSeats;
    const difficulty: BrowserAIDifficulty = aiConfig?.difficulty ?? 'hard';
    const aiSpecs = new Map<PlayerIndex, string>();
    let n = 0;
    for (let i = 0; i < room.seats.length; i++) {
      if (room.seats[i] !== null) continue;
      const seatIdx = i as PlayerIndex;
      const spec = aiConfig?.specs?.[n] ?? specForDifficulty(difficulty);
      n += 1;
      const shortName = aiConfig?.specs?.[n - 1]
        ? spec.replace(/^builtin:/, '')
        : DIFFICULTY_LABEL[difficulty];
      room.seats[i] = {
        seat: seatIdx,
        nickname: `AI-${n}（${shortName}）`,
        isAI: true,
        connected: true,
      };
      aiSpecs.set(seatIdx, spec);
    }
    room.started = true;
    room.seed = room.config.seed ?? randomSeed();

    const state = newGame(room.config.playerCount, room.seed);
    const session: ActiveOfflineSession = {
      gameKey: `${room.code}:${room.token}`,
      room,
      state,
      seq: 0,
      playedThisEra: Array.from({ length: room.config.playerCount }, () => []),
      eraActions: Array.from({ length: room.config.playerCount }, () => []),
      actionLog: [],
      aiSpecs,
      aiDifficulty: difficulty,
      turnBackup: null,
      pendingRefillSeat: null,
      turnHold: null,
      holdEndedRound: false,
      roundBreakTimer: null,
      driving: false,
    };
    this.active = session;
    this.persist(session);

    this.emit({
      type: 'room_state',
      protocolVersion: PROTOCOL_VERSION,
      room: this.toRoomState(room),
      yourSeat: room.humanSeat,
    });
    this.emitSnapshot(session);
    void this.driveAI(session);
  }

  private recordPlayed(s: ActiveOfflineSession, action: Action): void {
    const seat = s.state.turnOrder[s.state.currentPlayerIdx]!;
    const hand = s.state.players[seat]?.hand ?? [];
    const ids = action.type === 'scout' ? action.cardIds : [action.cardId];
    for (const id of ids) {
      const card = hand.find((c) => c.id === id);
      if (card !== undefined) s.playedThisEra[seat]?.push(card);
    }
  }

  private applyCore(
    s: ActiveOfflineSession,
    seat: PlayerIndex,
    action: Action,
    opts?: { deferRoundEnd?: boolean },
  ): { seq: number; roundEndPending: boolean } {
    if (s.state.phase === 'game-over') {
      throw new LocalError('game-finished', '对局已结束');
    }
    const currentSeat = s.state.turnOrder[s.state.currentPlayerIdx]!;
    if (seat !== currentSeat) {
      throw new LocalError('not-your-turn', `当前应由座位 ${currentSeat} 行动`);
    }
    const next = applyAction(s.state, action, opts);
    if (s.state.actionsThisTurn === 0) {
      s.turnBackup = {
        state: s.state,
        seq: s.seq,
        played: s.playedThisEra.map((l) => [...l]),
        actions: s.eraActions.map((l) => [...l]),
        actionLogLen: s.actionLog.length,
      };
    }
    this.recordPlayed(s, action);
    const actingSeat = currentSeat;
    const moneyBefore = s.state.players[actingSeat]!.money;
    const roundBefore = s.state.round;
    const eraBefore = s.state.era;

    s.state = next;
    const nextCurrentSeat = s.state.turnOrder[s.state.currentPlayerIdx]!;
    if (opts?.deferRoundEnd === true && (nextCurrentSeat !== actingSeat || s.state.roundEndPending)) {
      s.pendingRefillSeat = actingSeat;
    }

    let moneyDelta = s.state.players[actingSeat]!.money - moneyBefore;
    if (s.state.round > roundBefore || s.state.era !== eraBefore) {
      moneyDelta -= incomeLevelAt(s.state.players[actingSeat]!.incomeSpace);
    }
    s.eraActions[actingSeat]?.push({ action, moneyDelta });
    if (s.state.round > roundBefore || s.state.era !== eraBefore) {
      for (let p = 0; p < s.room.config.playerCount; p++) {
        s.eraActions[p]!.push({
          action: { type: 'pass', cardId: '__round-income__' },
          moneyDelta: incomeLevelAt(s.state.players[p]!.incomeSpace),
          note: 'round-income',
        });
      }
    }
    if (s.state.era !== eraBefore) {
      s.playedThisEra = s.playedThisEra.map(() => []);
      s.eraActions = s.eraActions.map(() => []);
    }

    const appliedSeq = s.seq;
    s.actionLog.push({ seq: appliedSeq, player: seat, action });
    s.seq += 1;
    this.persist(s);
    return { seq: appliedSeq, roundEndPending: s.state.roundEndPending };
  }

  private handleSubmitAction(token: string, action: Action): void {
    const s = this.requireActive(token);
    if (s.turnHold !== null) {
      throw new LocalError('awaiting-turn-confirm', '等待回合确认：先结束或重置被扣住的回合');
    }
    const seat = s.room.humanSeat;
    const { seq, roundEndPending } = this.applyCore(s, seat, action, { deferRoundEnd: true });
    const currentSeat = s.state.turnOrder[s.state.currentPlayerIdx]!;
    if (s.state.phase !== 'game-over' && (roundEndPending || currentSeat !== seat)) {
      s.turnHold = seat;
      s.holdEndedRound = roundEndPending;
    }
    this.emit({
      type: 'action_applied',
      protocolVersion: PROTOCOL_VERSION,
      seq,
      player: seat,
      action,
      events: s.state.lastEvents,
    });
    this.emitSnapshot(s);
    if (s.state.phase === 'game-over') {
      this.emitGameOver(s);
      return;
    }
    void this.driveAI(s);
  }

  private handleEndTurn(token: string): void {
    const s = this.requireActive(token);
    if (s.turnHold !== s.room.humanSeat) {
      throw new LocalError('no-turn-hold', '当前没有需要确认的回合');
    }
    const eraBefore = s.state.era;
    if (s.pendingRefillSeat !== null) {
      s.state = refillHand(s.state, s.pendingRefillSeat);
      s.pendingRefillSeat = null;
    }
    if (s.state.roundEndPending) {
      s.state = settleRoundEnd(s.state);
      if (s.state.phase !== 'game-over') {
        for (let p = 0; p < s.room.config.playerCount; p++) {
          s.eraActions[p]!.push({
            action: { type: 'pass', cardId: '__round-income__' },
            moneyDelta: incomeLevelAt(s.state.players[p]!.incomeSpace),
            note: 'round-income',
          });
        }
      }
      if (s.state.era !== eraBefore) {
        s.playedThisEra = s.playedThisEra.map(() => []);
        s.eraActions = s.eraActions.map(() => []);
      }
    }
    const eraChanged = s.state.era !== eraBefore;
    if (s.state.phase === 'game-over') {
      s.turnHold = null;
      s.holdEndedRound = false;
      this.emitSnapshot(s);
      this.emitGameOver(s);
      return;
    }
    if (s.holdEndedRound && !eraChanged && this.roundBreakMs > 0) {
      s.holdEndedRound = false;
      s.roundBreakTimer = setTimeout(() => {
        s.roundBreakTimer = null;
        s.turnHold = null;
        if (this.closed || this.active !== s) return;
        this.emitSnapshot(s);
        void this.driveAI(s);
      }, this.roundBreakMs);
      this.emitSnapshot(s);
      return;
    }
    s.holdEndedRound = false;
    s.turnHold = null;
    this.emitSnapshot(s);
    void this.driveAI(s);
  }

  private handleResetTurn(token: string): void {
    const s = this.requireActive(token);
    const seat = s.room.humanSeat;
    const currentSeat = s.state.turnOrder[s.state.currentPlayerIdx]!;
    const midTurn = s.turnHold === seat || (seat === currentSeat && s.state.actionsThisTurn > 0);
    if (!midTurn || s.turnBackup === null) {
      throw new LocalError('no-turn-hold', '当前没有可重置的回合');
    }
    if (s.roundBreakTimer !== null) {
      clearTimeout(s.roundBreakTimer);
      s.roundBreakTimer = null;
    }
    s.state = s.turnBackup.state;
    s.seq = s.turnBackup.seq;
    s.playedThisEra = s.turnBackup.played;
    s.eraActions = s.turnBackup.actions;
    s.actionLog.length = s.turnBackup.actionLogLen;
    s.turnBackup = null;
    s.pendingRefillSeat = null;
    s.holdEndedRound = false;
    s.turnHold = null;
    this.persist(s);
    this.emitSnapshot(s);
    this.emit({ type: 'turn_reset', protocolVersion: PROTOCOL_VERSION, seat });
  }

  private handleResume(token: string): void {
    if (this.active !== null && this.active.room.token === token) {
      this.emit({
        type: 'credentials',
        protocolVersion: PROTOCOL_VERSION,
        seat: this.active.room.humanSeat,
        token,
      });
      this.emitSnapshot(this.active);
      this.emit({
        type: 'room_state',
        protocolVersion: PROTOCOL_VERSION,
        room: this.toRoomState(this.active.room),
        yourSeat: this.active.room.humanSeat,
      });
      void this.driveAI(this.active);
      return;
    }
    const raw = this.storage?.getItem(OFFLINE_SAVE_PREFIX + token) ?? null;
    if (raw === null) {
      throw new LocalError('session-lost', '本地存档不存在或已清除');
    }
    let saved: PersistedOfflineGame;
    try {
      saved = JSON.parse(raw) as PersistedOfflineGame;
      if (saved.version !== 1 || !Array.isArray(saved.actions)) {
        throw new Error('bad save format');
      }
    } catch {
      this.removePersisted(token);
      throw new LocalError('session-lost', '本地存档损坏，无法恢复');
    }
    const room: LocalRoom = {
      code: saved.roomCode,
      config: saved.config,
      customSeed: saved.config.seed !== undefined,
      seats: saved.seats.map((x) => ({ ...x, connected: true })),
      started: true,
      seed: saved.seed,
      humanSeat: saved.humanSeat,
      token: saved.token,
    };
    const aiSpecs = new Map<PlayerIndex, string>();
    for (const [k, v] of Object.entries(saved.aiSpecs)) {
      aiSpecs.set(Number(k) as PlayerIndex, v);
    }
    const session: ActiveOfflineSession = {
      gameKey: `${room.code}:${room.token}`,
      room,
      state: newGame(saved.playerCount, saved.seed),
      seq: 0,
      playedThisEra: Array.from({ length: saved.playerCount }, () => []),
      eraActions: Array.from({ length: saved.playerCount }, () => []),
      actionLog: [],
      aiSpecs,
      aiDifficulty: saved.aiDifficulty ?? 'hard',
      turnBackup: null,
      pendingRefillSeat: null,
      turnHold: null,
      holdEndedRound: false,
      roundBreakTimer: null,
      driving: false,
    };
    try {
      for (const entry of saved.actions) {
        this.recordPlayed(session, entry.action);
        const moneyBefore = session.state.players[entry.player]!.money;
        const roundBefore = session.state.round;
        const eraBefore = session.state.era;
        session.state = applyAction(session.state, entry.action);
        let moneyDelta = session.state.players[entry.player]!.money - moneyBefore;
        if (session.state.round > roundBefore || session.state.era !== eraBefore) {
          moneyDelta -= incomeLevelAt(session.state.players[entry.player]!.incomeSpace);
        }
        session.eraActions[entry.player]?.push({ action: entry.action, moneyDelta });
        if (session.state.round > roundBefore || session.state.era !== eraBefore) {
          for (let p = 0; p < saved.playerCount; p++) {
            session.eraActions[p]!.push({
              action: { type: 'pass', cardId: '__round-income__' },
              moneyDelta: incomeLevelAt(session.state.players[p]!.incomeSpace),
              note: 'round-income',
            });
          }
        }
        if (session.state.era !== eraBefore) {
          session.playedThisEra = session.playedThisEra.map(() => []);
          session.eraActions = session.eraActions.map(() => []);
        }
        session.actionLog.push(entry);
        session.seq += 1;
      }
    } catch {
      this.removePersisted(token);
      throw new LocalError('session-lost', '本地存档重放失败');
    }
    this.active = session;
    this.pendingRoom = room;
    this.emit({
      type: 'credentials',
      protocolVersion: PROTOCOL_VERSION,
      seat: room.humanSeat,
      token,
    });
    this.emitSnapshot(session);
    this.emit({
      type: 'room_state',
      protocolVersion: PROTOCOL_VERSION,
      room: this.toRoomState(room),
      yourSeat: room.humanSeat,
    });
    if (session.state.phase !== 'game-over') {
      void this.driveAI(session);
    }
  }

  private handleLeave(token: string): void {
    this.removePersisted(token);
    if (this.active?.roundBreakTimer !== null && this.active?.roundBreakTimer !== undefined) {
      clearTimeout(this.active.roundBreakTimer);
      this.active.roundBreakTimer = null;
    }
    if (this.paceTimer !== null) {
      clearTimeout(this.paceTimer);
      this.paceTimer = null;
    }
    this.active = null;
    this.pendingRoom = null;
  }

  private handleExportGame(token: string): void {
    const s = this.requireActive(token);
    const record: GameRecord = {
      version: 1,
      roomCode: s.room.code,
      playerCount: s.room.config.playerCount,
      seed: s.room.seed ?? 0,
      seats: s.room.seats
        .filter((x): x is SeatInfo => x !== null)
        .map((x) => ({ seat: x.seat, nickname: x.nickname, isAI: x.isAI })),
      actions: s.actionLog.map((a) => ({ seq: a.seq, player: a.player, action: a.action })),
    };
    this.emit({ type: 'export_data', protocolVersion: PROTOCOL_VERSION, record });
  }

  private handleImportGame(record: GameRecord, seat: PlayerIndex, nickname: string): void {
    if (
      record.version !== 1 ||
      (record.playerCount !== 2 && record.playerCount !== 3 && record.playerCount !== 4)
    ) {
      throw new LocalError('bad-message', '导入记录格式非法');
    }
    const code = randomCode();
    const token = randomToken();
    const aiSpecs = new Map<PlayerIndex, string>();
    const seats: SeatInfo[] = Array.from({ length: record.playerCount }, (_, i) => {
      const seatIdx = i as PlayerIndex;
      const orig = record.seats.find((x) => x.seat === i);
      const isHuman = seatIdx === seat;
      if (!isHuman) aiSpecs.set(seatIdx, DEFAULT_BROWSER_AI_SPEC);
      return {
        seat: seatIdx,
        nickname: isHuman ? nickname.trim() || `玩家${i + 1}` : (orig?.nickname ?? `AI-${i + 1}`),
        isAI: !isHuman,
        connected: true,
      };
    });
    const room: LocalRoom = {
      code,
      config: {
        playerCount: record.playerCount,
        seed: record.seed,
        aiSeats: { count: record.playerCount - 1, difficulty: 'hard' },
      },
      customSeed: true,
      seats,
      started: true,
      seed: record.seed,
      humanSeat: seat,
      token,
    };
    const session: ActiveOfflineSession = {
      gameKey: `${code}:${token}`,
      room,
      state: newGame(record.playerCount, record.seed),
      seq: 0,
      playedThisEra: Array.from({ length: record.playerCount }, () => []),
      eraActions: Array.from({ length: record.playerCount }, () => []),
      actionLog: [],
      aiSpecs,
      aiDifficulty: 'hard',
      turnBackup: null,
      pendingRefillSeat: null,
      turnHold: null,
      holdEndedRound: false,
      roundBreakTimer: null,
      driving: false,
    };
    for (const { player, action } of record.actions) {
      this.applyCore(session, player, action);
    }
    this.active = session;
    this.pendingRoom = room;
    this.persist(session);
    this.emit({ type: 'credentials', protocolVersion: PROTOCOL_VERSION, seat, token });
    this.emitSnapshot(session);
    this.emit({
      type: 'room_state',
      protocolVersion: PROTOCOL_VERSION,
      room: this.toRoomState(room),
      yourSeat: seat,
    });
    if (session.state.phase === 'game-over') {
      this.emitGameOver(session);
    } else {
      void this.driveAI(session);
    }
  }

  private isGameOver(s: ActiveOfflineSession): boolean {
    return s.state.phase === 'game-over';
  }

  private async driveAI(s: ActiveOfflineSession): Promise<void> {
    if (s.driving || s.turnHold !== null || this.closed || this.active !== s) return;
    s.driving = true;
    const thinkingSeats = new Set<PlayerIndex>();
    try {
      while (!this.closed && this.active === s && !this.isGameOver(s)) {
        const seat = s.state.turnOrder[s.state.currentPlayerIdx]!;
        const spec = s.aiSpecs.get(seat);
        if (spec === undefined) break;

        this.emit({ type: 'ai_thinking', protocolVersion: PROTOCOL_VERSION, seat, thinking: true });
        thinkingSeats.add(seat);

        const decision = await this.decider.decide({
          gameKey: s.gameKey,
          spec,
          difficulty: s.aiDifficulty,
          seat,
          state: s.state,
        });

        if (this.closed || this.active !== s) break;
        const { seq } = this.applyCore(s, seat, decision.action);
        this.emit({
          type: 'action_applied',
          protocolVersion: PROTOCOL_VERSION,
          seq,
          player: seat,
          action: decision.action,
          events: s.state.lastEvents,
          reason: decision.reason,
          ...(decision.degraded ? { degraded: true } : {}),
        });
        this.emitSnapshot(s);
        if (this.isGameOver(s)) {
          this.emitGameOver(s);
        }

        this.emit({ type: 'ai_thinking', protocolVersion: PROTOCOL_VERSION, seat, thinking: false });
        thinkingSeats.delete(seat);

        const pace = this.aiPaceMs;
        if (
          pace > 0 &&
          !this.closed &&
          this.active === s &&
          !this.isGameOver(s) &&
          s.aiSpecs.has(s.state.turnOrder[s.state.currentPlayerIdx]!)
        ) {
          await new Promise<void>((resolve) => {
            this.paceTimer = setTimeout(() => {
              this.paceTimer = null;
              resolve();
            }, pace);
          });
        }
      }
    } finally {
      s.driving = false;
      for (const seat of thinkingSeats) {
        this.emit({ type: 'ai_thinking', protocolVersion: PROTOCOL_VERSION, seat, thinking: false });
      }
    }
  }

  private requireActive(token: string): ActiveOfflineSession {
    if (this.active === null || this.active.room.token !== token) {
      throw new LocalError('invalid-token', '本地对局会话无效');
    }
    return this.active;
  }
}

class LocalError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'LocalError';
  }
}
