import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Menu, GitBranch, Wifi, WifiOff, Bell, QrCode, Monitor, BookOpen, FolderOpen } from 'lucide-react';
import {
  ApiError,
  api,
  clearStoredToken,
  createBridgeWebSocket,
  hasValidConnectionConfig,
  isNativeApp,
  type BridgeWsController
} from './api';
import { ApprovalCard } from './components/ApprovalCard';
import { ArenaCard } from './components/ArenaCard';
import { Composer, type ComposerMode } from './components/Composer';
import { DesktopPairModal } from './components/DesktopPairModal';
import { GitModal } from './components/GitModal';
import { JournalModal } from './components/JournalModal';
import { LoginGate } from './components/LoginGate';
import { MessageList } from './components/MessageList';
import { RoomDrawer } from './components/RoomDrawer';
import { ScreenMonitor } from './components/ScreenMonitor';
import type {
  ActiveRun,
  AgentHealth,
  AgentId,
  ArenaRun,
  ChatMessage,
  CollabMode,
  PendingApproval,
  ReasoningEffortLevel,
  Room,
  ToolEvent,
  WsEvent
} from './types';

function mergeTool(list: ToolEvent[], tool: ToolEvent): ToolEvent[] {
  const idx = list.findIndex((t) => t.id === tool.id);
  if (idx === -1) return [...list, tool];
  const next = [...list];
  const prev = next[idx];
  next[idx] = {
    ...prev,
    ...tool,
    title: tool.title && tool.title !== '执行命令' ? tool.title : prev.title,
    input: tool.input ?? prev.input,
    output:
      tool.status === 'running' && prev.output && !tool.completedAt && tool.output
        ? (prev.output + tool.output).slice(-8000)
        : (tool.output ?? prev.output)
  };
  return next;
}

function detectDesktopLiveMode(): { isDesktop: boolean; openPairInitially: boolean } {
  try {
    if (isNativeApp()) return { isDesktop: false, openPairInitially: false };
    const url = new URL(window.location.href);
    const desktopParam = url.searchParams.get('desktop') === '1';
    const pairParam = url.searchParams.get('pair') === '1';
    const host = window.location.hostname;
    const isLocalHost = host === '127.0.0.1' || host === 'localhost';
    if (pairParam) {
      url.searchParams.delete('pair');
      window.history.replaceState({}, '', url.pathname + url.search + url.hash);
    }
    return {
      isDesktop: desktopParam || isLocalHost,
      openPairInitially: pairParam
    };
  } catch {
    return { isDesktop: false, openPairInitially: false };
  }
}

export const App: React.FC = () => {
  const initialDesktop = useRef(detectDesktopLiveMode()).current;
  const isDesktopLive = initialDesktop.isDesktop;

  const [hasToken, setHasToken] = useState<boolean>(() => hasValidConnectionConfig());
  const [showConnectGate, setShowConnectGate] = useState<boolean>(false);
  const [authError, setAuthError] = useState<string>('');
  const [wsState, setWsState] = useState<'connected' | 'reconnecting' | 'unauthorized'>('reconnecting');

  const [agents, setAgents] = useState<AgentHealth[]>([]);
  const [rooms, setRooms] = useState<Room[]>([]);
  const [activeRoomId, setActiveRoomId] = useState<string | null>(() => localStorage.getItem('amb_active_room'));
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [arenas, setArenas] = useState<ArenaRun[]>([]);
  const [activeRuns, setActiveRuns] = useState<ActiveRun[]>([]);
  const [pendingApprovals, setPendingApprovals] = useState<PendingApproval[]>([]);

  const [drawerOpen, setDrawerOpen] = useState(false);
  const [gitOpen, setGitOpen] = useState(false);
  const [journalOpen, setJournalOpen] = useState(false);
  const [pairOpen, setPairOpen] = useState<boolean>(() => initialDesktop.openPairInitially);
  const [monitorOpen, setMonitorOpen] = useState(false);
  const [composerMode, setComposerMode] = useState<ComposerMode>('codex');
  const [collabPreset, setCollabPreset] = useState<CollabMode>('plan_build');
  const [effort, setEffort] = useState<ReasoningEffortLevel>(() => {
    const saved = localStorage.getItem('amb_effort');
    if (saved && ['default', 'low', 'medium', 'high', 'xhigh'].includes(saved)) {
      return saved as ReasoningEffortLevel;
    }
    return 'default';
  });

  const bottomRef = useRef<HTMLDivElement | null>(null);
  const activeRoomIdRef = useRef<string | null>(activeRoomId);
  const wsControlRef = useRef<BridgeWsController | null>(null);
  activeRoomIdRef.current = activeRoomId;

  const scrollToBottom = useCallback(() => {
    requestAnimationFrame(() => {
      bottomRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
    });
  }, []);

  const refreshStatusAndRooms = useCallback(async () => {
    try {
      const [statusRes, roomsRes] = await Promise.all([api.getStatus(), api.listRooms()]);
      setAgents(statusRes.agents);
      setPendingApprovals(statusRes.pendingApprovals);
      setRooms(roomsRes.rooms);
      setAuthError('');

      const currentId = activeRoomIdRef.current;
      if (roomsRes.rooms.length > 0 && (!currentId || !roomsRes.rooms.some((r) => r.id === currentId))) {
        const nextId = roomsRes.rooms[0].id;
        setActiveRoomId(nextId);
        localStorage.setItem('amb_active_room', nextId);
      } else if (roomsRes.rooms.length === 0) {
        setActiveRoomId(null);
        setMessages([]);
        setDrawerOpen(true);
      }
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        clearStoredToken();
        setAuthError('访问密钥无效或已过期，请重新扫码或输入密钥。');
        setHasToken(false);
      }
    }
  }, []);

  const loadRoom = useCallback(async (roomId: string) => {
    try {
      const res = await api.getRoomMessages(roomId);
      if (activeRoomIdRef.current !== roomId) return;
      setMessages(res.messages);
      setArenas(res.arenas || []);
      setActiveRuns(res.activeRuns);
      setComposerMode((prev) => (prev === 'collab' ? prev : res.room.defaultAgent));
      scrollToBottom();
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        clearStoredToken();
        setHasToken(false);
      }
    }
  }, [scrollToBottom]);

  useEffect(() => {
    if (!hasToken) return;
    void refreshStatusAndRooms();
  }, [hasToken, refreshStatusAndRooms]);

  useEffect(() => {
    if (!hasToken || !activeRoomId) return;
    localStorage.setItem('amb_active_room', activeRoomId);
    void loadRoom(activeRoomId);
  }, [hasToken, activeRoomId, loadRoom]);

  const notifyUser = useCallback((title: string, body: string) => {
    if (navigator.vibrate) {
      try {
        navigator.vibrate([180, 80, 180]);
      } catch {
        // ignore
      }
    }
    if ('Notification' in window && Notification.permission === 'granted' && document.hidden) {
      try {
        new Notification(title, { body, icon: '/icon.svg' });
      } catch {
        // ignore
      }
    }
  }, []);

  useEffect(() => {
    if (!hasToken) return;

    const controller = createBridgeWebSocket({
      clientKind: isDesktopLive ? 'desktop' : 'mobile',
      onStateChange: (state) => {
        setWsState(state);
        if (state === 'unauthorized') {
          clearStoredToken();
          setAuthError('WebSocket 鉴权失败，请重新输入访问密钥。');
          setHasToken(false);
        } else if (state === 'connected') {
          void refreshStatusAndRooms();
          if (activeRoomIdRef.current) {
            void loadRoom(activeRoomIdRef.current);
          }
        }
      },
      onEvent: (evt: WsEvent) => {
        if (evt.type === 'pong') {
          return;
        }
        if (evt.type === 'connected') {
          const payload = evt.payload as { pendingApprovals?: PendingApproval[] };
          if (payload.pendingApprovals) setPendingApprovals(payload.pendingApprovals);
          return;
        }

        if (evt.type === 'client_connected') {
          if (isDesktopLive) {
            setPairOpen(false);
          }
          return;
        }

        if (evt.type === 'room_updated') {
          const updated = evt.payload as Room;
          setRooms((prev) => {
            const exists = prev.some((r) => r.id === updated.id);
            const next = exists ? prev.map((r) => (r.id === updated.id ? updated : r)) : [updated, ...prev];
            return [...next].sort((a, b) => b.updatedAt - a.updatedAt);
          });
          return;
        }

        if (evt.type === 'room_deleted') {
          const deletedId = evt.roomId || '';
          setRooms((prev) => prev.filter((r) => r.id !== deletedId));
          if (activeRoomIdRef.current === deletedId) {
            setActiveRoomId(null);
            setMessages([]);
          }
          return;
        }

        if (evt.type === 'approval_required') {
          const approval = evt.payload as PendingApproval;
          setPendingApprovals((prev) =>
            prev.some((a) => a.id === approval.id) ? prev : [...prev, approval]
          );
          notifyUser('需要审批', approval.command || approval.title);
          return;
        }

        if (evt.type === 'approval_resolved') {
          const approval = evt.payload as PendingApproval;
          setPendingApprovals((prev) => prev.filter((a) => a.id !== approval.id));
          return;
        }

        if (evt.roomId && evt.roomId !== activeRoomIdRef.current) {
          // In desktop live mode, automatically follow whichever room the phone is actively working in
          if (
            isDesktopLive &&
            (evt.type === 'message_created' || evt.type === 'stream_delta' || evt.type === 'thinking_delta')
          ) {
            setPairOpen(false);
            setActiveRoomId(evt.roomId);
            localStorage.setItem('amb_active_room', evt.roomId);
          }
          return;
        }

        if (isDesktopLive && evt.type === 'message_created') {
          setPairOpen(false);
        }

        if (evt.type === 'runs_updated') {
          setActiveRuns(evt.payload as ActiveRun[]);
          return;
        }

        if (evt.type === 'arena_updated') {
          const updatedArena = evt.payload as ArenaRun;
          setArenas((prev) => {
            const exists = prev.some((a) => a.id === updatedArena.id);
            const next = exists
              ? prev.map((a) => (a.id === updatedArena.id ? updatedArena : a))
              : [updatedArena, ...prev];
            return [...next].sort((a, b) => b.createdAt - a.createdAt);
          });
          scrollToBottom();
          return;
        }

        if (evt.type === 'message_created') {
          const msg = evt.payload as ChatMessage;
          setMessages((prev) => (prev.some((m) => m.id === msg.id) ? prev : [...prev, msg]));
          scrollToBottom();
          return;
        }

        if (evt.type === 'stream_delta') {
          const { messageId, delta } = evt.payload as { messageId: string; delta: string };
          setMessages((prev) =>
            prev.map((m) => (m.id === messageId ? { ...m, content: m.content + delta } : m))
          );
          scrollToBottom();
          return;
        }

        if (evt.type === 'thinking_delta') {
          const { messageId, delta } = evt.payload as { messageId: string; delta: string };
          setMessages((prev) =>
            prev.map((m) => (m.id === messageId ? { ...m, thinking: m.thinking + delta } : m))
          );
          return;
        }

        if (evt.type === 'tool_event') {
          const { messageId, tool } = evt.payload as { messageId: string; tool: ToolEvent };
          setMessages((prev) =>
            prev.map((m) => (m.id === messageId ? { ...m, tools: mergeTool(m.tools, tool) } : m))
          );
          scrollToBottom();
          return;
        }

        if (evt.type === 'turn_done' || evt.type === 'turn_error') {
          const finalMsg = evt.payload as ChatMessage;
          setMessages((prev) =>
            prev.some((m) => m.id === finalMsg.id)
              ? prev.map((m) => (m.id === finalMsg.id ? finalMsg : m))
              : [...prev, finalMsg]
          );
          if (evt.type === 'turn_done') {
            notifyUser(finalMsg.agent === 'codex' ? 'Codex 完成' : 'Antigravity 完成', finalMsg.content.slice(0, 80));
          }
          scrollToBottom();
        }
      }
    });

    wsControlRef.current = controller;
    return () => {
      wsControlRef.current = null;
      controller.close();
    };
  }, [hasToken, loadRoom, notifyUser, refreshStatusAndRooms, scrollToBottom]);

  if (!hasToken || showConnectGate) {
    return (
      <LoginGate
        error={authError}
        canCancel={hasToken}
        onCancel={() => setShowConnectGate(false)}
        onAuthenticated={() => {
          setAuthError('');
          setShowConnectGate(false);
          setHasToken(false);
          requestAnimationFrame(() => setHasToken(true));
        }}
      />
    );
  }

  const activeRoom = rooms.find((r) => r.id === activeRoomId) || null;
  const roomApprovals = pendingApprovals.filter((a) => !activeRoomId || a.roomId === activeRoomId);
  const isRunning = activeRuns.length > 0;

  const handleCreateRoom = async (name: string, cwd: string) => {
    const res = await api.createRoom({ name, cwd });
    setRooms((prev) => [res.room, ...prev]);
    setActiveRoomId(res.room.id);
    localStorage.setItem('amb_active_room', res.room.id);
  };

  const handleDeleteRoom = async (roomId: string) => {
    await api.deleteRoom(roomId);
    setRooms((prev) => prev.filter((r) => r.id !== roomId));
    if (activeRoomId === roomId) {
      setActiveRoomId(null);
      setMessages([]);
    }
  };

  const handleSend = async (prompt: string) => {
    if (!activeRoomId) return;
    if (composerMode === 'collab') {
      await api.collab(activeRoomId, { mode: collabPreset, prompt });
    } else {
      await api.send(activeRoomId, {
        target: composerMode,
        prompt,
        effort: effort === 'default' ? undefined : effort
      });
    }
  };

  const handleHandoff = async (fromMessageId: string, targetAgent: AgentId, instruction?: string) => {
    if (!activeRoomId) return;
    await api.handoff(activeRoomId, { fromMessageId, targetAgent, instruction });
  };

  const handleStop = async () => {
    if (!activeRoomId) return;
    await api.stop(activeRoomId);
  };

  const handleResolveApproval = async (
    approvalId: string,
    decision: 'approve' | 'decline',
    scope: 'once' | 'session'
  ) => {
    await api.resolveApproval(approvalId, decision, scope);
  };

  const requestNotifications = async () => {
    if (!('Notification' in window)) return;
    await Notification.requestPermission();
  };

  const codexHealth = agents.find((a) => a.id === 'codex');
  const agyHealth = agents.find((a) => a.id === 'antigravity');

  return (
    <div className="app-shell">
      <header className="topbar">
        <button className="icon-btn" onClick={() => setDrawerOpen(true)} aria-label="打开工作区菜单">
          <Menu size={20} />
        </button>

        <div className="topbar-center" onClick={() => setDrawerOpen(true)}>
          <div className="topbar-title">{activeRoom ? activeRoom.name : '选择或新建项目'}</div>
          <div className="topbar-sub">
            <span className={`mini-dot ${codexHealth?.authState === 'ready' ? 'ok' : 'warn'}`} /> C
            <span className={`mini-dot ${agyHealth?.authState === 'ready' ? 'ok' : 'warn'}`} style={{ marginLeft: 8 }} /> A
            <span className="topbar-ws">
              {wsState === 'connected' ? <Wifi size={11} /> : <WifiOff size={11} />}
            </span>
          </div>
        </div>

        <div className="topbar-actions">
          {'Notification' in window && Notification.permission === 'default' && (
            <button className="icon-btn" onClick={requestNotifications} aria-label="开启通知">
              <Bell size={18} />
            </button>
          )}
          {isDesktopLive && (
            <button
              className={`icon-btn ${pairOpen ? 'active-toggle' : ''}`}
              onClick={() => setPairOpen(true)}
              aria-label="手机扫码连接"
              title="显示手机扫码二维码"
            >
              <QrCode size={18} />
            </button>
          )}
          <button
            className={`icon-btn ${journalOpen ? 'active-toggle' : ''}`}
            disabled={!activeRoomId}
            onClick={() => setJournalOpen(true)}
            aria-label="项目思维链日志"
            title="项目上下文与思维链日志"
          >
            <BookOpen size={18} />
          </button>
          {!isDesktopLive && (
            <button
              className={`icon-btn ${monitorOpen ? 'active-toggle' : ''}`}
              onClick={() => setMonitorOpen((v) => !v)}
              aria-label="电脑监控小屏"
              title="电脑监控小屏"
            >
              <Monitor size={18} />
            </button>
          )}
          <button
            className="icon-btn"
            disabled={!activeRoomId}
            onClick={() => setGitOpen(true)}
            aria-label="查看 Git Diff"
          >
            <GitBranch size={18} />
          </button>
        </div>
      </header>

      {activeRoom && (
        <div className="project-context-bar" onClick={() => setJournalOpen(true)}>
          <FolderOpen size={13} className="project-ctx-icon" />
          <span className="project-ctx-path" title={activeRoom.cwd}>
            {activeRoom.cwd}
          </span>
          {isDesktopLive && <span className="desktop-sync-badge">电脑实时同步</span>}
          <span className="project-ctx-link">思维链日志 ›</span>
        </div>
      )}

      {wsState === 'reconnecting' && (
        <div className="reconnect-banner">
          <span>连接暂时中断，正在自动重连…</span>
          <div className="reconnect-actions">
            <button
              className="reconnect-retry-btn"
              onClick={() => wsControlRef.current?.reconnectNow()}
            >
              立即重连
            </button>
            <button className="reconnect-btn" onClick={() => setShowConnectGate(true)}>
              <QrCode size={13} /> 扫码 / 换地址
            </button>
          </div>
        </div>
      )}

      <ScreenMonitor open={monitorOpen} onClose={() => setMonitorOpen(false)} />

      <main className="chat-scroll">
        <MessageList
          messages={messages}
          defaultThinkingOpen={isDesktopLive}
          onHandoff={handleHandoff}
          onQuickPrompt={(p) => void handleSend(p)}
        />
        {arenas.map((arena) => (
          <ArenaCard
            key={arena.id}
            arena={arena}
            onApply={async (id, winner) => {
              const res = await api.applyArena(id, winner);
              setArenas((prev) => prev.map((a) => (a.id === id ? res.arena : a)));
            }}
            onDiscard={async (id) => {
              const res = await api.discardArena(id);
              setArenas((prev) => prev.map((a) => (a.id === id ? res.arena : a)));
            }}
          />
        ))}
        {roomApprovals.map((apr) => (
          <ApprovalCard key={apr.id} approval={apr} onResolve={handleResolveApproval} />
        ))}
        <div ref={bottomRef} />
      </main>

      <Composer
        mode={composerMode}
        collabPreset={collabPreset}
        effort={effort}
        isRunning={isRunning}
        disabled={!activeRoomId}
        onModeChange={setComposerMode}
        onCollabPresetChange={setCollabPreset}
        onEffortChange={(next) => {
          setEffort(next);
          localStorage.setItem('amb_effort', next);
        }}
        onSend={(t) => void handleSend(t)}
        onStop={() => void handleStop()}
      />

      <RoomDrawer
        open={drawerOpen}
        rooms={rooms}
        activeRoomId={activeRoomId}
        agents={agents}
        onClose={() => setDrawerOpen(false)}
        onSelectRoom={(id) => setActiveRoomId(id)}
        onCreateRoom={handleCreateRoom}
        onDeleteRoom={handleDeleteRoom}
        onRefreshStatus={() => void refreshStatusAndRooms()}
        onOpenConnect={() => setShowConnectGate(true)}
        onRoomOpenedFromRecent={(room) => {
          setRooms((prev) => {
            const exists = prev.some((r) => r.id === room.id);
            const next = exists ? prev.map((r) => (r.id === room.id ? room : r)) : [room, ...prev];
            return [...next].sort((a, b) => b.updatedAt - a.updatedAt);
          });
          setActiveRoomId(room.id);
          localStorage.setItem('amb_active_room', room.id);
          void loadRoom(room.id);
        }}
      />

      <GitModal open={gitOpen} roomId={activeRoomId} onClose={() => setGitOpen(false)} />
      <JournalModal
        open={journalOpen}
        room={activeRoom}
        onClose={() => setJournalOpen(false)}
        onRoomUpdated={(updated) => {
          setRooms((prev) => prev.map((r) => (r.id === updated.id ? updated : r)));
        }}
      />
      <DesktopPairModal open={pairOpen} onClose={() => setPairOpen(false)} />
    </div>
  );
};
