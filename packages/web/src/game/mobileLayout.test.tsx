/**
 * iPad / 手机地图居中触控布局测试：
 * - 验证窄屏 / 触控模式下渲染居中地图舞台、顶部紧凑玩家状态条、底部停靠手牌与行动条；
 * - 验证缩放按钮（放大/缩小/复原）、手牌收起展开、点击玩家状态弹出个人板块抽屉。
 */
import { act, fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, afterEach } from 'vitest';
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
  send(): void {}
  close(): void {
    this.readyState = 3;
  }
  emit(msg: unknown): void {
    this.onmessage?.({ data: JSON.stringify(msg) });
  }
}

afterEach(() => {
  localStorage.clear();
});

describe('<GameScreen> 触控居中布局（iPad / 手机）', () => {
  it('切换为触控居中模式后渲染居中地图、缩放控件、手牌收起与玩家板块抽屉', () => {
    localStorage.setItem('brass-layout', 'mobile');
    const ws = new StubWs();
    const client = new GameClient('local://test', () => ws);
    const store = new GameStore(client, { reconnectDelayMs: 0, storage: null });
    store.connect();

    const game = newGame(4, 42);
    const seat = game.turnOrder[game.currentPlayerIdx]!;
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

    render(<GameScreen store={store} />);

    // 居中地图舞台 + 底部停靠手牌
    expect(screen.getByTestId('mobile-shell')).toBeInTheDocument();
    expect(screen.getByTestId('hand-bar')).toBeInTheDocument();

    // 地图缩放控制
    expect(screen.queryByTestId('map-zoom-reset')).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId('map-zoom-in'));
    expect(screen.getByTestId('map-zoom-reset')).toHaveTextContent('1.4×');
    fireEvent.click(screen.getByTestId('map-zoom-reset'));
    expect(screen.queryByTestId('map-zoom-reset')).not.toBeInTheDocument();

    // 一键收起 / 展开手牌让地图获得最大空间
    fireEvent.click(screen.getByTestId('mobile-toggle-hand'));
    expect(screen.queryByTestId('hand-bar')).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId('mobile-toggle-hand'));
    expect(screen.getByTestId('hand-bar')).toBeInTheDocument();

    // 点击顶部玩家状态胶囊弹出完整个人板块抽屉
    fireEvent.click(screen.getByTestId(`mobile-player-pill-${seat}`));
    expect(screen.getByTestId('mobile-player-sheet')).toBeInTheDocument();
  });
});
