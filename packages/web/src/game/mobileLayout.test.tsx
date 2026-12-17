/**
 * iPad / 手机地图居中触控布局与核心按钮全流程测试：
 * 1. 居中地图、缩放控件、手牌收起/展开；
 * 2. 「我的板块」抽屉：全览版图 / 放大拖动 / 清晰明细 三模式完整可切换（含造价与翻面分）；
 * 3. 「先点贷款 → 再点手牌 → 点确认」真实提交流程（submit_action loan）；
 * 4. 「先点研发 → 再点手牌 → 选铁厂 → 点确认」真实提交流程（submit_action develop）；
 * 5. 点击当前不可用行动（如场上无货点「出售」）弹出清晰中文原因提示。
 */
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { PROTOCOL_VERSION, filterStateFor } from '@brass/protocol';
import { enumerateActions, newGame } from '@brass/engine';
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

function setupMobileGame(): { store: GameStore; ws: StubWs; firstCardId: string } {
  localStorage.setItem('brass-layout', 'mobile');
  const ws = new StubWs();
  const client = new GameClient('local://test', () => ws);
  const store = new GameStore(client, { reconnectDelayMs: 0, storage: null });
  store.connect();

  const game = newGame(4, 42);
  const seat = game.turnOrder[game.currentPlayerIdx]!;
  const firstCardId = game.players[seat]!.hand[0]!.id;
  act(() => {
    ws.emit({ type: 'credentials', protocolVersion: PROTOCOL_VERSION, seat, token: 'loc_test' });
    ws.emit({
      type: 'room_state',
      protocolVersion: PROTOCOL_VERSION,
      yourSeat: seat,
      room: {
        code: 'MOBILE',
        config: { playerCount: 4, aiSeats: { count: 3, difficulty: 'hard' } },
        customSeed: true,
        started: true,
        seats: [
          { seat: 0, nickname: '我', isAI: false, connected: true },
          { seat: 1, nickname: 'AI-1（困难）', isAI: true, connected: true },
          { seat: 2, nickname: 'AI-2（困难）', isAI: true, connected: true },
          { seat: 3, nickname: 'AI-3（困难）', isAI: true, connected: true },
        ],
      },
    });
    ws.emit({
      type: 'snapshot',
      protocolVersion: PROTOCOL_VERSION,
      seq: 0,
      state: filterStateFor(game, seat),
      legalActions: enumerateActions(game, seat),
    });
  });

  return { store, ws, firstCardId };
}

afterEach(() => {
  localStorage.clear();
});

describe('<GameScreen> 触控居中布局（iPad / 手机）', () => {
  it('渲染居中地图、缩放控件、手牌收起，且「我的板块」支持全览/放大/明细三模式切换', () => {
    const { store } = setupMobileGame();
    render(<GameScreen store={store} />);

    expect(screen.getByTestId('mobile-shell')).toBeInTheDocument();
    expect(screen.getByTestId('hand-bar')).toBeInTheDocument();

    // 地图缩放控制
    fireEvent.click(screen.getByTestId('map-zoom-in'));
    expect(screen.getByTestId('map-zoom-reset')).toHaveTextContent('1.4×');
    fireEvent.click(screen.getByTestId('map-zoom-reset'));
    expect(screen.queryByTestId('map-zoom-reset')).not.toBeInTheDocument();

    // 手牌收起 / 展开
    fireEvent.click(screen.getByTestId('mobile-toggle-hand'));
    expect(screen.queryByTestId('hand-bar')).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId('mobile-toggle-hand'));
    expect(screen.getByTestId('hand-bar')).toBeInTheDocument();

    // 点击底部「我的板块」打开抽屉，默认全览版图，可切放大拖动与清晰明细
    fireEvent.click(screen.getByTestId('mobile-my-mat'));
    const sheet = screen.getByTestId('mobile-player-sheet');
    expect(sheet).toBeInTheDocument();
    expect(sheet.querySelector('svg.player-mat')).not.toBeNull();

    fireEvent.click(screen.getByTestId('sheet-view-zoom'));
    expect(sheet.querySelector('.view-zoom svg.player-mat')).not.toBeNull();

    fireEvent.click(screen.getByTestId('sheet-view-list'));
    expect(sheet.querySelector('svg.player-mat')).toBeNull();
    expect(sheet).toHaveTextContent('棉纺厂');
    expect(sheet).toHaveTextContent('煤矿');
  });

  it('手机端「贷款」双向顺手可用：未选牌先点贷款 → 引导选牌 → 点手牌即出确认横幅并成功提交', () => {
    const { store, ws, firstCardId } = setupMobileGame();
    render(<GameScreen store={store} />);

    // 未选牌时先点「贷款」：不应死寂无反应，应提示选 1 张手牌
    fireEvent.click(screen.getByTestId('quick-loan'));
    expect(screen.getByTestId('mobile-card-prompt')).toHaveTextContent('贷款');

    // 点选 1 张手牌 → 自动暂存贷款并弹出全宽确认横幅
    fireEvent.click(screen.getByTestId(`hand-card-${firstCardId}`));
    expect(screen.getByTestId('mobile-confirm-banner')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('confirm-action'));

    const submitted = ws.sent.find((m) => (m as { type?: string }).type === 'submit_action') as {
      action: { type: string; cardId: string };
    };
    expect(submitted).toBeDefined();
    expect(submitted.action).toEqual({ type: 'loan', cardId: firstCardId });
  });

  it('手机端「研发」与不可用原因提示：先点研发 → 点手牌自动展开产业 → 选铁厂并确认提交', () => {
    const { store, ws, firstCardId } = setupMobileGame();
    render(<GameScreen store={store} />);

    // 开局场上无已建货物，点「出售」应给出清晰中文原因提示
    fireEvent.click(screen.getByTestId('top-act-sell'));
    expect(screen.getByTestId('mobile-blocked-reason')).toHaveTextContent('暂无可出售');

    // 先点「研发」→ 再点手牌 → 自动展开 develop-options → 点选铁厂 → 确认提交
    fireEvent.click(screen.getByTestId('top-act-develop'));
    expect(screen.getByTestId('mobile-card-prompt')).toHaveTextContent('研发');

    fireEvent.click(screen.getByTestId(`hand-card-${firstCardId}`));
    expect(screen.getByTestId('develop-options')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('develop-opt-iron'));
    expect(screen.getByTestId('mobile-confirm-banner')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('confirm-action'));

    const submitted = ws.sent.find((m) => (m as { type?: string }).type === 'submit_action') as {
      action: { type: string; cardId: string; removals: string[] };
    };
    expect(submitted).toBeDefined();
    expect(submitted.action.type).toBe('develop');
    expect(submitted.action.cardId).toBe(firstCardId);
    expect(submitted.action.removals).toEqual(['iron']);
  });
});
