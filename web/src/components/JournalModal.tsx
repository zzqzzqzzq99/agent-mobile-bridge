import React, { useCallback, useEffect, useState } from 'react';
import { BookOpen, Copy, Check, RefreshCw, X, FolderOpen, ArrowUp, FolderGit2, Folder } from 'lucide-react';
import { api } from '../api';
import type { DirEntry, Room } from '../types';

interface JournalModalProps {
  open: boolean;
  room: Room | null;
  onClose: () => void;
  onRoomUpdated: (room: Room) => void;
}

export const JournalModal: React.FC<JournalModalProps> = ({ open, room, onClose, onRoomUpdated }) => {
  const [loading, setLoading] = useState(false);
  const [exists, setExists] = useState(false);
  const [inProject, setInProject] = useState(false);
  const [worklogPath, setWorklogPath] = useState('');
  const [latestContextPath, setLatestContextPath] = useState('');
  const [content, setContent] = useState('');
  const [error, setError] = useState('');
  const [copiedCmd, setCopiedCmd] = useState('');

  // Project folder switcher
  const [pickingDir, setPickingDir] = useState(false);
  const [currentPath, setCurrentPath] = useState('');
  const [parentPath, setParentPath] = useState<string | null>(null);
  const [roots, setRoots] = useState<string[]>([]);
  const [entries, setEntries] = useState<DirEntry[]>([]);
  const [savingCwd, setSavingCwd] = useState(false);

  const loadJournal = useCallback(async () => {
    if (!room) return;
    setLoading(true);
    setError('');
    try {
      const res = await api.getJournal(room.id);
      setExists(res.exists);
      setInProject(res.inProject);
      setWorklogPath(res.worklogPath);
      setLatestContextPath(res.latestContextPath);
      setContent(res.content);
    } catch (err) {
      setError(err instanceof Error ? err.message : '读取项目日志失败');
    } finally {
      setLoading(false);
    }
  }, [room]);

  useEffect(() => {
    if (open && room) {
      setPickingDir(false);
      void loadJournal();
    }
  }, [open, room, loadJournal]);

  const loadDir = async (target?: string) => {
    try {
      const res = await api.listDirs(target);
      setCurrentPath(res.currentPath);
      setParentPath(res.parentPath);
      setRoots(res.roots);
      setEntries(res.entries);
    } catch (err) {
      setError(err instanceof Error ? err.message : '读取目录失败');
    }
  };

  if (!open || !room) return null;

  const copyText = async (text: string, label: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedCmd(label);
      setTimeout(() => setCopiedCmd(''), 1800);
    } catch {
      // ignore
    }
  };

  const handleSaveCwd = async () => {
    if (!currentPath) return;
    setSavingCwd(true);
    setError('');
    try {
      const res = await api.updateRoomCwd(room.id, currentPath);
      onRoomUpdated(res.room);
      setPickingDir(false);
      void loadJournal();
    } catch (err) {
      setError(err instanceof Error ? err.message : '切换项目目录失败');
    } finally {
      setSavingCwd(false);
    }
  };

  const agyResumeCmd = room.agyConversationId ? `agy -r ${room.agyConversationId}` : '';
  const codexResumeCmd = room.codexThreadId ? `codex resume ${room.codexThreadId}` : '';

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-sheet journal-modal-sheet" onClick={(e) => e.stopPropagation()}>
        <div className="drawer-header">
          <div className="drawer-title">
            <BookOpen size={18} />
            <span>项目上下文与思维链日志</span>
          </div>
          <div className="modal-header-btns">
            <button className="icon-btn" onClick={() => void loadJournal()} title="刷新日志">
              <RefreshCw size={16} className={loading ? 'spin' : ''} />
            </button>
            <button className="icon-btn" onClick={onClose} aria-label="关闭">
              <X size={20} />
            </button>
          </div>
        </div>

        <div className="journal-meta-box">
          <div className="journal-meta-row">
            <span className="journal-meta-label">当前项目目录</span>
            <code className="journal-meta-val">{room.cwd}</code>
            <button
              className="text-btn"
              onClick={() => {
                if (!pickingDir) {
                  setPickingDir(true);
                  void loadDir(room.cwd);
                } else {
                  setPickingDir(false);
                }
              }}
            >
              <FolderOpen size={13} /> {pickingDir ? '取消切换' : '切换目录'}
            </button>
          </div>

          {worklogPath && (
            <div className="journal-meta-row">
              <span className="journal-meta-label">
                {inProject ? '项目内日志（已免污染 Git）' : '本地日志路径'}
              </span>
              <code className="journal-meta-val">{worklogPath}</code>
              <button className="text-btn" onClick={() => void copyText(worklogPath, 'path')}>
                {copiedCmd === 'path' ? <Check size={12} /> : <Copy size={12} />}
                {copiedCmd === 'path' ? '已复制' : '复制路径'}
              </button>
            </div>
          )}

          {latestContextPath && inProject && (
            <div className="journal-meta-hint">
              回到电脑 Antigravity / Codex / IDE 后，可直接打开 <code>.agent-bridge/worklog.md</code> 或{' '}
              <code>.agent-bridge/latest-context.md</code> 查看完整思维链与上下文。
            </div>
          )}

          {(agyResumeCmd || codexResumeCmd) && (
            <div className="journal-resume-bar">
              {agyResumeCmd && (
                <button className="btn-chip" onClick={() => void copyText(agyResumeCmd, 'agy')}>
                  {copiedCmd === 'agy' ? <Check size={12} /> : <Copy size={12} />}
                  复制 Antigravity 终端接管命令
                </button>
              )}
              {codexResumeCmd && (
                <button className="btn-chip" onClick={() => void copyText(codexResumeCmd, 'codex')}>
                  {copiedCmd === 'codex' ? <Check size={12} /> : <Copy size={12} />}
                  复制 Codex 终端接管命令
                </button>
              )}
            </div>
          )}
        </div>

        {error && <div className="login-error" style={{ margin: '8px 14px 0' }}>{error}</div>}

        {pickingDir ? (
          <div className="journal-dir-picker">
            <div className="roots-bar">
              {roots.map((r) => (
                <button key={r} className="root-chip" onClick={() => void loadDir(r)}>
                  {r}
                </button>
              ))}
            </div>
            <div className="dir-current-bar">
              {parentPath && (
                <button className="icon-btn" onClick={() => void loadDir(parentPath)} title="上一级">
                  <ArrowUp size={16} />
                </button>
              )}
              <span className="dir-current-path">{currentPath || '加载中…'}</span>
            </div>
            <div className="dir-list" style={{ maxHeight: 240 }}>
              {entries.map((entry) => (
                <button key={entry.path} className="dir-row" onClick={() => void loadDir(entry.path)}>
                  {entry.isGitRepo ? <FolderGit2 size={16} className="git-color" /> : <Folder size={16} />}
                  <span>{entry.name}</span>
                </button>
              ))}
            </div>
            <div className="dir-confirm">
              <button className="btn-primary" disabled={savingCwd || !currentPath} onClick={() => void handleSaveCwd()}>
                {savingCwd ? '正在切换…' : `切换到 ${currentPath}`}
              </button>
            </div>
          </div>
        ) : (
          <div className="modal-body">
            {loading && !content ? (
              <div className="empty-hint">正在加载项目日志…</div>
            ) : !exists ? (
              <div className="empty-hint">
                本项目还没有生成远程工作日志。发送任意一条指令后，会自动记录完整思维链、工具执行与上下文到{' '}
                <code>.agent-bridge/worklog.md</code>。
              </div>
            ) : (
              <pre className="journal-pre">{content}</pre>
            )}
          </div>
        )}
      </div>
    </div>
  );
};
