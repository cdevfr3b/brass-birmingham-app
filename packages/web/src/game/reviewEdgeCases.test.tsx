/**
 * Phase 1.5 Review 修正回归：
 * 修正1 — 选定 brewery 后误点同城 [煤] 槽应弹 board-rule-toast(不再静默)。
 * 修正2 — 同时存在 1 空槽 + ≥1 改建目标时不自动一键预览。
 */
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { PROTOCOL_VERSION, filterStateFor } from '@brass/protocol';
import { newGame, tileDef } from '@brass/engine';
import type { Action, GameState } from '@brass/engine';
import { GameClient, GameStore, type WebSocketLike } from './store';
import { GameScreen } from './GameScreen';

class StubWs implements WebSocketLike {
  readyState = 1;
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  readonly sent: unknown[] = [];
  send(raw: string): void {
    this.sent.push(JSON.parse(raw));
  }
  close(): void {
    this.readyState = 3;
  }
  emit(msg: unknown): void {
    this.onmessage?.({ data: JSON.stringify(msg) });
  }
}

const CARD = 'loc-coalbrookdale-1';
const IND_CARD = 'ind-manufacturer-1';

function setup(legal: Action[], mutate?: (g: GameState) => void): { store: GameStore; container: HTMLElement } {
  localStorage.setItem('brass-layout', 'mobile');
  const ws = new StubWs();
  const client = new GameClient('local://test', () => ws);
  const store = new GameStore(client, { reconnectDelayMs: 0, storage: null });
  store.connect();
  const game = newGame(4, 42);
  const seat = game.turnOrder[game.currentPlayerIdx]!;
  mutate?.(game);
  game.players[seat]!.hand = [
    { id: CARD, kind: 'location', location: 'coalbrookdale' },
    { id: IND_CARD, kind: 'industry', industries: ['manufacturer'] },
  ];
  act(() => {
    ws.emit({ type: 'credentials', protocolVersion: PROTOCOL_VERSION, seat, token: 'review_edge' });
    ws.emit({
      type: 'room_state',
      protocolVersion: PROTOCOL_VERSION,
      yourSeat: seat,
      room: {
        code: 'EDGE',
        config: { playerCount: 4, aiSeats: { count: 3, difficulty: 'hard' } },
        customSeed: true,
        started: true,
        seats: [
          { seat: 0, nickname: '我', isAI: false, connected: true },
          { seat: 1, nickname: 'AI-1', isAI: true, connected: true },
          { seat: 2, nickname: 'AI-2', isAI: true, connected: true },
          { seat: 3, nickname: 'AI-3', isAI: true, connected: true },
        ],
      },
    });
    ws.emit({
      type: 'snapshot',
      protocolVersion: PROTOCOL_VERSION,
      seq: 0,
      state: filterStateFor(game, seat),
      legalActions: legal,
    });
  });
  const { container } = render(<GameScreen store={store} />);
  return { store, container };
}

afterEach(() => {
  localStorage.clear();
});

describe('Review 修正1 — 选定产业后跨产业/卖出错点弹中文气泡', () => {
  it('选定 brewery 后误点同城 [煤] 槽: 弹 toast 提示印刷图标不符, 不静默', () => {
    const { container } = setup([
      { type: 'build', cardId: CARD, industry: 'brewery', location: 'coalbrookdale' },
      { type: 'build', cardId: CARD, industry: 'coal', location: 'coalbrookdale' },
    ]);
    // 选城市卡 → 建造 → 酿酒厂
    fireEvent.click(screen.getByTestId(`hand-card-${CARD}`));
    fireEvent.click(screen.getByTestId('top-act-build'));
    fireEvent.click(screen.getByTestId('build-ind-brewery'));

    // 误点 coalbrookdale slot2 [煤] —— 未过滤前 placeableBuildsAt 有 coal 候选,
    // 但 buildIndustry='brewery' 过滤后为空, 应弹 toast 而非静默。
    const coalSlot = container.querySelector(
      'rect.board-slot[data-location="coalbrookdale"][data-slot-index="2"]',
    ) as Element;
    expect(coalSlot).not.toBeNull();
    fireEvent.click(coalSlot);

    const toast = screen.getByTestId('board-rule-toast');
    expect(toast).toHaveTextContent('当前选的');
    expect(toast).toHaveTextContent('酿酒厂');
    expect(toast).toHaveTextContent('煤');
  });
});

describe('Review 修正2 — 空槽 + 改建目标并存时不自动预览', () => {
  it('铁路时代 1 空槽 + 1 己方改建目标: 不自动触发 buildPreview, 交玩家自选', () => {
    const { container } = setup(
      [
        { type: 'build', cardId: IND_CARD, industry: 'manufacturer', location: 'wolverhampton' },
        { type: 'build', cardId: IND_CARD, industry: 'manufacturer', location: 'birmingham' },
      ],
      (g) => {
        g.era = 'rail';
        const seat = g.turnOrder[g.currentPlayerIdx]!;
        // 面板顶端 manufacturer L2
        const m2 = tileDef('manufacturer', 2)!;
        g.players[seat]!.tiles = [
          m2,
          ...g.players[seat]!.tiles.filter((t) => !(t.industry === 'manufacturer' && t.level === 2)),
        ];
        // birmingham slot1 [manufacturer] 放己方低级 L1 → 可改建
        g.board.slots['birmingham']![1] = {
          tile: tileDef('manufacturer', 1)!,
          player: seat,
          flipped: false,
          resources: 0,
        };
      },
    );

    // 选产业卡 → 建造 → 制造厂
    fireEvent.click(screen.getByTestId(`hand-card-${IND_CARD}`));
    fireEvent.click(screen.getByTestId('top-act-build'));
    fireEvent.click(screen.getByTestId('build-ind-manufacturer'));

    // 虽有唯一空槽 wolverhampton:0, 但 birmingham:1 是可改建目标 → 不自动预览
    expect(screen.queryByTestId('mobile-confirm-banner')).not.toBeInTheDocument();
    expect(screen.queryByTestId('build-preview')).not.toBeInTheDocument();
    // 改建目标仍圈出供玩家点选
    expect(container.querySelectorAll('.board-slot-hl').length).toBeGreaterThanOrEqual(1);
  });
});
