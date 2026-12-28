import React, { useRef, useState } from 'react';
import { Send, Square, Layers, Sparkles, GitCompare, Code2, SearchCheck, Gauge, Swords, Repeat2 } from 'lucide-react';
import type { AgentId, CollabMode, ReasoningEffortLevel } from '../types';

export type ComposerMode = AgentId | 'collab';

interface ComposerProps {
  mode: ComposerMode;
  collabPreset: CollabMode;
  effort: ReasoningEffortLevel;
  isRunning: boolean;
  disabled: boolean;
  onModeChange: (mode: ComposerMode) => void;
  onCollabPresetChange: (preset: CollabMode) => void;
  onEffortChange: (effort: ReasoningEffortLevel) => void;
  onSend: (text: string) => void;
  onStop: () => void;
}

const EFFORT_CYCLE: Array<{ id: ReasoningEffortLevel; label: string }> = [
  { id: 'default', label: '默认' },
  { id: 'low', label: '快' },
  { id: 'medium', label: '中' },
  { id: 'high', label: '深' },
  { id: 'xhigh', label: '极深' }
];

const COLLAB_PRESETS: Array<{ id: CollabMode; label: string; desc: string; icon: React.ReactNode }> = [
  { id: 'worktree_arena', label: '沙箱竞技场', desc: '独立 Git Worktree 并行实现，对比 Diff 一键合入', icon: <Swords size={14} /> },
  { id: 'auto_review_loop', label: '自动互审闭环', desc: 'Codex 实现 ↔ Antigravity 审查（最多 2 轮自动修复）', icon: <Repeat2 size={14} /> },
  { id: 'plan_build', label: '规划 → 实现', desc: 'Antigravity 写方案，Codex 自动实施', icon: <Code2 size={14} /> },
  { id: 'build_review', label: '实现 → 审查', desc: 'Codex 改代码，Antigravity 自动 Review', icon: <SearchCheck size={14} /> },
  { id: 'compare', label: '双模对比', desc: '两者只读并行分析，同时看答案', icon: <GitCompare size={14} /> }
];

export const Composer: React.FC<ComposerProps> = ({
  mode,
  collabPreset,
  effort,
  isRunning,
  disabled,
  onModeChange,
  onCollabPresetChange,
  onEffortChange,
  onSend,
  onStop
}) => {
  const [text, setText] = useState('');
  const [showCollabMenu, setShowCollabMenu] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  const handleInput = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
    setText(e.target.value);
    const el = e.target;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 140)}px`;
  };

  const submit = () => {
    const trimmed = text.trim();
    if (!trimmed || disabled) return;
    onSend(trimmed);
    setText('');
    if (textareaRef.current) {
      textareaRef.current.style.height = 'auto';
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      // Desktop convenience; on mobile touch keyboards enter usually inserts newline unless user hits Send
      if (window.innerWidth > 768) {
        e.preventDefault();
        submit();
      }
    }
  };

  const activePreset = COLLAB_PRESETS.find((p) => p.id === collabPreset)!;

  return (
    <div className="composer">
      {showCollabMenu && (
        <div className="collab-popover">
          {COLLAB_PRESETS.map((preset) => (
            <button
              key={preset.id}
              className={`collab-option ${collabPreset === preset.id ? 'active' : ''}`}
              onClick={() => {
                onCollabPresetChange(preset.id);
                onModeChange('collab');
                setShowCollabMenu(false);
              }}
            >
              <span className="collab-opt-icon">{preset.icon}</span>
              <span className="collab-opt-text">
                <strong>{preset.label}</strong>
                <small>{preset.desc}</small>
              </span>
            </button>
          ))}
        </div>
      )}

      <div className="mode-bar">
        <button
          className={`mode-pill codex ${mode === 'codex' ? 'active' : ''}`}
          onClick={() => {
            onModeChange('codex');
            setShowCollabMenu(false);
          }}
        >
          <Sparkles size={13} /> Codex
        </button>
        <button
          className={`mode-pill antigravity ${mode === 'antigravity' ? 'active' : ''}`}
          onClick={() => {
            onModeChange('antigravity');
            setShowCollabMenu(false);
          }}
        >
          <Sparkles size={13} /> Antigravity
        </button>
        <button
          className={`mode-pill collab ${mode === 'collab' ? 'active' : ''}`}
          onClick={() => {
            if (mode === 'collab') {
              setShowCollabMenu((v) => !v);
            } else {
              onModeChange('collab');
              setShowCollabMenu(true);
            }
          }}
        >
          <Layers size={13} /> {mode === 'collab' ? activePreset.label : '协作'}
        </button>
        {mode !== 'collab' && (
          <button
            className={`effort-chip ${effort !== 'default' ? 'custom' : ''}`}
            onClick={() => {
              const idx = EFFORT_CYCLE.findIndex((e) => e.id === effort);
              const next = EFFORT_CYCLE[(idx + 1) % EFFORT_CYCLE.length];
              onEffortChange(next.id);
            }}
            title="切换推理强度（默认沿用本机配置）"
          >
            <Gauge size={12} /> {EFFORT_CYCLE.find((e) => e.id === effort)?.label || '默认'}
          </button>
        )}
      </div>

      <div className="composer-row">
        <textarea
          ref={textareaRef}
          rows={1}
          disabled={disabled}
          value={text}
          onChange={handleInput}
          onKeyDown={handleKeyDown}
          placeholder={
            disabled
              ? '请先在左上角创建一个项目房间'
              : mode === 'collab'
                ? `输入需求（${activePreset.label}）...`
                : `发给 ${mode === 'codex' ? 'Codex' : 'Antigravity'}（也可 @codex / @agy）...`
          }
        />
        {isRunning ? (
          <button className="send-btn stop" onClick={onStop} aria-label="停止">
            <Square size={18} />
          </button>
        ) : (
          <button className="send-btn" disabled={disabled || !text.trim()} onClick={submit} aria-label="发送">
            <Send size={18} />
          </button>
        )}
      </div>
    </div>
  );
};
