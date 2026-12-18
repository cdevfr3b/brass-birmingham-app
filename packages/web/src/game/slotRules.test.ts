/**
 * Phase 1 Bug2 回归测试：
 * - canLandBuildAt 严格「同城空单图标槽优先于双图标槽」判定（多槽位典型城市）
 * - buildSlotTargets 不得高亮单图标槽空着时的双图标槽
 * - 选定「建造 → 某产业」后清除无关 links / sell / beerSources 高亮
 */
import { act, renderHook } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { newGame, tileDef } from '@brass/engine';
import type { Action, GameState, IndustryType, LocationId } from '@brass/engine';
import { filterStateFor } from '@brass/protocol';
import type { FilteredState } from '@brass/protocol';
import { useActionDraft } from './ActionBar';
import { buildSlotTargets, canLandBuildAt, type ActionTargets } from './interactions';

function fresh(): { game: GameState; state: FilteredState } {
  const game = newGame(4, 42);
  return { game, state: filterStateFor(game, 0) };
}

function only(location: LocationId, industry: IndustryType): ActionTargets {
  return {
    locations: new Set([location]),
    links: new Set(),
    industries: new Map([[location, [industry]]]),
  };
}

function refsOf(targets: ActionTargets, state: FilteredState): string[] {
  return buildSlotTargets(state, 0, targets)
    .map((s) => `${s.location}:${s.slotIndex}`)
    .sort();
}

describe('canLandBuildAt / buildSlotTargets — 官方单图标槽优先', () => {
  it('科尔布鲁克代尔: 铁厂 slot1 单图标可落, slot0 双图标不可落; 酿酒厂无单图标槽 → slot0 可落', () => {
    const { state } = fresh();
    expect(canLandBuildAt(state, 0, 'coalbrookdale', 1, 'iron')).toBe(true);
    expect(canLandBuildAt(state, 0, 'coalbrookdale', 0, 'iron')).toBe(false);
    expect(canLandBuildAt(state, 0, 'coalbrookdale', 0, 'brewery')).toBe(true);
    expect(refsOf(only('coalbrookdale', 'iron'), state)).toEqual(['coalbrookdale:1']);
    expect(refsOf(only('coalbrookdale', 'brewery'), state)).toEqual(['coalbrookdale:0']);
  });

  it('伯明翰: 制造厂只高亮两个单图标槽, 棉纺无单图标槽可落双图标 slot0', () => {
    const { state } = fresh();
    expect(refsOf(only('birmingham', 'manufacturer'), state)).toEqual([
      'birmingham:1',
      'birmingham:3',
    ]);
    expect(canLandBuildAt(state, 0, 'birmingham', 0, 'manufacturer')).toBe(false);
    expect(refsOf(only('birmingham', 'cotton'), state)).toEqual(['birmingham:0']);
    expect(refsOf(only('birmingham', 'iron'), state)).toEqual(['birmingham:2']);
  });

  it('坎诺克/伍尔弗汉普顿/基德明斯特/斯托克: 空单图标槽存在时双图标槽一律不高亮', () => {
    const { state } = fresh();
    expect(refsOf(only('cannock', 'coal'), state)).toEqual(['cannock:1']);
    expect(canLandBuildAt(state, 0, 'cannock', 0, 'coal')).toBe(false);
    expect(refsOf(only('wolverhampton', 'manufacturer'), state)).toEqual(['wolverhampton:0']);
    expect(canLandBuildAt(state, 0, 'wolverhampton', 1, 'manufacturer')).toBe(false);
    expect(refsOf(only('kidderminster', 'cotton'), state)).toEqual(['kidderminster:1']);
    expect(canLandBuildAt(state, 0, 'kidderminster', 0, 'cotton')).toBe(false);
    expect(refsOf(only('stoke-on-trent', 'manufacturer'), state)).toEqual(['stoke-on-trent:2']);
    expect(canLandBuildAt(state, 0, 'stoke-on-trent', 0, 'manufacturer')).toBe(false);
  });

  it('已占槽 / 印刷图标不符 / 越界 / 运河时代同城已有己方板块时不可落', () => {
    const { game, state } = fresh();
    expect(canLandBuildAt(state, 0, 'coalbrookdale', 2, 'brewery')).toBe(false); // [coal] 印错产业
    expect(canLandBuildAt(state, 0, 'coalbrookdale', 9, 'brewery')).toBe(false); // 越界槽
    game.board.slots['coalbrookdale']![0] = {
      tile: tileDef('iron', 1)!,
      player: 1,
      flipped: false,
      resources: 4,
    };
    const occupied = filterStateFor(game, 0);
    expect(canLandBuildAt(occupied, 0, 'coalbrookdale', 0, 'brewery')).toBe(false);
    game.board.slots['coalbrookdale']![1] = {
      tile: tileDef('iron', 2)!,
      player: 0,
      flipped: false,
      resources: 4,
    };
    const ownTile = filterStateFor(game, 0); // 运河时代每城限 1 块
    expect(canLandBuildAt(ownTile, 0, 'coalbrookdale', 2, 'coal')).toBe(false);
  });
});

describe('useActionDraft — 选定产业后清除无关高亮', () => {
  /** 造一个同时含 build / network / sell 候选 + 自有酒厂(啤酒源) 的局面。 */
  function fixture(): { state: FilteredState; legal: Action[] } {
    const game = newGame(4, 42);
    // 自有可卖棉纺板块 + 自有酒厂(啤酒源高亮) + 一条己方连线
    game.board.slots['birmingham']![0] = {
      tile: tileDef('cotton', 1)!,
      player: 0,
      flipped: false,
      resources: 0,
    };
    game.board.slots['derby']![0] = {
      tile: tileDef('brewery', 1)!,
      player: 0,
      flipped: false,
      resources: 2,
    };
    game.board.links.push({ linkIndex: 3, player: 0, era: 'canal' });
    const legal: Action[] = [
      { type: 'build', cardId: 'c1', industry: 'brewery', location: 'coalbrookdale' },
      { type: 'network', cardId: 'c1', links: [5] },
      { type: 'sell', cardId: 'c1', sales: [{ location: 'birmingham', slotIndex: 0, merchant: 'oxford', useMerchantBeer: false }] },
    ];
    return { state: filterStateFor(game, 0), legal };
  }

  function renderDraft(state: FilteredState, legal: Action[], card: string | null) {
    return renderHook(
      (props: { card: string | null }) =>
        useActionDraft({ legalActions: legal, selectedCard: props.card, state, seat: 0 }),
      { initialProps: { card } },
    );
  }

  it('预选产业前 links/啤酒源/可卖板块高亮都在; 预选 brewery 后全部清空,只留合法建造槽', () => {
    const { state, legal } = fixture();
    const { result } = renderDraft(state, legal, 'c1');

    const before = result.current.highlights;
    expect(before.links).toContain(5); // network 候选边
    expect(before.beerSources?.locations).toContain('derby'); // 自家酒厂啤酒圈
    expect(before.slots).toEqual(
      expect.arrayContaining([
        { location: 'birmingham', slotIndex: 0 }, // sell 板块
        { location: 'coalbrookdale', slotIndex: 0 }, // build 槽
      ]),
    );

    act(() => result.current.pickIndustry('brewery'));

    const after = result.current.highlights;
    expect(result.current.buildIndustry).toBe('brewery');
    expect(after.links).toEqual([]);
    expect(after.beerSources).toEqual({ locations: [], merchants: [] });
    expect(after.sellMerchants).toEqual([]);
    expect(after.slots).toEqual([{ location: 'coalbrookdale', slotIndex: 0 }]);
    expect(after.slots).not.toContainEqual({ location: 'birmingham', slotIndex: 0 });
    expect(after.locations).toEqual(['coalbrookdale']);
  });
});
