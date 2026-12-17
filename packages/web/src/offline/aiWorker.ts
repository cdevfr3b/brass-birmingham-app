/**
 * 离线 AI Web Worker：在独立线程运行 @brass/llm/browser 的启发式 / ISMCTS 插件，
 * 避免 40 次 ISMCTS 推演阻塞 iPad / 手机主线程渲染与触控交互。
 */
import { enumerateActions, type Action, type GameState, type PlayerIndex } from '@brass/engine';
import {
  HeuristicAgent,
  createBrowserAgent,
  type BrowserAIDifficulty,
  type DecidingAgent,
} from '@brass/llm/browser';

export interface AIWorkerRequest {
  id: number;
  gameKey: string;
  spec: string;
  difficulty: BrowserAIDifficulty;
  seat: PlayerIndex;
  state: GameState;
}

export interface AIWorkerResponse {
  id: number;
  ok: true;
  action: Action;
  reason: string;
  degraded: boolean;
}

export interface AIWorkerErrorResponse {
  id: number;
  ok: false;
  error: string;
}

const agents = new Map<string, DecidingAgent>();
const lastResort = new HeuristicAgent();

function getAgent(gameKey: string, seat: PlayerIndex, spec: string, difficulty: BrowserAIDifficulty): DecidingAgent {
  const key = `${gameKey}:${seat}:${spec}:${difficulty}`;
  let agent = agents.get(key);
  if (agent === undefined) {
    // 清理旧局残留，防止长时间玩多局内存累积
    for (const existing of agents.keys()) {
      if (!existing.startsWith(`${gameKey}:`)) agents.delete(existing);
    }
    agent = createBrowserAgent(spec, { seat, difficulty });
    agents.set(key, agent);
  }
  return agent;
}

self.onmessage = async (event: MessageEvent<AIWorkerRequest>): Promise<void> => {
  const { id, gameKey, spec, difficulty, seat, state } = event.data;
  try {
    const legal = enumerateActions(state, seat);
    if (legal.length === 0) {
      throw new Error(`seat ${seat} 无合法行动`);
    }
    const agent = getAgent(gameKey, seat, spec, difficulty);
    try {
      const decision = await agent.decide(state, seat, legal);
      const res: AIWorkerResponse = {
        id,
        ok: true,
        action: decision.action,
        reason: decision.reason,
        degraded: decision.degraded,
      };
      self.postMessage(res);
    } catch {
      // 插件异常时降级到 HeuristicAgent，对局永不卡死
      const fallback = await lastResort.decide(state, seat, legal);
      const res: AIWorkerResponse = {
        id,
        ok: true,
        action: fallback.action,
        reason: `兜底启发式：${fallback.reason}`,
        degraded: true,
      };
      self.postMessage(res);
    }
  } catch (err) {
    const res: AIWorkerErrorResponse = {
      id,
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
    self.postMessage(res);
  }
};
