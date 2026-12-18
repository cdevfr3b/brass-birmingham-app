/**
 * 大厅与房间等待视图（M2 Task 12 + PWA 离线人机双模式）。
 * - 离线模式（mode='offline'）：纯本地规则引擎 + 内置 AI（零网络/零 API 费用），
 *   一键开局（2/3/4 人、简单/普通/困难难度、可调 AI 速度与插件版本），并展示离线素材缓存状态与 iPad 安装引导。
 * - 在线模式（mode='online' 或未传 mode）：保留原有创建/加入房间体验，支持配置云端服务器地址跨网联机。
 * - RoomView：房间号"车票"卡片、座位卡片列表、开始按钮、离开房间。
 */
import { useEffect, useRef, useState } from 'react';
import type { FormEvent, ReactElement, ReactNode } from 'react';
import type { AIDifficulty, RoomConfig } from '@brass/protocol';
import type { GameStore } from '../game/store';
import { useGameStore } from '../game/store';
import { readRecordFile } from '../game/importRecord';
import { OFFLINE_AI_PACE_KEY, readOfflineAIPace } from '../offline/localTransport';
import type { PwaStatus } from '../offline/pwa';
import { DEFAULT_SERVER_URL } from '../App';

export type PlayMode = 'offline' | 'online';

export interface LobbyProps {
  store: GameStore;
  mode?: PlayMode;
  onModeChange?: (mode: PlayMode) => void;
  serverUrl?: string;
  onServerUrlChange?: (url: string) => void;
  pwaStatus?: PwaStatus;
  /** false = 当前页面无可用云端端点（纯静态站点且无默认服务器）：只展示静态引导，绝不硬连。 */
  onlineConfigured?: boolean;
  effectiveServerUrl?: string;
  /** 邀请链接预填的房间号。 */
  initialJoinCode?: string;
  /** 后台轻量唤醒用的 /health URL；null = 不做唤醒 fetch。 */
  healthUrl?: string | null;
}

export interface RoomViewProps {
  store: GameStore;
  /** 分享邀请链接时附带的服务器地址（当前实际使用的地址）。 */
  shareServerUrl?: string;
}

/**
 * 构建邀请链接：基于当前页面地址生成 `?mode=online&room=XXXXXX`。
 * 只有当分享地址非空且不同于构建期默认地址时才附加 `&server=...`，避免链接冗余。
 */
export function buildInviteUrl(
  baseHref: string,
  roomCode: string,
  shareServerUrl?: string,
  defaultServerUrl: string = DEFAULT_SERVER_URL,
): string {
  const url = new URL('./', baseHref || 'http://localhost/');
  url.search = '';
  url.hash = '';
  url.searchParams.set('mode', 'online');
  url.searchParams.set('room', roomCode);
  const server = (shareServerUrl ?? '').trim();
  if (server !== '' && server !== defaultServerUrl.trim()) {
    url.searchParams.set('server', server);
  }
  return url.toString();
}

const OFFLINE_NICK_KEY = 'brass:offline-nickname';

/** 种子字符集：与房间号一致（大写字母数字去混淆 31 个）。 */
const SEED_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

/**
 * 生成一个随机引擎种子(uint32)并编码为 8 位 hash 码展示。
 * 大厅默认带一个随机种子;「重随」重新生成,玩家可记录该码复现对局。
 */
function randomSeedCode(): { code: string; seed: number } {
  const seed = Math.floor(Math.random() * 0x100000000);
  let n = seed;
  let code = '';
  for (let i = 0; i < 8; i++) {
    code = SEED_ALPHABET[n % SEED_ALPHABET.length] + code;
    n = Math.floor(n / SEED_ALPHABET.length);
  }
  return { code, seed };
}

function safeStorage(): Storage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

/** AI 难度中文标签——与 packages/server/src/rooms.ts DIFFICULTY_LABEL 同步（双拷贝，改动需同步两侧）。 */
const AI_DIFFICULTY_LABEL: Record<AIDifficulty, string> = {
  easy: '简单',
  normal: '普通',
  hard: '困难',
};

const OFFLINE_DIFFICULTY_DESC: Record<AIDifficulty, string> = {
  easy: '简单 · 经典启发式（响应极快）',
  normal: '普通 · 强化启发式（~114 分）',
  hard: '困难 · ISMCTS 大师（~124 分，推荐）',
};

const AI_DIFFICULTIES: readonly AIDifficulty[] = ['easy', 'normal', 'hard'];

const CONNECTION_LABEL: Record<string, string> = {
  connected: '已连接',
  connecting: '正在连接服务器…',
  disconnected: '未连接',
};

/** 连接状态点色调（ok 绿 / pending 琥珀 / bad 红）。 */
const CONNECTION_TONE: Record<string, string> = {
  connected: 'ok',
  connecting: 'pending',
  disconnected: 'bad',
};

/** 表单字段包装：统一 label + 控件布局与焦点样式。 */
function Field({ label, children }: { label: string; children: ReactNode }): ReactElement {
  return (
    <label className="field">
      <span className="field-label">{label}</span>
      {children}
    </label>
  );
}

/**
 * 房间号复制按钮：clipboard 可用时写入剪贴板（显示"已复制"）；不可用或写入被拒时
 * 降级为选中房间号文本（显示"已选中·请复制"），状态 1.8s 后还原。
 */
function CopyCodeButton({ code }: { code: string }): ReactElement {
  const [state, setState] = useState<'idle' | 'copied' | 'manual'>('idle');
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => {
    if (timer.current !== null) clearTimeout(timer.current);
  }, []);
  /** 翻转按钮文案并定时还原（再次点击会重置计时）。 */
  const flash = (next: 'copied' | 'manual'): void => {
    setState(next);
    timer.current = setTimeout(() => setState('idle'), 1800);
  };
  const onCopy = (): void => {
    const write = navigator.clipboard?.writeText;
    if (typeof write === 'function') {
      write(code)
        .then(() => flash('copied'))
        .catch(() => {
          selectRoomCode();
          flash('manual');
        });
    } else {
      selectRoomCode();
      flash('manual');
    }
  };
  return (
    <button type="button" className="copy-code" data-testid="copy-code" onClick={onCopy}>
      {state === 'copied' ? '已复制' : state === 'manual' ? '已选中·请复制' : '复制'}
    </button>
  );
}

/** 降级路径：选中房间号文本，提示用户手动复制。 */
function selectRoomCode(): void {
  const el = document.querySelector<HTMLElement>('[data-testid="room-code"]');
  if (el === null) return;
  const range = document.createRange();
  range.selectNodeContents(el);
  const sel = window.getSelection();
  sel?.removeAllRanges();
  sel?.addRange(range);
}

/** 离线素材缓存与 iPad 主屏幕安装提示条（仅离线大厅显示）。 */
function OfflinePwaCard({ pwa }: { pwa: PwaStatus }): ReactElement {
  const [showGuide, setShowGuide] = useState(false);
  const pct = pwa.totalCount > 0 ? Math.min(100, Math.round((pwa.cachedCount / pwa.totalCount) * 100)) : 0;

  let statusText = '正在检测离线素材缓存…';
  let tone = 'pending';
  if (pwa.cacheState === 'ready') {
    statusText = `离线素材已完整缓存（${pwa.totalCount} 个文件），断网/飞行模式可随时开打`;
    tone = 'ok';
  } else if (pwa.cacheState === 'caching') {
    statusText = pwa.totalCount > 0
      ? `正在缓存棋盘与卡牌素材… ${pwa.cachedCount}/${pwa.totalCount}（${pct}%）`
      : '正在下载离线素材…';
    tone = 'pending';
  } else if (pwa.cacheState === 'error') {
    statusText = '部分素材尚未缓存完成，联网后点右侧按钮重试';
    tone = 'bad';
  } else if (pwa.cacheState === 'unsupported') {
    statusText = '当前为本地/开发模式；通过 HTTPS 访问后即可自动缓存全部离线素材';
    tone = 'pending';
  } else if (!pwa.online) {
    statusText = '当前处于离线状态，本地规则引擎与 AI 已就绪';
    tone = 'ok';
  }

  return (
    <section className="pwa-banner" data-testid="pwa-banner">
      <div className="pwa-banner-row">
        <div className="pwa-status-text">
          <span className={`pwa-dot ${tone}`} aria-hidden="true" />
          <span>{statusText}</span>
          {pwa.appVersion !== null ? (
            <span className="pwa-version-badge" data-testid="pwa-version-badge" title="当前应用版本">
              v{pwa.appVersion.slice(0, 7)}
            </span>
          ) : null}
        </div>
        <div className="pwa-banner-actions">
          {pwa.cacheState !== 'unsupported' && pwa.online ? (
            <button
              type="button"
              className="btn-ghost pwa-btn"
              data-testid="pwa-check-update"
              disabled={pwa.checkingUpdate}
              onClick={() => void pwa.checkForUpdate()}
            >
              {pwa.checkingUpdate ? '检查中…' : '检查更新'}
            </button>
          ) : null}
          {pwa.updateReady ? (
            <button
              type="button"
              className="pwa-update-apply pwa-btn"
              data-testid="pwa-lobby-apply"
              onClick={pwa.applyUpdate}
            >
              立即更新
            </button>
          ) : null}
          {pwa.cacheState !== 'unsupported' && pwa.cacheState !== 'ready' && pwa.online ? (
            <button
              type="button"
              className="btn-ghost pwa-btn"
              disabled={pwa.cacheState === 'caching'}
              onClick={pwa.triggerPrecache}
            >
              {pwa.cacheState === 'caching' ? `${pct}%` : '缓存离线素材'}
            </button>
          ) : null}
          {!pwa.standalone ? (
            <button
              type="button"
              className="btn-ghost pwa-btn"
              onClick={() => setShowGuide((v) => !v)}
            >
              {showGuide ? '收起安装指南' : '装到 iPad/手机桌面'}
            </button>
          ) : (
            <span className="pwa-installed-badge">已作为 App 运行</span>
          )}
        </div>
      </div>
      {pwa.cacheState === 'caching' && pwa.totalCount > 0 ? (
        <div className="pwa-progress-track" aria-hidden="true">
          <div className="pwa-progress-fill" style={{ width: `${pct}%` }} />
        </div>
      ) : null}
      {pwa.updateHint !== null ? (
        <p className="pwa-update-hint" data-testid="pwa-update-hint">{pwa.updateHint}</p>
      ) : null}
      {showGuide ? (
        <div className="pwa-guide" data-testid="pwa-guide">
          <p>
            <strong>iPad / iPhone（Safari）：</strong>点击地址栏旁的 <strong>分享按钮（方框向上箭头）</strong> → 选择{' '}
            <strong>「添加到主屏幕」</strong> → 点右上角「添加」。首次在有网环境下等待上方提示「离线素材已完整缓存」后，以后没网或去内地也能直接点桌面图标跟内置 AI 对战。
          </p>
          <p>
            <strong>Android（Chrome / Edge）：</strong>点击右上角菜单 → 选择 <strong>「安装应用」</strong> 或{' '}
            <strong>「添加到主屏幕」</strong>。
          </p>
        </div>
      ) : null}
    </section>
  );
}

export function Lobby({
  store,
  mode,
  onModeChange,
  serverUrl = '',
  onServerUrlChange,
  pwaStatus,
  onlineConfigured = true,
  effectiveServerUrl,
  initialJoinCode,
  healthUrl,
}: LobbyProps): ReactElement {
  const s = useGameStore(store);
  const connected = s.connection === 'connected';
  const isOffline = mode === 'offline';
  const onlineUnconfigured = !isOffline && onlineConfigured === false;

  const [createNick, setCreateNick] = useState(() =>
    isOffline ? (safeStorage()?.getItem(OFFLINE_NICK_KEY) ?? '我') : '',
  );
  const [playerCount, setPlayerCount] = useState('4');
  const [seedCode, setSeedCode] = useState<{ code: string; seed: number }>(randomSeedCode);
  const [aiCount, setAiCount] = useState(() => (isOffline ? '3' : '0'));
  const [aiDifficulty, setAiDifficulty] = useState<AIDifficulty>(() => (isOffline ? 'hard' : 'normal'));
  const [aiSpecs, setAiSpecs] = useState<string[]>([]);
  const [useCustomSpecs, setUseCustomSpecs] = useState(false);
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [aiPaceMs, setAiPaceMs] = useState<number>(() => readOfflineAIPace(safeStorage()));

  const normalizedInviteCode = (initialJoinCode ?? '')
    .toUpperCase()
    .replace(/\s/g, '')
    .replace(/[^A-Z0-9]/g, '')
    .slice(0, 6);
  const [joinNick, setJoinNick] = useState('');
  const [joinCode, setJoinCode] = useState(normalizedInviteCode);
  const [serverDraft, setServerDraft] = useState(serverUrl);
  // 无云端端点时默认展开，直接给出可操作的地址输入框（静态展示、无闪烁）。
  const [showServerConfig, setShowServerConfig] = useState(
    onlineConfigured === false || serverUrl !== '',
  );
  const [wakeHint, setWakeHint] = useState(false);
  const wakeFetchRef = useRef<string | null>(null);
  const onlineRetrying =
    !isOffline && onlineConfigured && !connected && !s.reconnectExhausted && s.reconnectAttempt > 0;
  const importFileRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (onlineUnconfigured) setShowServerConfig(true);
  }, [onlineUnconfigured]);

  // 模式切换时同步离线默认项（离线模式默认昵称"我"且满配 AI）
  useEffect(() => {
    if (isOffline) {
      setCreateNick((prev) => (prev.trim() === '' ? (safeStorage()?.getItem(OFFLINE_NICK_KEY) ?? '我') : prev));
      setAiCount(String(Math.max(1, Number(playerCount) - 1)));
    }
  }, [isOffline, playerCount]);

  useEffect(() => {
    setServerDraft(serverUrl);
  }, [serverUrl]);

  // 打开 AI 选项（或离线模式展开高级设置）后拉取插件清单
  useEffect(() => {
    if (connected && (aiCount !== '0' || (isOffline && showAdvanced))) {
      store.listAgentPlugins();
    }
  }, [connected, aiCount, isOffline, showAdvanced, store]);

  // AI 席位数/插件清单变化：按席位补齐 spec 数组
  useEffect(() => {
    const n = isOffline ? Math.max(1, Number(playerCount) - 1) : Number(aiCount);
    setAiSpecs((prev) => {
      const fallback = s.defaultAISpec ?? (s.agentPlugins[0] ? `builtin:${s.agentPlugins[0].name}` : '');
      const next = prev.slice(0, n).map((v) => (v === '' ? fallback : v));
      while (next.length < n) next.push(fallback);
      return next;
    });
  }, [aiCount, isOffline, playerCount, s.agentPlugins, s.defaultAISpec]);

  // Render 免费层冷启动唤醒：connecting 超过 2.5s 或处于退避重连等待时显示静止温和提示；
  // 同时每个 healthUrl 只发一次后台 /health fetch 辅助唤醒。连上/切离线/停机即清提示，不做闪烁动画。
  useEffect(() => {
    if (isOffline || !onlineConfigured || connected || s.reconnectExhausted) {
      setWakeHint(false);
      if (connected) wakeFetchRef.current = null;
      return;
    }
    if (
      healthUrl != null &&
      healthUrl !== '' &&
      wakeFetchRef.current !== healthUrl &&
      typeof fetch === 'function'
    ) {
      wakeFetchRef.current = healthUrl;
      void fetch(healthUrl, { cache: 'no-store' }).catch(() => undefined);
    }
    if (s.reconnectAttempt > 0) {
      setWakeHint(true);
      return;
    }
    if (s.connection !== 'connecting') {
      setWakeHint(false);
      return;
    }
    const timer = setTimeout(() => setWakeHint(true), 2500);
    return () => clearTimeout(timer);
  }, [isOffline, onlineConfigured, connected, s.reconnectExhausted, s.reconnectAttempt, s.connection, healthUrl]);

  const onCreateOffline = (e: FormEvent): void => {
    e.preventDefault();
    const nickname = createNick.trim() || '我';
    if (!connected) return;
    safeStorage()?.setItem(OFFLINE_NICK_KEY, nickname);
    const count = Number(playerCount);
    const pc: 2 | 3 | 4 = count === 2 || count === 3 ? count : 4;
    const ai = pc - 1;
    const config: RoomConfig = {
      playerCount: pc,
      seed: seedCode.seed,
      aiSeats: {
        count: ai,
        difficulty: aiDifficulty,
        ...(useCustomSpecs && aiSpecs.length === ai && aiSpecs.every((v) => v !== '')
          ? { specs: aiSpecs }
          : {}),
      },
    };
    store.createRoom(nickname, config, { autoStart: true });
  };

  const onCreateOnline = (e: FormEvent): void => {
    e.preventDefault();
    const nickname = createNick.trim();
    if (!connected || nickname === '') return;
    const count = Number(playerCount);
    const config: RoomConfig = { playerCount: count === 2 || count === 3 ? count : 4 };
    config.seed = seedCode.seed;
    const ai = Number(aiCount);
    // 合法域 0..playerCount-1（选项已 clamp，这里再守一道）
    if (Number.isInteger(ai) && ai >= 1 && ai <= config.playerCount - 1) {
      config.aiSeats = {
        count: ai,
        difficulty: aiDifficulty,
        // 插件清单未加载完成时不下发 specs（回退服务器默认插件）；
        // 空 spec 会被服务端校验拒绝（resolveAgentPlugin 抛错 → invalid-config）。
        ...(aiSpecs.length === ai && aiSpecs.every((v) => v !== '') ? { specs: aiSpecs } : {}),
      };
    }
    store.createRoom(nickname, config);
  };

  /** 人数变化：AI 数选项上界随之收紧，已选值 clamp 到 playerCount-1。 */
  const onPlayerCountChange = (value: string): void => {
    setPlayerCount(value);
    const maxAI = Number(value) - 1;
    if (isOffline) {
      setAiCount(String(maxAI));
    } else if (Number(aiCount) > maxAI) {
      setAiCount(String(maxAI));
    }
  };

  const onPaceChange = (ms: number): void => {
    setAiPaceMs(ms);
    safeStorage()?.setItem(OFFLINE_AI_PACE_KEY, String(ms));
  };

  const onJoin = (e: FormEvent): void => {
    e.preventDefault();
    const nickname = joinNick.trim();
    const code = joinCode.trim();
    if (!connected || nickname === '' || code === '') return;
    store.joinRoom(code, nickname);
  };

  const onApplyServerUrl = (e: FormEvent): void => {
    e.preventDefault();
    onServerUrlChange?.(serverDraft);
  };

  return (
    <main className="app lobby">
      <header className="lobby-hero">
        <p className="eyebrow">工业革命 · 运河与铁路</p>
        <h1>Brass: Birmingham</h1>
        <p className="subtitle">{isOffline ? '离线单人 · 内置 AI 对战' : '在线对局大厅'}</p>

        {mode !== undefined && onModeChange !== undefined ? (
          <div className="mode-switch" role="tablist" aria-label="对局模式" data-testid="mode-switch">
            <button
              type="button"
              role="tab"
              aria-selected={isOffline}
              className={`mode-tab${isOffline ? ' active' : ''}`}
              data-testid="mode-offline"
              onClick={() => onModeChange('offline')}
            >
              离线 vs AI
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={!isOffline}
              className={`mode-tab${!isOffline ? ' active' : ''}`}
              data-testid="mode-online"
              onClick={() => onModeChange('online')}
            >
              在线联机
            </button>
          </div>
        ) : null}

        <p
          className={`connection-pill ${isOffline ? 'ok' : onlineUnconfigured ? 'neutral' : onlineRetrying ? 'pending' : (CONNECTION_TONE[s.connection] ?? 'bad')}`}
          data-testid="connection-status"
        >
          <span className="connection-dot" aria-hidden="true" />
          {isOffline
            ? '离线引擎就绪 · 内置 AI 零网络'
            : onlineUnconfigured
              ? '未配置云端联机服务器'
              : onlineRetrying
                ? '连接中…'
                : (CONNECTION_LABEL[s.connection] ?? s.connection)}
        </p>
      </header>

      {isOffline && pwaStatus !== undefined ? <OfflinePwaCard pwa={pwaStatus} /> : null}

      {s.lastError !== null ? (
        <p className="error-banner" data-testid="last-error" role="alert">
          {s.lastError.code}: {s.lastError.message}
        </p>
      ) : null}

      {isOffline ? (
        <div className="lobby-panels lobby-panels-offline">
          <form className="panel panel-offline-main" data-testid="offline-create-form" onSubmit={onCreateOffline}>
            <h2 className="panel-title">离线人机对战</h2>
            <p className="panel-desc">规则引擎与内置 AI 全部在设备本地运行，不耗流量、无需电脑开机、刷新自动续玩</p>

            <div className="field-row">
              <Field label="你的昵称">
                <input
                  data-testid="offline-nickname"
                  value={createNick}
                  placeholder="我"
                  onChange={(e) => setCreateNick(e.target.value)}
                />
              </Field>
              <Field label="对局人数">
                <select
                  data-testid="offline-player-count"
                  value={playerCount}
                  onChange={(e) => onPlayerCountChange(e.target.value)}
                >
                  <option value="2">2 人（你 + 1 AI）</option>
                  <option value="3">3 人（你 + 2 AI）</option>
                  <option value="4">4 人（你 + 3 AI）</option>
                </select>
              </Field>
            </div>

            <Field label="AI 强度">
              <select
                data-testid="offline-ai-difficulty"
                value={aiDifficulty}
                onChange={(e) => {
                  setAiDifficulty(e.target.value as AIDifficulty);
                  setUseCustomSpecs(false);
                }}
              >
                {AI_DIFFICULTIES.map((d) => (
                  <option key={d} value={d}>
                    {OFFLINE_DIFFICULTY_DESC[d]}
                  </option>
                ))}
              </select>
            </Field>

            <Field label="AI 出牌速度">
              <div className="pace-group" role="radiogroup" aria-label="AI 出牌速度">
                {[
                  { label: '极速 (0s)', ms: 0 },
                  { label: '流畅 (1.2s)', ms: 1200 },
                  { label: '从容 (2.5s)', ms: 2500 },
                ].map((opt) => (
                  <button
                    key={opt.ms}
                    type="button"
                    className={`pace-chip${aiPaceMs === opt.ms ? ' active' : ''}`}
                    onClick={() => onPaceChange(opt.ms)}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            </Field>

            <button
              type="button"
              className="btn-ghost advanced-toggle"
              data-testid="offline-advanced-toggle"
              onClick={() => setShowAdvanced((v) => !v)}
            >
              {showAdvanced ? '收起高级设置 ▴' : '高级设置（自定义 AI 版本 / 种子）▾'}
            </button>

            {showAdvanced ? (
              <div className="advanced-box">
                <label className="checkbox-row">
                  <input
                    type="checkbox"
                    checked={useCustomSpecs}
                    onChange={(e) => setUseCustomSpecs(e.target.checked)}
                  />
                  <span>按席位单独指定内置 AI 版本</span>
                </label>
                {useCustomSpecs ? (
                  <div className="ai-spec-list">
                    {Array.from({ length: Math.max(1, Number(playerCount) - 1) }, (_, i) => (
                      <select
                        key={i}
                        data-testid={`offline-ai-spec-${i}`}
                        value={aiSpecs[i] ?? ''}
                        onChange={(e) =>
                          setAiSpecs((prev) => prev.map((v, j) => (j === i ? e.target.value : v)))
                        }
                      >
                        {s.agentPlugins.map((p) => (
                          <option key={p.name} value={`builtin:${p.name}`}>
                            AI-{i + 1}：{p.name}
                          </option>
                        ))}
                      </select>
                    ))}
                  </div>
                ) : null}
                <Field label="对局种子">
                  <div className="seed-reroll">
                    <code className="seed-code" data-testid="seed-code">
                      {seedCode.code}
                    </code>
                    <button
                      type="button"
                      className="btn-ghost seed-reroll-btn"
                      data-testid="seed-reroll"
                      title="重新随机一个种子"
                      onClick={() => setSeedCode(randomSeedCode())}
                    >
                      🎲 重随
                    </button>
                  </div>
                </Field>
              </div>
            ) : null}

            <button
              type="submit"
              className="btn-primary btn-start-offline"
              data-testid="offline-start-submit"
              disabled={!connected}
            >
              立即开始离线对局
            </button>
          </form>

          <form className="panel" data-testid="import-form" onSubmit={(e) => e.preventDefault()}>
            <h2 className="panel-title">导入对局记录</h2>
            <p className="panel-desc">离线回看导出的 JSON 棋谱，也可从任意残局接手与内置 AI 实战</p>
            <input
              ref={importFileRef}
              type="file"
              accept="application/json,.json"
              style={{ display: 'none' }}
              data-testid="import-file-input"
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (file !== undefined) {
                  void readRecordFile(file)
                    .then((rec) => store.enterReview(rec))
                    .catch((err: unknown) =>
                      window.alert(`导入失败：${err instanceof Error ? err.message : String(err)}`),
                    );
                }
                e.target.value = '';
              }}
            />
            <button
              type="button"
              className="btn-primary"
              data-testid="import-submit"
              onClick={() => importFileRef.current?.click()}
            >
              选择记录文件…
            </button>
          </form>
        </div>
      ) : (
        <>
          {onServerUrlChange !== undefined ? (
            <section className="server-config-bar">
              <button
                type="button"
                className="btn-ghost server-config-toggle"
                onClick={() => setShowServerConfig((v) => !v)}
              >
                {showServerConfig ? '收起云端服务器设置 ▴' : '云端服务器地址（跨网联机）▾'}
              </button>
              {showServerConfig ? (
                <form className="server-config-form" onSubmit={onApplyServerUrl}>
                  <input
                    data-testid="server-url-input"
                    value={serverDraft}
                    placeholder="留空用当前域名，或填 https://你的云端服务器地址"
                    onChange={(e) => setServerDraft(e.target.value)}
                  />
                  <button type="submit" className="btn-primary server-config-save">
                    连接
                  </button>
                </form>
              ) : null}
              {onlineUnconfigured ? (
                <p className="server-config-hint" data-testid="server-config-hint">
                  当前页面托管在纯静态站点，需先填入云端服务器地址（例如 Cloudflare Workers 免费服务 https://xxx.workers.dev）才可跨网联机；单人打 AI 可随时切回「离线 vs AI」零网络畅玩。
                </p>
              ) : null}
            </section>
          ) : null}

          {!isOffline && wakeHint && !onlineUnconfigured ? (
            <p className="online-wake-hint" data-testid="online-wake-hint" role="status">
              正在唤醒云端服务器（如服务器刚休眠唤醒约需数秒，请稍候）…
            </p>
          ) : null}

          {!isOffline && s.reconnectExhausted ? (
            <div className="online-retry-bar" data-testid="online-retry-bar" role="status">
              <span>暂时无法连上联机服务器，请检查地址或稍后重试</span>
              <button
                type="button"
                className="btn-ghost"
                data-testid="online-retry-connect"
                onClick={() => store.connect()}
              >
                重新连接
              </button>
            </div>
          ) : null}

          <div className="lobby-panels">
            <form className="panel" data-testid="create-form" onSubmit={onCreateOnline}>
              <h2 className="panel-title">创建房间</h2>
              <p className="panel-desc">开一局新对局，把房间号分享给朋友</p>
              <Field label="昵称">
                <input
                  data-testid="create-nickname"
                  value={createNick}
                  placeholder="你的名字"
                  onChange={(e) => setCreateNick(e.target.value)}
                />
              </Field>
              <div className="field-row">
                <Field label="人数">
                  <select
                    data-testid="create-player-count"
                    value={playerCount}
                    onChange={(e) => onPlayerCountChange(e.target.value)}
                  >
                    <option value="2">2 人</option>
                    <option value="3">3 人</option>
                    <option value="4">4 人</option>
                  </select>
                </Field>
                <Field label="AI 座位">
                  <select
                    data-testid="create-ai-count"
                    value={aiCount}
                    onChange={(e) => setAiCount(e.target.value)}
                  >
                    {Array.from({ length: Number(playerCount) }, (_, i) => (
                      <option key={i} value={String(i)}>
                        {i === 0 ? '无' : `${i} 个`}
                      </option>
                    ))}
                  </select>
                </Field>
                {aiCount !== '0' ? (
                  <Field label="AI 难度">
                    <select
                      data-testid="create-ai-difficulty"
                      value={aiDifficulty}
                      onChange={(e) => setAiDifficulty(e.target.value as AIDifficulty)}
                    >
                      {AI_DIFFICULTIES.map((d) => (
                        <option key={d} value={d}>
                          {AI_DIFFICULTY_LABEL[d]}
                        </option>
                      ))}
                    </select>
                  </Field>
                ) : null}
              </div>
              {aiCount !== '0' ? (
                <Field label="AI 版本">
                  <div className="ai-spec-list">
                    {Array.from({ length: Number(aiCount) }, (_, i) => (
                      <select
                        key={i}
                        data-testid={`create-ai-spec-${i}`}
                        value={aiSpecs[i] ?? ''}
                        onChange={(e) =>
                          setAiSpecs((prev) => prev.map((v, j) => (j === i ? e.target.value : v)))
                        }
                      >
                        {s.agentPlugins.map((p) => (
                          <option key={p.name} value={`builtin:${p.name}`}>
                            AI-{i + 1}：{p.name}
                          </option>
                        ))}
                      </select>
                    ))}
                  </div>
                </Field>
              ) : null}
              <Field label="种子">
                <div className="seed-reroll">
                  <code className="seed-code" data-testid="seed-code">
                    {seedCode.code}
                  </code>
                  <button
                    type="button"
                    className="btn-ghost seed-reroll-btn"
                    data-testid="seed-reroll"
                    title="重新随机一个种子"
                    onClick={() => setSeedCode(randomSeedCode())}
                  >
                    🎲 重随
                  </button>
                </div>
              </Field>
              <button
                type="submit"
                className="btn-primary"
                data-testid="create-submit"
                disabled={!connected || createNick.trim() === ''}
              >
                创建房间
              </button>
            </form>

            <form className="panel" data-testid="join-form" onSubmit={onJoin}>
              <h2 className="panel-title">加入房间</h2>
              <p className="panel-desc">输入朋友分享的 6 位房间号</p>
              {normalizedInviteCode !== '' && joinCode === normalizedInviteCode ? (
                <p className="invite-prefill-hint" data-testid="invite-prefill-hint">
                  已从邀请链接填入房间号 {normalizedInviteCode}，输入昵称即可加入
                </p>
              ) : null}
              <Field label="昵称">
                <input
                  data-testid="join-nickname"
                  value={joinNick}
                  placeholder="你的名字"
                  onChange={(e) => setJoinNick(e.target.value)}
                />
              </Field>
              <Field label="房间号">
                <input
                  data-testid="join-code"
                  value={joinCode}
                  placeholder="例如 AB23CD"
                  // 先清空格再截断：maxLength 截断先于变换执行会静默丢字符（粘贴 "AB2 3CD" → "AB23C"）
                  onChange={(e) => setJoinCode(e.target.value.toUpperCase().replace(/\s/g, '').slice(0, 6))}
                />
              </Field>
              <button
                type="submit"
                className="btn-primary"
                data-testid="join-submit"
                disabled={!connected || joinNick.trim() === '' || joinCode.trim() === ''}
              >
                加入房间
              </button>
            </form>

            <form className="panel" data-testid="import-form" onSubmit={(e) => e.preventDefault()}>
              <h2 className="panel-title">导入对局记录</h2>
              <p className="panel-desc">选择导出的 JSON 文件,进入回看模式(可逐步回放、从残局实战)</p>
              <input
                ref={importFileRef}
                type="file"
                accept="application/json,.json"
                style={{ display: 'none' }}
                data-testid="import-file-input"
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  if (file !== undefined) {
                    void readRecordFile(file)
                      .then((rec) => store.enterReview(rec))
                      .catch((err: unknown) =>
                        window.alert(`导入失败：${err instanceof Error ? err.message : String(err)}`),
                      );
                  }
                  e.target.value = '';
                }}
              />
              <button
                type="button"
                className="btn-primary"
                data-testid="import-submit"
                onClick={() => importFileRef.current?.click()}
              >
                选择记录文件…
              </button>
            </form>
          </div>
        </>
      )}
    </main>
  );
}

export function RoomView({ store, shareServerUrl }: RoomViewProps): ReactElement {
  const s = useGameStore(store);
  const room = s.room;
  // 房间创建后自动复制房间号（clipboard 可用时写入剪贴板，不可用/被拒时静默降级为手动复制）。
  const [autoCopied, setAutoCopied] = useState<'idle' | 'copied' | 'manual'>('idle');
  const [inviteState, setInviteState] = useState<'idle' | 'copied' | 'manual'>('idle');
  const inviteUrl = buildInviteUrl(
    typeof window === 'undefined' ? '' : window.location.href,
    room?.code ?? '',
    shareServerUrl,
  );
  useEffect(() => {
    setInviteState('idle');
  }, [room?.code]);
  useEffect(() => {
    if (room === null || autoCopied !== 'idle') return;
    const write = navigator.clipboard?.writeText;
    if (typeof write === 'function') {
      write(room.code)
        .then(() => setAutoCopied('copied'))
        .catch(() => setAutoCopied('manual'));
    } else {
      setAutoCopied('manual');
    }
  }, [room, autoCopied]);
  if (room === null) {
    return (
      <p className="status" data-testid="no-room">
        等待房间信息…
      </p>
    );
  }
  const seated = room.seats.filter((info) => info !== null).length;
  const aiCount = room.config.aiSeats?.count ?? 0;
  const seatedAI = room.seats.filter((info) => info?.isAI === true).length;
  // M3：真人 >= 1 且 真人 + AI 席位 >= 总人数 即可开始（server 同源裁决，见 rooms.ts startGame）。
  const canStart = seated >= 1 && seated + aiCount >= room.seats.length;
  // 空位中开局时会被 AI 占据的席位（扣除已入座 AI，从末尾数）
  const remainingAi = Math.max(0, aiCount - seatedAI);
  const emptySeatIdxs = room.seats.flatMap((info, i) => (info === null ? [i] : []));
  const aiPlaceholderSeats = new Set(
    // 注意：slice(-0) === slice(0) 会返回全数组，必须为 0 特判
    remainingAi === 0 ? [] : emptySeatIdxs.slice(-Math.min(remainingAi, emptySeatIdxs.length)),
  );
  const pct = Math.round(((seated + aiPlaceholderSeats.size) / room.seats.length) * 100);

  return (
    <main className="app room-view">
      <header className="room-hero">
        <p className="eyebrow">集结 · 整装待发</p>
        <h1>等待大厅</h1>
      </header>

      <section className="code-ticket">
        <p className="code-label">房间号</p>
        <p className="room-code" data-testid="room-code">
          {room.code}
        </p>
        {autoCopied === 'copied' ? (
          <p className="auto-copy-badge" data-testid="auto-copy-badge">已自动复制</p>
        ) : autoCopied === 'manual' ? (
          <p className="auto-copy-badge manual" data-testid="auto-copy-badge">自动复制失败·请手动复制</p>
        ) : null}
        <CopyCodeButton code={room.code} />
        {room.customSeed ? (
          <p className="seed-badge" data-testid="custom-seed-badge">
            房主指定了种子
          </p>
        ) : null}
        <div className="invite-link-row" data-testid="invite-link-row">
          <button
            type="button"
            className="btn-ghost"
            data-testid="copy-invite-link"
            onClick={() => {
              const write = navigator.clipboard?.writeText;
              if (typeof write === 'function') {
                void write(inviteUrl)
                  .then(() => setInviteState('copied'))
                  .catch(() => setInviteState('manual'));
              } else {
                setInviteState('manual');
              }
            }}
          >
            复制邀请链接
          </button>
          {typeof navigator !== 'undefined' && typeof navigator.share === 'function' ? (
            <button
              type="button"
              className="btn-ghost"
              data-testid="share-invite"
              onClick={() => {
                void navigator
                  .share({ title: 'Brass: Birmingham', text: '加入我的联机对局', url: inviteUrl })
                  .then(() => setInviteState('copied'))
                  .catch(() => undefined);
              }}
            >
              分享给朋友
            </button>
          ) : null}
          {inviteState === 'copied' ? (
            <span className="invite-copied-badge" data-testid="invite-copied-badge">
              已复制邀请链接
            </span>
          ) : inviteState === 'manual' ? (
            <span className="invite-copied-badge manual" data-testid="invite-copied-badge">
              请手动复制：{inviteUrl}
            </span>
          ) : null}
        </div>
      </section>

      <section className="seat-panel">
        <header className="seat-panel-head">
          <h2>玩家席位</h2>
          <p className="seat-count" data-testid="seat-count">
            已就位 {seated}/{room.config.playerCount}
            {aiPlaceholderSeats.size > 0 ? `（+${aiPlaceholderSeats.size} AI）` : ''}
          </p>
        </header>
        {room.config.aiSeats !== undefined ? (
          <p className="ai-note" data-testid="ai-note">
            AI 席位：{room.config.aiSeats.count} 个 · {AI_DIFFICULTY_LABEL[room.config.aiSeats.difficulty]}
          </p>
        ) : null}
        <div className="progress-track" aria-hidden="true">
          <div className="progress-fill" style={{ width: `${pct}%` }} />
        </div>
        <ul className="seat-list">
          {room.seats.map((info, i) => (
            <li
              key={i}
              data-testid={`seat-${i}`}
              className={`seat-card hue-${i % 4}${info === null ? ' empty' : ''}`}
            >
              <span className="seat-avatar" aria-hidden="true">
                {info === null ? '·' : info.nickname.slice(0, 1)}
              </span>
              <span className="seat-body">
                {info === null ? (
                  aiPlaceholderSeats.has(i) && room.config.aiSeats !== undefined ? (
                    <>
                      <span className="seat-name">AI 席位</span>
                      <span className="ai-badge" data-testid={`seat-${i}-ai-badge`}>
                        {AI_DIFFICULTY_LABEL[room.config.aiSeats.difficulty]} · 开局加入
                      </span>
                    </>
                  ) : (
                    <span className="seat-empty">空位</span>
                  )
                ) : info.isAI ? (
                  <>
                    <span className="seat-name">{info.nickname}</span>
                    <span className="ai-badge" data-testid={`seat-${i}-ai-badge`}>
                      AI
                      {room.config.aiSeats !== undefined
                        ? `·${AI_DIFFICULTY_LABEL[room.config.aiSeats.difficulty]}`
                        : ''}
                    </span>
                  </>
                ) : (
                  <>
                    <span className="seat-name">
                      {info.nickname}
                      {info.seat === s.seat ? <span className="me-chip">（我）</span> : null}
                    </span>
                    <span className={`status-chip ${info.connected ? 'online' : 'offline'}`}>
                      <span className="status-dot" aria-hidden="true" />
                      {info.connected ? '在线' : '离线'}
                    </span>
                  </>
                )}
              </span>
            </li>
          ))}
        </ul>
      </section>

      <section className="room-actions">
        <button
          className="btn-primary btn-start"
          data-testid="start-game"
          disabled={!canStart || s.connection !== 'connected'}
          onClick={() => store.startGame()}
        >
          {canStart ? '开始对局' : '等待更多玩家…'}
        </button>
        {canStart ? null : <p className="hint">满员后才能开始（或补 AI 席位）</p>}
        <button className="btn-ghost" data-testid="leave-room" onClick={() => store.leaveRoom()}>
          离开房间
        </button>
      </section>
    </main>
  );
}
