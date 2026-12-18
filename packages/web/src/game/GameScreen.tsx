/**
 * 对局画面（M2 Task 11 接线）：GameStore → BoardSvg + HandBar + ActionBar + 面板。
 *
 * - 本人回合：legalActions 驱动 useActionDraft；选牌 → 棋盘高亮 → 点目标收集参数 →
 *   ActionBar 确认后 store.submitAction(draft.resolved)（resolved 恒为 legalActions
 *   原对象）。
 * - 非本人回合：棋盘只读（不传点击回调、高亮为空），ActionBar 显示"等待 X 行动"。
 */
import type { ReactElement } from 'react';
import { useEffect, useMemo, useRef, useState } from 'react';
import type { Action, Card, PlayerIndex } from '@brass/engine';
import { buildDeck, incomeLevelAt } from '@brass/engine';
import type { IndustryType, LocationId } from '@brass/engine';
import type { AIReasoningEntry, DraftPreview, FilteredState, RoomState } from '@brass/protocol';
import { BoardSvg, BOARD_VIEW } from '../board/BoardSvg';
import { PLAYER_COLORS } from '../board/BoardSvg';
import type { ActionSpotlight } from '../board/BoardSvg';
import { SLOT_RECTS, SLOT_SIZE } from '../board/geometry';
import { ActionBar, useActionDraft } from './ActionBar';
import { AIIndicator } from './AIIndicator';
import { ActionLogModal } from './DiscardModal';
import { HintPopup } from './HintPopup';
import type { AnchorRect } from './HintPopup';
import { HandBar, LogPanel, PlayerBoard, cardImageSrc, playerName } from './Panels';
import { TopActionBar } from './TopActionBar';
import { MobileActionBar } from './MobileActionBar';
import { PrefsModal } from './PrefsModal';
import type { HandRaiseMode, StackViewMode } from './PrefsModal';
import type { TopActionKind } from './TopActionBar';
import { cardFromId, describeAction, cardName } from './display';
import { buildabilityFor, placeableBuildsAt, reconstructEraLog, resolveBuildSlot, sellCandidatesAt } from './interactions';
import { SLOT_RULE_TOAST_MS, explainSlotRule } from './slotRuleExplain';
import { ScoreModal, useScoreHistory } from './ScoreTable';
import { SPOTLIGHT_DURATION_MS, spotlightOf } from './spotlight';
import type { GameStore, GameStoreState, LogEntry } from './store';
import { useGameStore } from './store';
import type { PwaStatus } from '../offline/pwa';

interface GameBoardProps {
  store: GameStore;
  /** 可选：PWA 版本/检更状态；不传时保持原有渲染，不破坏既有单测。 */
  pwaStatus?: PwaStatus | undefined;
  state: FilteredState;
  seat: PlayerIndex;
  legalActions: Action[];
  selectedCard: string | null;
  room: RoomState | null;
  log: LogEntry[];
  thinkingSeats: PlayerIndex[];
  gameOver: GameStoreState['gameOver'];
  turnHold: PlayerIndex | null;
  /** 轮末停顿中(收官玩家已 end_turn):"第 x 轮结束"播报的触发窗。 */
  roundBreak: boolean;
  /** 宽屏面板固定座次(store 持久,断线重连/刷新不重置)。 */
  fixedSeats: PlayerIndex[];
  /** 本回合操作行(宽屏紧凑面板第二行):行动日志/本时代行动/当前 seq。 */
  seq: number;
  /** 其他玩家当前的暂存预览(座位 → 预览)。 */
  remoteDrafts: Partial<Record<PlayerIndex, DraftPreview>>;
  /** 最近一次"重置本回合"广播(n 单调递增作触发键)。 */
  resetNotice: { seat: PlayerIndex; n: number } | null;
  /** 各座位本时代已打出的牌(打出记录弹层用)。 */
  playedCards: Card[][];
  /** 各座位本时代的全部行动及实际现金变化(面板/日志用;note='round-income' 为轮末收入合成条目)。 */
  eraActions: { action: Action; moneyDelta: number; note?: 'round-income' }[][];
}

/** 非本人回合的固定空数组：避免每渲染新引用触发 useActionDraft 的重置 effect 死循环。 */
const NO_ACTIONS: Action[] = [];

/** 飞牌动画：一张卡从 from 矩形中心飞到 to 矩形中心(750ms),结束自毁。 */
function CardFlight({
  img,
  from,
  to,
  onDone,
}: {
  img: string;
  from: DOMRect;
  to: DOMRect;
  onDone: () => void;
}): ReactElement {
  const [go, setGo] = useState(false);
  useEffect(() => {
    const raf = requestAnimationFrame(() => setGo(true));
    const timer = setTimeout(onDone, 820);
    return () => {
      cancelAnimationFrame(raf);
      clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const W = 88;
  const fx = from.left + from.width / 2 - W / 2;
  const fy = from.top + from.height / 2 - (W * 351) / 250 / 2;
  const tx = to.left + to.width / 2 - W / 2;
  const ty = to.top + to.height / 2 - (W * 351) / 250 / 2;
  return (
    <img
      className="card-flight"
      src={img}
      alt=""
      style={{ left: go ? tx : fx, top: go ? ty : fy, width: W, opacity: go ? 0.35 : 1 }}
    />
  );
}

function GameBoard({
  store,
  pwaStatus,
  state,
  seat,
  legalActions,
  selectedCard,
  room,
  log,
  thinkingSeats,
  gameOver,
  turnHold,
  roundBreak,
  seq,
  fixedSeats,
  remoteDrafts,
  resetNotice,
  playedCards,
  eraActions,
}: GameBoardProps): ReactElement {
  const aiReasoning = useGameStore(store).aiReasoning;
  const reasoningFor = (i: PlayerIndex): { entries: AIReasoningEntry[]; loading: boolean; onOpen: () => void } | undefined => {
    if (state.phase !== 'game-over' || room?.seats.find((info) => info?.seat === i)?.isAI !== true) return undefined;
    const entries = aiReasoning[i];
    return {
      entries: entries ?? [],
      loading: entries === undefined,
      onOpen: () => store.requestAIReasoning(i),
    };
  };
  const current = state.turnOrder[state.currentPlayerIdx] ?? seat;
  // 上家回合仍被扣住(turnHold)时,即使轮到自己也不能行动——服务端会拒
  // (awaiting-turn-confirm);此时按"等待确认"显示,避免误以为行动被退回
  const myTurn = current === seat && gameOver === null && turnHold === null;
  // 面板按开局座次固定(store 持久);顺位徽标仍按当前轮顺位显示
  // 面板按本轮顺位排布:顺位在自己之前的排在版图上区,自己锚定在手牌/行动条旁
  // (默认展开),之后的排在自己单元之后——每轮顺位变化时两侧名单随之重排。
  const myPos = state.turnOrder.indexOf(seat);
  const seatsBefore = myPos >= 0 ? state.turnOrder.slice(0, myPos) : [];
  const seatsAfter = myPos >= 0 ? state.turnOrder.slice(myPos + 1) : [];
  const selfHand = state.players[seat]?.hand;
  const hand = selfHand?.kind === 'full' ? selfHand.cards : [];
  const draft = useActionDraft({
    legalActions: myTurn ? legalActions : NO_ACTIONS,
    selectedCard: myTurn ? selectedCard : null,
    state,
    seat,
  });
  // 本人面板各产业可建性标注(仅本人回合;他人面板/非本人回合不显示)
  const buildability = useMemo(
    () => (myTurn ? buildabilityFor(state, seat, legalActions) : undefined),
    [myTurn, state, seat, legalActions],
  );
  // 时代内当前轮号:引擎 state.round 跨时代不重置(rail 时代为 9~16),而个人版图
  // "本回合"按时代内轮次分组——用全座位真实行动数 ÷ 每轮行动数推算
  // (运河首轮 1 动/人,其余每轮 2 动/人;轮末收入合成条目不计)。
  const roundNow = useMemo(() => {
    const pc = state.playerCount;
    const real = eraActions.reduce(
      (n, list) => n + list.filter((a) => a.note !== 'round-income').length,
      0,
    );
    let r: number;
    if (state.era === 'canal') {
      r = real <= pc ? 1 : 2 + Math.floor((real - pc) / (2 * pc));
    } else {
      r = Math.floor(real / (2 * pc)) + 1;
    }
    // 轮末结算窗口(第二动已执行、轮末结算挂起待确认)时不偷跑下一轮:
    // 派生轮次与 state.round 均已推进到下一轮,显示仍按进行中那轮(①)。
    // 注意:turnHold 每个回合打满都会扣(非仅轮末),不能用它判轮末。
    if (state.roundEndPending) r = Math.max(1, r - 1);
    return r;
  }, [eraActions, state.era, state.playerCount, state.roundEndPending]);
  // 时代总轮数 = 整副牌数 ÷ 每轮出牌数(2·人数):2P=10、3P=9、4P=8(模拟验证)
  // 运河首轮 1 动/人不影响该恒等式(首轮少出的 pc 张恰由 setup 弃牌补足)
  const eraTotal = useMemo(
    () => buildDeck(state.playerCount as 2 | 3 | 4).length / (2 * state.playerCount),
    [state.playerCount],
  );
  const eraRoundText = `${state.era === 'canal' ? '运河时代' : '铁路时代'} · 第 ${Math.min(roundNow, eraTotal)}/${eraTotal} 轮`;
  // 分数构成:时代切换时自动弹出(手动关闭),头部按钮随时查阅
  const scoreHistory = useScoreHistory(state);

  // 本人暂存预览 → 上行同步给同房其他玩家(幽灵落子 + 暂存播报);清除发 null
  const ownDraft = useMemo<DraftPreview | null>(() => {
    if (!myTurn) return null;
    if (draft.buildPreview !== null) {
      return {
        build: draft.buildPreview,
        text: draft.resolved !== null ? describeAction(draft.resolved) : '建造（待定）',
      };
    }
    if (draft.pickedLinks.length > 0) {
      return {
        links: [...draft.pickedLinks],
        text: `建设连接 ${draft.pickedLinks.length} 条（待定）`,
      };
    }
    if (draft.resolved !== null) {
      const a = draft.resolved;
      if (a.type === 'sell') {
        return {
          sell: {
            tiles: a.sales.map((s) => ({ location: s.location, slotIndex: s.slotIndex })),
            matches: draft.beerMatches,
          },
          text: describeAction(a),
        };
      }
      return { text: describeAction(a) };
    }
    return null;
  }, [myTurn, draft.buildPreview, draft.pickedLinks, draft.resolved, draft.beerMatches]);
  useEffect(() => {
    store.sendDraft(ownDraft);
  }, [store, ownDraft]);

  // 播报舞台：两类播报同一舞台串行播放——行动聚光灯(action)/轮次·时代·重置播报(round)。
  // 同一时刻只播一条,每条 5 秒;播报中到达的新条目排队等播完。
  // 注:他人的**暂存**不播报(只在地图上渲染幽灵落子),确认后的行动才播(action);
  // "重置本回合"保留全场播报(round)。
  type StageItem =
    | (ActionSpotlight & { kind: 'action'; text: string })
    | { kind: 'round'; text: string };
  const [stage, setStage] = useState<StageItem | null>(null);
  const stageQueueRef = useRef<StageItem[]>([]);
  const stageRef = useRef<StageItem | null>(null);
  const setStageBoth = (item: StageItem | null): void => {
    stageRef.current = item;
    setStage(item);
  };
  const advanceStage = (): void => setStageBoth(stageQueueRef.current.shift() ?? null);
  useEffect(() => {
    if (stage === null) return;
    const t = setTimeout(advanceStage, SPOTLIGHT_DURATION_MS);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stage]);
  const pushStage = (item: StageItem): void => {
    if (stageRef.current === null) setStageBoth(item);
    else stageQueueRef.current.push(item);
  };

  // 行动聚光灯：逐条消费日志流(不以"最后一条"为触发键——AI 行动一帧内连发时,
  // React 合并渲染会让中间行动丢播报;每条行动都入队,各播 5 秒)。
  // resetTurn 后序号回退(seq 变小):重置消费水位;store 已剔除被撤销的日志条目。
  // 同一消费循环顺带触发飞牌:搜寻 = 两个百搭牌堆各飞 1 张给行动者;
  // 打出百搭 = 该牌从行动者区域飞回对应百搭牌堆。
  const consumedSeqRef = useRef(-1);
  useEffect(() => {
    if (seq < consumedSeqRef.current) consumedSeqRef.current = seq - 1;
    for (const e of log) {
      if (e.seq <= consumedSeqRef.current) continue;
      consumedSeqRef.current = e.seq;
      pushStage({
        kind: 'action',
        ...spotlightOf(e.player, e.action),
        text: describeAction(e.action),
      });
      if (e.action.type === 'scout') {
        const to = playerAreaRect(e.player);
        spawnFlight(`${import.meta.env.BASE_URL}cards/wild-industry.png`, stackRect('wild-industry'), to);
        spawnFlight(`${import.meta.env.BASE_URL}cards/wild-location.png`, stackRect('wild-location'), to);
      } else if (e.action.cardId.startsWith('wild-')) {
        const card = cardFromId(e.action.cardId);
        const kind = card.kind === 'wild-industry' ? 'wild-industry' : 'wild-location';
        spawnFlight(cardImageSrc(card), playerAreaRect(e.player), stackRect(kind));
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [log, seq]);

  // 新一轮/新时代红字播放入队:era 切换、或 AI 收官(无扣回合)的轮次推进。
  // 真人收官的 round++ 发生在扣回合窗口(玩家还未点结束回合)——此时保持安静,
  // "第 x 轮结束"必须由 roundBreak(点完结束回合后的轮末停顿)触发,见下方 effect
  const prevRoundRef = useRef<{ era: string; round: number } | null>(null);
  useEffect(() => {
    const prev = prevRoundRef.current;
    prevRoundRef.current = { era: state.era, round: state.round };
    if (prev === null) return;
    if (prev.era !== state.era) {
      pushStage({ kind: 'round', text: '进入铁路时代！' });
    } else if (state.round > prev.round && !state.roundEndPending && turnHold === null) {
      // roundEndPending(轮末结算挂起)与真人收官扣回合(turnHold)的 round++ 都不是新一轮开播
      pushStage({ kind: 'round', text: `第 ${state.round} 轮` });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state.era, state.round]);
  // 轮末停顿:"第 x 轮结束"在收官玩家点完结束回合(roundBreak 开始)才播;
  // 停顿放行(roundBreak 结束)再播新一轮
  const wasBreakRef = useRef(false);
  useEffect(() => {
    if (roundBreak && !wasBreakRef.current) {
      pushStage({ kind: 'round', text: `第 ${state.round - 1} 轮结束` });
    } else if (!roundBreak && wasBreakRef.current) {
      pushStage({ kind: 'round', text: `第 ${state.round} 轮` });
    }
    wasBreakRef.current = roundBreak;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [roundBreak]);

  // 行动日志补全:resume 后客户端 log 只有残尾——用 eraActions 按回合结构
  // (运河首轮各 1 动,其余各 2 动,turnOrder 轮转)重建全时代日志,残尾与实时
  // log 对齐合并(AI reason 等字段保留)。
  const displayLog = useMemo<LogEntry[]>(() => {
    const history = reconstructEraLog(state, eraActions);
    if (history.length <= log.length) return log;
    const offset = history.length - log.length;
    return history.map((h, i) => {
      const live = i >= offset ? log[i - offset] : undefined;
      return {
        seq: i,
        player: h.player,
        action: h.action,
        events: live?.events ?? [],
        ...(live?.reason !== undefined ? { reason: live.reason } : {}),
        ...(live?.degraded !== undefined ? { degraded: live.degraded } : {}),
      };
    });
  }, [state, eraActions, log]);

  // 他人暂存(当前行动方非本人时):只取幽灵落子数据,不入播报舞台
  const remoteDraftSeat = current !== seat ? current : null;
  const remoteDraft = remoteDraftSeat !== null ? remoteDrafts[remoteDraftSeat] : undefined;

  // "X 已重置本回合"全场播放入队
  useEffect(() => {
    if (resetNotice === null) return;
    pushStage({
      kind: 'round',
      text: `${playerName(room ?? undefined, resetNotice.seat)} 已重置本回合`,
    });
    // 重置回合:撤销一切飞行中特效(无动画直接消失);牌堆余量由 state 驱动自动还原
    setFlights([]);
    lastDeckRef.current = null;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [resetNotice?.n]);

  /** 飞牌特效:补牌(结束回合后)/搜寻/百搭飞回。 */
  const [flights, setFlights] = useState<{ id: number; img: string; from: DOMRect; to: DOMRect }[]>([]);
  const flightIdRef = useRef(0);
  const rectOf = (sel: string): DOMRect | null =>
    document.querySelector(sel)?.getBoundingClientRect() ?? null;
  const stackRect = (kind: string): DOMRect | null => rectOf(`[data-testid="deck-stack-${kind}"]`);
  const playerAreaRect = (player: PlayerIndex): DOMRect | null =>
    player === seat ? (rectOf('[data-testid="hand-bar"]') ?? rectOf(`[data-testid="player-board-${seat}"]`)) : rectOf(`[data-testid="player-board-${player}"]`);
  const spawnFlight = (img: string, from: DOMRect | null, to: DOMRect | null): void => {
    if (from === null || to === null) return;
    flightIdRef.current += 1;
    const id = flightIdRef.current;
    setFlights((fs) => [...fs, { id, img, from, to }]);
  };

  // 补牌飞行动效:牌堆余量下降发生在回合最后一动的补牌(refillHand)——真人须等
  // end_turn 才播(结束回合/轮末停顿开始时);AI 即时。lastDeckRef 在扣回合期间
  // 不更新,把补牌差额攒到放行时结算;reset 时置 null 重新校准。
  const lastDeckRef = useRef<number | null>(null);
  const prevTurnRef = useRef<{ hold: PlayerIndex | null; brk: boolean; current: PlayerIndex } | null>(null);
  useEffect(() => {
    const deckNow = state.deck.count;
    const prev = prevTurnRef.current;
    prevTurnRef.current = { hold: turnHold, brk: roundBreak, current };
    if (lastDeckRef.current === null) {
      lastDeckRef.current = deckNow;
      return;
    }
    const drop = lastDeckRef.current - deckNow;
    const released = prev !== null && prev.hold !== null && turnHold === null;
    const breakStarted = prev !== null && !prev.brk && roundBreak;
    if (released || breakStarted) {
      // 真人 end_turn:受益者是被扣住的玩家;差额可跨多快照累计(扣回合期间攒的)
      const beneficiary = (prev!.hold ?? current) as PlayerIndex;
      if (drop > 0) {
        const to = playerAreaRect(beneficiary);
        for (let i = 0; i < Math.min(drop, 2); i += 1) spawnFlight(`${import.meta.env.BASE_URL}cards/back.png`, stackRect('draw'), to);
      }
      lastDeckRef.current = deckNow;
    } else if (turnHold === null && !roundBreak && (prev === null || prev.hold === null)) {
      // AI 行动线:补牌即播,受益者是上一步的当前玩家
      if (drop > 0 && prev !== null) {
        const to = playerAreaRect(prev.current);
        for (let i = 0; i < Math.min(drop, 2); i += 1) spawnFlight(`${import.meta.env.BASE_URL}cards/back.png`, stackRect('draw'), to);
      }
      lastDeckRef.current = deckNow;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state.deck.count, turnHold, roundBreak]);

  const spotlight: (ActionSpotlight & { text: string }) | null =
    stage?.kind === 'action' ? stage : null;
  const roundBanner: string | null = stage?.kind === 'round' ? stage.text : null;

  // 高亮跟随播报:播谁的行动就高亮谁(5 秒全程,直到播完才切换);队列空时回到
  // 实际当前玩家——人类回合于是从思考一直亮到点"结束回合"。面板发光与头像光圈统一。
  // 扣回合窗口(turnHold)同样停在扣住者:其回合未彻底结束,高亮不移交下家(与沙漏同口径)。
  const highlightSeat: PlayerIndex = spotlight !== null ? spotlight.player : turnHold !== null ? turnHold : current;
  // 沙漏座位:扣回合窗口停在扣住者(其回合未彻底结束),否则为实际当前玩家(含 AI)
  const hourglassSeat: PlayerIndex = turnHold !== null ? turnHold : current;

  // 每位玩家耗时(含 AI):累计用时与回合数——按沙漏归属结算,谁的沙漏时间归谁
  const [timeStats, setTimeStats] = useState<Partial<Record<PlayerIndex, { totalMs: number; turns: number }>>>({});
  const turnClockRef = useRef<{ seat: PlayerIndex; t: number } | null>(null);
  useEffect(() => {
    const now = Date.now();
    const prev = turnClockRef.current;
    if (prev !== null && prev.seat !== hourglassSeat) {
      setTimeStats((tt) => {
        const cur = tt[prev.seat] ?? { totalMs: 0, turns: 0 };
        return { ...tt, [prev.seat]: { totalMs: cur.totalMs + (now - prev.t), turns: cur.turns + 1 } };
      });
    }
    if (turnClockRef.current?.seat !== hourglassSeat) turnClockRef.current = { seat: hourglassSeat, t: now };
  }, [hourglassSeat]);

  // 布局模式:宽屏(桌面) / 经典 / 触控居中(iPad & 手机默认:地图居中可缩放 + 底部停靠手牌行动栏 + 顶部玩家抽屉)
  const storage = typeof localStorage === 'undefined' ? null : localStorage;
  const detectTouchDefault = (): boolean => {
    if (typeof window === 'undefined') return false;
    const coarse =
      typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches;
    return coarse || (window.innerWidth > 0 && window.innerWidth < 1024);
  };
  const [touchLayout, setTouchLayoutState] = useState<boolean>(() => {
    const saved = storage?.getItem('brass-layout');
    if (saved === 'mobile') return true;
    if (saved === 'wide' || saved === 'classic') return false;
    return detectTouchDefault();
  });
  const [layoutWide, setLayoutWideState] = useState<boolean>(() => {
    const saved = storage?.getItem('brass-layout');
    if (saved === 'classic') return false;
    if (saved === 'wide') return true;
    return true;
  });
  // 触控模式辅助状态：地图缩放倍数、底部手牌展开/收起、玩家板块抽屉与版图缩放模式、顶部更多菜单
  const [mapZoom, setMapZoom] = useState<number>(1);
  const [handExpanded, setHandExpanded] = useState<boolean>(true);
  const [inspectSeat, setInspectSeat] = useState<PlayerIndex | null>(null);
  const [sheetView, setSheetView] = useState<'fit' | 'zoom' | 'list'>('fit');
  const [mobileMenuOpen, setMobileMenuOpen] = useState<boolean>(false);
  // 行动日志弹窗开关(合并打出记录)
  const [actionLogOpen, setActionLogOpen] = useState(false);
  // "提示卡"悬浮窗(顶部按钮,锚定按钮附近)
  const [hintAnchor, setHintAnchor] = useState<AnchorRect | null>(null);
  // 偏好设置弹窗(视图/卡牌悬浮/个人版图风格)
  const [prefsOpen, setPrefsOpen] = useState(false);
  // 离开对局防呆确认弹窗
  const [leaveConfirmOpen, setLeaveConfirmOpen] = useState(false);
  const [handRaise, setHandRaise] = useState<HandRaiseMode>(
    () => (storage?.getItem('brass-hand-raise') as HandRaiseMode | null) ?? 'all',
  );
  const [stackView, setStackView] = useState<StackViewMode>(
    () => (storage?.getItem('brass-stack-view') === 'list' ? 'list' : 'mat'),
  );
  const [logStyle, setLogStyle] = useState<'split' | 'grouped'>(
    () => (storage?.getItem('brass-log-style') === 'grouped' ? 'grouped' : 'split'),
  );
  // 误点非法槽位的规则原因气泡(非阻塞、自动消失);n 递增使再次点击刷新内容与计时器
  const [ruleToast, setRuleToast] = useState<{ text: string; n: number } | null>(null);
  useEffect(() => {
    if (ruleToast === null) return;
    const timer = setTimeout(() => setRuleToast(null), SLOT_RULE_TOAST_MS);
    return () => clearTimeout(timer);
  }, [ruleToast]);
  // 换牌 / 回合切换时清掉过期气泡
  useEffect(() => {
    setRuleToast(null);
  }, [selectedCard, myTurn, turnHold]);

  // 顶部/底部行动栏当前展开的行动类型(选牌清空回 null 时自动收起;换牌时在 onSelect 同步重置,避免父级 effect 覆盖 MobileActionBar 预选意图)
  const [topAction, setTopAction] = useState<TopActionKind>(null);
  useEffect(() => {
    if (selectedCard === null) setTopAction(null);
  }, [selectedCard]);

  // 拖拽建造/研发(宽屏):从个人版图栈顶拖出板块,落地图城市=建造,落其他区域=研发
  const [dragTile, setDragTile] = useState<{ ind: IndustryType; x: number; y: number; w: number; h: number } | null>(null);
  const boardWrapRef = useRef<HTMLDivElement>(null);
  const selfBoardRef = useRef<HTMLDivElement>(null);
  const developBinRef = useRef<HTMLDivElement>(null);
  const handleTileDrop = (ind: IndustryType, x: number, y: number): void => {
    const wrap = boardWrapRef.current;
    if (wrap === null) return;
    // 拖到垃圾桶上松手 = 研发(唯一的研发拖放目标,等价按研发并选中该产业);
    // 卖货触发了格洛斯特研发奖励时 = 选该产业为免费研发(等价按行动栏按钮)
    const bin = developBinRef.current;
    if (bin !== null) {
      const r = bin.getBoundingClientRect();
      if (x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) {
        if (draft.sellBonusPending && draft.bonusDevelopOptions.includes(ind)) {
          draft.pickBonusDevelop(ind);
          return;
        }
        if (draft.developChoices.includes(ind)) {
          setTopAction('develop');
          draft.toggleDevelop(ind);
        }
        return;
      }
    }
    // 在自己个人版图内松手 = 什么都没发生(token 回归原位,不触发研发)
    const sb = selfBoardRef.current;
    if (sb !== null) {
      const r = sb.getBoundingClientRect();
      if (x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) return;
    }
    const rect = wrap.getBoundingClientRect();
    if (x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom) {
      // 落点 → viewBox 坐标 → 吸附判定（与悬停预览同一 snapToSlot 规则）
      const vx = BOARD_VIEW.x + ((x - rect.left) / rect.width) * BOARD_VIEW.size;
      const vy = BOARD_VIEW.y + ((y - rect.top) / rect.height) * BOARD_VIEW.size;
      const target = snapToSlot(ind, vx, vy);
      if (target === null) return;
      const loc = target.location;
      const def = state.players[seat]?.tiles.find((t) => t.industry === ind);
      if (def === undefined) return;
      draft.pickIndustry(ind);
      draft.clickSlot(loc, target.slotIndex, true);
      // 拖拽触发了建造/改建:左侧行动栏联动切到建造行(出售暂存已在 hook 内清空)
      setTopAction('build');
      return;
    }
    // 落到地图外且非垃圾桶/非版图:什么都不发生(token 回归原位)
  };
  const handleSlotClick = (loc: LocationId, si: number): void => {
    const t = state.board.slots[loc]?.[si];
    if (
      myTurn &&
      selectedCard !== null &&
      t !== null &&
      t !== undefined &&
      !t.flipped &&
      t.player === seat &&
      t.tile.sellable &&
      draft.candidates.some((a) => a.type === 'sell')
    ) {
      setTopAction('sell'); // 视同按下出售,第一组板块即为该建筑(后续点贸易商)
    }
    // 误点非法槽位/地点(如农场酒厂):给出中文规则原因气泡,不阻塞原本的点击解析
    if (myTurn) {
      const clickable = new Set<string>(
        [
          ...(draft.highlights.slots ?? []),
          ...(draft.highlights.overbuildSlots ?? []),
          ...(draft.highlights.resourceSources ?? []),
        ].map((s) => `${s.location}:${s.slotIndex}`),
      );
      // 按 buildIndustry 过滤：选定产业后误点同城其它产业槽或可卖板块,
      // 原判定会误判可操作(静默无反应),这里收窄到与当前产业/出售意图一致。
      const matchingBuilds = placeableBuildsAt(state, seat, draft.candidates, loc, si).filter(
        (a) => draft.buildIndustry === null || a.industry === draft.buildIndustry,
      );
      const canSellHere =
        draft.buildIndustry === null && sellCandidatesAt(draft.candidates, loc, si).length > 0;
      const canAct =
        clickable.has(`${loc}:${si}`) ||
        matchingBuilds.length > 0 ||
        canSellHere ||
        draft.networkBeerOptions.some((o) => o.location === loc && o.slotIndex === si);
      if (!canAct) {
        const text = explainSlotRule({
          state,
          seat,
          legalActions: myTurn ? legalActions : NO_ACTIONS,
          selectedCard,
          buildIndustry: draft.buildIndustry,
          location: loc,
          slotIndex: si,
        });
        if (text !== null) setRuleToast((prev) => ({ text, n: (prev?.n ?? 0) + 1 }));
      }
    }
    draft.clickSlot(loc, si);
  };

  const onTileDragStart = (ind: IndustryType, e: React.PointerEvent<HTMLElement | SVGElement>): void => {
    if (!myTurn || selectedCard === null) return;
    e.preventDefault();
    // ghost 就用被拖 token 本体(原尺寸,贴在光标正中心),不再用放大的投影
    const rect = (e.target as SVGElement).getBoundingClientRect();
    setDragTile({ ind, x: e.clientX, y: e.clientY, w: rect.width, h: rect.height });
  };
  // 拖拽悬停吸附预览:拖到合法候选槽(含己方改建槽)附近时,临时显示新板块覆盖其上
  const [dragSnap, setDragSnap] = useState<{ location: LocationId; slotIndex: number } | null>(null);
  /**
   * 吸附判定（落锤与悬停预览共用，用户规格）：只遍历该产业的合法落点
   * （resolveBuildSlot 规范化目标槽去重），落点位于某目标槽框内
   * （|vx−cx| ≤ w/2 且 |vy−cy| ≤ h/2）即吸附该槽；命中多个取中心最近者——
   * 吸附区恰为槽框本身，相邻槽框不重叠故至多一个候选天然成立。
   */
  const snapToSlot = (ind: IndustryType, vx: number, vy: number): { location: LocationId; slotIndex: number } | null => {
    const def = state.players[seat]?.tiles.find((t) => t.industry === ind);
    if (def === undefined) return null;
    const seen = new Set<string>();
    let best: { location: LocationId; slotIndex: number; dist: number } | null = null;
    for (const a of draft.candidates) {
      if (a.type !== 'build' || a.industry !== ind) continue;
      const target = resolveBuildSlot(state, seat, a.location, ind, def.level);
      if (target === null) continue;
      const key = `${target.location}:${target.slotIndex}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const r = SLOT_RECTS[target.location]?.[target.slotIndex];
      if (r === undefined) continue;
      const dx = Math.abs(vx - (r.x + r.w / 2));
      const dy = Math.abs(vy - (r.y + r.h / 2));
      if (dx > r.w / 2 || dy > r.h / 2) continue;
      const dist = Math.hypot(dx, dy);
      if (best === null || dist < best.dist) best = { ...target, dist };
    }
    return best === null ? null : { location: best.location, slotIndex: best.slotIndex };
  };
  const computeSnap = (ind: IndustryType, x: number, y: number): { location: LocationId; slotIndex: number } | null => {
    const wrap = boardWrapRef.current;
    if (wrap === null) return null;
    const rect = wrap.getBoundingClientRect();
    if (x < rect.left || x > rect.right || y < rect.top || y > rect.bottom) return null;
    const vx = BOARD_VIEW.x + ((x - rect.left) / rect.width) * BOARD_VIEW.size;
    const vy = BOARD_VIEW.y + ((y - rect.top) / rect.height) * BOARD_VIEW.size;
    return snapToSlot(ind, vx, vy);
  };
  useEffect(() => {
    if (dragTile === null) return;
    const onMove = (e: PointerEvent): void => {
      setDragTile((d) => (d === null ? null : { ...d, x: e.clientX, y: e.clientY }));
      setDragSnap(computeSnap(dragTile.ind, e.clientX, e.clientY));
    };
    const onUp = (e: PointerEvent): void => {
      const d = dragTile;
      setDragTile(null);
      setDragSnap(null);
      handleTileDrop(d.ind, e.clientX, e.clientY);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    return () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dragTile !== null]);
  const dragDef = dragTile !== null ? state.players[seat]?.tiles.find((t) => t.industry === dragTile.ind) : undefined;

  // 幽灵落子:本人的暂存优先;非本人回合渲染当前行动方广播来的暂存(如有)
  const ghostBuild =
    myTurn && draft.buildPreview !== null
      ? { ...draft.buildPreview, player: seat }
      : remoteDraft?.build !== undefined
        ? { ...remoteDraft.build, player: current }
        : null;
  const ghostLinks =
    myTurn && draft.pickedLinks.length > 0
      ? { links: draft.pickedLinks, player: seat, era: state.era }
      : remoteDraft?.links !== undefined
        ? { links: remoteDraft.links, player: current, era: state.era }
        : null;
  const ghostBeerMatches = myTurn ? draft.beerMatches : (remoteDraft?.sell?.matches ?? []);

  const boardEl = (
    <div className="board-wrap" ref={boardWrapRef}>
      <BoardSvg
        state={state}
        highlights={myTurn ? draft.highlights : undefined}
        spotlight={spotlight}
        highlightSeat={highlightSeat}
        thinkingSeats={thinkingSeats}
        buildPreview={ghostBuild}
        dragSnapPreview={
          dragTile !== null && dragSnap !== null
            ? { ...dragSnap, industry: dragTile.ind, player: seat }
            : undefined
        }
        beerMatches={ghostBeerMatches.length > 0 ? ghostBeerMatches : undefined}
        linkPreview={ghostLinks}
        onSlotClick={myTurn ? handleSlotClick : undefined}
        onLinkClick={myTurn ? draft.clickLink : undefined}
        onMerchantClick={myTurn ? draft.clickMerchant : undefined}
        onMerchantBeerClick={myTurn ? draft.clickMerchantBeer : undefined}
      />
      {spotlight !== null ? (
        <div className="action-spotlight-banner" data-testid="action-spotlight">
          <span
            className="spotlight-dot"
            style={{ background: PLAYER_COLORS[spotlight.player] ?? '#7f8c8d' }}
          />
          {playerName(room ?? undefined, spotlight.player)}：{spotlight.text}
        </div>
      ) : null}
      {roundBanner !== null ? (
        <div className="round-banner" data-testid="round-banner">
          {roundBanner}
        </div>
      ) : null}
      {/* 宽屏:手牌叠在地图下缘,只露牌顶,悬停整张浮出;搜寻模式点手牌=选弃牌 */}
      {layoutWide && !touchLayout ? (
        <HandBar
          state={state}
          seat={seat}
          overlay
          selectedCard={selectedCard}
          onSelect={
            myTurn
              ? (id) => {
                  setTopAction(null);
                  store.selectCard(id === selectedCard ? null : id);
                }
              : undefined
          }
          handRaise={handRaise}
          scoutMode={
            myTurn && topAction === 'scout'
              ? { picks: draft.scoutPicks, onToggle: draft.toggleScoutCard }
              : null
          }
        />
      ) : null}
    </div>
  );
  const handEl = (
    <HandBar
      state={state}
      seat={seat}
      selectedCard={selectedCard}
      onSelect={
        myTurn
          ? (id) => store.selectCard(id === selectedCard ? null : id)
          : undefined
      }
    />
  );
  const actionEl = (
    <ActionBar
      myTurn={myTurn}
      waitingFor={playerName(room ?? undefined, turnHold ?? current)}
      selectedCard={myTurn ? selectedCard : null}
      hand={hand}
      draft={draft}
      state={state}
      turnHold={turnHold}
      seat={seat}
      canResetTurn={myTurn && state.actionsThisTurn > 0}
      onConfirm={() => {
        if (draft.resolved !== null) store.submitAction(draft.resolved);
      }}
      onCancel={draft.reset}
      onEndTurn={() => store.endTurn()}
      onResetTurn={() => store.resetTurn()}
    />
  );

  return (
    <div className={`game-screen${touchLayout ? ' mobile' : layoutWide ? ' wide' : ''}`}>
      {layoutWide || touchLayout ? null : (
      <header className="game-screen-head">
        {room !== null ? (
          <span className="game-room-code" data-testid="game-room-code">
            房间 {room.code}
          </span>
        ) : null}
        <button
          type="button"
          className="btn-ghost"
          data-testid="leave-game"
          onClick={() => setLeaveConfirmOpen(true)}
        >
          离开对局
        </button>
        <button type="button" className="btn-ghost" data-testid="export-game" title="导出对局记录(JSON,含种子与全部行动)" onClick={() => store.exportGame()}>
          导出
        </button>
        <span className="era-round" data-testid="era-round">{eraRoundText}</span>
        <button type="button" className="btn-ghost head-right" data-testid="open-prefs" onClick={() => setPrefsOpen(true)}>
          偏好设置
        </button>
        <button
          type="button"
          className="btn-ghost"
          data-testid="open-score-modal"
          onClick={() => scoreHistory.setOpen(true)}
        >
          分数构成
        </button>
        <button
          type="button"
          className="btn-ghost"
          data-testid="open-log-modal"
          onClick={() => setActionLogOpen(true)}
        >
          行动日志
        </button>
        <button
          type="button"
          className="btn-ghost"
          data-testid="open-hint"
          onClick={(e) => setHintAnchor(hintAnchor === null ? e.currentTarget.getBoundingClientRect() : null)}
        >
          提示卡
        </button>
      </header>
      )}
      {dragTile !== null && dragDef !== undefined ? (
        <img
          className="tile-drag-ghost"
          src={`${import.meta.env.BASE_URL}tiles/${dragTile.ind}-${dragDef.level}-${['purple', 'yellow', 'orange', 'teal'][seat] ?? 'purple'}.png`}
          alt=""
          style={{
            left: dragTile.x - dragTile.w / 2,
            top: dragTile.y - dragTile.h / 2,
            width: dragTile.w,
            height: dragTile.h,
          }}
        />
      ) : null}
      {/* 飞牌特效层:补牌/搜寻/百搭飞回,reset 时整层清空 */}
      {flights.map((f) => (
        <CardFlight
          key={f.id}
          img={f.img}
          from={f.from}
          to={f.to}
          onDone={() => setFlights((fs) => fs.filter((x) => x.id !== f.id))}
        />
      ))}
      {scoreHistory.open ? (
        <ScoreModal
          entries={scoreHistory.entries}
          state={state}
          room={room}
          onClose={() => scoreHistory.setOpen(false)}
        />
      ) : null}
      {hintAnchor !== null ? (
        <HintPopup
          playerCount={state.playerCount}
          anchor={hintAnchor}
          onClose={() => setHintAnchor(null)}
        />
      ) : null}
      {actionLogOpen ? (
        <ActionLogModal
          state={state}
          playedCards={playedCards}
          eraActions={eraActions}
          room={room ?? undefined}
          logStyle={logStyle}
          seatsOrder={fixedSeats}
          onClose={() => setActionLogOpen(false)}
        />
      ) : null}
      {leaveConfirmOpen ? (
        <div className="modal-backdrop" data-testid="leave-confirm" onClick={() => setLeaveConfirmOpen(false)}>
          <section className="score-modal leave-confirm-modal" onClick={(e) => e.stopPropagation()}>
            <header className="score-modal-head">
              <h3>离开对局</h3>
            </header>
            <p className="leave-confirm-text">确定要离开当前对局吗？</p>
            <div className="leave-confirm-actions">
              <button
                type="button"
                className="leave-confirm-danger"
                data-testid="leave-confirm-yes"
                onClick={() => {
                  setLeaveConfirmOpen(false);
                  store.leaveRoom();
                }}
              >
                离开
              </button>
              <button
                type="button"
                className="btn-ghost"
                data-testid="leave-confirm-no"
                onClick={() => setLeaveConfirmOpen(false)}
              >
                取消
              </button>
            </div>
          </section>
        </div>
      ) : null}
      {prefsOpen ? (
        <PrefsModal
          prefs={{ layoutWide, touchLayout, handRaise, stackView, logStyle }}
          onChange={(next) => {
            const nextTouch = next.touchLayout === true;
            setTouchLayoutState(nextTouch);
            setLayoutWideState(next.layoutWide);
            setHandRaise(next.handRaise);
            setStackView(next.stackView);
            storage?.setItem('brass-layout', nextTouch ? 'mobile' : next.layoutWide ? 'wide' : 'classic');
            storage?.setItem('brass-hand-raise', next.handRaise);
            storage?.setItem('brass-stack-view', next.stackView);
            storage?.setItem('brass-log-style', next.logStyle);
            setLogStyle(next.logStyle);
          }}
          onClose={() => setPrefsOpen(false)}
        />
      ) : null}
      {touchLayout && inspectSeat !== null ? (
        <div className="modal-backdrop mobile-sheet-backdrop" data-testid="mobile-player-sheet" onClick={() => setInspectSeat(null)}>
          <section className="score-modal mobile-player-sheet" onClick={(e) => e.stopPropagation()}>
            <header className="score-modal-head mobile-sheet-head">
              <div className="mobile-sheet-tabs">
                {fixedSeats.map((i) => (
                  <button
                    key={i}
                    type="button"
                    className={`mobile-sheet-tab${inspectSeat === i ? ' active' : ''}`}
                    onClick={() => setInspectSeat(i)}
                  >
                    <span className="mobile-hud-dot" style={{ background: PLAYER_COLORS[i] ?? '#7f8c8d' }} />
                    {i === seat ? '我' : playerName(room ?? undefined, i).replace(/（.*?）/, '')}
                  </button>
                ))}
              </div>
              <button type="button" className="modal-close" aria-label="关闭板块" onClick={() => setInspectSeat(null)}>
                ×
              </button>
            </header>
            <div className="mobile-mat-toolbar" role="tablist" aria-label="板块查看方式">
              <button
                type="button"
                data-testid="sheet-view-fit"
                className={`mobile-mat-mode${sheetView === 'fit' ? ' active' : ''}`}
                onClick={() => setSheetView('fit')}
              >
                全览版图
              </button>
              <button
                type="button"
                data-testid="sheet-view-zoom"
                className={`mobile-mat-mode${sheetView === 'zoom' ? ' active' : ''}`}
                onClick={() => setSheetView('zoom')}
              >
                🔍 放大拖动
              </button>
              <button
                type="button"
                data-testid="sheet-view-list"
                className={`mobile-mat-mode${sheetView === 'list' ? ' active' : ''}`}
                onClick={() => setSheetView('list')}
              >
                📋 清晰明细
              </button>
              {(() => {
                const p = state.players[inspectSeat];
                if (!p) return null;
                const inc = incomeLevelAt(p.incomeSpace);
                return (
                  <span className="mobile-mat-summary">
                    £{p.money} · 收入{inc >= 0 ? `+${inc}` : inc}(格{p.incomeSpace}) · {p.vp}分
                  </span>
                );
              })()}
            </div>
            <div className={`mobile-sheet-body view-${sheetView}`}>
              <PlayerBoard
                key={`${inspectSeat}-${sheetView}`}
                reasoning={reasoningFor(inspectSeat)}
                state={state}
                seat={inspectSeat}
                room={room ?? undefined}
                defaultOpen
                compact
                pulse={spotlight?.player === inspectSeat}
                activeTurn={highlightSeat === inspectSeat}
                hourglass={inspectSeat === hourglassSeat}
                timeStats={timeStats[inspectSeat]}
                buildStatus={inspectSeat === seat ? buildability : undefined}
                playedCards={playedCards[inspectSeat] ?? []}
                eraActions={eraActions[inspectSeat] ?? []}
                roundNow={roundNow}
                turnHold={turnHold}
                stackView={sheetView === 'list' ? 'list' : 'mat'}
                developPicks={inspectSeat === seat ? [...draft.developPicks, ...(draft.bonusDevelop !== null ? [draft.bonusDevelop] : [])] : undefined}
                buildPicks={inspectSeat === seat && draft.buildPreview !== null ? [draft.buildPreview.industry] : undefined}
              />
            </div>
          </section>
        </div>
      ) : null}
      {touchLayout && mobileMenuOpen ? (
        <div className="modal-backdrop" data-testid="mobile-menu-modal" onClick={() => setMobileMenuOpen(false)}>
          <section className="score-modal mobile-menu-modal" onClick={(e) => e.stopPropagation()}>
            <header className="score-modal-head">
              <h3>{room !== null ? `对局菜单 · ${room.code}` : '对局菜单'}</h3>
              <button type="button" className="modal-close" onClick={() => setMobileMenuOpen(false)}>
                ×
              </button>
            </header>
            <div className="mobile-menu-grid">
              <button type="button" className="btn-ghost" onClick={() => { setMobileMenuOpen(false); setActionLogOpen(true); }}>
                行动日志
              </button>
              <button type="button" className="btn-ghost" onClick={() => { setMobileMenuOpen(false); scoreHistory.setOpen(true); }}>
                分数构成
              </button>
              <button type="button" className="btn-ghost" onClick={() => { setMobileMenuOpen(false); setPrefsOpen(true); }}>
                偏好设置
              </button>
              <button type="button" className="btn-ghost" onClick={(e) => { setMobileMenuOpen(false); setHintAnchor(e.currentTarget.getBoundingClientRect()); }}>
                提示卡
              </button>
              <button type="button" className="btn-ghost" onClick={() => { setMobileMenuOpen(false); store.exportGame(); }}>
                导出棋谱 JSON
              </button>
              <button type="button" className="leave-confirm-danger" onClick={() => { setMobileMenuOpen(false); setLeaveConfirmOpen(true); }}>
                离开对局
              </button>
              {pwaStatus !== undefined ? (
                <div className="mobile-menu-pwa" data-testid="mobile-menu-pwa">
                  <span className="pwa-version-badge" title="当前应用版本">
                    {pwaStatus.appVersion !== null ? `v${pwaStatus.appVersion.slice(0, 7)}` : '版本未知'}
                  </span>
                  {pwaStatus.cacheState !== 'unsupported' && pwaStatus.online ? (
                    <button
                      type="button"
                      className="btn-ghost"
                      data-testid="pwa-check-update"
                      disabled={pwaStatus.checkingUpdate}
                      onClick={() => void pwaStatus.checkForUpdate()}
                    >
                      {pwaStatus.checkingUpdate ? '检查中…' : '检查更新'}
                    </button>
                  ) : null}
                  {pwaStatus.updateReady ? (
                    <button
                      type="button"
                      className="pwa-update-apply"
                      data-testid="mobile-menu-apply"
                      onClick={pwaStatus.applyUpdate}
                    >
                      立即更新
                    </button>
                  ) : null}
                  {pwaStatus.updateHint !== null ? (
                    <span className="pwa-update-hint">{pwaStatus.updateHint}</span>
                  ) : null}
                </div>
              ) : null}
            </div>
          </section>
        </div>
      ) : null}
      {gameOver !== null ? (
        <p className="game-over" data-testid="game-over">
          对局结束——胜者：{gameOver.winner.map((w) => playerName(room ?? undefined, w)).join('、')}
          （{gameOver.finalScores.join(' / ')} 分）
        </p>
      ) : null}
      {touchLayout ? (
        <div className="mobile-shell" data-testid="mobile-shell">
          <header className="mobile-hud">
            <span className="mobile-era-pill" data-testid="era-round">
              {state.era === 'canal' ? '运河' : '铁路'} {Math.min(roundNow, eraTotal)}/{eraTotal}
            </span>
            <div className="mobile-players-strip" role="list" aria-label="玩家状态（点击查看板块）">
              {state.turnOrder.map((i) => {
                const p = state.players[i];
                const inc = p ? incomeLevelAt(p.incomeSpace) : 0;
                const isActive = highlightSeat === i;
                const isThinking = thinkingSeats.includes(i);
                return (
                  <button
                    key={i}
                    type="button"
                    data-testid={`mobile-player-pill-${i}`}
                    className={`mobile-player-pill${isActive ? ' active' : ''}${isThinking ? ' thinking' : ''}${i === seat ? ' self' : ''}`}
                    onClick={() => setInspectSeat(i)}
                  >
                    <span className="mobile-hud-dot" style={{ background: PLAYER_COLORS[i] ?? '#7f8c8d' }} />
                    <span className="mobile-pill-name">{i === seat ? '我' : playerName(room ?? undefined, i).replace(/（.*?）/, '')}</span>
                    <span className="mobile-pill-stats">
                      £{p?.money ?? 0}·{inc >= 0 ? `+${inc}` : inc}·{p?.vp ?? 0}分
                    </span>
                  </button>
                );
              })}
            </div>
            <button
              type="button"
              className="btn-ghost mobile-menu-btn"
              data-testid="mobile-menu-open"
              aria-label="对局菜单"
              onClick={() => setMobileMenuOpen(true)}
            >
              ☰
            </button>
          </header>

          <main className="mobile-map-stage">
            <AIIndicator room={room ?? undefined} thinkingSeats={thinkingSeats} />
            <div className="mobile-zoom-controls" aria-label="地图缩放">
              <button
                type="button"
                className="mobile-zoom-btn"
                data-testid="map-zoom-in"
                aria-label="放大地图"
                onClick={() => setMapZoom((z) => Math.min(2.4, Math.round((z + 0.35) * 100) / 100))}
              >
                ＋
              </button>
              <button
                type="button"
                className="mobile-zoom-btn"
                data-testid="map-zoom-out"
                aria-label="缩小地图"
                onClick={() => setMapZoom((z) => Math.max(1, Math.round((z - 0.35) * 100) / 100))}
              >
                －
              </button>
              {mapZoom > 1.01 ? (
                <button
                  type="button"
                  className="mobile-zoom-btn mobile-zoom-reset"
                  data-testid="map-zoom-reset"
                  onClick={() => setMapZoom(1)}
                >
                  {mapZoom.toFixed(1)}×
                </button>
              ) : null}
            </div>
            <div className="mobile-map-scroll">
              <div
                className="mobile-map-canvas"
                style={mapZoom > 1.01 ? { width: `${Math.round(mapZoom * 100)}%`, maxWidth: 'none' } : undefined}
              >
                {boardEl}
              </div>
            </div>
          </main>

          <footer className="mobile-dock">
            <div className="mobile-action-dock">
              <MobileActionBar
                myTurn={myTurn}
                waitingFor={playerName(room ?? undefined, turnHold ?? current)}
                selectedCard={myTurn ? selectedCard : null}
                hand={hand}
                legalActions={myTurn ? legalActions : NO_ACTIONS}
                draft={draft}
                state={state}
                turnHold={turnHold}
                seat={seat}
                canResetTurn={myTurn && state.actionsThisTurn > 0}
                active={topAction}
                onActiveChange={setTopAction}
                onClearCard={() => store.selectCard(null)}
                onRequestExpandHand={() => setHandExpanded(true)}
                onConfirm={() => {
                  if (draft.resolved !== null) store.submitAction(draft.resolved);
                }}
                onCancel={draft.reset}
                onEndTurn={() => store.endTurn()}
                onResetTurn={() => store.resetTurn()}
              />
            </div>
            <div className={`mobile-hand-dock${handExpanded ? ' expanded' : ' collapsed'}`}>
              <div className="mobile-hand-bar-head">
                <button
                  type="button"
                  className="btn-ghost mobile-dock-chip"
                  data-testid="mobile-my-mat"
                  onClick={() => setInspectSeat(seat)}
                >
                  我的板块
                </button>
                <button
                  type="button"
                  className="btn-ghost mobile-dock-chip"
                  data-testid="mobile-toggle-hand"
                  onClick={() => setHandExpanded((v) => !v)}
                >
                  手牌 ({hand.length}) {handExpanded ? '▾ 收起' : '▴ 展开'}
                </button>
                {selectedCard !== null ? (
                  <span className="mobile-selected-pill">
                    已选：{(() => {
                      const c = hand.find((x) => x.id === selectedCard);
                      return c ? cardName(c) : '';
                    })()}
                  </span>
                ) : null}
              </div>
              {handExpanded ? (
                <div className="mobile-hand-scroll">
                  <HandBar
                    state={state}
                    seat={seat}
                    selectedCard={selectedCard}
                    onSelect={
                      myTurn
                        ? (id) => {
                            setTopAction(null);
                            store.selectCard(id === selectedCard ? null : id);
                          }
                        : undefined
                    }
                    scoutMode={
                      myTurn && topAction === 'scout'
                        ? { picks: draft.scoutPicks, onToggle: draft.toggleScoutCard }
                        : null
                    }
                  />
                </div>
              ) : null}
            </div>
          </footer>
        </div>
      ) : layoutWide ? (
        <>
        <div className="wide-topline">
          <div className="wide-topline-left">
            {room !== null ? (
              <span className="game-room-code" data-testid="game-room-code">房间 {room.code}</span>
            ) : null}
            <button type="button" className="btn-ghost" data-testid="leave-game" onClick={() => setLeaveConfirmOpen(true)}>
              离开对局
            </button>
            <button type="button" className="btn-ghost" data-testid="export-game" title="导出对局记录(JSON,含种子与全部行动)" onClick={() => store.exportGame()}>
              导出
            </button>
            <span className="era-round" data-testid="era-round">{eraRoundText}</span>
          </div>
          <TopActionBar
            myTurn={myTurn}
            waitingFor={playerName(room ?? undefined, turnHold ?? current)}
            selectedCard={myTurn ? selectedCard : null}
            hand={hand}
            draft={draft}
            state={state}
            turnHold={turnHold}
            seat={seat}
            canResetTurn={myTurn && state.actionsThisTurn > 0}
            active={topAction}
            onActiveChange={setTopAction}
            onConfirm={() => {
              if (draft.resolved !== null) store.submitAction(draft.resolved);
            }}
            onCancel={draft.reset}
            onEndTurn={() => store.endTurn()}
            onResetTurn={() => store.resetTurn()}
          />
          <div className="wide-util-row">
            <button type="button" className="btn-ghost" data-testid="open-prefs" onClick={() => setPrefsOpen(true)}>
              偏好设置
            </button>
            <button type="button" className="btn-ghost" data-testid="open-score-modal" onClick={() => scoreHistory.setOpen(true)}>
              分数构成
            </button>
            <button type="button" className="btn-ghost" data-testid="open-log-modal" onClick={() => setActionLogOpen(true)}>
              行动日志
            </button>
            <button
            type="button"
            className="btn-ghost"
            data-testid="open-hint"
            onClick={(e) => setHintAnchor(hintAnchor === null ? e.currentTarget.getBoundingClientRect() : null)}
            >
            提示卡
            </button>
          </div>
        </div>
        <div className="wide-grid">
          <aside className="wide-col wide-col-left">
            {fixedSeats.slice(0, Math.ceil(fixedSeats.length / 2)).map((i) => (
              <div key={i} className="wide-seat" ref={i === seat ? selfBoardRef : undefined}>
                <PlayerBoard reasoning={reasoningFor(i)} state={state} seat={i} room={room ?? undefined} defaultOpen pulse={spotlight?.player === i} activeTurn={highlightSeat === i} hourglass={i === hourglassSeat} timeStats={timeStats[i]} compact buildStatus={i === seat ? buildability : undefined} playedCards={playedCards[i] ?? []} eraActions={eraActions[i] ?? []} roundNow={roundNow} turnHold={turnHold} onTileDragStart={i === seat ? onTileDragStart : undefined} hiddenTopInd={i === seat ? (dragTile?.ind ?? null) : undefined} stackView={stackView} developPicks={i === seat ? [...draft.developPicks, ...(draft.bonusDevelop !== null ? [draft.bonusDevelop] : [])] : undefined} buildPicks={i === seat && draft.buildPreview !== null ? [draft.buildPreview.industry] : undefined} developBinRef={i === seat ? developBinRef : undefined} />
              </div>
            ))}
          </aside>
          <div className="wide-center">
            <AIIndicator room={room ?? undefined} thinkingSeats={thinkingSeats} />
            {boardEl}
          </div>
          <aside className="wide-col wide-col-right">
            {fixedSeats.slice(Math.ceil(fixedSeats.length / 2)).map((i) => (
              <div key={i} className="wide-seat" ref={i === seat ? selfBoardRef : undefined}>
                <PlayerBoard reasoning={reasoningFor(i)} state={state} seat={i} room={room ?? undefined} defaultOpen pulse={spotlight?.player === i} activeTurn={highlightSeat === i} hourglass={i === hourglassSeat} timeStats={timeStats[i]} compact buildStatus={i === seat ? buildability : undefined} playedCards={playedCards[i] ?? []} eraActions={eraActions[i] ?? []} roundNow={roundNow} turnHold={turnHold} onTileDragStart={i === seat ? onTileDragStart : undefined} hiddenTopInd={i === seat ? (dragTile?.ind ?? null) : undefined} stackView={stackView} developPicks={i === seat ? [...draft.developPicks, ...(draft.bonusDevelop !== null ? [draft.bonusDevelop] : [])] : undefined} buildPicks={i === seat && draft.buildPreview !== null ? [draft.buildPreview.industry] : undefined} developBinRef={i === seat ? developBinRef : undefined} />
              </div>
            ))}
          </aside>
        </div>
        </>
      ) : (
        <>
          <div className="player-boards">
            {seatsBefore.map((i) => (
              <PlayerBoard key={i} reasoning={reasoningFor(i)} state={state} seat={i} room={room ?? undefined} defaultOpen={false} pulse={spotlight?.player === i} hourglass={i === hourglassSeat} timeStats={timeStats[i]} buildStatus={i === seat ? buildability : undefined} playedCards={playedCards[i] ?? []} />
            ))}
          </div>
          <AIIndicator room={room ?? undefined} thinkingSeats={thinkingSeats} />
          {boardEl}
          {handEl}
          {actionEl}
          <PlayerBoard reasoning={reasoningFor(seat)} state={state} seat={seat} room={room ?? undefined} defaultOpen pulse={spotlight?.player === seat} hourglass={seat === hourglassSeat} timeStats={timeStats[seat]} buildStatus={buildability} playedCards={playedCards[seat] ?? []} />
          {seatsAfter.length > 0 ? (
            <div className="player-boards player-boards-after">
              {seatsAfter.map((i) => (
                <PlayerBoard key={i} reasoning={reasoningFor(i)} state={state} seat={i} room={room ?? undefined} defaultOpen={false} pulse={spotlight?.player === i} hourglass={i === hourglassSeat} timeStats={timeStats[i]} buildStatus={i === seat ? buildability : undefined} playedCards={playedCards[i] ?? []} />
              ))}
            </div>
          ) : null}
        </>
      )}
      {layoutWide || touchLayout ? null : <LogPanel log={displayLog} room={room ?? undefined} />}
      {/* 误点非法槽位的规则原因气泡:非阻塞、自动消失、再点刷新内容与计时器 */}
      {ruleToast !== null ? (
        <div className="board-rule-toast" data-testid="board-rule-toast" role="status" key={ruleToast.n}>
          <span className="board-rule-toast-icon" aria-hidden="true">⚠</span>
          <span className="board-rule-toast-text">{ruleToast.text}</span>
          <button
            type="button"
            className="board-rule-toast-close"
            aria-label="关闭规则提示"
            onClick={() => setRuleToast(null)}
          >
            ×
          </button>
        </div>
      ) : null}
    </div>
  );
}

export function GameScreen({
  store,
  pwaStatus,
}: {
  store: GameStore;
  pwaStatus?: PwaStatus | undefined;
}): ReactElement {
  const s = useGameStore(store);
  if (s.snapshot === null || s.seat === null) {
    return (
      <p className="status" data-testid="no-snapshot">
        等待对局快照…
      </p>
    );
  }
  return (
    <GameBoard
      store={store}
      pwaStatus={pwaStatus}
      state={s.snapshot}
      seat={s.seat}
      legalActions={s.legalActions}
      selectedCard={s.selectedCard}
      room={s.room}
      log={s.log}
      thinkingSeats={s.thinkingSeats}
      gameOver={s.gameOver}
      turnHold={s.turnHold}
      roundBreak={s.roundBreak}
      seq={s.seq}
      fixedSeats={s.fixedSeats ?? s.snapshot.turnOrder}
      remoteDrafts={s.remoteDrafts}
      resetNotice={s.resetNotice}
      playedCards={s.playedCards}
      eraActions={s.eraActions}
    />
  );
}
