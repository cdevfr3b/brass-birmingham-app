/**
 * Phase 1 Bug3 回归测试：手机端唯一合法落点自动填入 buildPreview + 顶部 ✓ 确认条，
 * 以及取消/改选/撤回时的状态清理。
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

function setup(legal: Action[]): { store: GameStore; ws: StubWs } {
  localStorage.setItem('brass-layout', 'mobile');
  const ws = new StubWs();
  const client = new GameClient('local://test', () => ws);
  const store = new GameStore(client, { reconnectDelayMs: 0, storage: null });
  store.connect();
  const game = newGame(4, 42);
  const seat = game.turnOrder[game.currentPlayerIdx]!;
  // 面板顶端是酿酒厂 L2（与用户场景一致）
  const brewL2 = tileDef('brewery', 2)!;
  game.players[seat]!.tiles = [
    brewL2,
    ...game.players[seat]!.tiles.filter((t) => !(t.industry === 'brewery' && t.level === 2)),
  ];
  game.players[seat]!.hand = [
    { id: CARD, kind: 'location', location: 'coalbrookdale' },
    { id: 'ind-coal-1', kind: 'industry', industries: ['coal'] },
  ];
  act(() => {
    ws.emit({ type: 'credentials', protocolVersion: PROTOCOL_VERSION, seat, token: 'auto_preview' });
    ws.emit({
      type: 'room_state',
      protocolVersion: PROTOCOL_VERSION,
      yourSeat: seat,
      room: {
        code: 'AUTO',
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
  return { store, ws };
}

function selectBrewery(): void {
  fireEvent.click(screen.getByTestId(`hand-card-${CARD}`));
  fireEvent.click(screen.getByTestId('top-act-build'));
  fireEvent.click(screen.getByTestId('build-ind-brewery'));
}

afterEach(() => {
  localStorage.clear();
});

describe('<GameScreen> 手机端唯一落点自动预览', () => {
  it('持科尔布鲁克代尔城市卡选酿酒厂: 全图唯一合法槽 coalbrookdale slot0 → 自动 buildPreview + ✓ 确认条', () => {
    const { store } = setup([
      { type: 'build', cardId: CARD, industry: 'brewery', location: 'coalbrookdale' },
    ]);
    render(<GameScreen store={store} />);
    selectBrewery();

    expect(screen.getByTestId('mobile-confirm-banner')).toBeInTheDocument();
    expect(screen.getByTestId('build-preview')).toBeInTheDocument();
    // 预览板块落在精准校准的 coalbrookdale slot0 框位
    expect(screen.getByTestId('build-preview').querySelector('image')?.getAttribute('x')).toBe('1915');
  });

  it('取消预览后 buildPreview 与确认条清空, 不残留、不自动再次触发', () => {
    const { store } = setup([
      { type: 'build', cardId: CARD, industry: 'brewery', location: 'coalbrookdale' },
    ]);
    render(<GameScreen store={store} />);
    selectBrewery();
    expect(screen.getByTestId('mobile-confirm-banner')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('cancel-draft'));
    expect(screen.queryByTestId('mobile-confirm-banner')).not.toBeInTheDocument();
    expect(screen.queryByTestId('build-preview')).not.toBeInTheDocument();
  });

  it('全图有多个合法落点时不自动预览, 由玩家自行点选', () => {
    const { store } = setup([
      { type: 'build', cardId: CARD, industry: 'brewery', location: 'coalbrookdale' },
      { type: 'build', cardId: CARD, industry: 'brewery', location: 'derby' },
    ]);
    render(<GameScreen store={store} />);
    selectBrewery();

    expect(screen.queryByTestId('mobile-confirm-banner')).not.toBeInTheDocument();
    expect(screen.queryByTestId('build-preview')).not.toBeInTheDocument();
    // 两个合法建造槽都高亮, 供玩家点选
    expect(document.querySelectorAll('.board-slot-hl').length).toBe(2);
  });

  it('确认后提交的是唯一合法的 build 行动（cardId/industry/location 正确）', () => {
    const { store, ws } = setup([
      { type: 'build', cardId: CARD, industry: 'brewery', location: 'coalbrookdale' },
    ]);
    render(<GameScreen store={store} />);
    selectBrewery();
    fireEvent.click(screen.getByTestId('confirm-action'));

    const submitted = ws.sent.find((m) => (m as { type?: string }).type === 'submit_action') as {
      action: { type: string; cardId: string; industry: string; location: string };
    };
    expect(submitted).toBeDefined();
    expect(submitted.action).toMatchObject({
      type: 'build',
      cardId: CARD,
      industry: 'brewery',
      location: 'coalbrookdale',
    });
  });
});
