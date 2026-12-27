import React, { useRef, useState } from 'react';
import { Send, Square, Layers, Sparkles, GitCompare, Code2, SearchCheck } from 'lucide-react';
import type { AgentId, CollabMode } from '../types';

export type ComposerMode = AgentId | 'collab';

interface ComposerProps {
  mode: ComposerMode;
  collabPreset: CollabMode;
  isRunning: boolean;
  disabled: boolean;
  onModeChange: (mode: ComposerMode) => void;
  onCollabPresetChange: (preset: CollabMode) => void;
  onSend: (text: string) => void;
  onStop: () => void;
}

const COLLAB_PRESETS: Array<{ id: CollabMode; label: string; desc: string; icon: React.ReactNode }> = [
  { id: 'plan_build', label: '规划 → 实现', desc: 'Antigravity 写方案，Codex 自动实施', icon: <Code2 size={14} /> },
  { id: 'build_review', label: '实现 → 审查', desc: 'Codex 改代码，Antigravity 自动 Review', icon: <SearchCheck size={14} /> },
  { id: 'compare', label: '双模对比', desc: '两者只读并行分析，同时看答案', icon: <GitCompare size={14} /> }
];

export const Composer: React.FC<ComposerProps> = ({
  mode,
  collabPreset,
  isRunning,
  disabled,
  onModeChange,
  onCollabPresetChange,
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
