/**
 * 误点非法槽位/地点的中文规则原因说明（board-rule-toast 非阻塞气泡用）。
 *
 * 纯函数：结合当前选卡、行动状态、时代、网络连通性、资金、煤/铁、槽位规则，
 * 生成一条清晰简洁的中文原因；返回 null 表示无需提示。
 * 由 GameScreen 在「本人回合内点击了不可建造/不可操作的槽位」时调用。
 */
import { LOCATIONS, playerNetwork } from '@brass/engine';
import type { Action, GameState, IndustryType, LocationId, PlayerIndex } from '@brass/engine';
import type { TileDef } from '@brass/engine';
import type { FilteredState } from '@brass/protocol';
import { cardFromId, cardName, industryName, locationName } from './display';
import { actionsForCard } from './interactions';

/** 气泡自动消失时间（ms）；再次点击会刷新内容与计时器。 */
export const SLOT_RULE_TOAST_MS = 4200;

export interface SlotRuleContext {
  state: FilteredState;
  seat: PlayerIndex;
  legalActions: readonly Action[];
  selectedCard: string | null;
  /** 当前预选的建造产业（手机/行动栏「建造 → 某产业」），无则 null。 */
  buildIndustry: IndustryType | null;
  location: LocationId;
  slotIndex: number;
}

const FARM_IDS: readonly LocationId[] = ['farm-north', 'farm-south'];
const FARM_RULE =
  '农场酒厂·北/南没有城市卡，连「百搭·城市」也不能用；只能用「酿酒厂」产业卡或「百搭·产业」卡建造，且场上已有己方板块/连线时须连入自己的运河/铁路网络。';

type BuildAction = Extract<Action, { type: 'build' }>;
type SellAction = Extract<Action, { type: 'sell' }>;

/**
 * 全局性建造阻碍（板块/时代/资金/煤铁）。仅当该产业在 legalActions 中
 * 完全没有合法建造目标时才给出，避免把「别的城市能建、此处不能建」
 * 误说成缺钱缺资源。
 */
function globalBuildBlockReason(
  state: FilteredState,
  seat: PlayerIndex,
  industry: IndustryType,
  topTile: TileDef | undefined,
  noBuildForIndustry: boolean,
): string | null {
  if (!noBuildForIndustry) return null;
  if (topTile === undefined) {
    return `个人面板上「${industryName(industry)}」板块已用尽（或当前时代没有可用等级）。`;
  }
  if (state.era === 'canal' && topTile.railEraOnly) {
    return `时代限制：「${industryName(industry)} L${topTile.level}」仅铁路时代可建，运河时代不能建。`;
  }
  if (state.era === 'rail' && !topTile.railEraBuildable) {
    return `时代限制：铁路时代不能建 L1 级「${industryName(industry)}」板块（L1 板块限运河时代）。`;
  }
  const money = state.players[seat]?.money ?? 0;
  if (topTile.costMoney > money) {
    return `资金不足：建「${industryName(industry)} L${topTile.level}」需 £${topTile.costMoney}，当前只有 £${money}（还差 £${topTile.costMoney - money}），可先贷款 £30。`;
  }
  if (topTile.costCoal > 0 || topTile.costIron > 0) {
    const parts: string[] = [];
    if (topTile.costCoal > 0) parts.push(`煤 ${topTile.costCoal}`);
    if (topTile.costIron > 0) parts.push(`铁 ${topTile.costIron}`);
    return `资源不足：建「${industryName(industry)} L${topTile.level}」还需 ${parts.join('、')}；场上免费煤/铁不够时须从市场购买（另需现金，煤矿还须连通商人位）。`;
  }
  return null;
}

/** 生成一条规则原因；调用方只在非法点击时调用，返回 null 表示无需提示。 */
export function explainSlotRule(ctx: SlotRuleContext): string | null {
  const { state, seat, legalActions, selectedCard, buildIndustry, location, slotIndex } = ctx;
  const self = state.players[seat];
  const placeName = locationName(location);
  const slotDefs = LOCATIONS[location]?.slots ?? [];
  const slotDef = slotDefs[slotIndex];
  const placed = state.board.slots[location] ?? [];
  const tile = placed[slotIndex] ?? null;
  const card = selectedCard !== null ? cardFromId(selectedCard) : null;
  const candidates = selectedCard !== null ? actionsForCard(legalActions, selectedCard) : [];
  const buildActions = candidates.filter((a): a is BuildAction => a.type === 'build');
  const sellActions = candidates.filter((a): a is SellAction => a.type === 'sell');
  const net = playerNetwork(state as unknown as GameState, seat);
  const hasOwnPresence =
    state.board.links.some((l) => l.player === seat) ||
    Object.values(state.board.slots).some((slots) => slots.some((t) => t !== null && t.player === seat));
  // 仅在能明确锁定单一产业时才推导 targetInd,否则不要拿 buildActions[0]
  // 任意抓一个产业(城市卡/百搭卡可建多种产业,误点其它槽会误报「当前选的某产业」)。
  const buildIndustries = new Set(buildActions.map((a) => a.industry));
  const targetInd: IndustryType | null =
    buildIndustry !== null
      ? buildIndustry
      : card?.kind === 'industry' && card.industries.length === 1
        ? card.industries[0]!
        : buildIndustries.size === 1
          ? [...buildIndustries][0]!
          : null;
  const topTile = targetInd !== null ? self?.tiles.find((t) => t.industry === targetInd) : undefined;
  const noBuildForIndustry =
    targetInd !== null && !buildActions.some((a) => a.industry === targetInd);

  // 1. 未选牌
  if (selectedCard === null) {
    return '请先点选下方 1 张手牌，再点棋盘上高亮的槽位或连线。';
  }

  // 2. 农场酒厂：无城市卡、连百搭·城市也不能用，只能用酿酒厂产业卡/百搭·产业卡
  if (FARM_IDS.includes(location)) {
    if (card?.kind === 'location') {
      return `你选的是城市卡「${cardName(card)}」，但${FARM_RULE}`;
    }
    if (card?.kind === 'wild-location') {
      return `「百搭·城市」不能用于农场酒厂。${FARM_RULE}`;
    }
    if (card?.kind === 'industry' && !card.industries.includes('brewery')) {
      return `农场酒厂只能用「酿酒厂」产业卡或「百搭·产业」卡建造（当前是「${cardName(card)}」产业卡）。${FARM_RULE}`;
    }
    if (tile !== null) {
      return `「${placeName}」的槽位已建有板块，不能再在此建造。${FARM_RULE}`;
    }
    if (hasOwnPresence && !net.has(location)) {
      return `「${placeName}」尚未连入你自己的运河/铁路网络；农场酒厂须用产业卡连入自己网络才能建造。${FARM_RULE}`;
    }
    const block = globalBuildBlockReason(state, seat, 'brewery', topTile, noBuildForIndustry);
    if (block !== null) return `${block}${FARM_RULE}`;
    return FARM_RULE;
  }

  // 3. 城市卡限制：只能建在对应城市内
  if (card?.kind === 'location' && card.location !== location) {
    return `城市卡「${cardName(card)}」只能建在「${locationName(card.location)}」城内，不能建在「${placeName}」。`;
  }

  // 4. 印刷图标不匹配
  if (targetInd !== null && slotDef !== undefined && !slotDef.industries.includes(targetInd)) {
    return `当前选的「${industryName(targetInd)}」不能建在这个槽位（该槽印的是 ${slotDef.industries.map(industryName).join('/')}）；请点地图上高亮的合法槽位。`;
  }
  // 4b. 双产业卡(如 铁/煤)点在与卡面产业毫无交集的空槽:卡只能落在印有卡面产业的槽位
  if (
    targetInd === null &&
    card?.kind === 'industry' &&
    card.industries.length > 1 &&
    slotDef !== undefined &&
    tile === null &&
    !slotDef.industries.some((ind) => card.industries.includes(ind))
  ) {
    return `这张「${card.industries.map(industryName).join('/')}」产业卡只能建在印有相应产业图标的槽位，不能建在「${placeName}」该槽（印的是 ${slotDef.industries.map(industryName).join('/')}）。`;
  }

  // 5. 单图标槽优先
  if (targetInd !== null && slotDef !== undefined && slotDef.industries.length === 2 && tile === null) {
    const singleIconEmpty = slotDefs.some(
      (sd, i) =>
        sd.industries.length === 1 && sd.industries.includes(targetInd!) && placed[i] === null,
    );
    if (singleIconEmpty) {
      return `「${placeName}」城内仍有空的「${industryName(targetInd)}」单图标槽，按官方规则必须优先建在单图标槽，不能直接放进双图标槽。`;
    }
  }

  // 6. 当前选牌无法出售
  if (tile !== null && tile.player === seat && !tile.flipped && tile.tile.sellable && sellActions.length === 0) {
    return '当前选的牌无法出售：售出需连通收购该货物图标的商人位且有足够啤酒（自己的酒厂不需连通）。';
  }

  // 7. 槽已占 / 运河时代每城限 1 块
  if (tile !== null) {
    return `「${placeName}」该槽位已建满；运河时代同一城市限建 1 块，铁路时代可用同产业更高级板块改建自己的低级板块。`;
  }
  if (state.era === 'canal' && placed.some((t) => t !== null && t.player === seat)) {
    return `运河时代同一城市限建 1 块：「${placeName}」已有你的板块，只能改建自己的低级同产业板块，不能新增空槽。`;
  }

  // 8. 全局建造阻碍（板块已用尽 / 时代 / 资金 / 煤铁）
  if (targetInd !== null) {
    const block = globalBuildBlockReason(state, seat, targetInd, topTile, noBuildForIndustry);
    if (block !== null) return block;
  }

  // 9. 网络连通（产业卡 / 百搭·产业卡）
  if (
    (card?.kind === 'industry' || card?.kind === 'wild-industry') &&
    hasOwnPresence &&
    !net.has(location)
  ) {
    return `产业卡只能建在自己的网络内；「${placeName}」未连入你的运河/铁路网络（己方板块地点或己方连线端点），请先铺路或改用城市卡。`;
  }

  // 10. 该牌没有建造目标 / 兜底
  if (buildActions.length === 0 && sellActions.length === 0) {
    return `当前选牌没有可执行的建造/连接/出售目标：请确认已选对产业或城市卡、资金与煤/铁充足，或改点地图上的高亮目标。`;
  }
  return `「${placeName}」该槽位当前没有合法操作：请确认已选对产业/城市卡、资金与煤铁充足，并改点地图上的高亮目标。`;
}
