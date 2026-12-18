/**
 * Phase 1 Bug4 回归测试：slotRuleExplain 各场景中文原因说明。
 */
import { describe, expect, it } from 'vitest';
import { newGame, tileDef } from '@brass/engine';
import type { Action, GameState, IndustryType, LocationId, PlayerIndex } from '@brass/engine';
import { filterStateFor } from '@brass/protocol';
import type { FilteredState } from '@brass/protocol';
import { explainSlotRule, type SlotRuleContext } from './slotRuleExplain';

interface Overrides {
  game?: (g: GameState) => void;
  legal?: Action[];
  selectedCard?: string | null;
  buildIndustry?: IndustryType | null;
  location?: LocationId;
  slotIndex?: number;
  seat?: PlayerIndex;
}

function ctx(overrides: Overrides = {}): SlotRuleContext {
  const game = newGame(4, 42);
  overrides.game?.(game);
  const seat = overrides.seat ?? 0;
  const state: FilteredState = filterStateFor(game, seat);
  return {
    state,
    seat,
    legalActions: overrides.legal ?? [],
    selectedCard: overrides.selectedCard === undefined ? 'c1' : overrides.selectedCard,
    buildIndustry: overrides.buildIndustry === undefined ? null : overrides.buildIndustry,
    location: overrides.location ?? 'coalbrookdale',
    slotIndex: overrides.slotIndex ?? 0,
  };
}

describe('explainSlotRule — 农场酒厂规则', () => {
  it('未选牌先提示选牌', () => {
    expect(explainSlotRule(ctx({ selectedCard: null }))).toContain('请先点选');
  });

  it('农场酒厂 + 城市卡: 无城市卡、连百搭城市也不能用、只能酿酒厂/百搭产业', () => {
    const text = explainSlotRule(ctx({ location: 'farm-north', selectedCard: 'loc-coalbrookdale-1' }))!;
    expect(text).toContain('农场酒厂');
    expect(text).toContain('百搭·城市');
    expect(text).toContain('酿酒厂');
    expect(text).toContain('百搭·产业');
  });

  it('农场酒厂 + 百搭城市卡: 明确百搭城市不能用于农场', () => {
    const text = explainSlotRule(ctx({ location: 'farm-south', selectedCard: 'wild-loc-1' }))!;
    expect(text).toContain('农场酒厂');
    expect(text).toContain('百搭·城市');
    expect(text).toContain('酿酒厂');
  });

  it('农场酒厂 + 非酿酒厂产业卡(煤矿): 只能用酿酒厂/百搭产业', () => {
    const text = explainSlotRule(ctx({ location: 'farm-north', selectedCard: 'ind-coal-1' }))!;
    expect(text).toContain('酿酒厂');
    expect(text).toContain('农场酒厂');
  });

  it('农场酒厂 + 酿酒厂卡但场上有己方板块且未连入网络: 须连入自己网络', () => {
    const text = explainSlotRule(
      ctx({
        game: (g) => {
          // 己方板块在 birmingham, 农场酒厂不在网络内
          g.board.slots['birmingham']![0] = {
            tile: tileDef('cotton', 1)!,
            player: 0,
            flipped: false,
            resources: 0,
          };
        },
        location: 'farm-south',
        selectedCard: 'ind-brewery-1',
        legal: [{ type: 'build', cardId: 'ind-brewery-1', industry: 'brewery', location: 'birmingham' }],
      }),
    )!;
    expect(text).toContain('网络');
    expect(text).toContain('农场酒厂');
  });
});

describe('explainSlotRule — 城市卡 / 单图标优先 / 网络 / 资源 / 时代 / 出售', () => {
  it('城市卡只能建在对应城市内', () => {
    const text = explainSlotRule(ctx({ location: 'birmingham', selectedCard: 'loc-coalbrookdale-1' }))!;
    expect(text).toContain('只能建在');
    expect(text).toContain('科尔布鲁克代尔');
  });

  it('单图标槽优先: 空单图标槽存在时双图标槽给出原因', () => {
    const text = explainSlotRule(ctx({ location: 'coalbrookdale', slotIndex: 0, buildIndustry: 'iron' }))!;
    expect(text).toContain('单图标');
    expect(text).toContain('优先');
  });

  it('缺钱: 资金不足且提示可贷款', () => {
    const text = explainSlotRule(
      ctx({
        game: (g) => {
          g.players[0]!.money = 0;
        },
        location: 'coalbrookdale',
        slotIndex: 0,
        buildIndustry: 'brewery',
        legal: [],
      }),
    )!;
    expect(text).toContain('资金不足');
    expect(text).toContain('贷款');
  });

  it('缺资源: 需煤/铁且市场购买说明', () => {
    const text = explainSlotRule(
      ctx({
        location: 'wolverhampton',
        slotIndex: 0,
        buildIndustry: 'manufacturer',
        legal: [],
      }),
    )!;
    expect(text).toContain('资源不足');
    expect(text).toContain('煤');
  });

  it('时代限制: 铁路时代不能建 L1 板块', () => {
    const text = explainSlotRule(
      ctx({
        game: (g) => {
          g.era = 'rail';
        },
        location: 'coalbrookdale',
        slotIndex: 0,
        buildIndustry: 'brewery',
        legal: [],
      }),
    )!;
    expect(text).toContain('时代限制');
    expect(text).toContain('铁路');
  });

  it('板块已用尽: 面板无该产业板块', () => {
    const text = explainSlotRule(
      ctx({
        game: (g) => {
          g.players[0]!.tiles = g.players[0]!.tiles.filter((t) => t.industry !== 'brewery');
        },
        location: 'coalbrookdale',
        slotIndex: 0,
        buildIndustry: 'brewery',
        legal: [],
      }),
    )!;
    expect(text).toContain('板块已用尽');
  });

  it('未连网: 产业卡只能建在自己网络内', () => {
    const text = explainSlotRule(
      ctx({
        game: (g) => {
          g.board.slots['birmingham']![1] = {
            tile: tileDef('manufacturer', 1)!,
            player: 0,
            flipped: false,
            resources: 0,
          };
        },
        location: 'coalbrookdale',
        slotIndex: 0,
        selectedCard: 'ind-brewery-1',
        legal: [{ type: 'build', cardId: 'ind-brewery-1', industry: 'brewery', location: 'derby' }],
      }),
    )!;
    expect(text).toContain('网络');
    expect(text).toContain('产业卡');
  });

  it('无法出售: 选牌无出售候选时给出啤酒/商人原因', () => {
    const text = explainSlotRule(
      ctx({
        game: (g) => {
          g.board.slots['birmingham']![0] = {
            tile: tileDef('cotton', 1)!,
            player: 0,
            flipped: false,
            resources: 0,
          };
        },
        location: 'birmingham',
        slotIndex: 0,
        selectedCard: 'ind-cotton-1', // 单产业卡与 slot0 [cotton,manufacturer] 匹配, 不先触发印刷图标不符
        legal: [],
      }),
    )!;
    expect(text).toContain('无法出售');
    expect(text).toContain('啤酒');
  });

  it('槽位已建满', () => {
    const text = explainSlotRule(
      ctx({
        game: (g) => {
          g.board.slots['coalbrookdale']![0] = {
            tile: tileDef('iron', 1)!,
            player: 1,
            flipped: false,
            resources: 4,
          };
        },
        location: 'coalbrookdale',
        slotIndex: 0,
        selectedCard: 'wild-loc-1', // 百搭城市卡不锁定单一产业, 直达「已建满」判定
        legal: [],
      }),
    )!;
    expect(text).toContain('建满');
  });

  it('运河时代同城已有己方板块: 限建 1 块', () => {
    const text = explainSlotRule(
      ctx({
        game: (g) => {
          g.board.slots['birmingham']![1] = {
            tile: tileDef('manufacturer', 1)!,
            player: 0,
            flipped: false,
            resources: 0,
          };
        },
        location: 'birmingham',
        slotIndex: 0,
        buildIndustry: 'cotton',
        legal: [],
      }),
    )!;
    expect(text).toContain('运河时代');
    expect(text).toContain('限建');
  });
});

describe('explainSlotRule — Review 修正3 targetInd 推导', () => {
  it('城市卡 + 未预选产业 + 多种合法产业: 不误称「当前选的某产业」不能建在该槽', () => {
    const text = explainSlotRule(
      ctx({
        location: 'coalbrookdale',
        slotIndex: 0,
        selectedCard: 'loc-coalbrookdale-1', // 城市卡
        buildIndustry: null,
        legal: [
          { type: 'build', cardId: 'loc-coalbrookdale-1', industry: 'coal', location: 'coalbrookdale' },
          { type: 'build', cardId: 'loc-coalbrookdale-1', industry: 'brewery', location: 'coalbrookdale' },
        ],
      }),
    )!;
    // 旧逻辑抓 buildActions[0]='coal' → 误报「当前选的「煤矿」不能建在这个槽位」
    expect(text).not.toContain('当前选的');
    expect(text).not.toContain('不能建在这个槽位');
  });

  it('双产业卡 铁/煤 点在与卡面产业无交集的槽: 提示卡只能建在对应产业槽位', () => {
    const text = explainSlotRule(
      ctx({
        location: 'birmingham',
        slotIndex: 0, // [cotton, manufacturer] 与 iron/coal 无交集
        selectedCard: 'ind-iron-coal-1',
        buildIndustry: null,
        legal: [],
      }),
    )!;
    expect(text).toContain('产业卡只能建在');
    expect(text).toContain('铁矿/煤矿');
  });

  it('单产业卡仍按卡面产业给出印刷图标不符提示', () => {
    const text = explainSlotRule(
      ctx({
        location: 'birmingham',
        slotIndex: 0, // [cotton, manufacturer]
        selectedCard: 'ind-brewery-1', // 单产业卡 酿酒厂
        buildIndustry: null,
        legal: [],
      }),
    )!;
    expect(text).toContain('当前选的');
    expect(text).toContain('酿酒厂');
    expect(text).toContain('不能建在这个槽位');
  });
});
