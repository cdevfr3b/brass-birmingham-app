/**
 * 离线本地引擎与 AI 传输层集成测试：
 * - 一键开局（autoStart）→ 本地引擎初始化 + AI 自动推进
 * - 真人出牌 → turnHold → resetTurn 撤回 → 重新出牌 → endTurn → 内置 AI 连续决策
 * - localStorage 自动存档与刷新恢复（新建 store + LocalGameSocket 精确还原 seq）
 * - list_agent_plugins 仅含纯本地内置插件（无 LLM 依赖）
 * - resolveWsUrl 云端服务器地址规范化
 */
import { describe, expect, it } from 'vitest';
import { GameClient, GameStore, type SessionStorageLike } from '../game/store';
import { resolveWsUrl } from '../App';
import { InlineAIDecider } from './aiDecider';
import { LocalGameSocket, OFFLINE_SAVE_PREFIX } from './localTransport';

class MemoryStorage implements SessionStorageLike {
  private readonly map = new Map<string, string>();
  get length(): number {
    return this.map.size;
  }
  getItem(key: string): string | null {
    return this.map.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.map.set(key, value);
  }
  removeItem(key: string): void {
    this.map.delete(key);
  }
  key(index: number): string | null {
    return [...this.map.keys()][index] ?? null;
  }
}

async function waitFor(pred: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!pred()) {
    if (Date.now() > deadline) {
      throw new Error('waitFor timed out');
    }
    await new Promise((r) => setTimeout(r, 10));
  }
}

function createOfflineStore(storage: MemoryStorage): GameStore {
  const client = new GameClient(
    'local://offline',
    () =>
      new LocalGameSocket({
        storage,
        aiPaceMs: 0,
        roundBreakMs: 0,
        decider: new InlineAIDecider(),
      }),
  );
  return new GameStore(client, { reconnectDelayMs: 0, storage });
}

describe('LocalGameSocket 离线人机对战', () => {
  it('一键开局 + 真人回合撤回/结束 + 内置 AI 自动行动 + 刷新恢复存档', async () => {
    const storage = new MemoryStorage();
    const store = createOfflineStore(storage);
    store.connect();
    await waitFor(() => store.getState().connection === 'connected');

    // 拉取离线内置插件列表，不应含 LLM 插件
    store.listAgentPlugins();
    await waitFor(() => store.getState().agentPlugins.length > 0);
    const pluginNames = store.getState().agentPlugins.map((p) => p.name);
    expect(pluginNames).toContain('jsb-v20261010');
    expect(pluginNames).toContain('jsb-v20260903');
    expect(pluginNames).not.toContain('agentbga-llm');

    // 2 人局一键开局（1 真人 + 1 内置 AI）
    store.createRoom(
      '测试玩家',
      {
        playerCount: 2,
        seed: 42,
        aiSeats: { count: 1, difficulty: 'normal' },
      },
      { autoStart: true },
    );

    // 等轮到真人且有合法行动（若 AI 先手，AI 应自动打完它的首轮行动）
    await waitFor(
      () =>
        store.getState().snapshot !== null &&
        store.getState().legalActions.length > 0 &&
        store.getState().turnHold === null,
    );

    const beforeSeq = store.getState().seq;
    const firstAction = store.getState().legalActions[0]!;

    // 提交行动 → 进入 turnHold（运河首轮每人 1 动）
    store.submitAction(firstAction);
    await waitFor(() => store.getState().turnHold === 0);
    expect(store.getState().seq).toBe(beforeSeq + 1);

    // 测试重置本回合：seq 应回滚到 beforeSeq
    store.resetTurn();
    await waitFor(() => store.getState().turnHold === null && store.getState().seq === beforeSeq);

    // 重新提交并确认结束回合 → AI 应自动行动并推进 seq
    store.submitAction(firstAction);
    await waitFor(() => store.getState().turnHold === 0);
    const seqAfterHuman = store.getState().seq;
    store.endTurn();

    await waitFor(
      () =>
        store.getState().seq > seqAfterHuman &&
        store.getState().turnHold === null &&
        store.getState().legalActions.length > 0,
    );

    const savedSeq = store.getState().seq;
    const savedToken = store.getState().token!;
    expect(savedToken.startsWith('loc_')).toBe(true);
    expect(storage.getItem(OFFLINE_SAVE_PREFIX + savedToken)).not.toBeNull();

    // 模拟刷新 / iPad 重开 App：断开旧 store，用同一 storage 建新 store 自动恢复
    store.disconnect();
    const restored = createOfflineStore(storage);
    expect(restored.restoreSession()).toBe(true);
    restored.connect();

    await waitFor(
      () => restored.getState().snapshot !== null && restored.getState().seq === savedSeq,
    );
    expect(restored.getState().room?.started).toBe(true);
    expect(restored.getState().seat).toBe(0);

    // 离开对局应清除离线存档
    restored.leaveRoom();
    expect(storage.getItem(OFFLINE_SAVE_PREFIX + savedToken)).toBeNull();
    restored.disconnect();
  });

  it('resolveWsUrl 正确规范化云端服务器地址', () => {
    expect(resolveWsUrl('https://brass.example.com')).toBe('wss://brass.example.com/ws');
    expect(resolveWsUrl('http://1.2.3.4:8420')).toBe('ws://1.2.3.4:8420/ws');
    expect(resolveWsUrl('wss://brass.example.com/custom/ws')).toBe('wss://brass.example.com/custom/ws');
  });
});
