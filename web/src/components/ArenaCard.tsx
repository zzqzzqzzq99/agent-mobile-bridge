import React, { useState } from 'react';
import { GitMerge, Trash2, Swords, Loader2, ChevronDown, ChevronRight, CheckCircle2 } from 'lucide-react';
import type { AgentId, ArenaRun } from '../types';

interface ArenaCardProps {
  arena: ArenaRun;
  onApply: (arenaId: string, winner: AgentId) => Promise<void>;
  onDiscard: (arenaId: string) => Promise<void>;
}

const STATUS_LABEL: Record<ArenaRun['status'], string> = {
  running: '双赛道并行实现中…',
  ready: '待选择胜者合入',
  merged: '已合并到主分支',
  discarded: '已丢弃清理',
  error: '执行出错'
};

export const ArenaCard: React.FC<ArenaCardProps> = ({ arena, onApply, onDiscard }) => {
  const [activeDiff, setActiveDiff] = useState<AgentId>('codex');
  const [diffOpen, setDiffOpen] = useState(arena.status === 'ready');
  const [busy, setBusy] = useState(false);

  const selected = activeDiff === 'codex' ? arena.codex : arena.antigravity;

  const act = async (fn: () => Promise<void>) => {
    setBusy(true);
    try {
      await fn();
    } finally {
      setBusy(false);
    }
  };

  const renderDiffLines = (diff: string) =>
    diff.split('\n').map((line, i) => {
      let cls = 'diff-ctx';
      if (line.startsWith('+') && !line.startsWith('+++')) cls = 'diff-add';
      else if (line.startsWith('-') && !line.startsWith('---')) cls = 'diff-del';
      else if (line.startsWith('@@') || line.startsWith('diff --git')) cls = 'diff-hunk';
      return (
        <div key={i} className={cls}>
          {line || ' '}
        </div>
      );
    });

  return (
    <div className={`arena-card status-${arena.status}`}>
      <div className="arena-head">
        <span className="arena-title">
          <Swords size={15} />
          Git Worktree 并行竞技场
        </span>
        <span className={`arena-status-pill ${arena.status}`}>
          {arena.status === 'running' && <Loader2 size={11} className="spin" />}
          {arena.status === 'merged' && <CheckCircle2 size={11} />}
          {arena.status === 'merged' && arena.winner
            ? `已合入 ${arena.winner === 'codex' ? 'Codex' : 'Antigravity'}`
            : STATUS_LABEL[arena.status]}
        </span>
      </div>

      <div className="arena-prompt">{arena.prompt}</div>

      <div className="arena-grid">
        {([arena.codex, arena.antigravity] as const).map((branch) => {
          const isWinner = arena.winner === branch.agent;
          return (
            <div
              key={branch.agent}
              className={`arena-col ${branch.agent} ${isWinner ? 'winner' : ''}`}
              onClick={() => {
                setActiveDiff(branch.agent);
                setDiffOpen(true);
              }}
            >
              <div className="arena-col-head">
                <strong>{branch.agent === 'codex' ? 'Codex' : 'Antigravity'}</strong>
                {branch.status === 'running' ? (
                  <Loader2 size={12} className="spin" />
                ) : (
                  <span className="arena-dur">
                    {branch.durationMs ? `${(branch.durationMs / 1000).toFixed(1)}s` : branch.status}
                  </span>
                )}
              </div>
              {branch.model && <div className="arena-model">{branch.model}</div>}
              <div className="arena-metrics">
                <span>{branch.filesChanged} 文件</span>
                <span className="m-add">+{branch.insertions}</span>
                <span className="m-del">-{branch.deletions}</span>
              </div>
              {branch.error && <div className="arena-err">{branch.error}</div>}
              {!branch.error && branch.summary && (
                <div className="arena-summary">{branch.summary}</div>
              )}
            </div>
          );
        })}
      </div>

      {(arena.codex.diff || arena.antigravity.diff) && (
        <div className="arena-diff-wrap">
          <button className="arena-diff-toggle" onClick={() => setDiffOpen((v) => !v)}>
            {diffOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
            <span>查看分支 Diff 对比</span>
          </button>
          {diffOpen && (
            <>
              <div className="arena-tabs">
                <button
                  className={activeDiff === 'codex' ? 'active codex' : ''}
                  onClick={() => setActiveDiff('codex')}
                >
                  Codex ({arena.codex.filesChanged})
                </button>
                <button
                  className={activeDiff === 'antigravity' ? 'active antigravity' : ''}
                  onClick={() => setActiveDiff('antigravity')}
                >
                  Antigravity ({arena.antigravity.filesChanged})
                </button>
              </div>
              <div className="diff-view arena-diff-box">
                {selected.diff ? renderDiffLines(selected.diff) : <div className="diff-ctx">该分支无文件改动</div>}
              </div>
            </>
          )}
        </div>
      )}

      {arena.mergeMessage && <div className="arena-note">{arena.mergeMessage}</div>}

      {arena.status === 'ready' && (
        <div className="arena-actions">
          <button
            className="arena-btn codex"
            disabled={busy}
            onClick={() => void act(() => onApply(arena.id, 'codex'))}
          >
            <GitMerge size={14} /> 采纳 Codex 合并
          </button>
          <button
            className="arena-btn antigravity"
            disabled={busy}
            onClick={() => void act(() => onApply(arena.id, 'antigravity'))}
          >
            <GitMerge size={14} /> 采纳 Antigravity 合并
          </button>
          <button
            className="arena-btn discard"
            disabled={busy}
            onClick={() => void act(() => onDiscard(arena.id))}
          >
            <Trash2 size={14} /> 丢弃
          </button>
        </div>
      )}
    </div>
  );
};
