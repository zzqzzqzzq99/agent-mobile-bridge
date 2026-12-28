import React, { useCallback, useEffect, useState } from 'react';
import {
  FolderGit2,
  Folder,
  Plus,
  Trash2,
  X,
  ArrowUp,
  Check,
  RefreshCw,
  Cpu,
  QrCode,
  Copy,
  History,
  Sparkles,
  Loader2
} from 'lucide-react';
import { api, getFullConnectionUrl, getServerUrl } from '../api';
import type { AgentHealth, DirEntry, RecentSessionSummary, Room } from '../types';

function formatRelativeTime(ts: number): string {
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return '刚刚';
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)} 分钟前`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)} 小时前`;
  const d = new Date(ts);
  return `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(
    d.getMinutes()
  ).padStart(2, '0')}`;
}

interface RoomDrawerProps {
  open: boolean;
  rooms: Room[];
  activeRoomId: string | null;
  agents: AgentHealth[];
  onClose: () => void;
  onSelectRoom: (roomId: string) => void;
  onCreateRoom: (name: string, cwd: string) => Promise<void>;
  onDeleteRoom: (roomId: string) => Promise<void>;
  onRefreshStatus: () => void;
  onOpenConnect: () => void;
  onRoomOpenedFromRecent: (room: Room) => void;
}

export const RoomDrawer: React.FC<RoomDrawerProps> = ({
  open,
  rooms,
  activeRoomId,
  agents,
  onClose,
  onSelectRoom,
  onCreateRoom,
  onDeleteRoom,
  onRefreshStatus,
  onOpenConnect,
  onRoomOpenedFromRecent
}) => {
  const [tab, setTab] = useState<'rooms' | 'recent'>('recent');
  const [creating, setCreating] = useState(false);
  const [currentPath, setCurrentPath] = useState('');
  const [parentPath, setParentPath] = useState<string | null>(null);
  const [roots, setRoots] = useState<string[]>([]);
  const [entries, setEntries] = useState<DirEntry[]>([]);
  const [roomName, setRoomName] = useState('');
  const [loadingDir, setLoadingDir] = useState(false);
  const [dirError, setDirError] = useState('');

  const [recentFilter, setRecentFilter] = useState<'all' | 'codex' | 'antigravity'>('all');
  const [recentSessions, setRecentSessions] = useState<RecentSessionSummary[]>([]);
  const [loadingRecent, setLoadingRecent] = useState(false);
  const [openingId, setOpeningId] = useState<string | null>(null);
  const [recentError, setRecentError] = useState('');
  const [copiedLink, setCopiedLink] = useState(false);

  const fullConnectionUrl = getFullConnectionUrl();

  const handleCopyConnectionUrl = async () => {
    if (!fullConnectionUrl) return;
    try {
      await navigator.clipboard.writeText(fullConnectionUrl);
    } catch {
      const ta = document.createElement('textarea');
      ta.value = fullConnectionUrl;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
    }
    setCopiedLink(true);
    setTimeout(() => setCopiedLink(false), 1800);
  };

  const loadDir = async (target?: string) => {
    setLoadingDir(true);
    setDirError('');
    try {
      const res = await api.listDirs(target);
      setCurrentPath(res.currentPath);
      setParentPath(res.parentPath);
      setRoots(res.roots);
      setEntries(res.entries);
      const parts = res.currentPath.split(/[\\/]/).filter(Boolean);
      setRoomName(parts[parts.length - 1] || res.currentPath);
    } catch (err) {
      setDirError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingDir(false);
    }
  };

  const loadRecent = useCallback(async () => {
    setLoadingRecent(true);
    setRecentError('');
    try {
      const res = await api.getRecentSessions(recentFilter);
      setRecentSessions(res.sessions);
    } catch (err) {
      setRecentError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingRecent(false);
    }
  }, [recentFilter]);

  useEffect(() => {
    if (open && creating && !currentPath) {
      void loadDir();
    }
  }, [open, creating, currentPath]);

  useEffect(() => {
    if (open && tab === 'recent' && !creating) {
      void loadRecent();
    }
  }, [open, tab, creating, loadRecent]);

  if (!open) return null;

  const handleConfirmCreate = async () => {
    if (!currentPath) return;
    await onCreateRoom(roomName.trim() || currentPath, currentPath);
    setCreating(false);
    onClose();
  };

  const handleOpenRecent = async (item: RecentSessionSummary) => {
    setOpeningId(item.id);
    setRecentError('');
    try {
      const res =
        item.agent === 'codex'
          ? await api.openRecentCodex(item.id)
          : await api.openRecentAntigravity(item.id, {
              source: item.source,
              cwd: item.cwd,
              title: item.title
            });
      onRoomOpenedFromRecent(res.room);
      onClose();
    } catch (err) {
      setRecentError(err instanceof Error ? err.message : String(err));
    } finally {
      setOpeningId(null);
    }
  };

  return (
    <div className="drawer-backdrop" onClick={onClose}>
      <aside className="drawer" onClick={(e) => e.stopPropagation()}>
        <div className="drawer-header">
          <div className="drawer-title">
            <Cpu size={18} />
            <span>工作区与近期工作</span>
          </div>
          <button className="icon-btn" onClick={onClose} aria-label="关闭">
            <X size={20} />
          </button>
        </div>

        <div className="agent-status-panel">
          <div className="panel-label-row">
            <span>本地引擎状态</span>
            <button className="text-btn" onClick={onRefreshStatus}>
              <RefreshCw size={13} /> 刷新
            </button>
          </div>
          {agents.map((ag) => (
            <div key={ag.id} className="agent-status-row">
              <span className={`dot ${ag.authState === 'ready' ? 'dot-ok' : ag.authState === 'auth_required' ? 'dot-warn' : 'dot-err'}`} />
              <div className="agent-status-info">
                <div className="agent-status-name">
                  {ag.label} {ag.version && <small>v{ag.version}</small>}
                </div>
                <div className="agent-status-detail">
                  {ag.detail || (ag.authState === 'ready' ? '已就绪' : ag.authState)}
                </div>
              </div>
            </div>
          ))}
          <button
            className="btn-reconnect-row"
            onClick={() => {
              onClose();
              onOpenConnect();
            }}
          >
            <QrCode size={15} />
            <span>扫码 / 切换电脑连接</span>
          </button>
          {fullConnectionUrl && (
            <button className="btn-copy-link-row" onClick={() => void handleCopyConnectionUrl()}>
              {copiedLink ? <Check size={14} /> : <Copy size={14} />}
              <span>{copiedLink ? '已复制连接地址' : '复制当前连接地址（含密钥）'}</span>
            </button>
          )}
          {getServerUrl() && <div className="server-url-hint">{getServerUrl()}</div>}
        </div>

        {!creating && (
          <div className="drawer-tabs">
            <button
              className={`drawer-tab ${tab === 'recent' ? 'active' : ''}`}
              onClick={() => setTab('recent')}
            >
              <History size={14} /> 电脑近期工作
            </button>
            <button
              className={`drawer-tab ${tab === 'rooms' ? 'active' : ''}`}
              onClick={() => setTab('rooms')}
            >
              <Folder size={14} /> 我的房间 ({rooms.length})
            </button>
          </div>
        )}

        {creating ? (
          <div className="dir-picker">
            <div className="drawer-section-head">
              <span>选择电脑项目目录</span>
              <button className="text-btn" onClick={() => setCreating(false)}>
                返回列表
              </button>
            </div>
            <div className="roots-bar">
              {roots.map((r) => (
                <button key={r} className="root-chip" onClick={() => loadDir(r)}>
                  {r}
                </button>
              ))}
            </div>
            <div className="dir-current-bar">
              {parentPath && (
                <button className="icon-btn" onClick={() => loadDir(parentPath)} title="上一级">
                  <ArrowUp size={16} />
                </button>
              )}
              <span className="dir-current-path">{currentPath || '加载中...'}</span>
            </div>
            {dirError && <div className="login-error">{dirError}</div>}
            <div className="dir-list">
              {loadingDir ? (
                <div className="empty-hint">读取目录中...</div>
              ) : entries.length === 0 ? (
                <div className="empty-hint">此目录下没有子文件夹</div>
              ) : (
                entries.map((entry) => (
                  <button key={entry.path} className="dir-row" onClick={() => loadDir(entry.path)}>
                    {entry.isGitRepo ? <FolderGit2 size={16} className="git-color" /> : <Folder size={16} />}
                    <span>{entry.name}</span>
                  </button>
                ))
              )}
            </div>
            <div className="dir-confirm">
              <input
                type="text"
                placeholder="房间名称"
                value={roomName}
                onChange={(e) => setRoomName(e.target.value)}
              />
              <button className="btn-primary" disabled={!currentPath} onClick={handleConfirmCreate}>
                <Check size={16} /> 使用此目录
              </button>
            </div>
          </div>
        ) : tab === 'recent' ? (
          <>
            <div className="recent-filter-bar">
              {(['all', 'codex', 'antigravity'] as const).map((f) => (
                <button
                  key={f}
                  className={`filter-chip ${recentFilter === f ? 'active' : ''}`}
                  onClick={() => setRecentFilter(f)}
                >
                  {f === 'all' ? '全部' : f === 'codex' ? 'Codex' : 'Antigravity'}
                </button>
              ))}
              <button className="text-btn" style={{ marginLeft: 'auto' }} onClick={() => void loadRecent()}>
                <RefreshCw size={13} className={loadingRecent ? 'spin' : ''} /> 刷新
              </button>
            </div>

            {recentError && <div className="login-error" style={{ margin: '0 10px 8px' }}>{recentError}</div>}

            <div className="room-list">
              {loadingRecent && recentSessions.length === 0 ? (
                <div className="empty-hint">正在读取电脑近期会话…</div>
              ) : recentSessions.length === 0 ? (
                <div className="empty-hint">暂无近期会话记录</div>
              ) : (
                recentSessions.map((item) => (
                  <button
                    key={`${item.agent}_${item.id}`}
                    className={`recent-card agent-${item.agent}`}
                    disabled={openingId === item.id}
                    onClick={() => void handleOpenRecent(item)}
                  >
                    <div className="recent-card-top">
                      <span className={`agent-badge mini ${item.agent}`}>
                        <Sparkles size={10} />
                        {item.agent === 'codex' ? 'Codex' : 'Antigravity'}
                      </span>
                      <span className={`recent-source-tag ${item.resumableNatively ? 'native' : 'import'}`}>
                        {item.resumableNatively
                          ? item.source === 'cli'
                            ? 'CLI 续聊'
                            : '桌面续聊'
                          : '桌面进度'}
                      </span>
                      <span className="recent-time">{formatRelativeTime(item.updatedAt)}</span>
                    </div>
                    <div className="recent-card-title">
                      {openingId === item.id && <Loader2 size={13} className="spin" />}
                      <span>{item.title}</span>
                    </div>
                    {item.preview && item.preview !== item.title && (
                      <div className="recent-card-preview">{item.preview}</div>
                    )}
                    {item.cwd && <div className="room-item-path">{item.cwd}</div>}
                  </button>
                ))
              )}
            </div>
          </>
        ) : (
          <>
            <div className="drawer-section-head">
              <span>手机房间列表</span>
              <button className="btn-chip" onClick={() => setCreating(true)}>
                <Plus size={14} /> 新建项目房间
              </button>
            </div>
            <div className="room-list">
              {rooms.length === 0 && (
                <div className="empty-hint">还没有房间，可切到「电脑近期工作」直接续聊，或点击「新建项目房间」。</div>
              )}
              {rooms.map((room) => (
                <div
                  key={room.id}
                  className={`room-item ${room.id === activeRoomId ? 'active' : ''}`}
                  onClick={() => {
                    onSelectRoom(room.id);
                    onClose();
                  }}
                >
                  <div className="room-item-main">
                    <div className="room-item-name">{room.name}</div>
                    <div className="room-item-path">{room.cwd}</div>
                    {room.lastMessagePreview && (
                      <div className="room-item-preview">{room.lastMessagePreview}</div>
                    )}
                  </div>
                  <button
                    className="icon-btn danger"
                    onClick={(e) => {
                      e.stopPropagation();
                      if (window.confirm(`确定删除房间「${room.name}」吗？（不会删除电脑上的项目文件）`)) {
                        void onDeleteRoom(room.id);
                      }
                    }}
                    aria-label="删除房间"
                  >
                    <Trash2 size={16} />
                  </button>
                </div>
              ))}
            </div>
          </>
        )}
      </aside>
    </div>
  );
};
