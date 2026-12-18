/**
 * Phase 1 Bug1 回归测试：建造高亮极淡通透不糊印刷图标；聚光灯包围框用 SLOT_RECTS。
 */
import { render } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { newGame } from '@brass/engine';
import type { LocationId } from '@brass/engine';
import { filterStateFor } from '@brass/protocol';
import { BoardSvg } from './BoardSvg';

function freshState() {
  return filterStateFor(newGame(4, 42), 0);
}

describe('<BoardSvg> 高亮与聚光灯（Phase 1 Bug1）', () => {
  it('建造槽高亮是极淡通透底色 + 亮黄描边, 不再用 opacity=0.4 实心铺底', () => {
    const { container } = render(
      <BoardSvg
        state={freshState()}
        highlights={{ slots: [{ location: 'birmingham', slotIndex: 0 }] }}
      />,
    );
    const hl = container.querySelector('rect.board-slot-hl');
    expect(hl).not.toBeNull();
    expect(hl?.getAttribute('fill-opacity')).toBe('0.08');
    expect(hl?.getAttribute('opacity')).toBeNull();
    expect(hl?.getAttribute('stroke')).toBe('#ffe066');
  });

  it('聚光灯地点包围框按精准 SLOT_RECTS 计算(derby x=3893), 而非有偏差的 SLOT_CENTERS(x=3735)', () => {
    const { container } = render(
      <BoardSvg state={freshState()} spotlight={{ player: 0, locations: ['derby'], links: [] }} />,
    );
    const sp = container.querySelector('.board-spotlight rect.board-spotlight-pulse');
    expect(sp).not.toBeNull();
    // derby SLOT_RECTS 包围框: minX=3939-46=3893, width=(4119+182)-3939+92=454
    expect(sp?.getAttribute('x')).toBe('3893');
    expect(sp?.getAttribute('width')).toBe('454');
    expect(sp?.getAttribute('y')).toBe('1779');
  });

  it('未知地点(无 SLOT_RECTS/无 SLOT_CENTERS)安全回退且不崩溃', () => {
    const { container } = render(
      <BoardSvg
        state={freshState()}
        spotlight={{ player: 0, locations: ['unknown-loc' as LocationId], links: [] }}
      />,
    );
    expect(container.querySelector('.board-spotlight rect.board-spotlight-pulse')).toBeNull();
  });
});
