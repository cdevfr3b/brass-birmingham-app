/**
 * 偏好设置弹窗(替代原"经典布局"按钮):三个滑动开关,标签分列左右——
 * - 视图切换:宽屏布局 ⇄ 经典布局;
 * - 卡牌悬浮效果:选中集体悬浮 ⇄ 选中单张悬浮;
 * - 个人版图风格:桌游风格 ⇄ 列表风格(原"版图/明细"切换,收口至此)。
 * 全部偏好持久化到 localStorage。
 */
import { useState } from 'react';
import type { ReactElement } from 'react';
import { OFFLINE_AI_PACE_KEY, readOfflineAIPace } from '../offline/localTransport';

export type HandRaiseMode = 'single' | 'all';
export type StackViewMode = 'mat' | 'list';
export type LogStyleMode = 'split' | 'grouped';

export interface Prefs {
  layoutWide: boolean;
  touchLayout?: boolean;
  handRaise: HandRaiseMode;
  stackView: StackViewMode;
  logStyle: LogStyleMode;
}

function SlideRow({
  desc,
  left,
  right,
  leftActive,
  onToggle,
  testid,
}: {
  /** 行首描述(总体风格/卡牌悬浮效果/个人版图风格/行动日志风格)。 */
  desc: string;
  left: string;
  right: string;
  leftActive: boolean;
  onToggle: () => void;
  testid: string;
}): ReactElement {
  return (
    <div className="pref-row" data-testid={testid}>
      <span className="pref-desc">{desc}</span>
      <span className={`pref-side${leftActive ? ' active' : ''}`}>{left}</span>
      <button
        type="button"
        className={`pref-slide${leftActive ? '' : ' right'}`}
        role="switch"
        aria-checked={!leftActive}
        onClick={onToggle}
      >
        <span className="pref-knob" />
      </button>
      <span className={`pref-side${leftActive ? '' : ' active'}`}>{right}</span>
    </div>
  );
}

export function PrefsModal({
  prefs,
  onChange,
  onClose,
}: {
  prefs: Prefs;
  onChange: (next: Prefs) => void;
  onClose: () => void;
}): ReactElement {
  const storage = typeof localStorage === 'undefined' ? null : localStorage;
  const [aiPaceMs, setAiPaceMs] = useState<number>(() => readOfflineAIPace(storage));
  const setPace = (ms: number): void => {
    setAiPaceMs(ms);
    storage?.setItem(OFFLINE_AI_PACE_KEY, String(ms));
  };
  return (
    <div className="modal-backdrop" data-testid="prefs-modal" onClick={onClose}>
      <section className="score-modal prefs-modal" onClick={(e) => e.stopPropagation()}>
        <header className="score-modal-head">
          <h3>偏好设置</h3>
          <button type="button" className="modal-close" data-testid="prefs-close" onClick={onClose}>
            ×
          </button>
        </header>
        <SlideRow
          testid="pref-layout"
          desc="桌面界面风格"
          left="宽屏布局"
          right="经典布局"
          leftActive={prefs.layoutWide}
          onToggle={() => onChange({ ...prefs, layoutWide: !prefs.layoutWide, touchLayout: false })}
        />
        {prefs.touchLayout !== undefined ? (
          <SlideRow
            testid="pref-touch-layout"
            desc="iPad / 手机居中地图"
            left="触控居中"
            right="传统布局"
            leftActive={prefs.touchLayout}
            onToggle={() => onChange({ ...prefs, touchLayout: !prefs.touchLayout })}
          />
        ) : null}
        <SlideRow
          testid="pref-hand-raise"
          desc="卡牌悬浮效果"
          left="选中集体悬浮"
          right="选中单张悬浮"
          leftActive={prefs.handRaise === 'all'}
          onToggle={() =>
            onChange({ ...prefs, handRaise: prefs.handRaise === 'all' ? 'single' : 'all' })
          }
        />
        <SlideRow
          testid="pref-stack-view"
          desc="个人版图风格"
          left="桌游风格"
          right="列表风格"
          leftActive={prefs.stackView === 'mat'}
          onToggle={() =>
            onChange({ ...prefs, stackView: prefs.stackView === 'mat' ? 'list' : 'mat' })
          }
        />
        <SlideRow
          testid="pref-log-style"
          desc="行动日志风格"
          left="上下分隔"
          right="回合分组"
          leftActive={prefs.logStyle === 'split'}
          onToggle={() =>
            onChange({ ...prefs, logStyle: prefs.logStyle === 'split' ? 'grouped' : 'split' })
          }
        />
        <div className="pref-row pref-pace-row" data-testid="pref-ai-pace">
          <span className="pref-desc">离线 AI 节奏</span>
          <div className="pace-group pace-group-compact">
            {[
              { label: '极速', ms: 0 },
              { label: '流畅', ms: 1200 },
              { label: '从容', ms: 2500 },
            ].map((opt) => (
              <button
                key={opt.ms}
                type="button"
                className={`pace-chip${aiPaceMs === opt.ms ? ' active' : ''}`}
                onClick={() => setPace(opt.ms)}
              >
                {opt.label}
              </button>
            ))}
          </div>
        </div>
      </section>
    </div>
  );
}
