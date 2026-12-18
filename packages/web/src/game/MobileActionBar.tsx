/**
 * 手机 / iPad 专属触控行动栏（MobileActionBar）：
 *
 * 解决桌面 TopActionBar 在窄屏手机上的痛点：
 * 1. 所有行动按钮（建造/研发/出售/搜寻/贷款/弃牌过）一屏网格排布，绝不把「确认」挤出屏幕右侧；
 * 2. 支持「先点牌再点行动」与「先点贷款/研发/建造/出售/搜寻再点手牌」双向操作顺序——
 *    未选牌时点击「贷款」或「研发」不会死寂无反应，而是高亮意图并提示点选下方 1 张弃牌，
 *    玩家一点手牌即自动进入对应行动（贷款/弃牌过直接就绪待确认，研发/建造/出售/搜寻自动展开子面板）；
 * 3. 当前卡牌下某行动不可用时显著半透明置灰，点击会给出清晰的中文规则原因提示；
 * 4. 任何行动一旦选好（draft.resolved !== null），顶部固定弹出醒目的全宽金色「确认行动」横幅。
 */
import { useEffect, useRef, useState } from 'react';
import type { ReactElement } from 'react';
import type { Action, Card, PlayerIndex } from '@brass/engine';
import type { FilteredState } from '@brass/protocol';
import type { ActionDraft } from './ActionBar';
import { ResourceSourceDetails, SellDetails } from './ActionBar';
import type { TopActionKind } from './TopActionBar';
import { buildActionLabel } from './interactions';
import { cardName, describeAction, industryName, locationName } from './display';
import { moneyDelta, previewOf } from './preview';

export type MobileIntentKind = 'build' | 'develop' | 'sell' | 'scout' | 'loan' | 'pass';

const INTENT_LABEL: Record<MobileIntentKind, string> = {
  build: '建造',
  develop: '研发',
  sell: '出售',
  scout: '搜寻',
  loan: '贷款（+£30，收入 −3 级）',
  pass: '弃牌跳过',
};

export interface MobileActionBarProps {
  myTurn: boolean;
  waitingFor: string;
  selectedCard: string | null;
  hand: Card[];
  legalActions: Action[];
  draft: ActionDraft;
  state: FilteredState;
  turnHold: PlayerIndex | null;
  seat: PlayerIndex;
  canResetTurn: boolean;
  active: TopActionKind;
  onActiveChange: (k: TopActionKind) => void;
  onClearCard: () => void;
  onRequestExpandHand: () => void;
  onConfirm: () => void;
  onCancel: () => void;
  onEndTurn: () => void;
  onResetTurn: () => void;
}

export function MobileActionBar({
  myTurn,
  waitingFor,
  selectedCard,
  hand,
  legalActions,
  draft,
  state,
  turnHold,
  seat,
  canResetTurn,
  active,
  onActiveChange,
  onClearCard,
  onRequestExpandHand,
  onConfirm,
  onCancel,
  onEndTurn,
  onResetTurn,
}: MobileActionBarProps): ReactElement {
  /** 玩家在未选牌时预先点击的行动意图（选牌后自动兑现）。 */
  const [pendingIntent, setPendingIntent] = useState<MobileIntentKind | null>(null);
  /** 等父级 useActionDraft 的 selectedCard reset effect 跑完后再兑现 choose(loan/pass)，防止被父级 reset 冲掉。 */
  const [settledCard, setSettledCard] = useState<string | null>(selectedCard);
  /** 点击当前不可用按钮时的规则原因提示（切换选牌时自动消失）。 */
  const [whyBlocked, setWhyBlocked] = useState<string | null>(null);

  const money = state.players[seat]?.money ?? 0;
  const projected =
    draft.resolved !== null ? money + moneyDelta(draft.resolved, state, seat) : null;

  useEffect(() => {
    setSettledCard(selectedCard);
  }, [selectedCard]);

  /**
   * 手机端一键自动预览落子:选定「建造 → 某产业」后,若全图**仅有唯一一个**
   * 合法落点槽位(draft.highlights.slots 已经严格单图标槽优先过滤),直接经
   * clickSlot 暂存该建造 → buildPreview 自动把板块盖到该槽 + 顶部金色 ✓ 确认 条,
   * 免去在小屏上再费力点一次小槽位。
   * 仅在尚无 resolved 时触发;用 key 去重避免 effect 反复触发死循环。
   * 取消预览/改选产业/改选手牌/撤回时 buildIndustry 或 resolved 变化会重置
   * 触发标记,状态不残留。
   */
  const autoPreviewKey = useRef<string | null>(null);
  const slotsKey = (draft.highlights.slots ?? [])
    .map((s) => `${s.location}:${s.slotIndex}`)
    .join(',');
  const overbuildCount = (draft.highlights.overbuildSlots ?? []).length;
  useEffect(() => {
    if (!myTurn || active !== 'build' || draft.buildIndustry === null || draft.resolved !== null) {
      autoPreviewKey.current = null;
      return;
    }
    const slots = draft.highlights.slots ?? [];
    // 仅有 1 个空槽还不够:若同时存在可改建目标,自动落空槽会跳过玩家的改建选择,
    // 此时交给玩家自行点选,绝不一键预览。
    if (slots.length !== 1 || overbuildCount > 0) return;
    const key = `${selectedCard ?? ''}:${draft.buildIndustry}:${slotsKey}:ob${overbuildCount}`;
    if (autoPreviewKey.current === key) return;
    autoPreviewKey.current = key;
    draft.clickSlot(slots[0]!.location, slots[0]!.slotIndex);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [myTurn, active, draft.buildIndustry, draft.resolved, selectedCard, slotsKey, overbuildCount]);

  // 每次回合状态或选牌变化时，清掉过期的阻塞提示
  useEffect(() => {
    setWhyBlocked(null);
  }, [selectedCard, myTurn, turnHold, state.actionsThisTurn]);

  // 玩家先点了「贷款 / 研发 / 建造 / 出售 / 搜寻 / 跳过」，随后点选了一张手牌 → 自动兑现意图！
  useEffect(() => {
    if (!myTurn || selectedCard === null || settledCard !== selectedCard || pendingIntent === null) return;
    // 等 draft.candidates 与当前 selectedCard 同步后再兑现（避免读到上一帧空 candidates）
    if (draft.candidates.length === 0 || !draft.candidates.some((a) => 'cardId' in a ? a.cardId === selectedCard : a.cardIds.includes(selectedCard))) {
      return;
    }
    const intent = pendingIntent;
    setPendingIntent(null);

    if (intent === 'loan') {
      const loanAct = draft.candidates.find((a) => a.type === 'loan');
      if (loanAct !== undefined) {
        draft.choose(loanAct);
      } else {
        setWhyBlocked('当前收入等级已达 −10 下限，规则不允许继续贷款');
      }
      return;
    }
    if (intent === 'pass') {
      const passAct = draft.candidates.find((a) => a.type === 'pass');
      if (passAct !== undefined) draft.choose(passAct);
      return;
    }
    if (intent === 'develop') {
      if (draft.developChoices.length > 0) {
        onActiveChange('develop');
      } else {
        setWhyBlocked('当前无可用研发（资金不足购买生铁，或无可研发板块）');
      }
      return;
    }
    if (intent === 'build') {
      const hasBuild = draft.candidates.some((a) => a.type === 'build');
      if (hasBuild) {
        onActiveChange('build');
      } else {
        setWhyBlocked('这张手牌没有合法的建造位置/资金不足，请点「换牌」改选其他手牌');
      }
      return;
    }
    if (intent === 'sell') {
      const hasSell = draft.candidates.some((a) => a.type === 'sell') || draft.sellFullSet !== null;
      if (hasSell) {
        onActiveChange('sell');
      } else {
        setWhyBlocked('当前场上没有已连通对应商人且有啤酒可用的未翻面货物');
      }
      return;
    }
    if (intent === 'scout') {
      if (draft.scoutAvailable) {
        onActiveChange('scout');
      } else {
        const hasWild = hand.some((c) => c.kind === 'wild-location' || c.kind === 'wild-industry');
        setWhyBlocked(
          hasWild
            ? '手牌中已有百搭卡，规则不允许执行搜寻'
            : '手牌不足 3 张，无法执行搜寻',
        );
      }
    }
  }, [myTurn, selectedCard, settledCard, pendingIntent, draft, hand, onActiveChange]);

  const moneyBadge = (
    <span className="m-act-money" data-testid="action-money">
      £{money}
      {myTurn && projected !== null && projected !== money ? (
        <span className={`action-money-delta ${projected > money ? 'pos' : 'neg'}`}>
          {' '}→ £{projected}
        </span>
      ) : null}
    </span>
  );

  // 1. 回合打满待确认（结束回合 / 重置本回合）
  if (turnHold === seat) {
    return (
      <section className="m-action-bar turn-hold" data-testid="action-bar">
        <div className="m-turn-hold-row">
          <span className="m-turn-hold-text" data-testid="turn-hold-hint">
            本回合已完成
          </span>
          {moneyBadge}
          <button
            type="button"
            className="btn-ghost m-btn-reset"
            data-testid="reset-turn"
            onClick={onResetTurn}
          >
            ↺ 重置本回合
          </button>
          <button
            type="button"
            className="btn-primary m-btn-end"
            data-testid="end-turn"
            onClick={onEndTurn}
          >
            ✓ 结束回合
          </button>
        </div>
      </section>
    );
  }

  // 2. 非本人回合（等待 AI 或其他玩家）
  if (!myTurn) {
    return (
      <section className="m-action-bar waiting" data-testid="action-bar">
        <div className="m-waiting-row">
          <span className="m-waiting-text" data-testid="waiting">
            {state.phase === 'game-over'
              ? '对局已结束 · 可自由缩放地图或点顶部查看板块'
              : turnHold !== null
                ? `等待 ${waitingFor} 确认回合…`
                : `等待 ${waitingFor} 行动…`}
          </span>
          {moneyBadge}
        </div>
      </section>
    );
  }

  // 全局可用性检查（未选牌时也可判断整副手牌是否支持某行动）
  const anyBuildInLegal = legalActions.some((a) => a.type === 'build');
  const anyDevelopInLegal = legalActions.some((a) => a.type === 'develop');
  const anySellInLegal = legalActions.some((a) => a.type === 'sell');
  const anyScoutInLegal = legalActions.some((a) => a.type === 'scout');
  const anyLoanInLegal = legalActions.some((a) => a.type === 'loan');

  const builds = draft.candidates.filter((a) => a.type === 'build');
  const sells = draft.candidates.filter((a) => a.type === 'sell');
  const loan = draft.candidates.find((a) => a.type === 'loan');
  const pass = draft.candidates.find((a) => a.type === 'pass');
  const buildIndustries = [...new Set(builds.map((a) => a.industry))];
  const sellAvailable = sells.length > 0 || draft.sellFullSet !== null;

  const hasCard = selectedCard !== null;
  const buildOk = hasCard ? builds.length > 0 : anyBuildInLegal;
  const developOk = hasCard ? draft.developChoices.length > 0 : anyDevelopInLegal;
  const sellOk = hasCard ? sellAvailable : anySellInLegal;
  const scoutOk = hasCard ? draft.scoutAvailable : anyScoutInLegal;
  const loanOk = hasCard ? loan !== undefined : anyLoanInLegal;

  const explainUnavailable = (kind: MobileIntentKind): string => {
    switch (kind) {
      case 'build':
        return hasCard
          ? '当前选中的手牌无可建造位置或资金/煤铁不足（可点「换牌」或直接点地图高亮连线铺路）'
          : '当前所有手牌均无合法建造位置或资金不足（可先贷款或铺路）';
      case 'develop':
        return '当前无法研发：现金不足以购买所需生铁，或面板已无可研发板块';
      case 'sell':
        return '场上暂无可出售的未翻面棉纺/制造/陶器板块（需连通收购该货物的商人且有可用啤酒）';
      case 'scout': {
        const hasWild = hand.some((c) => c.kind === 'wild-location' || c.kind === 'wild-industry');
        if (hasWild) return '手牌中已有百搭卡，规则禁止执行搜寻';
        if (hasCard) {
          const picked = hand.find((c) => c.id === selectedCard);
          if (picked && (picked.kind === 'wild-location' || picked.kind === 'wild-industry')) {
            return '百搭卡不能用于搜寻，请换一张普通手牌';
          }
        }
        return '手牌不足 3 张普通牌，无法执行搜寻';
      }
      case 'loan':
        return '收入等级已达 −10 下限，无法继续贷款';
      case 'pass':
        return '请先点选下方 1 张要弃置的手牌';
    }
  };

  const handleTapAction = (kind: MobileIntentKind, ok: boolean): void => {
    setWhyBlocked(null);
    if (!ok) {
      setWhyBlocked(explainUnavailable(kind));
      return;
    }
    // 尚未选牌：记录意图并展开手牌，引导玩家点 1 张要弃掉的牌
    if (!hasCard) {
      setPendingIntent((prev) => (prev === kind ? null : kind));
      onRequestExpandHand();
      return;
    }
    if (kind === 'loan') {
      if (loan !== undefined) {
        onActiveChange(null);
        draft.choose(loan);
      }
      return;
    }
    if (kind === 'pass') {
      if (pass !== undefined) {
        onActiveChange(null);
        draft.choose(pass);
      }
      return;
    }
    onActiveChange(active === kind ? null : kind);
  };

  const preview = draft.resolved !== null ? previewOf(draft.resolved, state, seat) : null;
  const pickedCardObj = hasCard ? hand.find((c) => c.id === selectedCard) : undefined;

  return (
    <section className="m-action-bar" data-testid="action-bar">
      {/* 行动已就绪时：最醒目的全宽金色确认横幅（绝不会被挤出屏幕） */}
      {draft.resolved !== null ? (
        <div className="m-confirm-banner" data-testid="mobile-confirm-banner">
          <div className="m-confirm-info">
            <span className="m-confirm-title">
              {buildActionLabel(state, seat, draft.resolved)}
            </span>
            {preview !== null && (preview.gains.length > 0 || preview.costs.length > 0) ? (
              <span className="m-confirm-sub" data-testid="action-preview">
                {preview.gains.length > 0 ? `收益 ${preview.gains.join('·')}` : ''}
                {preview.gains.length > 0 && preview.costs.length > 0 ? ' ｜ ' : ''}
                {preview.costs.length > 0 ? `花费 ${preview.costs.join('·')}` : ''}
              </span>
            ) : null}
          </div>
          <div className="m-confirm-btns">
            <button
              type="button"
              className="btn-ghost m-btn-cancel"
              data-testid="cancel-draft"
              onClick={() => {
                onCancel();
                onActiveChange(null);
              }}
            >
              取消
            </button>
            <button
              type="button"
              className="m-btn-confirm"
              data-testid="confirm-action"
              onClick={onConfirm}
            >
              ✓ 确认
            </button>
          </div>
        </div>
      ) : null}

      {/* 状态提示行：显示当前第几动、已选弃牌或引导选牌、实时现金 */}
      <div className="m-status-row">
        <span className="m-step-hint">
          {hasCard ? (
            <>
              弃牌：<strong>{pickedCardObj ? cardName(pickedCardObj) : selectedCard}</strong>
              <button
                type="button"
                className="m-inline-link"
                onClick={() => {
                  onCancel();
                  onActiveChange(null);
                  onClearCard();
                }}
              >
                换牌
              </button>
            </>
          ) : pendingIntent !== null ? (
            <span className="m-intent-prompt" data-testid="mobile-card-prompt">
              👆 请点下方 1 张手牌弃置，即可执行「{INTENT_LABEL[pendingIntent]}」
            </span>
          ) : (
            <span>① 点下方手牌（或先选行动）· 可点地图高亮铺路/建造</span>
          )}
        </span>
        {canResetTurn ? (
          <button
            type="button"
            className="btn-ghost m-mini-reset"
            data-testid="reset-turn"
            onClick={onResetTurn}
          >
            ↺ 撤回首动
          </button>
        ) : null}
        {moneyBadge}
      </div>

      {whyBlocked !== null ? (
        <div className="m-blocked-banner" data-testid="mobile-blocked-reason" role="status">
          <span>⚠️ {whyBlocked}</span>
          <button type="button" className="m-blocked-close" onClick={() => setWhyBlocked(null)}>
            ×
          </button>
        </div>
      ) : null}

      {/* 6 个核心行动按钮：单行紧凑全宽网格，任何手机屏幕都不会横向溢出 */}
      <div className="m-act-grid">
        <button
          type="button"
          data-testid="top-act-build"
          className={`m-act-btn${active === 'build' || pendingIntent === 'build' ? ' selected' : ''}${!buildOk ? ' unavailable' : ''}`}
          aria-disabled={!buildOk}
          onClick={() => handleTapAction('build', buildOk)}
        >
          建造
        </button>
        <button
          type="button"
          data-testid="top-act-develop"
          className={`m-act-btn${active === 'develop' || pendingIntent === 'develop' ? ' selected' : ''}${!developOk ? ' unavailable' : ''}`}
          aria-disabled={!developOk}
          onClick={() => handleTapAction('develop', developOk)}
        >
          研发
        </button>
        <button
          type="button"
          data-testid="top-act-sell"
          className={`m-act-btn${active === 'sell' || pendingIntent === 'sell' ? ' selected' : ''}${!sellOk ? ' unavailable' : ''}`}
          aria-disabled={!sellOk}
          onClick={() => handleTapAction('sell', sellOk)}
        >
          出售
        </button>
        <button
          type="button"
          data-testid="top-act-scout"
          className={`m-act-btn${active === 'scout' || pendingIntent === 'scout' ? ' selected' : ''}${!scoutOk ? ' unavailable' : ''}`}
          aria-disabled={!scoutOk}
          onClick={() => handleTapAction('scout', scoutOk)}
        >
          搜寻
        </button>
        <button
          type="button"
          data-testid="quick-loan"
          className={`m-act-btn${draft.resolved?.type === 'loan' || pendingIntent === 'loan' ? ' selected' : ''}${!loanOk ? ' unavailable' : ''}`}
          aria-disabled={!loanOk}
          onClick={() => handleTapAction('loan', loanOk)}
        >
          贷款
        </button>
        <button
          type="button"
          data-testid="mobile-pass"
          className={`m-act-btn${draft.resolved?.type === 'pass' || pendingIntent === 'pass' ? ' selected' : ''}`}
          onClick={() => handleTapAction('pass', true)}
        >
          跳过
        </button>
      </div>

      {/* 子面板展开区（建造产业 / 研发产业 / 出售明细 / 搜寻选牌 / 双轨啤酒与煤源） */}
      {hasCard ? (
        <div className="m-detail-area">
          {draft.networkBeerOptions.length > 0 ? (
            <div className="action-choices m-detail-row" data-testid="network-beer-options">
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
                  {o.own ? '自家' : '对手'}·{locationName(o.location)}（{o.barrels}桶）
                </button>
              ))}
            </div>
          ) : null}

          {draft.networkCoalChoices.map((choice, li) => {
            if (choice === null || choice === undefined) return null;
            const picked = draft.networkCoal[li] ?? [];
            return (
              <div className="action-choices m-detail-row" data-testid={`network-coal-options-${li}`} key={`network-coal-${li}`}>
                <span>第 {li + 1} 段路煤：</span>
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
                      {o.owner === seat ? '自家' : '对手'}·{locationName(o.location)}（{o.available}煤）
                    </button>
                  );
                })}
                <button type="button" className="btn-ghost" onClick={() => draft.resetNetworkCoal(li)}>
                  自动
                </button>
              </div>
            );
          })}

          {active === 'build' ? (
            <div className="action-choices m-detail-row" data-testid="build-options">
              <span>选产业后点地图高亮槽位：</span>
              {buildIndustries.map((ind) => {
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
              })}
            </div>
          ) : null}

          {active === 'build' && draft.buildChoices.length > 0 ? (
            <div className="action-choices m-detail-row" data-testid="build-choices">
              <span>该槽位要建：</span>
              {draft.buildChoices.map((a) => (
                <button key={a.industry} type="button" onClick={() => draft.choose(a)}>
                  {industryName(a.industry)}
                </button>
              ))}
            </div>
          ) : null}

          {active === 'develop' ? (
            <div className="action-choices m-detail-row" data-testid="develop-options">
              <span>点选要研发的产业（可点 1–2 次）：</span>
              {draft.developChoices.map((ind) => {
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
              })}
            </div>
          ) : null}

          {active === 'sell' ? <SellDetails draft={draft} state={state} seat={seat} /> : null}

          <ResourceSourceDetails draft={draft} state={state} seat={seat} />

          {active === 'scout' ? (
            <div className="action-choices m-detail-row" data-testid="scout-options">
              <span>再点选 2 张手牌凑齐 3 张弃牌（已含当前牌）：</span>
              {hand.map((c) => {
                const isBase = c.id === selectedCard;
                const picked = isBase || draft.scoutPicks.includes(c.id);
                return (
                  <button
                    key={c.id}
                    type="button"
                    data-testid={`scout-card-${c.id}`}
                    className={picked ? 'selected' : undefined}
                    disabled={isBase || (draft.scoutPicks.length >= 2 && !picked)}
                    onClick={() => draft.toggleScoutCard(c.id)}
                  >
                    {cardName(c)}{isBase ? '（已选）' : ''}
                  </button>
                );
              })}
            </div>
          ) : null}
        </div>
      ) : null}

      {/* 兼容无暂存时的隐藏 confirm-action 探针（保持与通用测试一致的可达性，仅在无暂存时隐藏） */}
      {draft.resolved === null ? (
        <span style={{ display: 'none' }}>{describeAction({ type: 'pass', cardId: '' })}</span>
      ) : null}
    </section>
  );
}
