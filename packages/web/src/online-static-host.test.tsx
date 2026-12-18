// @vitest-environment-options { "url": "https://cdevfr3b.github.io/brass/?mode=online" }
/**
 * 纯静态 GitHub Pages + 无自定义/默认服务器地址：绝不能硬连 /ws 造成报错与状态闪烁。
 */
import { render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { App } from './App';

class FakeSocket {
  readyState = 0;
  send(): void {}
  close(): void {}
}

afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.clear();
});

describe('<App> 纯静态托管 + 未配置云端地址', () => {
  it('在线模式不创建 WebSocket、状态胶囊静态显示中性文案、服务器配置默认展开', () => {
    localStorage.clear();
    const wsFactory = vi.fn(() => new FakeSocket());
    vi.stubGlobal('WebSocket', wsFactory);

    render(<App />);

    // 核心：未配置时零连接尝试（不会有闪烁的 connecting/error）。
    expect(wsFactory).not.toHaveBeenCalled();
    expect(screen.getByTestId('connection-status')).toHaveTextContent('未配置云端联机服务器');
    expect(screen.getByTestId('server-config-hint')).toBeInTheDocument();
    expect(screen.getByTestId('server-url-input')).toBeInTheDocument();
  });
});
