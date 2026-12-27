import React, { useEffect, useState } from 'react';
import { GitBranch, RefreshCw, X } from 'lucide-react';
import { api } from '../api';
import type { GitSummary } from '../types';

interface GitModalProps {
  open: boolean;
  roomId: string | null;
  onClose: () => void;
}

export const GitModal: React.FC<GitModalProps> = ({ open, roomId, onClose }) => {
  const [data, setData] = useState<GitSummary | null>(null);
  const [loading, setLoading] = useState(false);

  const load = async () => {
    if (!roomId) return;
    setLoading(true);
    try {
      const res = await api.getGit(roomId);
      setData(res);
    } catch (err) {
      setData({
        isGitRepo: false,
        branch: '',
        status: '',
        diffStat: '',
        diff: '',
        truncated: false,
        error: err instanceof Error ? err.message : String(err)
      });
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (open && roomId) {
      void load();
    }
  }, [open, roomId]);

  if (!open) return null;

  const renderDiff = (diff: string) =>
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
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-sheet" onClick={(e) => e.stopPropagation()}>
        <div className="drawer-header">
          <div className="drawer-title">
            <GitBranch size={18} />
            <span>Git 状态与 Diff {data?.branch ? `(${data.branch})` : ''}</span>
          </div>
          <div className="modal-header-btns">
            <button className="icon-btn" onClick={load} aria-label="刷新">
              <RefreshCw size={18} className={loading ? 'spin' : ''} />
            </button>
            <button className="icon-btn" onClick={onClose} aria-label="关闭">
              <X size={20} />
            </button>
          </div>
        </div>

        <div className="modal-body">
          {loading ? (
            <div className="empty-hint">读取中...</div>
          ) : !data?.isGitRepo ? (
            <div className="empty-hint">{data?.error || '当前目录不是 Git 仓库。'}</div>
          ) : (
            <>
              <div className="git-section">
                <div className="tool-sub-label">变更文件 (git status --short)</div>
                <pre className="git-status-pre">{data.status || '工作区干净，暂无未提交改动'}</pre>
              </div>
              {data.diff && (
                <div className="git-section">
                  <div className="tool-sub-label">Diff {data.truncated ? '(已截断)' : ''}</div>
                  <div className="diff-view">{renderDiff(data.diff)}</div>
                </div>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
};
