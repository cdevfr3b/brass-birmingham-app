/**
 * 行动交互纯函数（M2 Task 11）：legalActions → 可点目标映射 + 参数逐步收窄匹配。
 *
 * 核心不变量：所有 match* 函数返回入参 legalActions/candidates 数组里的**同一个
 * Action 对象**（绝不新构造）——engine 对 scout cardIds 做有序逐元素比较、sell 只
 * 枚举"单块/全集"，新构造的 Action 会被判 illegal-action。参数收集 = 逐步缩小
 * legalActions 子集，最后取唯一匹配项。
 *
 * 枚举形态假设（均有真实枚举 fixture 测试背书，见 interactions.test.ts）：
 * - scout：手牌全部 C(n,3) 组合，cardIds 按手牌下标 i<j<k 升序——用户乱序选 3 张后
 *   按手牌序排序再匹配。
 * - develop：removals 按产业规范化序（INDUSTRY_ORDER）升序——用户乱序选后排序匹配。
 * - network：双轨 links 为有序对（放置顺序），两种顺序分别枚举——点击顺序即放置顺序。
 * - sell：单块全枚举 + "可卖全集"至多一个（sales.length >= 2）。
 */
import {
  LINKS,
  LOCATIONS,
  MERCHANTS,
  coalSources,
  consumeCoal,
  firstLocationEndpoint,
  ironSources,
  merchantHasUsableBarrel,
  reachableFrom,
} from '@brass/engine';
import type {
  Action,
  BeerSourceRef,
  Card,
  GameState,
  IndustryType,
  LocationId,
  MerchantId,
  MerchantTile,
  PlayerIndex,
  ResourceSourceRef,
} from '@brass/engine';
import type { FilteredState } from '@brass/protocol';
import type { SlotRef } from '../board/BoardSvg';
import {
  industryName,
  locationName as displayLocationName,
  merchantName,
  nodeName,
} from './display';

export type BuildAction = Extract<Action, { type: 'build' }>;
export type NetworkAction = Extract<Action, { type: 'network' }>;
export type DevelopAction = Extract<Action, { type: 'develop' }>;
export type SellAction = Extract<Action, { type: 'sell' }>;

/** 产业规范化顺序（与 engine develop.ts / sell.ts 的 INDUSTRY_ORDER 一致）。 */
export const INDUSTRY_ORDER: readonly IndustryType[] = [
  'cotton',
  'manufacturer',
  'pottery',
  'coal',
  'iron',
  'brewery',
];

function industryRank(ind: IndustryType): number {
  return INDUSTRY_ORDER.indexOf(ind);
}

/** 选中手牌后的候选子集；scout 无 cardId 字段，按 cardIds 包含匹配。 */
export function actionsForCard(legalActions: readonly Action[], cardId: string): Action[] {
  return legalActions.filter((a) =>
    a.type === 'scout' ? a.cardIds.includes(cardId) : a.cardId === cardId,
  );
}

export interface ActionTargets {
  /** build 目标城市 + sell 板块所在城市。 */
  locations: Set<LocationId>;
  /** network 候选涉及的全部边下标。 */
  links: Set<number>;
  /** build：城市 → 可建产业（去重，按规范化序）。 */
  industries: Map<LocationId, IndustryType[]>;
}

/** 选中手牌后棋盘上可点目标（build/sell 城市、network 边、build 各城市产业）。 */
export function targetsFor(
  selectedCard: string | null,
  legalActions: readonly Action[],
): ActionTargets {
  const targets: ActionTargets = {
    locations: new Set(),
    links: new Set(),
    industries: new Map(),
  };
  if (selectedCard === null) return targets;
  for (const a of actionsForCard(legalActions, selectedCard)) {
    switch (a.type) {
      case 'build': {
        targets.locations.add(a.location);
        const list = targets.industries.get(a.location) ?? [];
        if (!list.includes(a.industry)) {
          list.push(a.industry);
          list.sort((x, y) => industryRank(x) - industryRank(y));
          targets.industries.set(a.location, list);
        }
        break;
      }
      case 'network':
        for (const l of a.links) targets.links.add(l);
        break;
      case 'sell':
        for (const s of a.sales) targets.locations.add(s.location);
        break;
      default:
        break;
    }
  }
  return targets;
}

/**
 * 严格落点判断（官方「单图标槽优先」，规则书 p.9）：该空槽是否真能落入
 * `industry` 板块。用于**高亮展示与自动预览**，绝不放宽：
 * - 槽印刷图标须包含该产业且仍为空；
 * - 同城仍有该产业的空单图标槽时，双图标槽不得落入（也不得高亮）；
 * - 运河时代同城已有己方板块时不得新增空槽（每城限 1 块）。
 * 带城市级回退的 placeableBuildsAt 只保留给点击容错，不用于高亮。
 */
export function canLandBuildAt(
  state: FilteredState,
  seat: PlayerIndex,
  location: LocationId,
  slotIndex: number,
  industry: IndustryType,
): boolean {
  const slotDefs = LOCATIONS[location]?.slots;
  const placed = state.board.slots[location];
  if (!slotDefs || !placed) return false;
  const slot = slotDefs[slotIndex];
  if (slot === undefined || !slot.industries.includes(industry)) return false;
  if (placed[slotIndex] !== null && placed[slotIndex] !== undefined) return false;
  // 运河时代每城限 1 块:同城已有己方板块时只能改建,不能落空槽
  if (state.era === 'canal' && placed.some((t) => t !== null && t.player === seat)) return false;
  // 单图标槽优先:同城仍有该产业的空单图标槽 → 双图标槽不可落
  if (slot.industries.length === 2) {
    const singleIconEmpty = slotDefs.some(
      (sd, i) =>
        sd.industries.length === 1 && sd.industries.includes(industry) && placed[i] === null,
    );
    if (singleIconEmpty) return false;
  }
  return true;
}

/**
 * build 目标展开到槽位：城市内印刷产业命中且**仍为空**的槽位——但仅当引擎规范化
 * 落点（resolveBuildSlot）也是空槽放置时。若规范化落点是改建（己方/对手已占槽，
 * 如运河时代同城已有己方板块时唯一合法解是改建自己的低级板块），空槽一律不高亮，
 * 改建目标由 overbuildSlotTargets 单独圈出。
 * 每个候选槽再经 canLandBuildAt 严格过滤（单图标槽优先），避免同城空单图标槽
 * 存在时误高亮双图标槽。
 * （engine 保证 (location, industry) 对全合法，具体槽位由 engine 定；此处只做高亮。）
 */
export function buildSlotTargets(
  state: FilteredState,
  seat: PlayerIndex,
  targets: ActionTargets,
): SlotRef[] {
  const seen = new Set<string>();
  const out: SlotRef[] = [];
  for (const [location, industries] of targets.industries) {
    const def = LOCATIONS[location];
    const placed = state.board.slots[location];
    if (!def || !placed) continue;
    for (const ind of industries) {
      const tileDef = state.players[seat]?.tiles.find((t) => t.industry === ind);
      if (tileDef === undefined) continue;
      const resolved = resolveBuildSlot(state, seat, location, ind, tileDef.level);
      if (resolved === null) continue;
      // 规范化落点已被占用 → 改建情形：空槽不高亮（否则误导为可在同城新造）
      if (placed[resolved.slotIndex] !== null && placed[resolved.slotIndex] !== undefined) {
        continue;
      }
      for (let slotIndex = 0; slotIndex < def.slots.length; slotIndex += 1) {
        if (!canLandBuildAt(state, seat, location, slotIndex, ind)) continue;
        const key = `${location}:${slotIndex}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({ location, slotIndex });
      }
    }
  }
  return out;
}

/** sell 高亮槽位：直接取候选 sales 的 (location, slotIndex)（去重）。 */
export function sellSlotTargets(candidates: readonly Action[]): SlotRef[] {
  const seen = new Set<string>();
  const out: SlotRef[] = [];
  for (const a of candidates) {
    if (a.type !== 'sell') continue;
    for (const s of a.sales) {
      const key = `${s.location}${s.slotIndex}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ location: s.location, slotIndex: s.slotIndex });
    }
  }
  return out;
}

/** 点击槽位后的 build 候选：行动城市一致且槽位印刷产业包含行动产业。 */
export function buildCandidatesAt(
  candidates: readonly Action[],
  location: LocationId,
  slotIndex: number,
): BuildAction[] {
  const slot = LOCATIONS[location]?.slots[slotIndex];
  if (!slot) return [];
  return candidates.filter(
    (a): a is BuildAction =>
      a.type === 'build' && a.location === location && slot.industries.includes(a.industry),
  );
}

/**
 * 引擎 resolveSlot 的客户端复刻(build.ts 同一规范化):预览落槽必须与实际结算一致——
 * ①对手煤/铁厂 overbuild(全图含市场该类方块为 0,运河时代同地有己方板块时禁)
 * ②空槽:先单图标槽、后双图标槽(官方槽位序;运河时代同地有己方板块时禁新增)
 * ③己方 overbuild:同产业等级最低(并列槽位序)
 * 规则书 p.9:"If possible, place it on a space displaying only that industry's icon."
 */
export function resolveBuildSlot(
  state: FilteredState,
  player: PlayerIndex,
  location: LocationId,
  industry: IndustryType,
  defLevel: number,
): SlotRef | null {
  const slotDefs = LOCATIONS[location]?.slots;
  const placed = state.board.slots[location];
  if (!slotDefs || !placed) return null;

  const canalBlocked =
    state.era === 'canal' && placed.some((t) => t !== null && t.player === player);

  const globalCubes = (ind: 'coal' | 'iron'): number => {
    let n = ind === 'coal' ? state.coalMarket : state.ironMarket;
    for (const slots of Object.values(state.board.slots)) {
      for (const t of slots) {
        if (t && t.tile.industry === ind) n += t.resources;
      }
    }
    return n;
  };

  // 1. 对手 overbuild
  if (!canalBlocked && (industry === 'coal' || industry === 'iron') && globalCubes(industry) === 0) {
    for (let i = 0; i < slotDefs.length; i++) {
      if (!slotDefs[i]!.industries.includes(industry)) continue;
      const t = placed[i];
      if (t && t.player !== player && t.tile.industry === industry && t.tile.level < defLevel) {
        return { location, slotIndex: i };
      }
    }
  }

  // 2. 空槽:先单图标,后双图标
  if (!canalBlocked) {
    for (const dual of [false, true]) {
      for (let i = 0; i < slotDefs.length; i++) {
        const sd = slotDefs[i]!;
        if ((sd.industries.length === 2) !== dual) continue;
        if (!sd.industries.includes(industry)) continue;
        if (placed[i] === null) return { location, slotIndex: i };
      }
    }
  }

  // 3. 己方 overbuild:同产业、等级严格更低;多块取等级最低(并列槽位序)
  let best: { slotIndex: number; level: number } | null = null;
  for (let i = 0; i < slotDefs.length; i++) {
    if (!slotDefs[i]!.industries.includes(industry)) continue;
    const t = placed[i];
    if (!t || t.player !== player || t.tile.industry !== industry || t.tile.level >= defLevel) {
      continue;
    }
    if (!best || t.tile.level < best.level) best = { slotIndex: i, level: t.tile.level };
  }
  if (best) return { location, slotIndex: best.slotIndex };
  return null;
}

/**
 * 己方改建目标槽位:候选 build 经 resolveBuildSlot 规范化后落在"有己方板块"的槽
 * (同产业更低级被覆盖,规则书 §6.2)。按钮流(产业预选后)高亮与拖拽改建共用。
 */
export function overbuildSlotTargets(
  state: FilteredState,
  seat: PlayerIndex,
  candidates: readonly Action[],
): SlotRef[] {
  const out: SlotRef[] = [];
  const seen = new Set<string>();
  for (const a of candidates) {
    if (a.type !== 'build') continue;
    const def = state.players[seat]?.tiles.find((t) => t.industry === a.industry);
    if (def === undefined) continue;
    const target = resolveBuildSlot(state, seat, a.location, a.industry, def.level);
    if (target === null) continue;
    const placed = state.board.slots[target.location]?.[target.slotIndex];
    if (placed === null || placed === undefined || placed.player !== seat) continue;
    const key = `${target.location}:${target.slotIndex}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(target);
  }
  return out;
}

/** 该 build 行动规范化后是否为"己方改建"(覆盖自己更低级板块)。 */
export function isOwnOverbuild(state: FilteredState, seat: PlayerIndex, action: BuildAction): boolean {
  const def = state.players[seat]?.tiles.find((t) => t.industry === action.industry);
  if (def === undefined) return false;
  const target = resolveBuildSlot(state, seat, action.location, action.industry, def.level);
  if (target === null) return false;
  const placed = state.board.slots[target.location]?.[target.slotIndex];
  return placed !== null && placed !== undefined && placed.player === seat;
}

/** build 行动文案:己方改建加「改建」前缀,其余同 describeAction。 */
export function buildActionLabel(state: FilteredState, seat: PlayerIndex, action: Action): string {
  if (action.type === 'build' && isOwnOverbuild(state, seat, action)) {
    return `改建 ${industryName(action.industry)} @ ${locationName(action.location)}`;
  }
  return describeAction(action);
}

/** 点击槽位后的 sell 单卖候选：sales[0] 对应该槽位（单卖 sales 长度恒为 1）。 */export function sellCandidatesAt(
  candidates: readonly Action[],
  location: LocationId,
  slotIndex: number,
): SellAction[] {
  return candidates.filter(
    (a): a is SellAction =>
      a.type === 'sell' &&
      a.sales.length === 1 &&
      a.sales[0]?.location === location &&
      a.sales[0]?.slotIndex === slotIndex,
  );
}

export interface NetworkMatch {
  /** 与已点序列完全相等的唯一候选（无则 null）。 */
  exact: NetworkAction | null;
  /** 是否存在以已点序列为前缀的更长候选（可继续点第二条）。 */
  canExtend: boolean;
  /** 已点序列是否仍是某候选的前缀（无效点击不应入序列）。 */
  valid: boolean;
}

function linksStartWith(a: NetworkAction, prefix: readonly number[]): boolean {
  return (
    a.links.length >= prefix.length && prefix.every((v, k) => a.links[k] === v)
  );
}

/** network 序列匹配：点击顺序 = 放置顺序（双轨有序对）。 */
export function matchNetwork(
  candidates: readonly Action[],
  picked: readonly number[],
): NetworkMatch {
  const nets = candidates.filter((a): a is NetworkAction => a.type === 'network');
  const withPrefix = nets.filter((a) => linksStartWith(a, picked));
  const exact = withPrefix.find((a) => a.links.length === picked.length) ?? null;
  return {
    exact,
    canExtend: withPrefix.some((a) => a.links.length > picked.length),
    valid: withPrefix.length > 0,
  };
}

/** 当前可继续点的边集合（network 高亮用；picked 为空时为所有候选首边）。 */
export function extendableLinks(
  candidates: readonly Action[],
  picked: readonly number[],
): Set<number> {
  const out = new Set<number>();
  for (const a of candidates) {
    if (a.type !== 'network') continue;
    if (!linksStartWith(a, picked)) continue;
    const next = a.links[picked.length];
    if (next !== undefined) out.add(next);
  }
  return out;
}

/** develop 可选产业：出现在任一候选 removals 中，按规范化序。 */
export function developOptions(candidates: readonly Action[]): IndustryType[] {
  const seen = new Set<IndustryType>();
  for (const a of candidates) {
    if (a.type !== 'develop') continue;
    for (const ind of a.removals) seen.add(ind);
  }
  return INDUSTRY_ORDER.filter((ind) => seen.has(ind));
}

/** 同产业双研发可选的产业：存在 [x, x] 候选（engine develop.ts doubleSameIndustryOk）。 */
export function developDoubles(candidates: readonly Action[]): Set<IndustryType> {
  const out = new Set<IndustryType>();
  for (const a of candidates) {
    if (a.type !== 'develop') continue;
    const [r0, r1] = a.removals;
    if (a.removals.length === 2 && r0 !== undefined && r0 === r1) out.add(r0);
  }
  return out;
}

/** removals 规范化排序（INDUSTRY_ORDER 升序；同产业双块保持相邻）。 */
export function normalizeRemovals(picks: readonly IndustryType[]): IndustryType[] {
  return [...picks].sort((x, y) => industryRank(x) - industryRank(y));
}

/** develop 精确匹配：规范化后逐元素相等，返回候选数组中的原对象。 */
export function matchDevelop(
  candidates: readonly Action[],
  picks: readonly IndustryType[],
): DevelopAction | null {
  if (picks.length === 0) return null;
  const want = normalizeRemovals(picks);
  return (
    candidates.filter((a): a is DevelopAction => a.type === 'develop').find(
      (a) => a.removals.length === want.length && a.removals.every((v, k) => v === want[k]),
    ) ?? null
  );
}

export interface SellOptions {
  /** 单块销售全枚举（板块 × 商人位 × useMerchantBeer）。 */
  singles: SellAction[];
  /** "可卖全集"多块行动（枚举至多一个，sales.length >= 2）。 */
  fullSet: SellAction | null;
}

export function sellOptions(candidates: readonly Action[]): SellOptions {
  const singles: SellAction[] = [];
  let fullSet: SellAction | null = null;
  for (const a of candidates) {
    if (a.type !== 'sell') continue;
    if (a.sales.length === 1) singles.push(a);
    // 多块取**最长**销售集：engine 枚举序为"最大可卖集合"在前、其后是全部
    // "减一"子集，简单覆写会让一键推荐停留在 2 块子集而漏掉 3 块最大集。
    else if (fullSet === null || a.sales.length > fullSet.sales.length) fullSet = a;
  }
  return { singles, fullSet };
}

/**
 * scout 匹配：用户任意顺序选 3 张 → 按手牌下标升序（枚举的 i<j<k 序）排序后
 * 逐元素相等匹配，返回 legalActions 中的原对象。不足 3 张或含非手牌 id 返回 null。
 */
export function matchScout(
  legalActions: readonly Action[],
  hand: readonly Card[],
  pickedIds: readonly string[],
): Action | null {
  if (pickedIds.length !== 3) return null;
  const indexOf = new Map(hand.map((c, i) => [c.id, i] as const));
  const indices: number[] = [];
  for (const id of pickedIds) {
    const i = indexOf.get(id);
    if (i === undefined) return null;
    indices.push(i);
  }
  indices.sort((a, b) => a - b);
  const want = indices.map((i) => hand[i]!.id);
  return (
    legalActions.find(
      (a) => a.type === 'scout' && a.cardIds.every((v, k) => v === want[k]),
    ) ?? null
  );
}

/** 城市显示名（未知 id 原样）。 */
function locationName(location: string): string {
  return displayLocationName(location);
}

/** 连接边一句话：两端点名（含商人位中文名）。 */
function linkName(linkIndex: number): string {
  const l = LINKS[linkIndex];
  if (!l) return `#${linkIndex}`;
  return `${nodeName(l.a)}—${nodeName(l.b)}`;
}

/** 行动一句话描述（ActionBar 确认区 / 待选列表）。 */
export function describeAction(action: Action): string {
  switch (action.type) {
    case 'build':
      return `建造 ${industryName(action.industry)} @ ${locationName(action.location)}`;
    case 'network':
      return `连接 ${action.links.map(linkName).join(' + ')}`;
    case 'develop':
      return `研发移除 ${action.removals.map(industryName).join(' + ')}`;
    case 'sell':
      return `出售 ×${action.sales.length}：${action.sales
        .map(
          (s) =>
            `${locationName(s.location)}→${merchantName(s.merchant)}${s.useMerchantBeer ? '（用商人啤酒）' : ''}`,
        )
        .join('，')}`;
    case 'loan':
      return '贷款 £30（收入 −3 级）';
    case 'scout':
      return '搜寻：弃 3 张换百搭·城市 + 百搭·产业';
    case 'pass':
      return '过';
  }
}

/**
 * 各产业当前可建性标注（玩家面板明细行用,brassforge 同款"✓ 可建造/缺……"）:
 * - 板块已用尽:该产业面板堆叠已空;
 * - ✓ 可建造:legalActions 中存在该产业的 build(已有可用的牌+资源+槽位);
 * - 还需 £N:面板顶板块现金成本超过当前现金;
 * - 暂不可建:其余(无匹配空槽/不在网络内/缺煤铁——精确归因需引擎支持,先给兜底)。
 */
export function buildabilityFor(
  state: FilteredState,
  seat: PlayerIndex,
  legalActions: readonly Action[],
): Partial<Record<IndustryType, string>> {
  const self = state.players[seat];
  if (self === undefined) return {};
  const out: Partial<Record<IndustryType, string>> = {};
  for (const ind of INDUSTRY_ORDER) {
    const top = self.tiles.find((t) => t.industry === ind);
    if (top === undefined) {
      out[ind] = '板块已用尽';
      continue;
    }
    if (legalActions.some((a) => a.type === 'build' && a.industry === ind)) {
      out[ind] = '✓ 可建造';
      continue;
    }
    if (top.costMoney > self.money) {
      out[ind] = `还需 £${top.costMoney - self.money}`;
      continue;
    }
    out[ind] = '暂不可建';
  }
  return out;
}

/**
 * 显式槽位选择（bug2）：同地没有可放该产业的**空单图标槽**时，允许玩家在空双图标
 * 槽之间自选（与 engine applyBuild 的 illegal-build-slot 校验同规则；单图标槽优先
 * 仍强制）。返回应附到 build Action 的 slotIndex；无需/不可显式时返回 undefined。
 */
export function explicitBuildSlot(
  state: FilteredState,
  seat: PlayerIndex,
  action: BuildAction,
  clicked: SlotRef,
): number | undefined {
  if (clicked.location !== action.location) return undefined;
  const def = state.players[seat]?.tiles.find((t) => t.industry === action.industry);
  if (def === undefined) return undefined;
  const resolved = resolveBuildSlot(state, seat, action.location, action.industry, def.level);
  // 点击的已是规范化落槽 → 无需显式
  if (resolved === null || resolved.slotIndex === clicked.slotIndex) return undefined;
  const slotDefs = LOCATIONS[action.location]?.slots;
  const placed = state.board.slots[action.location];
  if (!slotDefs || !placed) return undefined;
  // 规范化落点须为空槽放置（overbuild 情形不允许显式改槽）
  if (placed[resolved.slotIndex] !== null) return undefined;
  // 点击槽须为空且接收该产业
  const clickedDef = slotDefs[clicked.slotIndex];
  if (clickedDef === undefined || !clickedDef.industries.includes(action.industry)) return undefined;
  if (placed[clicked.slotIndex] !== null) return undefined;
  // 单图标槽优先:存在空单图标槽时显式选双图标槽非法
  const singleIconEmpty = slotDefs.some(
    (sd, i) =>
      sd.industries.length === 1 && sd.industries.includes(action.industry) && placed[i] === null,
  );
  if (singleIconEmpty) return undefined;
  return clicked.slotIndex;
}

/**
 * 点击槽位后真正可落入该槽的 build 候选（bug3 修复）：buildCandidatesAt 只按
 * 印刷图标过滤，会把「单图标槽优先」规则下实际放不进该槽的候选也留下（如空
 * 伯明翰双图标槽的制造厂），导致强制二选一弹窗。规则：
 * ①优先保留「规范化落点恰为该槽」或「双-双图标槽可显式选入」的候选——
 *   伯明翰双图标槽只剩棉纺,直接放入（制造厂只能去单图标槽,点它自己的图标即可）；
 * ②若过滤后为空,回退到印刷图标全集（点击按产业解析,规范化落点——
 *   如斯托克双图标槽点制造厂,规范化到单图标槽,不出现弹窗）。
 */
export function placeableBuildsAt(
  state: FilteredState,
  seat: PlayerIndex,
  candidates: readonly Action[],
  location: LocationId,
  slotIndex: number,
): BuildAction[] {
  const all = buildCandidatesAt(candidates, location, slotIndex);
  const landing = all.filter((b) => {
    const def = state.players[seat]?.tiles.find((t) => t.industry === b.industry);
    if (def === undefined) return false;
    const resolved = resolveBuildSlot(state, seat, b.location, b.industry, def.level);
    if (resolved !== null && resolved.slotIndex === slotIndex) return true;
    return explicitBuildSlot(state, seat, b, { location, slotIndex }) !== undefined;
  });
  return landing.length > 0 ? landing : all;
}

// ---------------------------------------------------------------------------
// 资源来源选择器(2026-08-27):并列任选的煤/铁源、商人桶格——
// 唯一选项时自动解析(返回 null 不打扰玩家),≥2 个真实选项才给候选列表。
// 规范化默认与 engine resources.ts 的规范化分支逐一对应。
// ---------------------------------------------------------------------------

export interface ResourceSourceOption extends SlotRef {
  /** 该矿/厂当前余量(方块数)。 */
  available: number;
  /** 板块归属(取对手矿/厂会帮对手翻面进收入,选择器要标出来)。 */
  owner: PlayerIndex;
}

export interface ResourceSourceChoice {
  options: ResourceSourceOption[];
  /** 规范化默认方案(缺省解析会产生的结果,玩家可在此基础上改选)。 */
  defaultPlan: ResourceSourceRef[];
}

/** engine coalSources/ironSources 只给 {tile, location};按"每城槽位序"对齐回槽位号。 */
function withSlotIndices(
  state: FilteredState,
  industry: 'coal' | 'iron',
  raw: readonly { tile: { resources: number }; location: LocationId }[],
): ResourceSourceOption[] {
  const cursor = new Map<LocationId, number>();
  return raw.map((s) => {
    const slots = state.board.slots[s.location] ?? [];
    let i = cursor.get(s.location) ?? 0;
    while (
      i < slots.length &&
      !(slots[i] && !slots[i]!.flipped && slots[i]!.tile.industry === industry && slots[i]!.resources > 0)
    ) {
      i += 1;
    }
    cursor.set(s.location, i + 1);
    return {
      location: s.location,
      slotIndex: i,
      available: s.tile.resources,
      owner: slots[i]?.player ?? 0,
    };
  });
}

/** 规范化默认(煤):按距离序逐源取尽,余量市场买——同 consumeCoal 规范化分支。 */
export function defaultCoalSources(
  options: readonly ResourceSourceOption[],
  need: number,
): ResourceSourceRef[] {
  const out: ResourceSourceRef[] = [];
  let left = need;
  for (const o of options) {
    if (left === 0) break;
    const take = Math.min(left, o.available);
    out.push({ location: o.location, slotIndex: o.slotIndex, count: take });
    left -= take;
  }
  return out;
}

/** 规范化默认(铁):字典序首个"足够"者供全部;无单厂足够则按序混源——同 consumeIron 规范化分支。 */
export function defaultIronSources(
  options: readonly ResourceSourceOption[],
  need: number,
): ResourceSourceRef[] {
  const enough = options.find((o) => o.available >= need);
  if (enough !== undefined) {
    return [{ location: enough.location, slotIndex: enough.slotIndex, count: need }];
  }
  return defaultCoalSources(options, need); // 按序取尽混源
}

/**
 * build 的显式煤源选择:at 连通的可用煤矿 ≥2 才有真实选择——返回候选与规范化默认;
 * 0 个(只能市场买)/1 个(自动取尽+市场补)返回 null,不打扰玩家、不附 coalSources。
 */
export function explicitCoalSources(
  state: FilteredState,
  seat: PlayerIndex,
  at: LocationId,
  need: number,
): ResourceSourceChoice | null {
  if (need <= 0) return null;
  const options = withSlotIndices(
    state,
    'coal',
    coalSources(state as unknown as GameState, seat, at),
  );
  if (options.length < 2) return null;
  return { options, defaultPlan: defaultCoalSources(options, need) };
}

/**
 * build/develop 的显式铁源选择:全图可用铁厂 ≥2 才有真实选择;
 * 0 个(市场买)/1 个(自动)返回 null。
 */
export function explicitIronSources(state: FilteredState, need: number): ResourceSourceChoice | null {
  if (need <= 0) return null;
  const options = withSlotIndices(state, 'iron', ironSources(state as unknown as GameState));
  if (options.length < 2) return null;
  return { options, defaultPlan: defaultIronSources(options, need) };
}

/**
 * 双轨酒源选项（§9.4）：两条路**放完后**的棋盘上，自家任意未翻面有余量酒厂
 * （无需连通）+ 连通第二条铁路锚点的对手酒厂。可达性必须计入本次将放的两条
 * 新路——engine 在两条路放完后的棋盘上判定（drinkExplicitBrewery）；不放路
 * 直接算会漏掉"新路尽头那家酒厂"（如双修 stone–uttoxeter + derby–uttoxeter
 * 时，uttoxeter 的对手酒厂只有放完路才连通）。
 */
export function networkBeerSources(
  state: FilteredState,
  seat: PlayerIndex,
  links: readonly number[],
): { location: LocationId; slotIndex: number; own: boolean; barrels: number }[] {
  if (state.era !== 'rail' || links.length !== 2) return [];
  const anchor = firstLocationEndpoint(links[1]!);
  const withNewLinks = {
    ...state,
    board: {
      ...state.board,
      links: [
        ...state.board.links,
        ...links.map((i) => ({ linkIndex: i, player: seat, era: 'rail' as const })),
      ],
    },
  };
  const reach = reachableFrom(withNewLinks as unknown as GameState, [anchor]);
  const out: { location: LocationId; slotIndex: number; own: boolean; barrels: number }[] = [];
  for (const [loc, slots] of Object.entries(state.board.slots)) {
    for (let i = 0; i < slots.length; i++) {
      const t = slots[i];
      if (!t || t.flipped || t.tile.industry !== 'brewery' || t.resources <= 0) continue;
      if (t.player === seat) {
        out.push({ location: loc as LocationId, slotIndex: i, own: true, barrels: t.resources });
      } else if (reach.has(loc as LocationId)) {
        out.push({ location: loc as LocationId, slotIndex: i, own: false, barrels: t.resources });
      }
    }
  }
  return out;
}

/**
 * 煤/铁源"点按取量"的下一计数（按钮与地图点选共用）：需求已满点新源 → 返回 1
 * （setSourceCount 的单选替换分支会清掉其他源）；否则 +1，到顶（min(need, 余量)）
 * 再点归 0 取消。
 */
export function nextSourceCount(
  picked: readonly ResourceSourceRef[],
  need: number,
  available: number,
  ref: SlotRef,
): number {
  const cur = picked.find((r) => r.location === ref.location && r.slotIndex === ref.slotIndex)?.count ?? 0;
  const total = picked.reduce((s, r) => s + r.count, 0);
  if (cur === 0 && total >= need) return 1;
  const maxForThis = Math.min(need, available);
  return cur >= maxForThis ? 0 : cur + 1;
}

/**
 * network 逐段煤源选择（bug1 修复）：铁路时代每段路独立选煤源（引擎
 * `coalSources[li]` 与 links 对齐）。第 li 段的候选在「第 0..li 段已放置
 * （含本段）、第 0..li−1 段的煤已消耗」的模拟棋盘上计算——与引擎串行仿真
 * 同口径（network.ts 枚举：放第 1 段→耗煤→放第 2 段→耗煤→耗酒），经本段
 * 新路才连通的矿/被前段喝干的矿才会正确出现/消失。双轨酒源同理：
 * 在两条路都放完的棋盘上判定（networkBeerSources）。返回与 links 对齐的
 * choice 数组（null=该段无真实选择，规范化自动解析不打扰玩家）。
 */
export function networkCoalChoices(
  state: FilteredState,
  seat: PlayerIndex,
  links: number[],
  picks: (ResourceSourceRef[] | null)[],
): (ResourceSourceChoice | null)[] {
  if (links.length === 0) return [];
  const gs = state as unknown as GameState;
  let sim: GameState = { ...gs, board: { ...gs.board, links: [...gs.board.links] } };
  const out: (ResourceSourceChoice | null)[] = [];
  for (let li = 0; li < links.length; li += 1) {
    const linkIndex = links[li]!;
    // 先放该段路,再算候选（引擎同口径:放完路才耗煤,经新路连通的矿也算）
    sim = { ...sim, board: { ...sim.board, links: [...sim.board.links, { linkIndex, player: seat, era: sim.era }] } };
    out.push(explicitCoalSources(sim as unknown as FilteredState, seat, firstLocationEndpoint(linkIndex), 1));
    // 推进串行模拟：按显式计划(或规范化默认)耗 1 煤
    const plan = picks[li] ?? out[li]?.defaultPlan ?? null;
    try {
      sim =
        plan !== null && plan.length > 0
          ? consumeCoal(sim, seat, firstLocationEndpoint(linkIndex), 1, { explicit: plan }).state
          : consumeCoal(sim, seat, firstLocationEndpoint(linkIndex), 1).state;
    } catch {
      // 引擎枚举已保证可行;仿真失败时保持当前棋盘继续（候选仅供参考）。
    }
  }
  return out;
}

/** 已消耗的一桶商人啤酒(分组卖出已收组):显式 tileIndex 精确扣,缺省按规范化扣。 */
export interface MerchantBarrelUse {
  industry: IndustryType;
  tileIndex?: number;
}

/**
 * 扣除已用桶后,该商人位对 industry 仍可用的桶格下标(升序)。
 * 扣减与 engine takeMerchantBarrel 同语义:显式 tileIndex 精确扣;
 * 缺省规范化扣——精确图标格优先于万能格,各自从右取。
 */
export function merchantBarrelOptions(
  m: { tiles: MerchantTile[]; barrels: boolean[] },
  industry: IndustryType,
  uses: readonly MerchantBarrelUse[],
): number[] {
  const barrels = [...m.barrels];
  for (const u of uses) {
    let bi = -1;
    if (u.tileIndex !== undefined) {
      if (barrels[u.tileIndex] === true) bi = u.tileIndex;
    } else {
      for (let i = barrels.length - 1; i >= 0; i -= 1) {
        if (barrels[i] === true && m.tiles[i] === u.industry) {
          bi = i;
          break;
        }
      }
      if (bi === -1) {
        for (let i = barrels.length - 1; i >= 0; i -= 1) {
          if (barrels[i] === true && m.tiles[i] === 'any') {
            bi = i;
            break;
          }
        }
      }
    }
    if (bi >= 0) barrels[bi] = false;
  }
  const out: number[] = [];
  for (let i = 0; i < barrels.length; i += 1) {
    if (barrels[i] === true && (m.tiles[i] === 'any' || m.tiles[i] === industry)) out.push(i);
  }
  return out;
}

/** 规范化默认桶格(精确图标格优先,其次万能格,各自从右取——同 takeMerchantBarrel 缺省分支)。 */
export function defaultMerchantBarrelIndex(
  m: { tiles: MerchantTile[]; barrels: boolean[] },
  industry: IndustryType,
  options: readonly number[],
): number | undefined {
  for (let k = options.length - 1; k >= 0; k -= 1) {
    if (m.tiles[options[k]!] === industry) return options[k]!;
  }
  for (let k = options.length - 1; k >= 0; k -= 1) {
    if (m.tiles[options[k]!] === 'any') return options[k]!;
  }
  return undefined;
}

/**
 * 商人桶格显式选择:可用桶格 ≥2 才是真实选择(返回候选格与规范化默认格);
 * 0/1 格返回 null(自动解析,不附 tileIndex)。
 */
export function explicitMerchantBarrel(
  m: { tiles: MerchantTile[]; barrels: boolean[] },
  industry: IndustryType,
  uses: readonly MerchantBarrelUse[],
): { options: number[]; defaultIndex: number } | null {
  const options = merchantBarrelOptions(m, industry, uses);
  if (options.length < 2) return null;
  const defaultIndex = defaultMerchantBarrelIndex(m, industry, options);
  return defaultIndex === undefined ? null : { options, defaultIndex };
}

// ---------------------------------------------------------------------------
// Sell 分组选择器(2026-08-21):建筑 → 贸易商 → 逐桶啤酒源,一组组拼自定义 sales
// ---------------------------------------------------------------------------

export interface SellableTileRef extends SlotRef {
  industry: IndustryType;
  level: number;
  beerToFlip: number;
}

/** 本人场上未翻面的可卖板块(棉/制造/陶),按地点字典序+槽位序。 */
export function sellableTilesFor(state: FilteredState, seat: PlayerIndex): SellableTileRef[] {
  const out: SellableTileRef[] = [];
  for (const [loc, slots] of Object.entries(state.board.slots)) {
    for (let i = 0; i < slots.length; i++) {
      const t = slots[i];
      if (t && t.player === seat && !t.flipped && t.tile.sellable) {
        out.push({
          location: loc as LocationId,
          slotIndex: i,
          industry: t.tile.industry,
          level: t.tile.level,
          beerToFlip: t.tile.beerToFlip,
        });
      }
    }
  }
  out.sort((a, b) => (a.location < b.location ? -1 : a.location > b.location ? 1 : 0) || a.slotIndex - b.slotIndex);
  return out;
}

/** 该板块可卖向的商人位:可达(当前时代已建边)且图标匹配('any' 收任意;'blank' 不算)。 */
export function merchantsForTile(state: FilteredState, tile: SlotRef): MerchantId[] {
  const reach = reachableFrom(state as unknown as import('@brass/engine').GameState, [tile.location]);
  const placed = state.board.slots[tile.location]?.[tile.slotIndex];
  if (placed == null) return [];
  return (Object.keys(MERCHANTS) as MerchantId[]).filter((id) => {
    if (!reach.has(id)) return false;
    const m = state.merchants[id];
    return m.tiles.some((t) => t === 'any' || t === placed.tile.industry);
  });
}

export interface BreweryRef extends SlotRef {
  player: PlayerIndex;
  barrels: number;
}

/** 已收卖出组的啤酒占用:酒厂按槽计数,商人桶按使用记录(后续组扣减可选范围用)。 */
export interface CommittedBeerUses {
  breweries: Map<string, number>;
  merchantUses: (MerchantBarrelUse & { merchant: MerchantId })[];
}

/** 从已收卖出组统计啤酒占用。 */
export function committedBeerFromGroups(
  state: FilteredState,
  groups: { tile: SlotRef; merchant: MerchantId; beer: BeerSourceRef[] }[],
): CommittedBeerUses {
  const breweries = new Map<string, number>();
  const merchantUses: CommittedBeerUses['merchantUses'] = [];
  for (const g of groups) {
    const ind = state.board.slots[g.tile.location]?.[g.tile.slotIndex]?.tile.industry;
    for (const b of g.beer) {
      if (b.kind === 'merchant') {
        if (ind !== undefined) {
          merchantUses.push({
            merchant: g.merchant,
            industry: ind,
            ...(b.tileIndex !== undefined ? { tileIndex: b.tileIndex } : {}),
          });
        }
      } else {
        const k = `${b.location}:${b.slotIndex}`;
        breweries.set(k, (breweries.get(k) ?? 0) + 1);
      }
    }
  }
  return { breweries, merchantUses };
}

/** 商人桶扣除已占位后是否仍有可用(与 merchantBarrelOptions 同一份扣减语义)。 */
export function merchantBarrelRemaining(
  m: { tiles: ('any' | 'cotton' | 'manufacturer' | 'pottery' | 'blank')[]; barrels: boolean[] },
  industry: IndustryType,
  uses: readonly MerchantBarrelUse[],
): boolean {
  return merchantBarrelOptions(m, industry, uses).length > 0;
}

/** 啤酒源候选:商人桶(有桶时至多 1)+ 自家酒厂(无需连通)+ 对手酒厂(须连通用酒处)。
 *  committed = 已收卖出组的占用:对应酒厂/商人桶从候选中扣减。 */
export function beerSourcesFor(
  state: FilteredState,
  seat: PlayerIndex,
  merchant: MerchantId,
  industry: IndustryType,
  committed?: CommittedBeerUses,
): { merchantBarrel: boolean; own: BreweryRef[]; opponent: BreweryRef[] } {
  const reach = reachableFrom(state as unknown as import('@brass/engine').GameState, [merchant]);
  const own: BreweryRef[] = [];
  const opponent: BreweryRef[] = [];
  for (const [loc, slots] of Object.entries(state.board.slots)) {
    for (let i = 0; i < slots.length; i++) {
      const t = slots[i];
      if (!t || t.flipped || t.tile.industry !== 'brewery' || t.resources <= 0) continue;
      const left = t.resources - (committed?.breweries.get(`${loc}:${i}`) ?? 0);
      if (left <= 0) continue;
      const ref: BreweryRef = { location: loc as LocationId, slotIndex: i, player: t.player, barrels: left };
      if (t.player === seat) own.push(ref);
      else if (reach.has(loc as LocationId)) opponent.push(ref);
    }
  }
  // 商人桶按板块格绑定:须存在"收该产业(精确图标或万能)的板块格"旁的剩桶,
  // 且未被已收组占位(与引擎同序扣减)
  const usedBarrels = (committed?.merchantUses ?? []).filter((u) => u.merchant === merchant);
  const merchantBarrel =
    merchantHasUsableBarrel(state.merchants[merchant], industry) &&
    merchantBarrelRemaining(state.merchants[merchant], industry, usedBarrels);
  return { merchantBarrel, own, opponent };
}

/** 按已选 beerSources 计算还剩多少桶可用(组内连续消耗同一酒厂不能超过其桶数)。 */
export function beerRemaining(
  sources: { own: BreweryRef[]; opponent: BreweryRef[] },
  picked: BeerSourceRef[],
): Map<string, number> {
  const used = new Map<string, number>();
  for (const p of picked) {
    if (p.kind !== 'brewery') continue;
    const k = `${p.location}:${p.slotIndex}`;
    used.set(k, (used.get(k) ?? 0) + 1);
  }
  const remaining = new Map<string, number>();
  for (const b of [...sources.own, ...sources.opponent]) {
    const k = `${b.location}:${b.slotIndex}`;
    remaining.set(k, b.barrels - (used.get(k) ?? 0));
  }
  return remaining;
}

/**
 * 本时代完整行动日志重建（"行动日志补全"）：eraActions 是按座位分桶的有序行动,
 * 按规则回合结构（运河首轮各 1 动,其余各 2 动,turnOrder 轮转）交错还原全局顺序。
 * resume/重放后客户端 log 只有残尾,用它补全整个时代的日志展示。
 */
export function reconstructEraLog(
  state: FilteredState,
  eraActions: readonly (readonly { action: Action; moneyDelta: number; note?: 'round-income' }[])[],
): { player: PlayerIndex; action: Action }[] {
  const out: { player: PlayerIndex; action: Action }[] = [];
  const idx = eraActions.map(() => 0);
  const perRound = (round: number): number => (state.era === 'canal' && round === 1 ? 1 : 2);
  for (let round = 1; ; round += 1) {
    let any = false;
    for (const seat of state.turnOrder) {
      for (let k = 0; k < perRound(round); k += 1) {
        // 跳过轮末收入的合成条目(note),它不占行动名额、也不该出现在日志里
        let e = eraActions[seat]?.[idx[seat]!];
        while (e !== undefined && e.note === 'round-income') {
          idx[seat]! += 1;
          e = eraActions[seat]?.[idx[seat]!];
        }
        if (e === undefined) break;
        out.push({ player: seat, action: e.action });
        idx[seat]! += 1;
        any = true;
      }
    }
    if (!any) break;
  }
  return out;
}

/**
 * 该板块当前真能卖向的商人位(可达+图标收货+啤酒总量够)——
 * 卖出高亮(选板块后圈出这些贸易商)与细节行共用同一份判定。
 */
export function feasibleSellMerchants(
  state: FilteredState,
  seat: PlayerIndex,
  tile: SlotRef,
  beerToFlip: number,
  committed?: CommittedBeerUses,
): MerchantId[] {
  const industry = state.board.slots[tile.location]?.[tile.slotIndex]?.tile.industry;
  if (industry === undefined) return [];
  return merchantsForTile(state, tile).filter((id) => {
    const src = beerSourcesFor(state, seat, id, industry, committed);
    const total =
      (src.merchantBarrel ? 1 : 0) +
      src.own.reduce((s, b) => s + b.barrels, 0) +
      src.opponent.reduce((s, b) => s + b.barrels, 0);
    return total >= beerToFlip;
  });
}
