/**
 * 浏览器安全入口（@brass/llm/browser）：仅导出纯 TypeScript 内置启发式 / ISMCTS AI 插件，
 * 不引入 @anthropic-ai/sdk、LLM 客户端或任何 Node.js 模块，供前端离线人机对局 / Web Worker 打包。
 */
import type { Action, GameState, PlayerIndex } from '@brass/engine';
import type { DecidingAgent, Decision } from './decision.js';
import type { AgentContext, AgentPlugin } from './agents/contract.js';
import { HeuristicAgent, scoreAction } from './heuristic.js';
import lmV20260829 from './agents/lm-heuristic-v20260829.js';
import jsbV20260903 from './agents/jsb-v20260903.js';
import jsbV20260906Rollout from './agents/jsb-v20260906-rollout.js';
import jsbV20260911 from './agents/jsb-v20260911.js';
import jsbV20261010 from './agents/jsb-v20261010.js';
import zjkV20261014Greedyroll from './agents/zjk-v20261014-greedyroll.js';

export type BrowserAIDifficulty = 'easy' | 'normal' | 'hard';

const BROWSER_PLUGINS: Record<string, AgentPlugin> = {
  'jsb-v20261010': jsbV20261010,
  'jsb-v20260903': jsbV20260903,
  'zjk-v20261014-greedyroll': zjkV20261014Greedyroll,
  'jsb-v20260911': jsbV20260911,
  'jsb-v20260906-rollout': jsbV20260906Rollout,
  'lm-heuristic-v20260829': lmV20260829,
};

/** 离线默认最强内置 AI（与服务端 DEFAULT_SPEC 保持一致）。 */
export const DEFAULT_BROWSER_AI_SPEC = 'builtin:jsb-v20261010';

/** 按难度映射到对应的纯本地内置 AI 插件（均零成本、零网络）。 */
export function specForDifficulty(difficulty: BrowserAIDifficulty): string {
  switch (difficulty) {
    case 'easy':
      return 'builtin:lm-heuristic-v20260829';
    case 'normal':
      return 'builtin:jsb-v20260903';
    case 'hard':
      return 'builtin:jsb-v20261010';
  }
}

export function listBrowserAgentPlugins(): AgentPlugin['meta'][] {
  return Object.values(BROWSER_PLUGINS).map((p) => p.meta);
}

export function resolveBrowserAgentPlugin(spec: string): AgentPlugin {
  const [kind, name] = spec.split(':', 2);
  if (kind === 'builtin' && name !== undefined && name in BROWSER_PLUGINS) {
    return BROWSER_PLUGINS[name]!;
  }
  throw new Error(
    `离线模式不支持的 AI 插件 spec: ${spec}（可用：${Object.keys(BROWSER_PLUGINS)
      .map((n) => `builtin:${n}`)
      .join(', ')}）`,
  );
}

export function createBrowserAgent(spec: string, ctx: AgentContext): DecidingAgent {
  const plugin = resolveBrowserAgentPlugin(spec);
  const instance = plugin.create(ctx);
  return {
    decide: async (state: GameState, player: PlayerIndex, legal: Action[]): Promise<Decision> => {
      const action = await instance.decide({ state, seat: player, legal });
      const meta = instance.decisionMeta?.();
      return {
        action,
        reason: meta?.reason ?? instance.explain?.() ?? plugin.meta.name,
        degraded: meta?.degraded ?? true,
        usage: meta?.usage ?? { input: 0, output: 0 },
      };
    },
  };
}

export { HeuristicAgent, scoreAction };
export type { DecidingAgent, Decision, AgentContext, AgentPlugin };
