/**
 * 浏览器本地 AI 决策器：优先走 Web Worker（不卡顿 iPad UI），
 * 在不支持 Worker 的环境（如 Vitest/jsdom 或降级场景）自动回退到异步主线程执行。
 */
import { enumerateActions, type Action, type GameState, type PlayerIndex } from '@brass/engine';
import {
  HeuristicAgent,
  createBrowserAgent,
  type BrowserAIDifficulty,
  type DecidingAgent,
} from '@brass/llm/browser';
import type { AIWorkerErrorResponse, AIWorkerRequest, AIWorkerResponse } from './aiWorker';

export interface LocalAIDecision {
  action: Action;
  reason: string;
  degraded: boolean;
}

export interface LocalAIDecider {
  decide(params: {
    gameKey: string;
    spec: string;
    difficulty: BrowserAIDifficulty;
    seat: PlayerIndex;
    state: GameState;
  }): Promise<LocalAIDecision>;
  dispose(): void;
}

/** 纯主线程异步实现（用于测试或无 Worker 环境降级）。 */
export class InlineAIDecider implements LocalAIDecider {
  private readonly agents = new Map<string, DecidingAgent>();
  private readonly lastResort = new HeuristicAgent();

  async decide(params: {
    gameKey: string;
    spec: string;
    difficulty: BrowserAIDifficulty;
    seat: PlayerIndex;
    state: GameState;
  }): Promise<LocalAIDecision> {
    // 让出 1 帧事件循环，确保 "AI 思考中" 状态先渲染到屏幕上
    await new Promise<void>((r) => setTimeout(r, 0));
    const legal = enumerateActions(params.state, params.seat);
    if (legal.length === 0) {
      throw new Error(`seat ${params.seat} 无合法行动`);
    }
    const key = `${params.gameKey}:${params.seat}:${params.spec}:${params.difficulty}`;
    let agent = this.agents.get(key);
    if (agent === undefined) {
      agent = createBrowserAgent(params.spec, {
        seat: params.seat,
        difficulty: params.difficulty,
      });
      this.agents.set(key, agent);
    }
    try {
      const d = await agent.decide(params.state, params.seat, legal);
      return { action: d.action, reason: d.reason, degraded: d.degraded };
    } catch {
      const d = await this.lastResort.decide(params.state, params.seat, legal);
      return { action: d.action, reason: `兜底启发式：${d.reason}`, degraded: true };
    }
  }

  dispose(): void {
    this.agents.clear();
  }
}

/** Web Worker 驱动实现（生产浏览器 / iPad PWA 默认启用）。 */
export class WorkerAIDecider implements LocalAIDecider {
  private worker: Worker | null = null;
  private fallback: InlineAIDecider | null = null;
  private nextId = 1;
  private readonly pending = new Map<
    number,
    { resolve: (d: LocalAIDecision) => void; reject: (err: Error) => void }
  >();

  private ensureWorker(): Worker | null {
    if (this.fallback !== null) return null;
    if (this.worker !== null) return this.worker;
    if (typeof Worker === 'undefined') {
      this.fallback = new InlineAIDecider();
      return null;
    }
    try {
      const w = new Worker(new URL('./aiWorker.ts', import.meta.url), { type: 'module' });
      w.onmessage = (event: MessageEvent<AIWorkerResponse | AIWorkerErrorResponse>) => {
        const msg = event.data;
        const p = this.pending.get(msg.id);
        if (p === undefined) return;
        this.pending.delete(msg.id);
        if (msg.ok) {
          p.resolve({ action: msg.action, reason: msg.reason, degraded: msg.degraded });
        } else {
          p.reject(new Error(msg.error));
        }
      };
      w.onerror = () => {
        // Worker 加载/运行出错时无缝降级到主线程，避免卡死对局
        this.worker?.terminate();
        this.worker = null;
        this.fallback = new InlineAIDecider();
        for (const [id, p] of this.pending) {
          this.pending.delete(id);
          p.reject(new Error('AI Worker 异常，将切换主线程重试'));
        }
      };
      this.worker = w;
      return w;
    } catch {
      this.fallback = new InlineAIDecider();
      return null;
    }
  }

  async decide(params: {
    gameKey: string;
    spec: string;
    difficulty: BrowserAIDifficulty;
    seat: PlayerIndex;
    state: GameState;
  }): Promise<LocalAIDecision> {
    const w = this.ensureWorker();
    if (w === null) {
      return (this.fallback ?? (this.fallback = new InlineAIDecider())).decide(params);
    }
    const id = this.nextId++;
    const req: AIWorkerRequest = {
      id,
      gameKey: params.gameKey,
      spec: params.spec,
      difficulty: params.difficulty,
      seat: params.seat,
      state: params.state,
    };
    try {
      return await new Promise<LocalAIDecision>((resolve, reject) => {
        this.pending.set(id, { resolve, reject });
        w.postMessage(req);
      });
    } catch {
      // 如果 worker 刚报错并切到 fallback，用主线程完成本次决策
      if (this.fallback !== null) {
        return this.fallback.decide(params);
      }
      throw new Error('AI 决策失败');
    }
  }

  dispose(): void {
    for (const p of this.pending.values()) {
      p.reject(new Error('AI Worker 已释放'));
    }
    this.pending.clear();
    this.worker?.terminate();
    this.worker = null;
    this.fallback?.dispose();
  }
}

export function createDefaultAIDecider(): LocalAIDecider {
  return typeof Worker !== 'undefined' ? new WorkerAIDecider() : new InlineAIDecider();
}
