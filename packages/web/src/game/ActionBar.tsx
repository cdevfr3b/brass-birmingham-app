/**
 * 行动交互层（M2 Task 11）：useActionDraft 参数收集状态机 + ActionBar 展示组件。
 *
 * 核心规则：**提交的行动必须是 legalActions 中匹配到的条目本身**（draft.resolved 恒为
 * 入参数组原对象，由测试断言 toContain），绝不新构造 Action——engine 对 scout cardIds
 * 有序逐元素比较、sell 只枚举单块/全集。**例外**：build 的显式槽位选择
 * （双-双图标槽自由选,bug2）会附 slotIndex 产生新对象；build/develop 的显式资源来源
 * （coalSources/ironSources,候选 ≥2 才出现）与分组卖出同理——engine 按内容重新校验
 * （三元组合法 + illegal-build-slot 槽位规则 + illegal-resource-source 来源规则），
 * 不依赖引用相等。
 * 参数收集 = 逐步缩小 legalActions 子集：
 * - build：点棋盘槽位 → buildCandidatesAt（多产业槽歧义时列出待选）
 * - network：按放置顺序点边（双轨有序对），matchNetwork 前缀收窄；点末条撤销
 * - develop：点 1-2 个产业按钮，normalizeRemovals 后精确匹配
 * - sell：单卖按钮逐个列出（点板块槽位可过滤）+ "可卖全集"一键
 * - scout：从手牌选 3 张，matchScout 按手牌序排序匹配 i<j<k 枚举项
 * - loan/pass：无参数，点按钮即暂存待确认
 */
import { useEffect, useMemo, useState } from 'react';
import type { ReactElement } from 'react';
import { MERCHANTS, buyCoalCost, buyIronCost, merchantHasUsableBarrel, reachableFrom } from '@brass/engine';
import type { Action, BeerSourceRef, Card, IndustryType, LocationId, MerchantId, PlayerIndex, ResourceSourceRef } from '@brass/engine';
import type { FilteredState } from '@brass/protocol';
import type { BoardHighlights, SlotRef } from '../board/BoardSvg';
import {
  actionsForCard,
  beerSourcesFor,
  buildActionLabel,
  buildCandidatesAt,
  buildSlotTargets,
  canLandBuildAt,
  committedBeerFromGroups,
  describeAction,
  developDoubles,
  developOptions,
  explicitBuildSlot,
  explicitCoalSources,
  explicitIronSources,
  explicitMerchantBarrel,
  extendableLinks,
  feasibleSellMerchants,
  matchDevelop,
  matchNetwork,
  matchScout,
  merchantBarrelOptions,
  merchantBarrelRemaining,
  merchantsForTile,
  networkBeerSources,
  networkCoalChoices,
  nextSourceCount,
  overbuildSlotTargets,
  placeableBuildsAt,
  resolveBuildSlot,
  sellCandidatesAt,
  sellOptions,
  sellSlotTargets,
  sellableTilesFor,
  targetsFor,
} from './interactions';
import type { BuildAction, CommittedBeerUses, ResourceSourceChoice, ResourceSourceOption, SellAction } from './interactions';
import { cardName, industryName, locationName, merchantName } from './display';
import { moneyDelta, previewOf } from './preview';

export interface UseActionDraftArgs {
  legalActions: Action[];
  selectedCard: string | null;
  state: FilteredState;
  seat: PlayerIndex;
}

export interface ActionDraft {
  /** 选中牌过滤后的候选子集。 */
  candidates: Action[];
  /** 棋盘高亮（build 空槽 + sell 板块槽 + network 当前可点边）。 */
  highlights: BoardHighlights;
  pickedLinks: number[];
  networkCanExtend: boolean;
  /** 双轨啤酒:显式选择的酒源(null=规范化自动);可选酒源列表与选择器。 */
  networkBeer: { location: LocationId; slotIndex: number } | null;
  networkBeerOptions: { location: LocationId; slotIndex: number; own: boolean; barrels: number }[];
  /** 选/取消双轨酒源(再点同一酒源取消;图上点可用酒厂等价)。 */
  pickNetworkBeer: (ref: { location: LocationId; slotIndex: number }) => void;
  /** network 逐段煤源选择(bug1):与 links 对齐,候选 ≥2 才非空(模拟前段后的棋盘)。 */
  networkCoalChoices: (ResourceSourceChoice | null)[];
  /** 逐段已选煤源计划(null=规范化自动)。 */
  networkCoal: (ResourceSourceRef[] | null)[];
  /** 设定第 li 段某源的取用量。 */
  setNetworkCoalCount: (li: number, ref: SlotRef, count: number) => void;
  /** 恢复第 li 段规范化默认。 */
  resetNetworkCoal: (li: number) => void;
  developPicks: IndustryType[];
  /** develop 可选产业（出现在任一候选中）。 */
  developChoices: IndustryType[];
  scoutPicks: string[];
  scoutAvailable: boolean;
  /** sell 单卖选项（sellTile 过滤后）。 */
  sellSingles: SellAction[];
  sellFullSet: SellAction | null;
  /** 棋盘点选的 sell 板块（过滤单卖列表）。 */
  sellTile: SlotRef | null;
  /** 分组卖出：已完成的组(建筑+贸易商+逐桶啤酒源)。 */
  sellGroups: { tile: SlotRef; merchant: MerchantId; beer: BeerSourceRef[] }[];
  /** 当前组的贸易商与已选啤酒。 */
  sellMerchant: MerchantId | null;
  sellBeer: BeerSourceRef[];
  /** 已收卖出组的啤酒占用(后续组酒源候选/高亮已扣减)。 */
  committedBeer: CommittedBeerUses;
  /** 已拼卖货触发了 develop 类商人奖励(格洛斯特):行动栏应给出免费研发选择。 */
  sellBonusPending: boolean;
  /** 免费研发的显式选择(null = 规范化自动移除);可选产业 = 有可研发栈顶板块的产业。 */
  bonusDevelop: IndustryType | null;
  bonusDevelopOptions: IndustryType[];
  /** 选/取消免费研发产业(再点同一产业取消;拖板块到垃圾桶等价)。 */
  pickBonusDevelop: (ind: IndustryType) => void;
  /** 选/改本组建筑(再点同一板块取消;切换清空贸易商与啤酒)。 */
  pickSellTile: (ref: SlotRef) => void;
  /** 选/改本组贸易商(再点同一商人取消;切换清商人桶)。 */
  pickSellMerchant: (id: MerchantId) => void;
  /** 切换商人桶(至多 1 桶;须先选贸易商)。 */
  toggleSellMerchantBarrel: () => void;
  /** 商人桶多格可选时选定桶格(未选桶时 = 选该格桶)。 */
  setSellMerchantBarrelIndex: (tileIndex: number) => void;
  /** 设定某酒厂已用桶数(0..barrels;点第 i 个桶按钮 = 用 i 桶)。 */
  setSellBreweryCount: (ref: SlotRef, count: number) => void;
  /** 组完整(建筑+贸易商+啤酒够数)时收下本组,开始下一组。 */
  commitSellGroup: () => void;
  removeSellGroup: (i: number) => void;
  /** 图上点贸易商位(商品图案):未选建筑无效;未选贸易商=选定;不同=换;不再兼任酒桶选择。 */
  clickMerchant: (id: MerchantId) => void;
  /** 图上点贸易商酒桶图标:选该商人该格桶为啤酒来源(须先选建筑;该格桶可用才有效)。 */
  clickMerchantBeer: (id: MerchantId, tileIndex: number) => void;
  /** 槽位歧义（一槽多产业）时的待选 build。 */
  buildChoices: BuildAction[];
  /** 建造预览（非贴合的预览 token 盖在目标槽位，切换城市即跟随）。 */
  buildPreview: { location: LocationId; slotIndex: number; industry: IndustryType } | null;
  /** 建造产业预选（行动行产业按钮）：选中后棋盘高亮/点槽只解析该产业。 */
  buildIndustry: IndustryType | null;
  /** 预选/取消预选建造产业（再次点同一产业 = 取消）。 */
  pickIndustry: (ind: IndustryType) => void;
  /** build 煤源选择(候选煤矿 ≥2 才非空;默认=规范化方案:最近优先取尽,余量市场买)。 */
  buildCoalOptions: ResourceSourceOption[];
  buildCoalNeed: number;
  buildCoal: ResourceSourceRef[];
  setBuildCoalCount: (ref: SlotRef, count: number) => void;
  /** 恢复规范化默认方案。 */
  resetBuildCoal: () => void;
  /** build 铁源选择(候选铁厂 ≥2 才非空;默认=规范化:首个足够者,否则按序混源)。 */
  buildIronOptions: ResourceSourceOption[];
  buildIronNeed: number;
  buildIron: ResourceSourceRef[];
  setBuildIronCount: (ref: SlotRef, count: number) => void;
  resetBuildIron: () => void;
  /** develop 铁源选择(候选铁厂 ≥2 才非空;逐块铁源,removals 1 块=1 铁)。 */
  developIronOptions: ResourceSourceOption[];
  developIronNeed: number;
  developIron: ResourceSourceRef[];
  setDevelopIronCount: (ref: SlotRef, count: number) => void;
  resetDevelopIron: () => void;
  /** 啤酒匹配线(resolved 为卖货时):啤酒来源(商人位/自有酒厂)→ 卖货地点。 */
  beerMatches: { from: LocationId | MerchantId; to: LocationId }[];
  /** 唯一匹配到的可提交行动（legalActions 原对象）。 */
  resolved: Action | null;
  clickSlot: (location: LocationId, slotIndex: number, forceBuild?: boolean) => void;
  clickLink: (linkIndex: number) => void;
  toggleDevelop: (ind: IndustryType) => void;
  toggleScoutCard: (cardId: string) => void;
  /** 显式选定某候选（sell 单卖/全集、build 歧义项、loan/pass）。 */
  choose: (action: Action) => void;
  /** 清空已收集参数（不动选牌——选牌由 store 管）。 */
  reset: () => void;
}

export function useActionDraft({
  legalActions,
  selectedCard,
  state,
  seat,
}: UseActionDraftArgs): ActionDraft {
  const [pickedLinks, setPickedLinks] = useState<number[]>([]);
  const [developPicks, setDevelopPicks] = useState<IndustryType[]>([]);
  const [scoutPicks, setScoutPicks] = useState<string[]>([]);
  const [sellTile, setSellTile] = useState<SlotRef | null>(null);
  const [sellMerchant, setSellMerchant] = useState<MerchantId | null>(null);
  const [sellBeer, setSellBeer] = useState<BeerSourceRef[]>([]);
  const [sellGroups, setSellGroups] = useState<{ tile: SlotRef; merchant: MerchantId; beer: BeerSourceRef[] }[]>([]);
  /** 格洛斯特(develop 类商人)奖励的显式研发产业:卖货触发奖励时玩家自选,缺省规范化。 */
  const [bonusDevelop, setBonusDevelop] = useState<IndustryType | null>(null);
  const [buildChoices, setBuildChoices] = useState<BuildAction[]>([]);
  /** 槽位歧义待选时记住所点槽位(choose 时附显式 slotIndex)。 */
  const [choicesSlot, setChoicesSlot] = useState<SlotRef | null>(null);
  const [buildIndustry, setBuildIndustry] = useState<IndustryType | null>(null);
  const [chosen, setChosen] = useState<Action | null>(null);
  /** 双轨啤酒显式酒源(选完两条路后;不可用商人桶,缺省规范化自动消耗)。 */
  const [networkBeer, setNetworkBeer] = useState<{ location: LocationId; slotIndex: number } | null>(null);
  /** network 逐段煤源计划(与 links 对齐;null=该段规范化自动)。 */
  const [networkCoal, setNetworkCoal] = useState<(ResourceSourceRef[] | null)[]>([]);
  /** build/develop 显式资源来源(null = 无选择器或不附字段;默认同步为规范化方案)。 */
  const [buildCoal, setBuildCoal] = useState<ResourceSourceRef[] | null>(null);
  const [buildIron, setBuildIron] = useState<ResourceSourceRef[] | null>(null);
  const [developIron, setDevelopIron] = useState<ResourceSourceRef[] | null>(null);

  const reset = (): void => {
    setPickedLinks([]);
    setDevelopPicks([]);
    setScoutPicks([]);
    setSellTile(null);
    setSellMerchant(null);
    setSellBeer([]);
    setSellGroups([]);
    setBonusDevelop(null);
    setNetworkBeer(null);
    setNetworkCoal([]);
    setBuildCoal(null);
    setBuildIron(null);
    setDevelopIron(null);
    setBuildChoices([]);
    setChoicesSlot(null);
    setBuildIndustry(null);
    setChosen(null);
  };

  // 换牌 / 新快照（legalActions 换引用）→ 已收集参数作废
  useEffect(reset, [selectedCard, legalActions]);

  const candidates = useMemo(
    () => (selectedCard === null ? [] : actionsForCard(legalActions, selectedCard)),
    [legalActions, selectedCard],
  );

  const hand = useMemo(() => {
    const h = state.players[seat]?.hand;
    return h?.kind === 'full' ? h.cards : [];
  }, [state, seat]);

  // 已收卖出组的啤酒占用:扣减后续组的酒源候选与地图高亮(服务端组合校验同样会拒,
  // 前端先行限制,避免选了非法酒源到确认才报错)
  const committedBeer = useMemo(() => committedBeerFromGroups(state, sellGroups), [state, sellGroups]);

  const highlights = useMemo<BoardHighlights>(() => {
    // 已暂存一步(选好建造/卖出组/点完边):清掉其他行动的高亮——
    // 放入路后不再显示城市/建造高亮;拖入建筑后不再显示路边高亮
    const emptyBeer: NonNullable<BoardHighlights['beerSources']> = { locations: [], merchants: [] };
    // 啤酒源高亮(match 效果):
    // - 选了板块未选贸易商:圈出**真能收这块货**的贸易商(sellMerchants,整位圈);
    // - 选了贸易商:圈该商人的酒桶(各桶位) + 可用酒厂(自家全图 + 连通该商人的对手酒厂);
    // - 非卖出流(如铁路双轨):自有酒厂 + 全部有桶商人位(原行为)。
    const computeBeerSources = (): NonNullable<BoardHighlights['beerSources']> => {
      const out: NonNullable<BoardHighlights['beerSources']> = { locations: [], merchants: [] };
      const needsBeer = candidates.some(
        (a) => a.type === 'sell' || (a.type === 'network' && a.links.length === 2),
      );
      if (!needsBeer) return out;
      if (sellMerchant !== null) {
        // 已选贸易商:桶位 = 该商人;酒厂 = 自家(无需连通) + 连通该商人的对手酒厂
        // (已收组占用的酒桶不再圈:对应余量已扣减)
        out.merchants!.push(sellMerchant);
        const reach = reachableFrom(state as unknown as import('@brass/engine').GameState, [sellMerchant]);
        for (const [loc, slotsOfLoc] of Object.entries(state.board.slots)) {
          const hasUsable = slotsOfLoc.some(
            (t, si) =>
              t &&
              !t.flipped &&
              t.tile.industry === 'brewery' &&
              t.resources - (committedBeer.breweries.get(`${loc}:${si}`) ?? 0) > 0 &&
              (t.player === seat || (t.player !== seat && reach.has(loc as LocationId))),
          );
          if (hasUsable) out.locations!.push(loc as LocationId);
        }
        return out;
      }
      // 未选贸易商(或铁路双轨):自家酒厂(扣除已收组占用) + 有可用桶的商人位
      for (const [loc, slotsOfLoc] of Object.entries(state.board.slots)) {
        if (
          slotsOfLoc.some(
            (t, si) =>
              t &&
              t.player === seat &&
              !t.flipped &&
              t.tile.industry === 'brewery' &&
              t.resources - (committedBeer.breweries.get(`${loc}:${si}`) ?? 0) > 0,
          )
        ) {
          out.locations!.push(loc as LocationId);
        }
      }
      for (const [mid, m] of Object.entries(state.merchants)) {
        // 商人桶按板块格绑定:只高亮"收当前板块产业的板块格"旁有剩桶且未被已收组占位的商人位
        const ind = sellTile !== null ? state.board.slots[sellTile.location]?.[sellTile.slotIndex]?.tile.industry : undefined;
        if (
          ind !== undefined &&
          merchantHasUsableBarrel(m, ind) &&
          merchantBarrelRemaining(
            m,
            ind,
            committedBeer.merchantUses.filter((u) => u.merchant === mid),
          )
        ) {
          out.merchants!.push(mid as keyof typeof state.merchants);
        }
      }
      return out;
    };
    // 可售贸易商高亮(整位圈,非酒桶):选板块后能收这块货的贸易商
    const sellMerchants =
      sellMerchant !== null
        ? [sellMerchant]
        : sellTile !== null
          ? (() => {
              const placed = state.board.slots[sellTile.location]?.[sellTile.slotIndex];
              if (placed == null) return [];
              return feasibleSellMerchants(state, seat, sellTile, placed.tile.beerToFlip);
            })()
          : [];
    if (chosen !== null) {
      return {
        slots: [],
        links: [],
        locations: [],
        beerSources: chosen.type === 'sell' ? computeBeerSources() : emptyBeer,
        sellMerchants,
      };
    }
    if (sellTile !== null || sellGroups.length > 0) {
      // 卖出组进行中:只留可卖板块与啤酒源
      return {
        slots: sellSlotTargets(candidates),
        links: [],
        locations: [],
        beerSources: computeBeerSources(),
        sellMerchants,
      };
    }
    const targets = targetsFor(selectedCard, legalActions);
    let buildSlots = buildSlotTargets(state, seat, targets);
    // 产业预选:严格按官方落点规则过滤(单图标槽优先),用 canLandBuildAt 而非
    // 带城市级回退的 placeableBuildsAt(回退只给点击容错,绝不用于高亮展示)。
    const industryFocus = buildIndustry !== null;
    if (industryFocus) {
      const ind = buildIndustry;
      buildSlots = buildSlots.filter(
        (s) =>
          (targets.industries.get(s.location) ?? []).includes(ind) &&
          canLandBuildAt(state, seat, s.location, s.slotIndex, ind),
      );
    }
    // 选定「建造 → 某产业」后清掉无关的铁路/运河 + 连线、可卖板块与啤酒圈高亮,
    // 让棋盘只聚焦当前可选的合法建造槽位。
    const links = industryFocus ? [] : [...extendableLinks(candidates, pickedLinks)];
    // 已放入路边:只留可继续点的边与啤酒源,其余高亮全清
    const slots =
      pickedLinks.length > 0
        ? []
        : industryFocus
          ? [...buildSlots]
          : [...buildSlots, ...sellSlotTargets(candidates)];
    // 己方改建目标:仅在产业预选(按钮流走建造)时圈出,虚线圈 + 「改建」标——
    // 不预选时点击建筑默认走卖出,不圈以免误导
    const overbuildSlots =
      industryFocus && pickedLinks.length === 0
        ? overbuildSlotTargets(state, seat, candidates.filter((a) => a.type === 'build' && a.industry === buildIndustry))
        : [];
    // 可建城市级高亮:所有可放置地点(与槽位高亮互补,找城更快)
    const locations = pickedLinks.length > 0 ? [] : [...new Set(buildSlots.map((s) => s.location))];
    return {
      slots,
      links,
      locations,
      overbuildSlots,
      beerSources: industryFocus ? emptyBeer : computeBeerSources(),
      sellMerchants: industryFocus ? [] : sellMerchants,
    };
  }, [selectedCard, legalActions, candidates, state.board.slots, state.merchants, seat, pickedLinks, buildIndustry, chosen, sellTile, sellGroups, sellMerchant, committedBeer]);

  const networkMatch = matchNetwork(candidates, pickedLinks);
  // 双轨酒源:选完两条路后,所有可消耗的酒 token(自家任意未翻面有余量酒厂;
  // 对手酒厂须连通第二条铁路放置后的位置——可达性计入两条新路,§9.4)
  const networkBeerOptions = useMemo(
    () =>
      networkMatch.exact === null
        ? []
        : networkBeerSources(state, seat, networkMatch.exact.links),
    [state, seat, networkMatch.exact],
  );
  const pickNetworkBeer = (ref: { location: LocationId; slotIndex: number }): void => {
    clearChosen();
    setNetworkBeer((prev) =>
      prev !== null && prev.location === ref.location && prev.slotIndex === ref.slotIndex ? null : ref,
    );
  };
  // 仅剩 1 个可用酒 token 时自动选中;选项变化使当前选择失效时清空
  useEffect(() => {
    if (networkBeerOptions.length === 1 && networkBeer === null) {
      const o = networkBeerOptions[0]!;
      setNetworkBeer({ location: o.location, slotIndex: o.slotIndex });
    } else if (
      networkBeer !== null &&
      !networkBeerOptions.some((o) => o.location === networkBeer.location && o.slotIndex === networkBeer.slotIndex)
    ) {
      setNetworkBeer(null);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [networkBeerOptions]);
  // network 逐段煤源(bug1):铁路时代每段路独立选煤源;候选在模拟前段后的棋盘上
  const networkCoalChoicesArr = useMemo(
    () =>
      state.era === 'rail' && networkMatch.exact !== null
        ? networkCoalChoices(state, seat, networkMatch.exact.links, networkCoal)
        : [],
    [state, seat, networkMatch.exact, networkCoal],
  );
  // 候选出现/变化时同步规范化默认方案;段数变化时重置
  useEffect(() => {
    setNetworkCoal(networkCoalChoicesArr.map((c) => c?.defaultPlan ?? null));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [networkCoalChoicesArr.length, networkMatch.exact?.links.join(',')]);
  const setNetworkCoalCount = (li: number, ref: SlotRef, count: number): void => {
    setNetworkCoal((prev) => {
      const next = [...prev];
      const choice = networkCoalChoicesArr[li];
      if (!choice) return prev;
      const others = (next[li] ?? []).filter((r) => !(r.location === ref.location && r.slotIndex === ref.slotIndex));
      const cap = Math.max(
        0,
        Math.min(count, 1, choice.options.find((o) => o.location === ref.location && o.slotIndex === ref.slotIndex)?.available ?? 0),
      );
      next[li] = cap > 0 ? [...others, { location: ref.location, slotIndex: ref.slotIndex, count: cap }] : others;
      return next;
    });
  };
  const resetNetworkCoal = (li: number): void => {
    setNetworkCoal((prev) => {
      const next = [...prev];
      next[li] = networkCoalChoicesArr[li]?.defaultPlan ?? null;
      return next;
    });
  };
  const sell = sellOptions(candidates);
  const visibleSellSingles =
    sellTile === null
      ? sell.singles
      : sellCandidatesAt(candidates, sellTile.location, sellTile.slotIndex);

  // 分组卖出拼成的自定义行动:已收组 + 当前组(若已选齐)——选齐任意组确认即亮,
  // 玩家可随时"就卖当前这些";组合式校验,不必命中枚举集
  const sellAssembled = useMemo(() => {
    const curPlaced = sellTile !== null ? state.board.slots[sellTile.location]?.[sellTile.slotIndex] : null;
    const currentComplete =
      sellTile !== null && sellMerchant !== null && curPlaced != null && sellBeer.length === curPlaced.tile.beerToFlip;
    const groups = [...sellGroups];
    if (currentComplete && sellTile !== null && sellMerchant !== null) {
      groups.push({ tile: sellTile, merchant: sellMerchant, beer: sellBeer });
    }
    return { groups, currentComplete };
  }, [sellGroups, sellTile, sellMerchant, sellBeer, state.board.slots]);
  // 格洛斯特奖励:已拼组里有"用 develop 类商人桶"的组 → 触发免费研发,行动栏给显式选择
  const sellBonusPending = sellAssembled.groups.some(
    (g) => MERCHANTS[g.merchant].bonus.type === 'develop' && g.beer.some((b) => b.kind === 'merchant'),
  );
  // 可选研发产业:面板上有可研发栈顶板块(灯泡陶 developable:false 除外)
  const bonusDevelopOptions = useMemo(() => {
    const tiles = state.players[seat]?.tiles ?? [];
    const seen = new Set<IndustryType>();
    const out: IndustryType[] = [];
    for (const t of tiles) {
      if (seen.has(t.industry)) continue;
      seen.add(t.industry);
      if (t.developable) out.push(t.industry);
    }
    return out;
  }, [state.players, seat]);
  const pickBonusDevelop = (ind: IndustryType): void => {
    clearChosen();
    setBonusDevelop((prev) => (prev === ind ? null : ind));
  };
  const sellAction = useMemo((): Action | null => {
    if (sellGroups.length === 0 && !sellAssembled.currentComplete) return null;
    const cardId = candidates.find((a) => a.type === 'sell')?.cardId ?? selectedCard;
    if (cardId === null) return null;
    return {
      type: 'sell',
      cardId,
      sales: sellAssembled.groups.map((g) => ({
        location: g.tile.location,
        slotIndex: g.tile.slotIndex,
        merchant: g.merchant,
        useMerchantBeer: g.beer.some((b) => b.kind === 'merchant'),
        beerSources: g.beer,
      })),
      ...(sellBonusPending && bonusDevelop !== null && bonusDevelopOptions.includes(bonusDevelop)
        ? { bonusDevelop }
        : {}),
    };
  }, [sellGroups, sellAssembled, candidates, selectedCard, sellBonusPending, bonusDevelop, bonusDevelopOptions]);

  // resolved 优先级：显式选定 > 槽位歧义待选（阻断）> 分组卖出 > network 序列 > develop > scout。
  // 多类型同时收集了参数时按此序取其一，确认钮文案可见所提交内容。
  // 搜寻预填:已选中的行动牌自动算 1 张弃牌,玩家只需再补选 2 张
  const scoutPicksEff =
    selectedCard !== null &&
    candidates.some((a) => a.type === 'scout') &&
    !scoutPicks.includes(selectedCard)
      ? [selectedCard, ...scoutPicks]
      : scoutPicks;

  // --- build 资源来源选择器(煤/铁候选 ≥2 才出现;默认=规范化方案,玩家可逐块改选) ---
  const buildCoalNeed =
    chosen?.type === 'build'
      ? (state.players[seat]?.tiles.find((t) => t.industry === chosen.industry)?.costCoal ?? 0)
      : 0;
  const buildIronNeed =
    chosen?.type === 'build'
      ? (state.players[seat]?.tiles.find((t) => t.industry === chosen.industry)?.costIron ?? 0)
      : 0;
  const coalChoice = useMemo(
    () =>
      chosen?.type === 'build'
        ? explicitCoalSources(state, seat, chosen.location, buildCoalNeed)
        : null,
    [chosen, state, seat, buildCoalNeed],
  );
  const ironChoice = useMemo(
    () => (chosen?.type === 'build' ? explicitIronSources(state, buildIronNeed) : null),
    [chosen, state, buildIronNeed],
  );
  // 选择器出现/变化时同步默认(规范化)方案;消失(换 build/取消)时清空 → 不附字段
  useEffect(() => setBuildCoal(coalChoice?.defaultPlan ?? null), [coalChoice]);
  useEffect(() => setBuildIron(ironChoice?.defaultPlan ?? null), [ironChoice]);

  // --- develop 铁源选择器(候选铁厂 ≥2 才出现;逐块铁源,removals 1 块=1 铁) ---
  const developMatched = matchDevelop(candidates, developPicks);
  const developIronNeed = developMatched?.removals.length ?? 0;
  const developIronChoice = useMemo(
    () => (developMatched !== null ? explicitIronSources(state, developMatched.removals.length) : null),
    [developMatched, state],
  );
  useEffect(() => setDevelopIron(developIronChoice?.defaultPlan ?? null), [developIronChoice]);

  /** 逐块设定某源的取用量(0=不取;夹紧:不超过该源余量与总需求余量)。
   *  单选切换体感:需求已被其他源占满且点的是新源时,直接替换整个选择
   *  (点谁就是谁,不用先删原来的)。 */
  const setSourceCount = (
    setter: (updater: (prev: ResourceSourceRef[] | null) => ResourceSourceRef[] | null) => void,
    options: readonly ResourceSourceOption[],
    need: number,
    ref: SlotRef,
    count: number,
  ): void => {
    setter((prev) => {
      const others = (prev ?? []).filter(
        (r) => !(r.location === ref.location && r.slotIndex === ref.slotIndex),
      );
      const othersTotal = others.reduce((s, r) => s + r.count, 0);
      const available =
        options.find((o) => o.location === ref.location && o.slotIndex === ref.slotIndex)
          ?.available ?? 0;
      // 需求已满且点的是新源 → 单选替换(清空其他,该源取至需求上限)
      if (othersTotal >= need && count > 0) {
        return [{ location: ref.location, slotIndex: ref.slotIndex, count: Math.min(count, need, available) }];
      }
      const cap = Math.max(0, Math.min(count, need - othersTotal, available));
      return cap > 0
        ? [...others, { location: ref.location, slotIndex: ref.slotIndex, count: cap }]
        : others;
    });
  };
  const setBuildCoalCount = (ref: SlotRef, count: number): void =>
    setSourceCount(setBuildCoal, coalChoice?.options ?? [], buildCoalNeed, ref, count);
  const setBuildIronCount = (ref: SlotRef, count: number): void =>
    setSourceCount(setBuildIron, ironChoice?.options ?? [], buildIronNeed, ref, count);
  const setDevelopIronCountFn = (ref: SlotRef, count: number): void =>
    setSourceCount(setDevelopIron, developIronChoice?.options ?? [], developIronNeed, ref, count);

  // chosen 为 build 且存在选择器时,把显式来源附进 Action(新对象;engine 按内容校验)。
  // 候选 <2(0=只能市场/1=自动)时 choice 为 null → 不附字段,保持规范化解析。
  const chosenResolved: Action | null = useMemo(() => {
    if (chosen === null || chosen.type !== 'build') return chosen;
    let out: Action = chosen;
    if (coalChoice !== null && buildCoal !== null) out = { ...out, coalSources: buildCoal };
    if (ironChoice !== null && buildIron !== null) out = { ...out, ironSources: buildIron };
    return out;
  }, [chosen, coalChoice, buildCoal, ironChoice, buildIron]);
  const developResolved: Action | null =
    developMatched !== null && developIronChoice !== null && developIron !== null
      ? { ...developMatched, ironSources: developIron }
      : developMatched;

  const networkResolved = useMemo(() => {
    if (networkMatch.exact === null) return null;
    let out: Action = networkMatch.exact;
    if (networkBeer !== null) out = { ...out, beerSource: networkBeer };
    // 逐段煤源(bug1):仅当该段有真实选择(候选 ≥2)且已选计划时附显式源
    if (networkCoalChoicesArr.length > 0) {
      const cs = out.links.map((_, li) => {
        const plan = networkCoalChoicesArr[li] !== null && networkCoalChoicesArr[li] !== undefined ? networkCoal[li] : null;
        const first = plan?.[0];
        return first !== undefined && first.count > 0 ? { location: first.location, slotIndex: first.slotIndex } : null;
      });
      if (cs.some((x) => x !== null)) out = { ...out, coalSources: cs };
    }
    return out;
  }, [networkMatch.exact, networkBeer, networkCoalChoicesArr, networkCoal]);
  const resolved: Action | null =
    chosenResolved ??
    (buildChoices.length > 0
      ? null
      : sellAction ??
        (pickedLinks.length > 0 ? networkResolved : null) ??
        developResolved ??
        matchScout(legalActions, hand, scoutPicksEff));

  /** 显式选定(choose)后的任何参数变更都使选定失效——否则一键出售 ×2 会钉死,
   *  继续拼第三组也无法提交(确认钮停留在一键的组合)。 */
  const clearChosen = (): void => setChosen(null);

  const pickSellTile = (ref: SlotRef): void => {
    clearChosen();
    const same =
      sellTile !== null && sellTile.location === ref.location && sellTile.slotIndex === ref.slotIndex;
    // 当前组已选齐(板块+贸易商+啤酒够数)时直接点下一块不同板块
    // = 收下当前组并选中该板块开新组(不再整组作废)
    const curPlaced = sellTile !== null ? state.board.slots[sellTile.location]?.[sellTile.slotIndex] : null;
    const complete =
      sellTile !== null && sellMerchant !== null && curPlaced != null && sellBeer.length === curPlaced.tile.beerToFlip;
    if (complete && !same) {
      setSellGroups((prev) => [...prev, { tile: sellTile!, merchant: sellMerchant!, beer: sellBeer }]);
      setSellTile(ref);
      setSellMerchant(null);
      setSellBeer([]);
      return;
    }
    setSellTile(same ? null : ref);
    setSellMerchant(null);
    setSellBeer([]);
  };

  const pickSellMerchant = (id: MerchantId): void => {
    clearChosen();
    setSellMerchant((prev) => (prev === id ? null : id));
    setSellBeer((prev) => prev.filter((b) => b.kind !== 'merchant'));
  };

  /** 当前组的商人桶格选择(候选 ≥2 才是真实选择;否则 null = 自动解析不附 tileIndex)。 */
  const currentBarrelChoice = (): { options: number[]; defaultIndex: number } | null => {
    if (sellMerchant === null || sellTile === null) return null;
    const ind = state.board.slots[sellTile.location]?.[sellTile.slotIndex]?.tile.industry;
    if (ind === undefined) return null;
    return explicitMerchantBarrel(
      state.merchants[sellMerchant],
      ind,
      committedBeer.merchantUses.filter((u) => u.merchant === sellMerchant),
    );
  };

  const toggleSellMerchantBarrel = (): void => {
    clearChosen();
    const choice = currentBarrelChoice();
    setSellBeer((prev) =>
      prev.some((b) => b.kind === 'merchant')
        ? prev.filter((b) => b.kind !== 'merchant')
        : [...prev, choice !== null ? { kind: 'merchant', tileIndex: choice.defaultIndex } : { kind: 'merchant' }],
    );
  };

  const setSellMerchantBarrelIndex = (tileIndex: number): void => {
    clearChosen();
    setSellBeer((prev) => [
      ...prev.filter((b) => b.kind !== 'merchant'),
      { kind: 'merchant', tileIndex },
    ]);
  };

  const setSellBreweryCount = (ref: SlotRef, count: number): void => {
    clearChosen();
    setSellBeer((prev) => {
      const rest = prev.filter(
        (b) => !(b.kind === 'brewery' && b.location === ref.location && b.slotIndex === ref.slotIndex),
      );
      const adds: BeerSourceRef[] = Array.from({ length: Math.max(0, count) }, () => ({
        kind: 'brewery',
        location: ref.location,
        slotIndex: ref.slotIndex,
      }));
      return [...rest, ...adds];
    });
  };

  const commitSellGroup = (): void => {
    clearChosen();
    if (sellTile === null || sellMerchant === null) return;
    const placed = state.board.slots[sellTile.location]?.[sellTile.slotIndex];
    if (placed == null || sellBeer.length !== placed.tile.beerToFlip) return;
    setSellGroups((prev) => [...prev, { tile: sellTile, merchant: sellMerchant, beer: sellBeer }]);
    setSellTile(null);
    setSellMerchant(null);
    setSellBeer([]);
  };

  const removeSellGroup = (i: number): void => {
    clearChosen();
    setSellGroups((prev) => prev.filter((_, idx) => idx !== i));
  };

  const clickMerchant = (id: MerchantId): void => {
    if (!candidates.some((a) => a.type === 'sell')) return;
    if (sellTile === null) return; // 顺序约束:先选建筑,否则无效
    pickSellMerchant(id);
  };

  const clickMerchantBeer = (id: MerchantId, tileIndex: number): void => {
    if (!candidates.some((a) => a.type === 'sell')) return;
    if (sellTile === null) return; // 顺序约束:先选建筑,否则无效
    const ind = state.board.slots[sellTile.location]?.[sellTile.slotIndex]?.tile.industry;
    if (ind === undefined) return;
    const m = state.merchants[id];
    // 桶按板块格绑定:点的这格桶须"收当前板块产业(精确图标或万能)"且未被已收组占位
    const usable = merchantBarrelOptions(
      m,
      ind,
      committedBeer.merchantUses.filter((u) => u.merchant === id),
    );
    if (!usable.includes(tileIndex)) return;
    clearChosen();
    if (sellMerchant !== id) setSellMerchant(id); // 顺带切到该商人
    setSellBeer((prev) => {
      const base = sellMerchant === id ? prev : prev.filter((b) => b.kind !== 'merchant');
      const entry = base.find((b) => b.kind === 'merchant');
      // 再点同一格 = 取消该桶(无 tileIndex 的旧选择等价于唯一可用格)
      const curIdx =
        entry !== undefined && entry.kind === 'merchant'
          ? (entry.tileIndex ?? (usable.length === 1 ? usable[0] : undefined))
          : undefined;
      if (entry !== undefined && curIdx === tileIndex) {
        return base.filter((b) => b.kind !== 'merchant');
      }
      return [
        ...base.filter((b) => b.kind !== 'merchant'),
        usable.length >= 2 ? { kind: 'merchant', tileIndex } : { kind: 'merchant' },
      ];
    });
  };

  const clickSlot = (location: LocationId, slotIndex: number, forceBuild = false): void => {
    const placedT = state.board.slots[location]?.[slotIndex];
    // 双轨选酒:选完两条路后点可用酒厂 = 选该酒源(等价行动栏按钮)
    if (
      networkBeerOptions.length > 0 &&
      placedT &&
      !placedT.flipped &&
      placedT.tile.industry === 'brewery' &&
      placedT.resources > 0 &&
      networkBeerOptions.some((o) => o.location === location && o.slotIndex === slotIndex)
    ) {
      pickNetworkBeer({ location, slotIndex });
      return;
    }
    // 煤/铁源图上点选(等价行动栏"点按取量"按钮):来源选择器激活时,点对应矿/厂
    // 即按按钮同规则取量(到顶再点取消;需求已满点新源=单选替换)。
    // network 逐段煤:赋给首个"该源为合法候选"的路段(该段内同样单选替换)。
    if (placedT && !placedT.flipped && placedT.resources > 0) {
      const ref = { location, slotIndex };
      const isOption = (c: ResourceSourceChoice | null | undefined): boolean =>
        c !== null && c !== undefined && c.options.some((o) => o.location === location && o.slotIndex === slotIndex);
      if (placedT.tile.industry === 'coal') {
        const li = networkCoalChoicesArr.findIndex((c) => isOption(c));
        if (li >= 0) {
          const cur = (networkCoal[li] ?? []).find((r) => r.location === location && r.slotIndex === slotIndex)?.count ?? 0;
          setNetworkCoalCount(li, ref, cur > 0 ? 0 : 1);
          return;
        }
        if (isOption(coalChoice) && buildCoal !== null) {
          const o = coalChoice!.options.find((x) => x.location === location && x.slotIndex === slotIndex)!;
          setBuildCoalCount(ref, nextSourceCount(buildCoal, buildCoalNeed, o.available, ref));
          return;
        }
      }
      if (placedT.tile.industry === 'iron') {
        if (isOption(ironChoice) && buildIron !== null) {
          const o = ironChoice!.options.find((x) => x.location === location && x.slotIndex === slotIndex)!;
          setBuildIronCount(ref, nextSourceCount(buildIron, buildIronNeed, o.available, ref));
          return;
        }
        if (isOption(developIronChoice) && developIron !== null) {
          const o = developIronChoice!.options.find((x) => x.location === location && x.slotIndex === slotIndex)!;
          setDevelopIronCountFn(ref, nextSourceCount(developIron, developIronNeed, o.available, ref));
          return;
        }
      }
    }
    // 卖出流图上点选(顺序约束同按钮行):自己可卖板块 = 选本组建筑;
    // 酒厂 = 加一桶啤酒(须已选建筑+贸易商,先点酒厂无效)。
    // 产业预选(按钮流走建造)或拖拽(forceBuild)时,占用槽一律按建造解析(含己方改建)
    const sellFlow = !forceBuild && buildIndustry === null && candidates.some((a) => a.type === 'sell');
    if (sellFlow && placedT && !placedT.flipped) {
      if (placedT.player === seat && placedT.tile.sellable) {
        pickSellTile({ location, slotIndex });
        return;
      }
      if (
        placedT.tile.industry === 'brewery' &&
        placedT.resources > 0 &&
        sellTile !== null &&
        sellMerchant !== null
      ) {
        const used = sellBeer.filter(
          (b) => b.kind === 'brewery' && b.location === location && b.slotIndex === slotIndex,
        ).length;
        if (used < placedT.resources) setSellBreweryCount({ location, slotIndex }, used + 1);
        return;
      }
    }
    let builds = placeableBuildsAt(state, seat, candidates, location, slotIndex);
    // 产业预选:只在该产业内解析(槽位多产业歧义被预选消解)
    if (buildIndustry !== null) {
      builds = builds.filter((a) => a.industry === buildIndustry);
    }
    if (builds.length > 0) {
      // 建造被选中(含拖拽/预选触发的改建):出售暂存联动清空,左侧不再停留在出售行
      setSellTile(null);
      setSellMerchant(null);
      setSellBeer([]);
      setSellGroups([]);
      setBonusDevelop(null);
    }
    if (builds.length === 1) {
      const b = builds[0]!;
      // 双-双图标槽:玩家点的就是想建的槽位 → 附显式 slotIndex(engine 校验同规则)
      const explicit = explicitBuildSlot(state, seat, b, { location, slotIndex });
      setChosen(explicit !== undefined ? { ...b, slotIndex: explicit } : b);
      setBuildChoices([]);
      setChoicesSlot(null);
      return;
    }
    if (builds.length > 1) {
      setBuildChoices(builds);
      setChoicesSlot({ location, slotIndex });
      setChosen(null);
      return;
    }
  };

  /** 产业预选切换:再点同一产业取消;切换时清掉槽位歧义与已选 build。 */
  const pickIndustry = (ind: IndustryType): void => {
    setBuildIndustry((prev) => (prev === ind ? null : ind));
    // 切到建造流:清掉铺路/卖出/双轨酒源暂存,避免地图上残留无关高亮
    setPickedLinks([]);
    setSellTile(null);
    setSellMerchant(null);
    setSellBeer([]);
    setSellGroups([]);
    setBonusDevelop(null);
    setNetworkBeer(null);
    setBuildChoices([]);
    setChoicesSlot(null);
    // 切换/取消产业预选:与此产业无关的显式选定失效(含一键出售)
    setChosen((prev) => (prev !== null && (prev.type !== 'build' || prev.industry !== ind) ? null : prev));
  };

  const clickLink = (linkIndex: number): void => {
    clearChosen();
    // 点末条 = 撤销
    if (pickedLinks[pickedLinks.length - 1] === linkIndex) {
      setPickedLinks(pickedLinks.slice(0, -1));
      return;
    }
    const next = [...pickedLinks, linkIndex];
    if (matchNetwork(candidates, next).valid) {
      setPickedLinks(next);
    }
  };

  /**
   * develop 点选：0→1→2→0 循环（第 2 次点同产业 = 双研发同产业两块，
   * 仅当 legalActions 含 [x,x] 候选时开放；否则 0→1→0 即原 toggle 语义）。
   */
  const toggleDevelop = (ind: IndustryType): void => {
    clearChosen();
    setDevelopPicks((prev) => {
      const count = prev.filter((x) => x === ind).length;
      if (count === 0) return prev.length >= 2 ? prev : [...prev, ind];
      if (count === 1) {
        if (developDoubles(candidates).has(ind) && prev.length < 2) return [...prev, ind];
        const i = prev.indexOf(ind);
        return [...prev.slice(0, i), ...prev.slice(i + 1)];
      }
      // count === 2 → 全取消该产业
      return prev.filter((x) => x !== ind);
    });
  };

  const toggleScoutCard = (cardId: string): void => {
    clearChosen();
    // 当前行动牌(selectedCard)视为已选且不可取消——搜寻弃 3 张本就含它
    if (cardId === selectedCard) return;
    setScoutPicks((prev) => {
      const i = prev.indexOf(cardId);
      if (i >= 0) return [...prev.slice(0, i), ...prev.slice(i + 1)];
      if (prev.length >= 3) return prev; // scout 恰 3 张
      return [...prev, cardId];
    });
  };

  const choose = (action: Action): void => {
    // 槽位歧义待选后选定:同样附显式 slotIndex(若该产业允许双-双自选)
    if (action.type === 'build' && choicesSlot !== null) {
      const explicit = explicitBuildSlot(state, seat, action, choicesSlot);
      setChosen(explicit !== undefined ? { ...action, slotIndex: explicit } : action);
    } else {
      setChosen(action);
    }
    setBuildChoices([]);
    setChoicesSlot(null);
  };

  /** 建造预览:显式槽位直接落所点槽;否则按引擎规范化(单图标槽优先等)。 */
  const buildPreview = useMemo(() => {
    if (chosen?.type !== 'build') return null;
    if (chosen.slotIndex !== undefined) {
      return { location: chosen.location, slotIndex: chosen.slotIndex, industry: chosen.industry };
    }
    const def = state.players[seat]?.tiles.find((t) => t.industry === chosen.industry);
    if (def === undefined) return null;
    const target = resolveBuildSlot(state, seat, chosen.location, chosen.industry, def.level);
    if (target === null) return null;
    return { location: target.location, slotIndex: target.slotIndex, industry: chosen.industry };
  }, [chosen, state, seat]);

  /** 啤酒匹配线:分组卖出按显式来源画(已收组+当前组已选);否则沿用规范化(resolved 为卖货时)。 */
  const beerMatches = useMemo(() => {
    const out: { from: LocationId | MerchantId; to: LocationId }[] = [];
    const pushGroup = (tile: SlotRef, merchant: MerchantId, beer: BeerSourceRef[]): void => {
      for (const b of beer) {
        out.push({ from: b.kind === 'merchant' ? merchant : b.location, to: tile.location });
      }
    };
    for (const g of sellGroups) pushGroup(g.tile, g.merchant, g.beer);
    if (sellTile !== null && sellMerchant !== null) pushGroup(sellTile, sellMerchant, sellBeer);
    if (out.length > 0) return out;
    if (resolved?.type !== 'sell') return [];
    // 与 consumeBeer 规范化同序:自有酒厂按 LocationId 字典序取首个有余量者
    const ownBreweries = Object.entries(state.board.slots)
      .filter(([, slotsOfLoc]) =>
        slotsOfLoc.some(
          (t) => t && t.player === seat && !t.flipped && t.tile.industry === 'brewery' && t.resources > 0,
        ),
      )
      .map(([loc]) => loc as LocationId)
      .sort();
    let ownIdx = 0;
    return resolved.sales.map((sale) => {
      if (sale.useMerchantBeer) {
        return { from: sale.merchant, to: sale.location };
      }
      const from = ownBreweries[Math.min(ownIdx, Math.max(ownBreweries.length - 1, 0))];
      ownIdx += 1;
      return { from: from ?? sale.location, to: sale.location };
    });
  }, [resolved, state.board.slots, seat, sellGroups, sellTile, sellMerchant, sellBeer]);

  // 煤/铁源候选高亮:来源选择器激活(network 逐段煤/建造煤铁/研发铁)时,
  // 把可点选的矿/厂槽位圈出来,提示玩家除按钮外也可直接点图。
  const resourceSourceSlots = useMemo(() => {
    const seen = new Set<string>();
    const out: SlotRef[] = [];
    const push = (o: ResourceSourceOption): void => {
      const key = `${o.location}:${o.slotIndex}`;
      if (seen.has(key)) return;
      seen.add(key);
      out.push({ location: o.location, slotIndex: o.slotIndex });
    };
    for (const c of networkCoalChoicesArr) c?.options.forEach(push);
    coalChoice?.options.forEach(push);
    ironChoice?.options.forEach(push);
    developIronChoice?.options.forEach(push);
    return out;
  }, [networkCoalChoicesArr, coalChoice, ironChoice, developIronChoice]);

  // 铺路中的啤酒高亮:双轨不可用商人桶——选完两条路后只圈可用酒源
  // (自家任意 + 连通第二条的对手酒厂);铺路未满两条时只留自家酒厂提示
  const highlightsFinal = useMemo(() => {
    let h = highlights;
    if (pickedLinks.length > 0 && buildIndustry === null) {
      const base = h.beerSources ?? { locations: [], merchants: [] };
      h =
        networkBeerOptions.length > 0
          ? {
              ...h,
              beerSources: {
                locations: [...new Set(networkBeerOptions.map((o) => o.location))] as LocationId[],
                merchants: [] as MerchantId[],
              },
            }
          : { ...h, beerSources: { locations: base.locations ?? [], merchants: [] as MerchantId[] } };
    }
    if (resourceSourceSlots.length > 0) h = { ...h, resourceSources: resourceSourceSlots };
    return h;
  }, [highlights, pickedLinks.length, networkBeerOptions, resourceSourceSlots, buildIndustry]);

  return {
    candidates,
    highlights: highlightsFinal,
    pickedLinks,
    networkCanExtend: networkMatch.canExtend,
    networkBeer,
    networkBeerOptions,
    pickNetworkBeer,
    networkCoalChoices: networkCoalChoicesArr,
    networkCoal,
    setNetworkCoalCount,
    resetNetworkCoal,
    developPicks,
    developChoices: developOptions(candidates),
    scoutPicks: scoutPicksEff,
    scoutAvailable: candidates.some((a) => a.type === 'scout'),
    sellSingles: visibleSellSingles,
    sellFullSet: sell.fullSet,
    sellTile,
    sellGroups,
    sellMerchant,
    sellBeer,
    committedBeer,
    sellBonusPending,
    bonusDevelop,
    bonusDevelopOptions,
    pickBonusDevelop,
    pickSellTile,
    pickSellMerchant,
    toggleSellMerchantBarrel,
    setSellMerchantBarrelIndex,
    setSellBreweryCount,
    commitSellGroup,
    removeSellGroup,
    clickMerchant,
    clickMerchantBeer,
    buildChoices,
    buildPreview,
    buildIndustry,
    pickIndustry,
    buildCoalOptions: coalChoice?.options ?? [],
    buildCoalNeed,
    buildCoal: buildCoal ?? [],
    setBuildCoalCount,
    resetBuildCoal: () => setBuildCoal(coalChoice?.defaultPlan ?? null),
    buildIronOptions: ironChoice?.options ?? [],
    buildIronNeed,
    buildIron: buildIron ?? [],
    setBuildIronCount,
    resetBuildIron: () => setBuildIron(ironChoice?.defaultPlan ?? null),
    developIronOptions: developIronChoice?.options ?? [],
    developIronNeed,
    developIron: developIron ?? [],
    setDevelopIronCount: setDevelopIronCountFn,
    resetDevelopIron: () => setDevelopIron(developIronChoice?.defaultPlan ?? null),
    beerMatches,
    resolved,
    clickSlot,
    clickLink,
    toggleDevelop,
    toggleScoutCard,
    choose,
    reset,
  };
}

export interface ActionBarProps {
  myTurn: boolean;
  /** 当前行动方显示名（非本人时展示"等待 X 行动"）。 */
  waitingFor: string;
  selectedCard: string | null;
  /** 本人手牌（scout 弃牌选择用）。 */
  hand: Card[];
  draft: ActionDraft;
  /** 完整局面（收益预览/啤酒显示用）。 */
  state: FilteredState;
  /** 被扣住待确认的座位（= 本人时显示"结束回合/重置本回合"双按钮）。 */
  turnHold: PlayerIndex | null;
  seat: PlayerIndex;
  /** 本人回合进行中且已行动过(显示"重置本回合"撤回按钮)。 */
  canResetTurn: boolean;
  onConfirm: () => void;
  onCancel: () => void;
  onEndTurn: () => void;
  onResetTurn: () => void;
}

export function ActionBar({
  myTurn,
  waitingFor,
  selectedCard,
  hand,
  draft,
  state,
  turnHold,
  seat,
  canResetTurn,
  onConfirm,
  onCancel,
  onEndTurn,
  onResetTurn,
}: ActionBarProps): ReactElement {
  // 现金实时标记:显眼处常驻;暂存行动时预览结算后的现金(取消/重置即恢复)
  const money = state.players[seat]?.money ?? 0;
  const projected =
    draft.resolved !== null ? money + moneyDelta(draft.resolved, state, seat) : null;
  const moneyChip = (showProjection: boolean): ReactElement => (
    <span className="action-money" data-testid="action-money">
      <img className="coin-icon" src={`${import.meta.env.BASE_URL}coins/1.png`} alt="" />
      £{money}
      {showProjection && projected !== null && projected !== money ? (
        <span className={`action-money-delta ${projected > money ? 'pos' : 'neg'}`}>
          → £{projected}
        </span>
      ) : null}
    </span>
  );

  // 回合打满待确认:显式"结束回合"放行;"重置本回合"撤销重来
  if (turnHold === seat) {
    return (
      <section className="action-bar turn-hold" data-testid="action-bar">
        <div className="action-bar-head">{moneyChip(false)}</div>
        <p data-testid="turn-hold-hint">本回合行动已完成。确认后进入下一位玩家;也可以重置本回合重新行动。</p>
        <div className="action-confirm">
          <button type="button" data-testid="end-turn" onClick={onEndTurn}>
            结束回合
          </button>
          <button type="button" data-testid="reset-turn" className="btn-ghost" onClick={onResetTurn}>
            重置本回合
          </button>
        </div>
      </section>
    );
  }
  if (!myTurn) {
    return (
      <section className="action-bar" data-testid="action-bar">
        <div className="action-bar-head">{moneyChip(false)}</div>
        <p data-testid="waiting" className={turnHold !== null ? 'waiting-hold' : undefined}>
          {state.phase === 'game-over'
            ? '对局已结束,可自由查看版图与记录'
            : turnHold !== null
              ? `等待 ${waitingFor} 确认回合…`
              : `等待 ${waitingFor} 行动…`}
        </p>
      </section>
    );
  }

  const builds = draft.candidates.filter((a) => a.type === 'build');
  const networks = draft.candidates.filter((a) => a.type === 'network');
  const sells = draft.candidates.filter((a) => a.type === 'sell');
  const loan = draft.candidates.find((a) => a.type === 'loan');
  const pass = draft.candidates.find((a) => a.type === 'pass');
  // 过:仅当该牌没有任何其他可执行行动时兜底出现(防死锁,例如贷款已不可用)
  const onlyPass =
    draft.candidates.length > 0 && draft.candidates.every((a) => a.type === 'pass');
  // 建造行产业按钮:候选中的产业去重(按候选出现序)
  const buildIndustries = [...new Set(builds.map((a) => a.industry))];

  // 建造行全局显隐(localStorage 记住;朋友局可整行收起,地图点选建造不受影响)
  const storage = typeof localStorage === 'undefined' ? null : localStorage;
  const [buildRowHidden, setBuildRowHidden] = useState<boolean>(
    () => storage?.getItem('brass-build-row') === 'hidden',
  );
  const toggleBuildRow = (): void => {
    const v = !buildRowHidden;
    setBuildRowHidden(v);
    storage?.setItem('brass-build-row', v ? 'hidden' : 'visible');
  };

  // 不可执行原因提示(项 1/4):选了牌但没有任何建造/卖货目标时,说明原因
  const hasSellableOnBoard = Object.values(state.board.slots).some((slotsOfLoc) =>
    slotsOfLoc.some(
      (t) =>
        t &&
        t.player === seat &&
        !t.flipped &&
        (t.tile.industry === 'cotton' || t.tile.industry === 'manufacturer' || t.tile.industry === 'pottery'),
    ),
  );
  const hints: string[] = [];
  if (selectedCard !== null) {
    if (builds.length === 0 && networks.length === 0 && sells.length === 0) {
      hints.push('该牌当前没有可执行的建造/连接目标（可能：运河时代每城限 1 块、无匹配空槽、不在你的网络内）。');
    }
    if (sells.length === 0 && hasSellableOnBoard) {
      hints.push('有可卖板块但暂不可售：板块需连通到收该货图标的商人（自己的酒不需连通）。');
    }
  }

  const preview = draft.resolved !== null ? previewOf(draft.resolved, state, seat) : null;

  return (
    <section className="action-bar" data-testid="action-bar">
      <div className="action-bar-head">{moneyChip(true)}</div>
      <div className="action-sections">
        {/* 双轨选酒行:选完两条路后所有可消耗酒 token(自家任意/连通第二条的对手,不可用商人桶);
            按钮与图上点酒厂等价;仅剩 1 个时自动选中 */}
        {draft.networkBeerOptions.length > 0 ? (
          <div className="action-choices" data-testid="network-beer-options">
            <span>双轨酒（选 1 桶）：</span>
            {draft.networkBeerOptions.map((o) => (
              <button
                key={`${o.location}:${o.slotIndex}`}
                type="button"
                data-testid={`network-beer-${o.location}-${o.slotIndex}`}
                className={
                  draft.networkBeer?.location === o.location && draft.networkBeer.slotIndex === o.slotIndex
                    ? 'selected'
                    : undefined
                }
                onClick={() => draft.pickNetworkBeer(o)}
              >
                {o.own ? '自家' : '对手'}·{locationName(o.location)}（{o.barrels} 桶）
              </button>
            ))}
            {draft.networkBeer === null ? (
              <span className="action-row-none">不选则按序自动消耗</span>
            ) : null}
          </div>
        ) : null}
        {/* network 逐段煤源行(bug1):候选 ≥2 才出现;默认规范化最近源,可改选/恢复自动 */}
        {draft.networkCoalChoices.map((choice, li) => {
          if (choice === null || choice === undefined) return null;
          const picked = draft.networkCoal[li] ?? [];
          return (
            <div className="action-choices" data-testid={`network-coal-options-${li}`} key={`network-coal-${li}`}>
              <span>第 {li + 1} 段路煤（选 1 块）：</span>
              {choice.options.map((o) => {
                const cur = picked.find((r) => r.location === o.location && r.slotIndex === o.slotIndex)?.count ?? 0;
                return (
                  <button
                    key={`${o.location}:${o.slotIndex}`}
                    type="button"
                    data-testid={`network-coal-${li}-${o.location}-${o.slotIndex}`}
                    className={cur > 0 ? 'selected' : undefined}
                    onClick={() => draft.setNetworkCoalCount(li, o, cur > 0 ? 0 : 1)}
                  >
                    {o.owner === seat ? '自家' : '对手'}·{locationName(o.location)}（{o.available} 煤）
                  </button>
                );
              })}
              <button type="button" className="btn-ghost" data-testid={`network-coal-${li}-auto`} onClick={() => draft.resetNetworkCoal(li)}>
                恢复自动
              </button>
            </div>
          );
        })}
        {/* 建造行:常驻可整行收起(全局记住);产业按钮带 等级+花费 */}
        {buildRowHidden ? (
          <div className="action-choices" data-testid="build-options">
            <button
              type="button"
              className="row-toggle"
              data-testid="build-row-toggle"
              title="展开建造行"
              onClick={toggleBuildRow}
            >
              建造 ▸
            </button>
          </div>
        ) : (
        <div className={`action-choices${builds.length === 0 ? ' row-disabled' : ''}`} data-testid="build-options">
          <span>建造：</span>
          {buildIndustries.length === 0 ? (
            <span className="action-row-none">选牌后在此选产业</span>
          ) : (
            buildIndustries.map((ind) => {
              const tile = state.players[seat]?.tiles.find((t) => t.industry === ind);
              return (
                <button
                  key={ind}
                  type="button"
                  data-testid={`build-ind-${ind}`}
                  className={draft.buildIndustry === ind ? 'selected' : undefined}
                  onClick={() => draft.pickIndustry(ind)}
                >
                  {industryName(ind)}
                  {tile !== undefined
                    ? ` L${tile.level} £${tile.costMoney}${tile.costCoal > 0 ? `·煤${tile.costCoal}` : ''}${tile.costIron > 0 ? `·铁${tile.costIron}` : ''}`
                    : ''}
                </button>
              );
            })
          )}
          {builds.length > 0 ? <span className="action-row-hint">再点棋盘高亮槽位</span> : null}
          <button
            type="button"
            className="row-toggle"
            data-testid="build-row-toggle"
            title="隐藏建造行(全局记住,再点'建造 ▸'可展开)"
            onClick={toggleBuildRow}
          >
            −
          </button>
        </div>
        )}
        {draft.buildChoices.length > 0 ? (
          <div className="action-choices" data-testid="build-choices">
            <span>该槽位可建：</span>
            {draft.buildChoices.map((a) => (
              <button
                key={a.industry}
                type="button"
                onClick={() => draft.choose(a)}
              >
                {describeAction(a)}
              </button>
            ))}
          </div>
        ) : null}

        <div className={`action-choices${draft.developChoices.length === 0 ? ' row-disabled' : ''}`} data-testid="develop-options">
          <span>研发{draft.developChoices.length > 0 ? '（1-2 块；同产业再点一次 = 研发两块）' : ''}：</span>
          {draft.developChoices.length === 0 ? (
            <span className="action-row-none">—</span>
          ) : (
            draft.developChoices.map((ind) => {
              const count = draft.developPicks.filter((x) => x === ind).length;
              return (
                <button
                  key={ind}
                  type="button"
                  data-testid={`develop-opt-${ind}`}
                  className={count > 0 ? 'selected' : undefined}
                  onClick={() => draft.toggleDevelop(ind)}
                >
                  {industryName(ind)}
                  {count > 0 ? ` ×${count}` : ''}
                </button>
              );
            })
          )}
        </div>

        <ResourceSourceDetails draft={draft} state={state} seat={seat} />

        <SellDetails draft={draft} state={state} seat={seat} />

        <div className={`action-choices${draft.scoutAvailable ? '' : ' row-disabled'}`} data-testid="scout-options">
          <span>搜寻{draft.scoutAvailable ? `：选 3 张弃牌（已选 ${draft.scoutPicks.length}/3）` : '：'}</span>
          {!draft.scoutAvailable ? (
            <span className="action-row-none">—</span>
          ) : (
            hand.map((c) => (
              <button
                key={c.id}
                type="button"
                data-testid={`scout-card-${c.id}`}
                className={draft.scoutPicks.includes(c.id) ? 'selected' : undefined}
                disabled={draft.scoutPicks.length >= 3 && !draft.scoutPicks.includes(c.id)}
                onClick={() => draft.toggleScoutCard(c.id)}
              >
                {cardName(c)}
              </button>
            ))
          )}
        </div>

        <div className={`action-choices${loan === undefined && !onlyPass ? ' row-disabled' : ''}`} data-testid="loan-row">
          <span>贷款：</span>
          {loan === undefined && !onlyPass ? (
            <span className="action-row-none">—</span>
          ) : (
            <>
              {loan !== undefined ? (
                <button type="button" data-testid="quick-loan" onClick={() => draft.choose(loan)}>
                  £30（收入 −3 级）
                </button>
              ) : null}
              {/* 过:仅当该牌没有任何其他可执行行动时兜底出现,防死锁 */}
              {onlyPass && pass !== undefined ? (
                <button type="button" data-testid="quick-pass" onClick={() => draft.choose(pass)}>
                  {describeAction(pass)}
                </button>
              ) : null}
            </>
          )}
        </div>
      </div>

      <div className="action-confirm">
        {hints.map((h) => (
          <p className="action-blocked-hint" data-testid="blocked-hint" key={h}>
            {h}
          </p>
        ))}
        {preview !== null && (preview.gains.length > 0 || preview.costs.length > 0) ? (
          <p className="action-preview" data-testid="action-preview">
            {preview.gains.length > 0 ? `收益：${preview.gains.join('、')}` : ''}
            {preview.gains.length > 0 && preview.costs.length > 0 ? '｜' : ''}
            {preview.costs.length > 0 ? `花费：${preview.costs.join('、')}` : ''}
          </p>
        ) : null}
        <button
          type="button"
          data-testid="confirm-action"
          disabled={draft.resolved === null}
          onClick={onConfirm}
        >
          {draft.resolved === null ? '确认（先完成选择）' : `确认：${buildActionLabel(state, seat, draft.resolved)}`}
        </button>
        <button
          type="button"
          data-testid="cancel-draft"
          title="清空当前未确认的选择（不影响已提交的行动）"
          onClick={onCancel}
        >
          取消选择
        </button>
        <button
          type="button"
          data-testid="reset-turn"
          className="btn-ghost"
          disabled={!canResetTurn}
          title={canResetTurn ? '撤销本回合已提交的全部行动,回到回合初' : '本回合还没有可撤回的行动'}
          onClick={onResetTurn}
        >
          重置本回合
        </button>
      </div>
    </section>
  );
}

/** 卖出分组选择器(经典 ActionBar 与宽屏 TopActionBar 共用)。 */
export function SellDetails({
  draft,
  state,
  seat,
}: {
  draft: ActionDraft;
  state: FilteredState;
  seat: PlayerIndex;
}): ReactElement {
          const sellRowDisabled = draft.sellSingles.length === 0 && draft.sellFullSet === null && draft.sellGroups.length === 0;
          // 该板块当前真能卖向的商人(与地图高亮同一份判定;已收组酒桶占用已扣减),建筑行只列非空的
          const feasibleMerchants = (t: SlotRef, beerToFlip: number): MerchantId[] =>
            feasibleSellMerchants(state, seat, t, beerToFlip, draft.committedBeer);
          const sellableNow = sellableTilesFor(state, seat).filter(
            (t) =>
              !draft.sellGroups.some((g) => g.tile.location === t.location && g.tile.slotIndex === t.slotIndex) &&
              feasibleMerchants(t, t.beerToFlip).length > 0,
          );
          const curPlaced = draft.sellTile !== null ? state.board.slots[draft.sellTile.location]?.[draft.sellTile.slotIndex] : null;
          const curNeed = curPlaced?.tile.beerToFlip ?? 0;
          const curMerchants = draft.sellTile !== null ? feasibleMerchants(draft.sellTile, curNeed) : [];
          const curBeerSources = draft.sellMerchant !== null && curPlaced != null ? beerSourcesFor(state, seat, draft.sellMerchant, curPlaced.tile.industry, draft.committedBeer) : null;
          const breweryUsed = new Map<string, number>();
          for (const b of draft.sellBeer) {
            if (b.kind !== 'brewery') continue;
            const k = `${b.location}:${b.slotIndex}`;
            breweryUsed.set(k, (breweryUsed.get(k) ?? 0) + 1);
          }
          const BARREL_NUM = ['①', '②', '③', '④', '⑤'];
          return (
            <>
              <div className={`action-choices${sellRowDisabled ? ' row-disabled' : ''}`} data-testid="sell-options">
                <span>出售：</span>
                {sellRowDisabled ? (
                  <span className="action-row-none">—</span>
                ) : (
                  <>
                    {draft.sellGroups.map((g, i) => {
                      const placed = state.board.slots[g.tile.location]?.[g.tile.slotIndex];
                      return (
                        <button
                          key={i}
                          type="button"
                          data-testid={`sell-group-${i}`}
                          title="点击移除本组"
                          onClick={() => draft.removeSellGroup(i)}
                        >
                          {locationName(g.tile.location)}
                          {placed !== null && placed !== undefined ? industryName(placed.tile.industry) : ''}→{merchantName(g.merchant)}（酒×{g.beer.length}）✕
                        </button>
                      );
                    })}
                    {draft.sellFullSet !== null && draft.sellGroups.length === 0 ? (
                      <button
                        type="button"
                        data-testid="sell-full-set"
                        onClick={() => draft.choose(draft.sellFullSet!)}
                      >
                        一键：{describeAction(draft.sellFullSet)}
                      </button>
                    ) : null}
                  </>
                )}
              </div>
              {!sellRowDisabled ? (
                <div className="sell-builder" data-testid="sell-builder">
                  <div className="action-choices">
                    <span>板块：</span>
                    {sellableNow.map((t) => (
                      <button
                        key={`${t.location}:${t.slotIndex}`}
                        type="button"
                        data-testid={`sell-tile-${t.location}-${t.slotIndex}`}
                        className={
                          draft.sellTile?.location === t.location && draft.sellTile.slotIndex === t.slotIndex
                            ? 'selected'
                            : undefined
                        }
                        onClick={() => draft.pickSellTile(t)}
                      >
                        {locationName(t.location)}{industryName(t.industry)} L{t.level}
                        {t.beerToFlip > 0 ? `（酒×${t.beerToFlip}）` : ''}
                      </button>
                    ))}
                  </div>
                  {draft.sellTile !== null ? (
                    <div className="action-choices">
                      <span>贸易商：</span>
                      {curMerchants.length === 0 ? (
                        <span className="action-row-none">无可达且收货的商人（或啤酒不足）</span>
                      ) : (
                        curMerchants.map((id) => (
                          <button
                            key={id}
                            type="button"
                            data-testid={`sell-merchant-${id}`}
                            className={draft.sellMerchant === id ? 'selected' : undefined}
                            onClick={() => draft.pickSellMerchant(id)}
                          >
                            {merchantName(id)}
                          </button>
                        ))
                      )}
                    </div>
                  ) : null}
                  {draft.sellTile !== null && draft.sellMerchant !== null && curBeerSources !== null && curNeed > 0 ? (
                    <div className="action-choices">
                      <span>酒（还需 {curNeed - draft.sellBeer.length}）：</span>
                      {(() => {
                        // 商人桶:多格可选(候选 ≥2)时逐格给选择(规范化默认=精确图标格优先);
                        // 只有一格时保持单按钮,自动解析不打扰
                        const m = state.merchants[draft.sellMerchant!];
                        const ind = curPlaced!.tile.industry;
                        const choice = explicitMerchantBarrel(
                          m,
                          ind,
                          draft.committedBeer.merchantUses.filter((u) => u.merchant === draft.sellMerchant),
                        );
                        if (choice === null) {
                          return curBeerSources.merchantBarrel ? (
                            <button
                              type="button"
                              data-testid="sell-beer-merchant"
                              className={draft.sellBeer.some((b) => b.kind === 'merchant') ? 'selected' : undefined}
                              disabled={!draft.sellBeer.some((b) => b.kind === 'merchant') && draft.sellBeer.length >= curNeed}
                              onClick={() => draft.toggleSellMerchantBarrel()}
                            >
                              {merchantName(draft.sellMerchant)}桶
                            </button>
                          ) : null;
                        }
                        const hasBarrel = draft.sellBeer.some((b) => b.kind === 'merchant');
                        return choice.options.map((ti) => {
                          const sel = draft.sellBeer.some((b) => b.kind === 'merchant' && b.tileIndex === ti);
                          return (
                            <button
                              key={ti}
                              type="button"
                              data-testid={`sell-beer-merchant-${ti}`}
                              className={sel ? 'selected' : undefined}
                              disabled={!hasBarrel && draft.sellBeer.length >= curNeed}
                              onClick={() => (sel ? draft.toggleSellMerchantBarrel() : draft.setSellMerchantBarrelIndex(ti))}
                            >
                              {merchantName(draft.sellMerchant!)}桶·
                              {m.tiles[ti] === 'any' ? '万能' : industryName(m.tiles[ti] as IndustryType)}格
                            </button>
                          );
                        });
                      })()}
                      {[
                        ...curBeerSources.own.map((b) => ({ ...b, own: true })),
                        ...curBeerSources.opponent.map((b) => ({ ...b, own: false })),
                      ].map((b) => {
                        const k = `${b.location}:${b.slotIndex}`;
                        // 已收组占用的桶:锁定展示(置灰不可点);剩余桶按当前组已选标记
                        const lockedCnt = draft.committedBeer.breweries.get(k) ?? 0;
                        const curUsed = breweryUsed.get(k) ?? 0;
                        return Array.from({ length: b.barrels + lockedCnt }, (_, i) => {
                          const locked = i < lockedCnt;
                          const selected = locked || curUsed > i - lockedCnt;
                          return (
                            <button
                              key={`${k}-${i}`}
                              type="button"
                              data-testid={`sell-beer-${b.location}-${b.slotIndex}-${i}`}
                              className={selected ? 'selected' : undefined}
                              disabled={locked || (!selected && draft.sellBeer.length >= curNeed)}
                              onClick={() =>
                                draft.setSellBreweryCount(
                                  b,
                                  selected ? Math.max(0, i - lockedCnt) : i + 1 - lockedCnt,
                                )
                              }
                            >
                              {b.own ? '自家' : '对手'}·{locationName(b.location)}{BARREL_NUM[i] ?? `${i + 1}`}
                            </button>
                          );
                        });
                      })}
                    </div>
                  ) : null}
                  {draft.sellTile !== null && draft.sellMerchant !== null && draft.sellBeer.length === curNeed && sellableNow.length > 1 ? (
                    <div className="action-choices">
                      <button type="button" data-testid="sell-commit-group" onClick={() => draft.commitSellGroup()}>
                        收下本组，选下一组
                      </button>
                    </div>
                  ) : null}
                  {draft.sellBonusPending ? (
                    <div className="action-choices" data-testid="sell-bonus-develop">
                      <span>格洛斯特奖励·免费研发：</span>
                      {draft.bonusDevelopOptions.length === 0 ? (
                        <span className="action-row-none">面板无可研发板块,奖励落空</span>
                      ) : (
                        <>
                          {draft.bonusDevelopOptions.map((ind) => (
                            <button
                              key={ind}
                              type="button"
                              data-testid={`sell-bonus-develop-${ind}`}
                              className={draft.bonusDevelop === ind ? 'selected' : undefined}
                              onClick={() => draft.pickBonusDevelop(ind)}
                            >
                              {industryName(ind)}
                            </button>
                          ))}
                          <span className="action-row-none">
                            {draft.bonusDevelop === null ? '不选则按产业序自动移除;也可拖板块到垃圾桶选择' : '再点一次取消(恢复自动移除)'}
                          </span>
                        </>
                      )}
                    </div>
                  ) : null}
                </div>
              ) : null}
            </>
          );
}

const CUBE_NUM = ['①', '②', '③', '④', '⑤'];

/**
 * 资源来源选择器(经典 ActionBar 与宽屏 TopActionBar 共用):
 * build 煤/铁、develop 铁——候选源 ≥2 才出现(0=只能市场/1=自动解析不打扰)。
 * 默认选中规范化方案(煤最近优先取尽/铁首个足够者);逐块改选,余量市场买。
 */
export function ResourceSourceDetails({
  draft,
  state,
  seat,
}: {
  draft: ActionDraft;
  state: FilteredState;
  seat: PlayerIndex;
}): ReactElement | null {
  const gs = state as unknown as import('@brass/engine').GameState;
  const renderRow = (
    testid: string,
    kind: 'coal' | 'iron',
    need: number,
    options: ResourceSourceOption[],
    picked: ResourceSourceRef[],
    onSet: (ref: SlotRef, count: number) => void,
    onAuto: () => void,
  ): ReactElement => {
    const taken = picked.reduce((s, r) => s + r.count, 0);
    const market = Math.max(0, need - taken);
    const marketCost = market > 0 ? (kind === 'coal' ? buyCoalCost(gs, market) : buyIronCost(gs, market)) : 0;
    return (
      <div className="action-choices" data-testid={testid} key={testid}>
        <span>{kind === 'coal' ? '煤' : '铁'}来源（需 {need}）：</span>
        {options.map((o) => {
          const cur =
            picked.find((r) => r.location === o.location && r.slotIndex === o.slotIndex)?.count ?? 0;
          return (
            <button
              key={`${o.location}:${o.slotIndex}`}
              type="button"
              data-testid={`${testid}-${o.location}-${o.slotIndex}`}
              className={cur > 0 ? 'selected' : undefined}
              title={`${o.owner === seat ? '自家' : '对手'}${kind === 'coal' ? '煤矿' : '铁厂'}·点按取量(到顶再点取消);也可直接点地图上的矿/厂`}
              onClick={() => onSet(o, nextSourceCount(picked, need, o.available, o))}
            >
              {o.owner === seat ? '自家' : '对手'}·{locationName(o.location)}
              {cur > 0 ? ` ×${cur}` : ''}
              {`（${o.available}）`}
            </button>
          );
        })}
        <span className="action-row-hint">
          {market > 0
            ? `市场补 ${market} 块 £${marketCost}${kind === 'coal' ? '（须连通商人位）' : ''}`
            : '全部免费'}
        </span>
        <button type="button" className="btn-ghost" data-testid={`${testid}-auto`} onClick={onAuto}>
          恢复自动
        </button>
      </div>
    );
  };
  const rows: ReactElement[] = [];
  if (draft.buildCoalOptions.length > 0) {
    rows.push(
      renderRow('build-coal-sources', 'coal', draft.buildCoalNeed, draft.buildCoalOptions, draft.buildCoal, draft.setBuildCoalCount, draft.resetBuildCoal),
    );
  }
  if (draft.buildIronOptions.length > 0) {
    rows.push(
      renderRow('build-iron-sources', 'iron', draft.buildIronNeed, draft.buildIronOptions, draft.buildIron, draft.setBuildIronCount, draft.resetBuildIron),
    );
  }
  if (draft.developIronOptions.length > 0) {
    rows.push(
      renderRow('develop-iron-sources', 'iron', draft.developIronNeed, draft.developIronOptions, draft.developIron, draft.setDevelopIronCount, draft.resetDevelopIron),
    );
  }
  if (rows.length === 0) return null;
  return <>{rows}</>;
}
