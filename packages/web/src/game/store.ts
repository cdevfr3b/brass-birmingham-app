/**
 * 对局状态 store（M2 Task 10）：ws 薄封装 GameClient + 手写 store（useSyncExternalStore，
 * 不引 redux/zustand）。
 *
 * 断线语义（对齐 server ws.ts）：
 * - 同 token resume 会踢掉旧连接——服务器主动 close，无 connected=false 广播。本端被动
 *   close 一律视为可恢复断线：延时重连，持 token 时连上自动发 resume。
 * - disconnect() 为主动关闭（置 intentionalClose），不触发自动重连，并取消等待中的
 *   重连定时器。
 *
 * token 持久化与双标签页（M2 Task 12）：
 * - credentials/room_state 后把 token 写入 localStorage（`brass:token:<code>`），
 *   刷新后 restoreSession() 读回，connect 即自动 resume 抢回座位。
 * - 抢座前写 owner 标记（`brass:owner:<code>` = {tabId, at}）。被动 close 时若标记为
 *   他 tab 且新鲜（TAKEOVER_WINDOW_MS 内），判定"连接被另一标签页接管"（takenOver），
 *   停止自动重连避免两标签互踢；reclaim() 手动抢回。标记过期/缺省则视为普通断线。
 * - resume 被拒（invalid-token / session-lost）→ clearSession 清 token 回大厅态。
 * - leaveRoom()（返回大厅）：清持久化、重置状态、以无 token 干净身份重连。
 *
 * 日志：action_applied 流环形缓冲，保留最新 LOG_CAPACITY 条。
 * M3：ai_thinking 维护 thinkingSeats（AI 决策中指示）；AI 行动的 reason/degraded 进 LogEntry。
 */
import { useSyncExternalStore } from 'react';
import { PROTOCOL_VERSION } from '@brass/protocol';
import type {
  AIReasoningEntry,
  AgentPluginMeta,
  ClientMessage,
  DraftPreview,
  FilteredState,
  GameRecord,
  RoomConfig,
  RoomState,
  ServerMessage,
} from '@brass/protocol';
import type { Action, Card, PlayerIndex } from '@brass/engine';

// WebSocket.readyState 数值常量（CONNECTING/OPEN），避免依赖全局 WebSocket。
const WS_CONNECTING = 0;
const WS_OPEN = 1;

/** 可注入的 ws 最小接口：原生 WebSocket 结构兼容（默认工厂处强转）。 */
export interface WebSocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(): void;
  onopen: (() => void) | null;
  onclose: (() => void) | null;
  onerror: (() => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
}

export type WebSocketFactory = (url: string) => WebSocketLike;

/** localStorage 最小接口（key 枚举用于扫描已存房间 token）；测试注入内存版。 */
export interface SessionStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
  key(index: number): string | null;
  readonly length: number;
}

/** localStorage key 前缀：`brass:token:<房间号>` / `brass:owner:<房间号>`。 */
export const TOKEN_KEY_PREFIX = 'brass:token:';
export const OWNER_KEY_PREFIX = 'brass:owner:';
/** 宽屏固定座次的持久化 key:`brass:fixedseats:<房间号>`(刷新后仍按开局座次)。 */
export const FIXED_SEATS_KEY_PREFIX = 'brass:fixedseats:';
/** owner 标记新鲜窗口：被动 close 时他 tab 在此窗口内抢座才判为"被接管"。 */
export const TAKEOVER_WINDOW_MS = 10_000;
/** 回看模式持久化键(`brass:review` = {record, step, viewSeat};刷新不丢,除非手动"离开回看")。 */
export const REVIEW_KEY = 'brass:review';
/**
 * 被动断线的指数退避序列（ms，按第几次重连取值，末位封顶 15s）。
 * 仅当构造时未显式传 `reconnectDelayMs` 才启用；显式传值（含单测传 0）一律固定延时。
 */
export const RECONNECT_BACKOFF_MS: readonly number[] = [1000, 2000, 4000, 8000, 15000, 15000];

/** 浏览器环境取 localStorage；隐私模式/非浏览器降级为 null（不持久化）。 */
function defaultStorage(): SessionStorageLike | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

function randomTabId(): string {
  return `tab-${Math.random().toString(36).slice(2)}-${Date.now().toString(36)}`;
}

const defaultFactory: WebSocketFactory = (url) =>
  new WebSocket(url) as unknown as WebSocketLike;

/**
 * 浏览器 ws 薄封装。构造传 url + 可选 WebSocketFactory（测试注入 fake）。
 * 事件走 onMessage/onOpen/onClose 订阅（返回退订函数）；消息帧 JSON 解析失败即丢弃。
 */
export class GameClient {
  private ws: WebSocketLike | null = null;
  private readonly messageHandlers = new Set<(msg: ServerMessage) => void>();
  private readonly openHandlers = new Set<() => void>();
  private readonly closeHandlers = new Set<() => void>();

  constructor(
    private readonly url: string,
    private readonly factory: WebSocketFactory = defaultFactory,
  ) {}

  /** 建连；已 connecting/open 时幂等。 */
  connect(): void {
    if (
      this.ws !== null &&
      (this.ws.readyState === WS_CONNECTING || this.ws.readyState === WS_OPEN)
    ) {
      return;
    }
    const ws = this.factory(this.url);
    this.ws = ws;
    ws.onopen = () => {
      for (const cb of this.openHandlers) cb();
    };
    ws.onclose = () => {
      for (const cb of this.closeHandlers) cb();
    };
    ws.onerror = () => {
      // close 事件随后统一处理
    };
    ws.onmessage = (event) => {
      let msg: ServerMessage;
      try {
        msg = JSON.parse(String(event.data)) as ServerMessage;
      } catch {
        return; // 非法帧丢弃
      }
      for (const cb of this.messageHandlers) cb(msg);
    };
  }

  /** 未 open 时抛错（调用方应等 connected 后再发）。 */
  send(msg: ClientMessage): void {
    if (this.ws === null || this.ws.readyState !== WS_OPEN) {
      throw new Error('WebSocket 未连接');
    }
    this.ws.send(JSON.stringify(msg));
  }

  close(): void {
    this.ws?.close();
  }

  onMessage(cb: (msg: ServerMessage) => void): () => void {
    this.messageHandlers.add(cb);
    return () => {
      this.messageHandlers.delete(cb);
    };
  }

  onOpen(cb: () => void): () => void {
    this.openHandlers.add(cb);
    return () => {
      this.openHandlers.delete(cb);
    };
  }

  onClose(cb: () => void): () => void {
    this.closeHandlers.add(cb);
    return () => {
      this.closeHandlers.delete(cb);
    };
  }
}

export type ConnectionStatus = 'disconnected' | 'connecting' | 'connected';

/** action_applied 日志条目（events 原样保留，面板层可自行展开）。 */
export interface LogEntry {
  seq: number;
  player: PlayerIndex;
  action: Action;
  events: unknown[];
  /** AI 决策理由（真人行动无此字段）。 */
  reason?: string;
  /** true：该 AI 行动走了非 LLM 降级路径（启发式/兜底）。 */
  degraded?: boolean;
}

export interface GameOverInfo {
  winner: PlayerIndex[];
  finalScores: number[];
}

export interface GameStoreState {
  connection: ConnectionStatus;
  room: RoomState | null;
  /** 本人座位（room_state.yourSeat / credentials.seat）。 */
  seat: PlayerIndex | null;
  /** credentials 下发的 token；断线重连后自动 resume 的凭据。 */
  token: string | null;
  snapshot: FilteredState | null;
  legalActions: Action[];
  /** 最近一次 snapshot 的 seq。 */
  seq: number;
  /** 被扣住等待"结束回合"的座位（自己的回合打满后 = 本人,可按结束/重置）。 */
  turnHold: PlayerIndex | null;
  /** 轮末停顿中(收官玩家已 end_turn,播"第 x 轮结束"到点放行);快照驱动。 */
  roundBreak: boolean;
  log: LogEntry[];
  /** 正在决策中的 AI 座位（ai_thinking true 加入、false 移除）。 */
  thinkingSeats: PlayerIndex[];
  gameOver: GameOverInfo | null;
  /** 终局后按座位读取的 AI 推理全文；进行中始终为空。 */
  aiReasoning: Partial<Record<PlayerIndex, AIReasoningEntry[]>>;
  lastError: { code: string; message: string } | null;
  selectedCard: string | null;
  /** 连接被另一标签页（同 token）接管：停止自动重连，等用户 reclaim/leaveRoom。 */
  takenOver: boolean;
  /** 各座位本时代已打出的牌（快照附带；按打出顺序,Wild 不入列）。 */
  playedCards: Card[][];
  /** 各座位本时代的全部行动（快照附带）及实际现金变化(note='round-income' 为轮末收入合成条目)。 */
  eraActions: { action: Action; moneyDelta: number; note?: 'round-income' }[][];
  /** 宽屏面板固定座次:首个快照落地后不再变化(顺位每轮重算也不动;
   *  存 store 而非组件 ref——断线重连导致 GameBoard 重挂载时不被重置)。 */
  fixedSeats: PlayerIndex[] | null;
  /** 其他玩家当前的暂存预览（player_draft 流；座位 → 预览,确认/重置/换回合时清除）。 */
  remoteDrafts: Partial<Record<PlayerIndex, DraftPreview>>;
  /** 最近一次"重置本回合"广播（n 单调递增作触发键）。 */
  resetNotice: { seat: PlayerIndex; n: number } | null;
  /** 连续被动断线后已安排的重连次数（连上/手动 connect 清零）。 */
  readonly reconnectAttempt: number;
  /** 重连次数用尽后停机（等用户手动重连），供 UI 显示静止提示而非无限闪烁。 */
  readonly reconnectExhausted: boolean;
  /** 回看模式:导入的对局记录 + 当前步数(已应用行动数)与视角座位;null=不在回看。 */
  review: { record: GameRecord; step: number; viewSeat: PlayerIndex } | null;
  /** 可用 AI 插件清单（list_agent_plugins 拉取；大厅 AI 席位下拉用）。 */
  agentPlugins: AgentPluginMeta[];
  /** 服务器默认 AI spec（agent_plugins 应答携带；大厅下拉默认选中）。 */
  defaultAISpec: string | null;
}

export const LOG_CAPACITY = 100;

const INITIAL_STATE: GameStoreState = {
  connection: 'disconnected',
  room: null,
  seat: null,
  token: null,
  snapshot: null,
  legalActions: [],
  seq: 0,
  turnHold: null,
  roundBreak: false,
  log: [],
  thinkingSeats: [],
  gameOver: null,
  aiReasoning: {},
  lastError: null,
  selectedCard: null,
  takenOver: false,
  playedCards: [],
  eraActions: [],
  fixedSeats: null,
  remoteDrafts: {},
  resetNotice: null,
  reconnectAttempt: 0,
  reconnectExhausted: false,
  review: null,
  agentPlugins: [],
  defaultAISpec: null,
};

export interface GameStoreOptions {
  /**
   * 被动断线后的固定重连延时（测试传 0）。显式传值时走固定延时，兼容既有单测；
   * 不传则按 RECONNECT_BACKOFF_MS 指数退避（首连 1000ms，上限 15s）。
   */
  reconnectDelayMs?: number;
  /** 连续重连次数上限，默认 6；用尽后停机并置 reconnectExhausted，等用户手动重连。 */
  maxReconnectAttempts?: number;
  /**
   * 在线防休眠保活心跳间隔（ms），默认 0 = 不启动定时器。
   * 仅在线模式构造 GameStore 时显式传 240_000（4 分钟）；离线模式与既有单测不传，零多余定时器。
   */
  keepaliveIntervalMs?: number;
  /** token/owner 持久化存储，默认 localStorage；传 null 关闭持久化。 */
  storage?: SessionStorageLike | null;
  /** 本标签页 id（owner 标记用），默认随机生成。 */
  tabId?: string;
  /** 接管判定窗口，默认 TAKEOVER_WINDOW_MS。 */
  takeoverWindowMs?: number;
}

export class GameStore {
  private state: GameStoreState = INITIAL_STATE;
  private readonly listeners = new Set<() => void>();
  private intentionalClose = false;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  /** undefined = 未显式传入 → 指数退避；显式传入（含 0）→ 固定延时。 */
  private readonly reconnectDelayMs: number | undefined;
  private readonly maxReconnectAttempts: number;
  private readonly keepaliveIntervalMs: number;
  private keepaliveTimer: ReturnType<typeof setInterval> | null = null;
  private readonly storage: SessionStorageLike | null;
  private readonly tabId: string;
  private readonly takeoverWindowMs: number;
  /** restoreSession 读到的房间号（room_state 未达前 room 为 null，用它定位持久化 key）。 */
  private persistedCode: string | null = null;
  /** 离线一键开局：收到 create_room 后的首个 room_state 自动发 start_game。 */
  private pendingAutoStart = false;

  constructor(
    private readonly client: GameClient,
    options: GameStoreOptions = {},
  ) {
    this.reconnectDelayMs = options.reconnectDelayMs;
    this.maxReconnectAttempts = options.maxReconnectAttempts ?? 6;
    this.keepaliveIntervalMs = options.keepaliveIntervalMs ?? 0;
    this.storage = options.storage === undefined ? defaultStorage() : options.storage;
    this.tabId = options.tabId ?? randomTabId();
    this.takeoverWindowMs = options.takeoverWindowMs ?? TAKEOVER_WINDOW_MS;
    client.onMessage((msg) => this.handleMessage(msg));
    client.onOpen(() => this.handleOpen());
    client.onClose(() => this.handleClose());
  }

  getState = (): GameStoreState => this.state;

  subscribe = (cb: () => void): (() => void) => {
    this.listeners.add(cb);
    return () => {
      this.listeners.delete(cb);
    };
  };

  /**
   * 用户/调用方主动建连：清零退避计数与停机标记（含已连接时，避免残留旧计数）。
   * 已连接时不打断现有连接。自动重连定时器走 openConnection()，不会误清零计数。
   */
  connect(): void {
    if (this.state.reconnectAttempt !== 0 || this.state.reconnectExhausted) {
      this.patch({ reconnectAttempt: 0, reconnectExhausted: false });
    }
    if (this.state.connection === 'connected') return;
    this.intentionalClose = false;
    this.clearReconnectTimer();
    this.openConnection();
  }

  /** 实际发起连接（内部用：自动重连不清零退避计数）。 */
  private openConnection(): void {
    if (this.state.connection === 'connected') return;
    this.intentionalClose = false;
    this.patch({ connection: 'connecting' });
    this.client.connect();
  }

  /** 主动断开：不自动重连，清掉保活定时器。 */
  disconnect(): void {
    this.intentionalClose = true;
    this.clearReconnectTimer();
    this.clearKeepaliveTimer();
    this.client.close();
    this.patch({ connection: 'disconnected' });
  }

  createRoom(nickname: string, config: RoomConfig, opts?: { autoStart?: boolean }): void {
    this.pendingAutoStart = opts?.autoStart === true;
    this.send({ type: 'create_room', protocolVersion: PROTOCOL_VERSION, nickname, config });
  }

  /** 拉取可用 AI 插件清单（大厅 AI 席位下拉用；应答进 state.agentPlugins）。 */
  listAgentPlugins(): void {
    this.send({ type: 'list_agent_plugins', protocolVersion: PROTOCOL_VERSION });
  }

  joinRoom(code: string, nickname: string): void {
    this.send({ type: 'join_room', protocolVersion: PROTOCOL_VERSION, code, nickname });
  }

  startGame(): void {
    this.send({
      type: 'start_game',
      protocolVersion: PROTOCOL_VERSION,
      token: this.requireToken(),
    });
  }

  /** 提交行动。选牌在下一个快照(行动被接受、seq 前进)时清空——被拒(如
   *  等待上家确认回合)时保留暂存,玩家修正后可直接重试,不会"退回"。 */
  submitAction(action: Action): void {
    this.send({
      type: 'submit_action',
      protocolVersion: PROTOCOL_VERSION,
      token: this.requireToken(),
      action,
    });
  }

  /** 结束被扣住的回合（放行下一玩家/AI）。 */
  endTurn(): void {
    this.send({ type: 'end_turn', protocolVersion: PROTOCOL_VERSION, token: this.requireToken() });
  }

  /** 重置被扣住的回合（撤销本轮全部行动，回到回合初）。 */
  resetTurn(): void {
    this.send({ type: 'reset_turn', protocolVersion: PROTOCOL_VERSION, token: this.requireToken() });
    this.patch({ selectedCard: null });
  }

  /**
   * 暂存预览同步：本人点选/改动暂存时上行（null=清除）。连接抖动时静默丢弃——
   * 暂存是瞬态信息,丢一帧不影响对局。
   */
  sendDraft(draft: DraftPreview | null): void {
    if (this.state.connection !== 'connected' || this.state.token === null) return;
    try {
      this.send({
        type: 'draft_update',
        protocolVersion: PROTOCOL_VERSION,
        token: this.state.token,
        draft,
      });
    } catch {
      // 连接已坏:丢弃本帧暂存同步
    }
  }

  selectCard(cardId: string | null): void {
    this.patch({ selectedCard: cardId });
  }

  /**
   * 刷新恢复：扫描 storage 里的 `brass:token:*`，取到即置 token（之后 connect
   * 会自动 resume）。返回是否找到。多房间 token 并存时取先扫到的（M2 单房间足够）。
   *
   * mode 隔离离线/在线会话（修复跨模式串扰）：'offline' 只认 loc_* 本地 token，
   * 'online' 只认云端 token，绝不把离线 token 发往云端 resume、也绝不清掉离线存档；
   * 不传 mode 保持原行为（兼容既有单测与注入 store 的调用）。
   */
  restoreSession(mode?: 'offline' | 'online'): boolean {
    if (this.storage === null) return false;
    // 回看模式优先恢复(刷新保持在回看界面;与房间会话互不冲突,后台照常重连)
    const reviewRaw = this.storage.getItem(REVIEW_KEY);
    if (reviewRaw !== null) {
      try {
        const saved = JSON.parse(reviewRaw) as { record: GameRecord; step: number; viewSeat: PlayerIndex };
        if (saved.record?.version === 1 && Array.isArray(saved.record.actions)) {
          this.patch({
            review: {
              record: saved.record,
              step: Math.max(0, Math.min(saved.step ?? saved.record.actions.length, saved.record.actions.length)),
              viewSeat: saved.viewSeat ?? (0 as PlayerIndex),
            },
          });
        }
      } catch {
        this.storage.removeItem(REVIEW_KEY);
      }
    }
    for (let i = 0; i < this.storage.length; i++) {
      const key = this.storage.key(i);
      if (key === null || !key.startsWith(TOKEN_KEY_PREFIX)) continue;
      const token = this.storage.getItem(key);
      if (token === null) continue;
      const isLocal = token.startsWith('loc_');
      if (mode === 'offline' && !isLocal) continue;
      if (mode === 'online' && isLocal) continue;
      this.persistedCode = key.slice(TOKEN_KEY_PREFIX.length);
      this.patch({ token });
      return true;
    }
    return false;
  }

  /** 被接管后手动抢回座位：清标记态并重连（连上自动 resume，他 tab 将被踢）。 */
  reclaim(): void {
    if (!this.state.takenOver) return;
    this.patch({ takenOver: false });
    this.connect();
  }

  /**
   * 返回大厅：主动离开。已入房/入对局时先发 leave（服务端清 token 索引、
   * 座位标断线、广播、断开本连接），再清持久化会话、以无 token 干净身份重连。
   * 未入房（token 为空）时直接走断开 + 重置。
   */
  /** 导出当前对局记录(服务器回 export_data 后浏览器下载 JSON)。 */
  exportGame(): void {
    const token = this.state.token;
    if (token === null) return;
    this.send({ type: 'export_game', protocolVersion: PROTOCOL_VERSION, token });
  }

  /** 终局后按座位获取 AI 推理；进行中不发送，服务端仍会再次强制校验。 */
  requestAIReasoning(seat: PlayerIndex): void {
    const token = this.state.token;
    if (token === null || this.state.snapshot?.phase !== 'game-over') return;
    if (this.state.aiReasoning[seat] !== undefined) return;
    this.send({ type: 'get_ai_reasoning', protocolVersion: PROTOCOL_VERSION, token, seat });
  }

  /** 进入回看模式(导入记录,纯前端逐步回放);持久化到 localStorage(刷新不丢)。 */
  enterReview(record: GameRecord): void {
    this.patch({ review: { record, step: record.actions.length, viewSeat: 0 as PlayerIndex } });
    this.persistReview();
  }

  exitReview(): void {
    this.patch({ review: null });
    this.storage?.removeItem(REVIEW_KEY);
  }

  setReviewStep(step: number): void {
    const r = this.state.review;
    if (r === null) return;
    const clamped = Math.max(0, Math.min(step, r.record.actions.length));
    this.patch({ review: { ...r, step: clamped } });
    this.persistReview();
  }

  setReviewSeat(viewSeat: PlayerIndex): void {
    const r = this.state.review;
    if (r === null) return;
    this.patch({ review: { ...r, viewSeat } });
    this.persistReview();
  }

  /** 回看状态写 localStorage(记录+进度+视角;刷新后 restoreSession 读回)。 */
  private persistReview(): void {
    const r = this.state.review;
    if (r === null || this.storage === null) return;
    this.storage.setItem(REVIEW_KEY, JSON.stringify({ record: r.record, step: r.step, viewSeat: r.viewSeat }));
  }

  /** 从回看的当前步数进入真实对局(残局开新房间;其余座位开放加入)。 */
  startFromReview(): void {
    const r = this.state.review;
    if (r === null) return;
    const nickname = r.record.seats[r.viewSeat]?.nickname ?? `玩家${r.viewSeat + 1}`;
    this.patch({ review: null });
    this.send({
      type: 'import_game',
      protocolVersion: PROTOCOL_VERSION,
      record: { ...r.record, actions: r.record.actions.slice(0, r.step) },
      seat: r.viewSeat,
      nickname,
    });
  }

  leaveRoom(): void {
    if (this.state.token !== null && this.state.connection === 'connected') {
      try {
        this.send({ type: 'leave', protocolVersion: PROTOCOL_VERSION, token: this.state.token });
      } catch {
        // 连接已坏：直接本地清理即可（服务端断线处理等价）
      }
    }
    this.disconnect();
    this.clearSession();
    this.patch({ log: [], thinkingSeats: [], lastError: null, selectedCard: null, playedCards: [], eraActions: [], remoteDrafts: {}, resetNotice: null });
    this.connect();
  }

  /** 清 token 与持久化并回大厅态（不清 log/lastError——resume 失败时由调用方补写）。 */
  private clearSession(): void {
    const code = this.roomCode();
    if (this.storage !== null && code !== null) {
      this.storage.removeItem(TOKEN_KEY_PREFIX + code);
      this.storage.removeItem(OWNER_KEY_PREFIX + code);
      this.storage.removeItem(FIXED_SEATS_KEY_PREFIX + code);
    }
    this.persistedCode = null;
    this.patch({
      token: null,
      room: null,
      seat: null,
      snapshot: null,
      legalActions: [],
      seq: 0,
      gameOver: null,
      aiReasoning: {},
      takenOver: false,
      fixedSeats: null,
    });
  }

  /** 当前房间号：room_state 已知用 room.code，否则用 restoreSession 读到的。 */
  private roomCode(): string | null {
    return this.state.room?.code ?? this.persistedCode;
  }

  /** 持 token 且已知房间号 → 持久化（刷新后 restoreSession 可找回）。 */
  private persistSession(): void {
    const code = this.roomCode();
    if (this.storage === null || code === null || this.state.token === null) return;
    this.storage.setItem(TOKEN_KEY_PREFIX + code, this.state.token);
  }

  /** 抢座/入座前标记"本 tab 持有该房间座位"，供他 tab 判定接管。 */
  private writeOwnerMarker(): void {
    const code = this.roomCode();
    if (this.storage === null || code === null) return;
    this.storage.setItem(
      OWNER_KEY_PREFIX + code,
      JSON.stringify({ tabId: this.tabId, at: Date.now() }),
    );
  }

  /**
   * 固定座次读取:localStorage 已有(刷新/重开页面)直接用,否则取首个快照的顺位
   * 并持久化——此后顺位每轮重算、组件重挂载、页面刷新都不改变面板位置。
   */
  private loadFixedSeats(state: FilteredState): PlayerIndex[] {
    const code = this.roomCode();
    if (this.storage !== null && code !== null) {
      const raw = this.storage.getItem(FIXED_SEATS_KEY_PREFIX + code);
      if (raw !== null) {
        try {
          const parsed = JSON.parse(raw) as unknown;
          if (Array.isArray(parsed) && parsed.length === state.turnOrder.length) {
            return parsed as PlayerIndex[];
          }
        } catch {
          // 落回快照顺位
        }
      }
      this.storage.setItem(FIXED_SEATS_KEY_PREFIX + code, JSON.stringify(state.turnOrder));
    }
    return [...state.turnOrder];
  }

  /** 被动 close 时判定：他 tab 在窗口期内抢座（owner 标记新鲜且非本 tab）。 */
  private foreignFreshOwner(): boolean {
    const code = this.roomCode();
    if (this.storage === null || code === null) return false;
    const raw = this.storage.getItem(OWNER_KEY_PREFIX + code);
    if (raw === null) return false;
    try {
      const marker = JSON.parse(raw) as { tabId?: unknown; at?: unknown };
      return (
        typeof marker.tabId === 'string' &&
        marker.tabId !== this.tabId &&
        typeof marker.at === 'number' &&
        Date.now() - marker.at < this.takeoverWindowMs
      );
    } catch {
      return false;
    }
  }

  private requireToken(): string {
    if (this.state.token === null) {
      throw new Error('尚无 credentials token——先 create/join/resume');
    }
    return this.state.token;
  }

  private send(msg: ClientMessage): void {
    this.client.send(msg);
  }

  /** 连上：清零退避计数、启动在线保活心跳；若持 token 自动 resume 抢回座位（先写 owner 标记）。 */
  private handleOpen(): void {
    this.patch({ connection: 'connected', reconnectAttempt: 0, reconnectExhausted: false });
    this.startKeepalive();
    if (this.state.token !== null) {
      this.writeOwnerMarker();
      this.client.send({
        type: 'resume',
        protocolVersion: PROTOCOL_VERSION,
        token: this.state.token,
      });
    }
  }

  /**
   * 被动 close：他 tab 新鲜抢座 → takenOver（停自动重连，避免两标签互踢）；
   * 次数用尽 → reconnectExhausted 停机（等用户手动 connect）；否则指数退避安排重连。
   */
  private handleClose(): void {
    if (this.intentionalClose) return;
    this.clearKeepaliveTimer();
    if (this.state.token !== null && this.foreignFreshOwner()) {
      this.patch({ connection: 'disconnected', takenOver: true });
      return;
    }
    if (this.state.reconnectAttempt >= this.maxReconnectAttempts) {
      this.patch({ connection: 'disconnected', reconnectExhausted: true });
      return;
    }
    const attempt = this.state.reconnectAttempt;
    const delay =
      this.reconnectDelayMs !== undefined
        ? this.reconnectDelayMs
        : RECONNECT_BACKOFF_MS[Math.min(attempt, RECONNECT_BACKOFF_MS.length - 1)] ?? 1000;
    this.patch({ connection: 'disconnected', reconnectAttempt: attempt + 1 });
    this.clearReconnectTimer();
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.openConnection();
    }, delay);
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  /**
   * 在线防休眠保活：每 keepaliveIntervalMs 发一次应用层 ping（try/catch + readyState 由
   * GameClient.send 守门，连接非 open 时静默忽略）。仅在线模式显式传间隔时启用。
   */
  private startKeepalive(): void {
    this.clearKeepaliveTimer();
    if (this.keepaliveIntervalMs <= 0) return;
    this.keepaliveTimer = setInterval(() => {
      try {
        this.client.send({ type: 'ping', protocolVersion: PROTOCOL_VERSION });
      } catch {
        // 连接过渡态（断线/重连中）：忽略本拍，handleClose 已清 timer。
      }
    }, this.keepaliveIntervalMs);
  }

  private clearKeepaliveTimer(): void {
    if (this.keepaliveTimer !== null) {
      clearInterval(this.keepaliveTimer);
      this.keepaliveTimer = null;
    }
  }

  private handleMessage(msg: ServerMessage): void {
    switch (msg.type) {
      case 'room_state':
        this.patch({ room: msg.room, seat: msg.yourSeat });
        this.persistSession();
        if (this.pendingAutoStart && !msg.room.started && this.state.token !== null) {
          this.pendingAutoStart = false;
          this.startGame();
        }
        break;
      case 'credentials':
        this.patch({ token: msg.token, seat: msg.seat });
        this.persistSession();
        break;
      case 'snapshot': {
        // 换人行动时清空所有暂存预览（上一行动方的暂存已确认/作废）
        const prev = this.state.snapshot;
        const prevCurrent = prev?.turnOrder[prev.currentPlayerIdx];
        const nextCurrent = msg.state.turnOrder[msg.state.currentPlayerIdx];
        const turnChanged = prev !== null && prevCurrent !== nextCurrent;
        // resetTurn 回滚后,seq >= 快照 seq 的日志条目是"已被撤销的行动",剔除
        // (否则序号复用时会把已撤销行动再次播报;快照 seq = 下一个行动的 seq)
        const trimmedLog =
          msg.seq <= this.state.seq ? this.state.log.filter((e) => e.seq < msg.seq) : this.state.log;
        this.patch({
          snapshot: msg.state,
          legalActions: msg.legalActions,
          seq: msg.seq,
          turnHold: msg.turnHold ?? null,
          roundBreak: msg.roundBreak ?? false,
          playedCards: msg.playedCards ?? this.state.playedCards,
          eraActions: msg.eraActions ?? this.state.eraActions,
          // 终局快照(resume 已终局对局/重启恢复):从状态推导 gameOver,
          // 否则只靠 game_over 消息,刷新后胜者横幅与终局态会丢
          gameOver:
            msg.state.phase === 'game-over'
              ? {
                  winner: msg.state.winner ?? [],
                  finalScores: msg.state.players.map((p) => p.vp),
                }
              : this.state.gameOver,
          ...(trimmedLog !== this.state.log ? { log: trimmedLog } : {}),
          ...(turnChanged ? { remoteDrafts: {} } : {}),
          // 固定座次:首个快照落地(优先读 localStorage,刷新后仍按开局座次);
          // 此后顺位每轮重算也不动
          ...(this.state.fixedSeats === null ? { fixedSeats: this.loadFixedSeats(msg.state) } : {}),
          // 快照推进(seq 变化)= 行动已被接受,清选牌;被拒(seq 不变)保留暂存
          ...(msg.seq !== this.state.seq ? { selectedCard: null } : {}),
        });
        break;
      }
      case 'action_applied': {
        const entry: LogEntry = {
          seq: msg.seq,
          player: msg.player,
          action: msg.action,
          events: msg.events,
          ...(msg.reason !== undefined ? { reason: msg.reason } : {}),
          ...(msg.degraded !== undefined ? { degraded: msg.degraded } : {}),
        };
        // 行动确认 → 该座位的暂存预览转正,清除
        const drafts = { ...this.state.remoteDrafts };
        delete drafts[msg.player];
        this.patch({
          log: [...this.state.log, entry].slice(-LOG_CAPACITY),
          remoteDrafts: drafts,
        });
        break;
      }
      case 'player_draft': {
        if (msg.seat === this.state.seat) break; // 自己的回声不处理
        const drafts = { ...this.state.remoteDrafts };
        if (msg.draft === null) delete drafts[msg.seat];
        else drafts[msg.seat] = msg.draft;
        this.patch({ remoteDrafts: drafts });
        break;
      }
      case 'turn_reset': {
        const drafts = { ...this.state.remoteDrafts };
        delete drafts[msg.seat];
        this.patch({
          remoteDrafts: drafts,
          resetNotice: { seat: msg.seat, n: (this.state.resetNotice?.n ?? 0) + 1 },
        });
        break;
      }
      case 'ai_thinking': {
        // true 加入（幂等）/ false 移除；两个分支都先 includes 判断——座位本就不在
        // 列表时复用原数组，避免 filter 产出语义等价的新引用触发无谓 patch
        const next = msg.thinking
          ? this.state.thinkingSeats.includes(msg.seat)
            ? this.state.thinkingSeats
            : [...this.state.thinkingSeats, msg.seat]
          : this.state.thinkingSeats.includes(msg.seat)
            ? this.state.thinkingSeats.filter((s) => s !== msg.seat)
            : this.state.thinkingSeats;
        if (next !== this.state.thinkingSeats) this.patch({ thinkingSeats: next });
        break;
      }
      case 'game_over':
        this.patch({ gameOver: { winner: msg.winner, finalScores: msg.finalScores } });
        break;
      case 'error':
        this.pendingAutoStart = false;
        // resume 被拒（token 失效/对局丢失）：清 session 回大厅态，避免每次重连空转 resume
        if (msg.code === 'invalid-token' || msg.code === 'session-lost') {
          this.clearSession();
        }
        this.patch({ lastError: { code: msg.code, message: msg.message } });
        break;
      case 'ai_reasoning':
        this.patch({ aiReasoning: { ...this.state.aiReasoning, [msg.seat]: msg.entries } });
        break;
      case 'export_data': {
        // 导出记录下载为 JSON 文件(文件名带房间号与步数,便于归档/回传 debug)
        const code = this.roomCode() ?? 'game';
        downloadJson(`brass-${code}-${msg.record.actions.length}steps.json`, msg.record);
        break;
      }
      case 'pong':
        break;
      case 'agent_plugins':
        this.patch({ agentPlugins: msg.plugins, defaultAISpec: msg.defaultSpec });
        break;
    }
  }

  /** 不可变更新：每次产生新 state 对象，useSyncExternalStore 靠引用比较触发渲染。 */
  private patch(partial: Partial<GameStoreState>): void {
    this.state = { ...this.state, ...partial };
    for (const cb of this.listeners) cb();
  }
}

/** 触发浏览器下载(JSON Blob + a[download])。 */
function downloadJson(filename: string, data: unknown): void {
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

/** React 绑定：订阅整个 store 状态。 */
export function useGameStore(store: GameStore): GameStoreState {
  return useSyncExternalStore(store.subscribe, store.getState);
}
