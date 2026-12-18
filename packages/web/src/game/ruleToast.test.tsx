/**
 * Phase 1 Bug4 UI 回归：误点农场酒厂 → board-rule-toast 非阻塞气泡,
 * 内容为中文规则原因、自动消失、再次点击刷新计时、关闭按钮可用。
 */
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PROTOCOL_VERSION, filterStateFor } from '@brass/protocol';
import { newGame } from '@brass/engine';
import { GameClient, GameStore, type WebSocketLike } from './store';
import { GameScreen } from './GameScreen';
import { SLOT_RULE_TOAST_MS } from './slotRuleExplain';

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

function setup(): { store: GameStore; container: HTMLElement } {
  const ws = new StubWs();
  const client = new GameClient('local://test', () => ws);
  const store = new GameStore(client, { reconnectDelayMs: 0, storage: null });
  store.connect();
  const game = newGame(4, 42);
  const seat = game.turnOrder[game.currentPlayerIdx]!;
  game.players[seat]!.hand = [
    { id: CARD, kind: 'location', location: 'coalbrookdale' },
    { id: 'ind-coal-1', kind: 'industry', industries: ['coal'] },
  ];
  act(() => {
    ws.emit({ type: 'credentials', protocolVersion: PROTOCOL_VERSION, seat, token: 'toast_test' });
    ws.emit({
      type: 'room_state',
      protocolVersion: PROTOCOL_VERSION,
      yourSeat: seat,
      room: {
        code: 'TOAST',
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
      legalActions: [],
    });
  });
  const { container } = render(<GameScreen store={store} />);
  return { store, container };
}

afterEach(() => {
  localStorage.clear();
  vi.useRealTimers();
});

describe('<GameScreen> board-rule-toast', () => {
  it('持城市卡误点农场酒厂: 弹出含农场酒厂规则的中文气泡, 关闭按钮可用', () => {
    const { container } = setup();
    fireEvent.click(screen.getByTestId(`hand-card-${CARD}`));
    const slot = container.querySelector(
      'rect.board-slot[data-location="farm-north"][data-slot-index="0"]',
    ) as Element;
    expect(slot).not.toBeNull();

    fireEvent.click(slot);
    const toast = screen.getByTestId('board-rule-toast');
    expect(toast).toHaveTextContent('农场酒厂');
    expect(toast).toHaveTextContent('百搭·城市');
    expect(toast).toHaveTextContent('酿酒厂');

    fireEvent.click(toast.querySelector('.board-rule-toast-close') as Element);
    expect(screen.queryByTestId('board-rule-toast')).not.toBeInTheDocument();
  });

  it('气泡自动定时消失; 再次点击刷新内容与计时器', () => {
    vi.useFakeTimers();
    const { container } = setup();
    fireEvent.click(screen.getByTestId(`hand-card-${CARD}`));
    const slot = container.querySelector(
      'rect.board-slot[data-location="farm-south"][data-slot-index="0"]',
    ) as Element;

    fireEvent.click(slot);
    expect(screen.getByTestId('board-rule-toast')).toBeInTheDocument();
    // 再次点击刷新计时器
    act(() => {
      vi.advanceTimersByTime(SLOT_RULE_TOAST_MS - 500);
    });
    fireEvent.click(slot);
    act(() => {
      vi.advanceTimersByTime(SLOT_RULE_TOAST_MS - 500);
    });
    expect(screen.getByTestId('board-rule-toast')).toBeInTheDocument();
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(screen.queryByTestId('board-rule-toast')).not.toBeInTheDocument();
  });
});
