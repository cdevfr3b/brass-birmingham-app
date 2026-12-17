import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { App } from './App';

describe('<App> 冒烟', () => {
  it('默认进入离线人机大厅，可切换到在线联机并显示连接占位文本', () => {
    render(<App />);
    expect(screen.getByRole('heading', { name: 'Brass: Birmingham' })).toBeInTheDocument();
    expect(screen.getByTestId('connection-status')).toHaveTextContent('离线引擎就绪');
    expect(screen.getByTestId('offline-create-form')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('mode-online'));
    expect(screen.getByText('正在连接服务器…')).toBeInTheDocument();
  });
});
