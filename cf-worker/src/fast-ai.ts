import { incomeLevelAt, type Action, type Card, type GameState, type PlayerIndex } from '@brass/engine';
import { scoreAction } from '@brass/llm/browser';

const MAX_CANDIDATES = 50;

const TYPE_CAP: Record<Action['type'], number> = {
  sell: 8,
  build: 20,
  network: 14,
  develop: 8,
  loan: 1,
  scout: 1,
  pass: 1,
};

const TYPE_PRIORITY: readonly Action['type'][] = [
  'sell',
  'build',
  'network',
  'develop',
  'loan',
  'scout',
  'pass',
];

function cardKeepCost(card: Card): number {
  switch (card.kind) {
    case 'wild-location':
    case 'wild-industry':
      return 10;
    case 'location':
      return 3;
    case 'industry':
      return 1;
  }
}

function buildCardCostMap(state: GameState, seat: PlayerIndex): Map<string, number> {
  const map = new Map<string, number>();
  const hand = state.players[seat]?.hand ?? [];
  for (const card of hand) {
    map.set(card.id, cardKeepCost(card));
  }
  return map;
}

function actionCardCost(action: Action, costs: Map<string, number>): number {
  if (action.type === 'scout') {
    let sum = 0;
    for (const id of action.cardIds) sum += costs.get(id) ?? 2;
    return sum;
  }
  return costs.get(action.cardId) ?? 2;
}

function opKey(a: Action): string {
  switch (a.type) {
    case 'build':
      return `b:${a.location}:${a.industry}:${a.slotIndex ?? ''}`;
    case 'network':
      return `n:${a.links.join(',')}:${a.beerFromOpponentBrewery ?? ''}:${a.beerSource ? `${a.beerSource.location}#${a.beerSource.slotIndex}` : ''}`;
    case 'develop':
      return `d:${a.removals.join(',')}`;
    case 'sell':
      return `s:${a.sales
        .map((x) => `${x.location}#${x.slotIndex}@${x.merchant}:${x.useMerchantBeer ? 1 : 0}`)
        .join(';')}:${a.bonusDevelop ?? ''}`;
    case 'loan':
      return 'l';
    case 'scout':
      return 'sc';
    case 'pass':
      return 'p';
  }
}

function deduplicateAndCap(legal: Action[], costs: Map<string, number>): Action[] {
  // Keep one representative per distinct board operation, choosing the cheapest discarded card.
  const bestByKey = new Map<string, { action: Action; cost: number }>();
  for (const action of legal) {
    const key = opKey(action);
    const cost = actionCardCost(action, costs);
    const prev = bestByKey.get(key);
    if (prev === undefined || cost < prev.cost) {
      bestByKey.set(key, { action, cost });
    }
  }

  const buckets: Record<Action['type'], Action[]> = {
    sell: [],
    build: [],
    network: [],
    develop: [],
    loan: [],
    scout: [],
    pass: [],
  };
  for (const { action } of bestByKey.values()) {
    buckets[action.type].push(action);
  }

  const selected: Action[] = [];
  const leftovers: Action[] = [];
  for (const t of TYPE_PRIORITY) {
    const list = buckets[t];
    const cap = TYPE_CAP[t];
    for (let i = 0; i < list.length; i++) {
      if (i < cap && selected.length < MAX_CANDIDATES) {
        selected.push(list[i]!);
      } else {
        leftovers.push(list[i]!);
      }
    }
  }

  for (let i = 0; i < leftovers.length && selected.length < MAX_CANDIDATES; i++) {
    selected.push(leftovers[i]!);
  }

  return selected;
}

/**
 * 1-ply CPU-budgeted AI selector for Cloudflare Workers Free plan (10ms CPU cap).
 * Deduplicates equivalent card discards before evaluating `scoreAction`, keeping AI step < 3ms.
 */
export function chooseFastAIAction(
  state: GameState,
  seat: PlayerIndex,
  legal: Action[],
): { action: Action; reason: string; degraded: boolean } {
  if (legal.length === 0) {
    throw new Error('no legal actions available for AI');
  }
  if (legal.length === 1) {
    return { action: legal[0]!, reason: '唯一合法行动', degraded: true };
  }

  const costs = buildCardCostMap(state, seat);
  const candidates = deduplicateAndCap(legal, costs);

  const playerState = state.players[seat];
  const curLevel = playerState !== undefined ? incomeLevelAt(playerState.incomeSpace) : 0;
  const emergencyBroke = playerState !== undefined && playerState.money < 10 && curLevel <= 0;
  const hasNonPassAlt = candidates.some((a) => a.type !== 'loan' && a.type !== 'pass');

  const pool = candidates.filter((a) => {
    if (a.type !== 'loan') return true;
    if (curLevel - 3 >= -1) return true;
    if (emergencyBroke) return true;
    return !hasNonPassAlt;
  });

  const evalPool = pool.length > 0 ? pool : candidates;
  let best = evalPool[0]!;
  let bestScore = Number.NEGATIVE_INFINITY;
  for (const candidate of evalPool) {
    const score = scoreAction(state, seat, candidate);
    if (score > bestScore) {
      bestScore = score;
      best = candidate;
    }
  }

  return {
    action: best,
    reason: `边缘启发式（${best.type}，评分 ${Number.isFinite(bestScore) ? bestScore.toFixed(1) : '-∞'}）`,
    degraded: true,
  };
}
