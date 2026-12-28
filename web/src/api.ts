import type {
  ActiveRun,
  AgentHealth,
  AgentId,
  ArenaRun,
  ChatMessage,
  CollabMode,
  DirEntry,
  GitSummary,
  PendingApproval,
  ReasoningEffortLevel,
  RecentSessionSummary,
  Room,
  ScreenSource,
  WsEvent
} from './types';

const TOKEN_STORAGE_KEY = 'amb_access_token';
const SERVER_URL_STORAGE_KEY = 'amb_server_url';

export function isNativeApp(): boolean {
  try {
    const cap = (window as unknown as { Capacitor?: { isNativePlatform?: () => boolean } }).Capacitor;
    if (cap?.isNativePlatform?.()) return true;
    return window.location.protocol === 'capacitor:';
  } catch {
    return false;
  }
}

export function normalizeServerUrl(raw: string): string {
  return raw.trim().replace(/\/+$/, '');
}

export function getServerUrl(): string {
  try {
    return normalizeServerUrl(localStorage.getItem(SERVER_URL_STORAGE_KEY) || '');
  } catch {
    return '';
  }
}

export function setServerUrl(url: string): void {
  const clean = normalizeServerUrl(url);
  if (clean) {
    localStorage.setItem(SERVER_URL_STORAGE_KEY, clean);
  } else {
    localStorage.removeItem(SERVER_URL_STORAGE_KEY);
  }
}

export function clearServerUrl(): void {
  localStorage.removeItem(SERVER_URL_STORAGE_KEY);
}

export function parseConnectionInput(raw: string): { serverUrl?: string; token?: string } {
  const trimmed = raw.trim();
  if (!trimmed) return {};
  try {
    const hasScheme = /^https?:\/\//i.test(trimmed);
    const parsed = new URL(hasScheme ? trimmed : `https://${trimmed}`);
    if (hasScheme || parsed.hostname.includes('.') || parsed.hostname === 'localhost') {
      const qToken = parsed.searchParams.get('token')?.trim() || undefined;
      const base = normalizeServerUrl(parsed.origin);
      return { serverUrl: base, token: qToken };
    }
  } catch {
    // not a URL, treat as raw token
  }
  return { token: trimmed };
}

export function getStoredToken(): string | null {
  try {
    const url = new URL(window.location.href);
    const qToken = url.searchParams.get('token');
    if (qToken && qToken.trim()) {
      const clean = qToken.trim();
      localStorage.setItem(TOKEN_STORAGE_KEY, clean);
      url.searchParams.delete('token');
      window.history.replaceState({}, '', url.pathname + url.search + url.hash);
      return clean;
    }
    return localStorage.getItem(TOKEN_STORAGE_KEY);
  } catch {
    return null;
  }
}

export function getFullConnectionUrl(): string {
  const token = getStoredToken();
  if (!token) return '';
  const base = getServerUrl() || window.location.origin;
  return `${base}/?token=${encodeURIComponent(token)}`;
}

export function setStoredToken(token: string): void {
  localStorage.setItem(TOKEN_STORAGE_KEY, token.trim());
}

export function clearStoredToken(): void {
  localStorage.removeItem(TOKEN_STORAGE_KEY);
}

export function hasValidConnectionConfig(): boolean {
  const token = getStoredToken();
  if (!token) return false;
  if (isNativeApp()) {
    return Boolean(getServerUrl());
  }
  return true;
}

export function buildApiUrl(path: string): string {
  const serverUrl = getServerUrl();
  if (serverUrl) {
    return `${serverUrl}${path}`;
  }
  return path;
}

export function buildWsUrl(token: string, clientKind: 'mobile' | 'desktop' = 'mobile'): string {
  const serverUrl = getServerUrl();
  if (serverUrl) {
    const wsBase = serverUrl.replace(/^https:\/\//i, 'wss://').replace(/^http:\/\//i, 'ws://');
    return `${wsBase}/ws?token=${encodeURIComponent(token)}&client=${clientKind}`;
  }
  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${proto}//${window.location.host}/ws?token=${encodeURIComponent(token)}&client=${clientKind}`;
}

export class ApiError extends Error {
  constructor(
    public status: number,
    message: string
  ) {
    super(message);
  }
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const token = getStoredToken();
  const headers: Record<string, string> = {
    'X-Requested-With': 'XMLHttpRequest',
    ...(init.headers as Record<string, string> | undefined)
  };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (init.body && !headers['Content-Type']) {
    headers['Content-Type'] = 'application/json';
  }

  const res = await fetch(buildApiUrl(path), { ...init, headers });
  let data: unknown = null;
  try {
    data = await res.json();
  } catch {
    // ignore
  }
  if (!res.ok) {
    const msg =
      data && typeof data === 'object' && 'error' in data
        ? String((data as { error: unknown }).error)
        : `HTTP ${res.status}`;
    throw new ApiError(res.status, msg);
  }
  return data as T;
}

export const api = {
  getStatus: () =>
    request<{
      ok: boolean;
      uptimeSec: number;
      agents: AgentHealth[];
      activeRuns: ActiveRun[];
      pendingApprovals: PendingApproval[];
      allowedRoots: string[];
    }>('/api/status'),

  listDirs: (dirPath?: string) =>
    request<{
      ok: boolean;
      currentPath: string;
      parentPath: string | null;
      roots: string[];
      entries: DirEntry[];
    }>(`/api/fs/list${dirPath ? `?path=${encodeURIComponent(dirPath)}` : ''}`),

  listRooms: () => request<{ ok: boolean; rooms: Room[] }>('/api/rooms'),

  createRoom: (payload: { name: string; cwd: string; defaultAgent?: AgentId }) =>
    request<{ ok: boolean; room: Room }>('/api/rooms', {
      method: 'POST',
      body: JSON.stringify(payload)
    }),

  deleteRoom: (roomId: string) =>
    request<{ ok: boolean }>(`/api/rooms/${encodeURIComponent(roomId)}`, {
      method: 'DELETE'
    }),

  getRoomMessages: (roomId: string) =>
    request<{
      ok: boolean;
      room: Room;
      messages: ChatMessage[];
      arenas?: ArenaRun[];
      activeRuns: ActiveRun[];
      pendingApprovals: PendingApproval[];
    }>(`/api/rooms/${encodeURIComponent(roomId)}/messages`),

  applyArena: (arenaId: string, winner: AgentId) =>
    request<{ ok: boolean; arena: ArenaRun }>(`/api/arenas/${encodeURIComponent(arenaId)}/apply`, {
      method: 'POST',
      body: JSON.stringify({ winner })
    }),

  discardArena: (arenaId: string) =>
    request<{ ok: boolean; arena: ArenaRun }>(`/api/arenas/${encodeURIComponent(arenaId)}/discard`, {
      method: 'POST'
    }),

  getGit: (roomId: string) =>
    request<GitSummary & { ok: boolean }>(`/api/rooms/${encodeURIComponent(roomId)}/git`),

  getJournal: (roomId: string) =>
    request<{
      ok: boolean;
      exists: boolean;
      inProject: boolean;
      worklogPath: string;
      latestContextPath: string;
      content: string;
      codexThreadId: string | null;
      agyConversationId: string | null;
    }>(`/api/rooms/${encodeURIComponent(roomId)}/journal`),

  updateRoomCwd: (roomId: string, cwd: string) =>
    request<{ ok: boolean; room: Room }>(`/api/rooms/${encodeURIComponent(roomId)}/cwd`, {
      method: 'POST',
      body: JSON.stringify({ cwd })
    }),

  getPairing: () =>
    request<{
      ok: boolean;
      publicBase: string | null;
      tunnelLabel: string;
      localUrl: string;
      mobileUrl: string;
      qrSvg: string;
      updatedAt: number;
    }>('/api/pairing'),

  send: (
    roomId: string,
    payload: { target: AgentId; prompt: string; effort?: ReasoningEffortLevel; model?: string }
  ) =>
    request<{ ok: boolean; accepted: boolean }>(`/api/rooms/${encodeURIComponent(roomId)}/send`, {
      method: 'POST',
      body: JSON.stringify({ ...payload, async: true })
    }),

  handoff: (
    roomId: string,
    payload: { fromMessageId?: string; targetAgent: AgentId; instruction?: string }
  ) =>
    request<{ ok: boolean; accepted: boolean }>(`/api/rooms/${encodeURIComponent(roomId)}/handoff`, {
      method: 'POST',
      body: JSON.stringify({ ...payload, async: true })
    }),

  collab: (roomId: string, payload: { mode: CollabMode; prompt: string }) =>
    request<{ ok: boolean; accepted: boolean }>(`/api/rooms/${encodeURIComponent(roomId)}/collab`, {
      method: 'POST',
      body: JSON.stringify({ ...payload, async: true })
    }),

  stop: (roomId: string) =>
    request<{ ok: boolean; stopped: boolean }>(`/api/rooms/${encodeURIComponent(roomId)}/stop`, {
      method: 'POST'
    }),

  resolveApproval: (approvalId: string, decision: 'approve' | 'decline', scope: 'once' | 'session' = 'once') =>
    request<{ ok: boolean }>(`/api/approvals/${encodeURIComponent(approvalId)}`, {
      method: 'POST',
      body: JSON.stringify({ decision, scope })
    }),

  getRecentSessions: (agent: 'all' | 'codex' | 'antigravity' = 'all') =>
    request<{ ok: boolean; sessions: RecentSessionSummary[] }>(
      `/api/recent?agent=${encodeURIComponent(agent)}`
    ),

  openRecentCodex: (threadId: string) =>
    request<{ ok: boolean; room: Room; hydratedCount: number }>(
      `/api/recent/codex/${encodeURIComponent(threadId)}/open`,
      { method: 'POST', body: JSON.stringify({}) }
    ),

  openRecentAntigravity: (
    conversationId: string,
    opts: { source: 'desktop' | 'cli'; cwd?: string | null; title?: string }
  ) =>
    request<{ ok: boolean; room: Room; hydratedCount: number }>(
      `/api/recent/antigravity/${encodeURIComponent(conversationId)}/open`,
      { method: 'POST', body: JSON.stringify(opts) }
    ),

  getScreenSources: () =>
    request<{ ok: boolean; sources: ScreenSource[]; backend: string }>('/api/screen/sources'),

  controlWindow: (
    action: 'tile_ai' | 'focus_antigravity' | 'focus_codex' | 'focus_workbench' | 'hide_qr' | 'focus_window',
    hwnd?: number
  ) =>
    request<{
      ok: boolean;
      message: string;
      found?: { antigravity: boolean; codex: boolean; workbench?: boolean; qrHidden: number };
    }>('/api/screen/window', {
      method: 'POST',
      body: JSON.stringify({ action, hwnd })
    }),

  fetchScreenBlob: async (params: { sourceId: string; width: number; quality: number }): Promise<Blob> => {
    const token = getStoredToken();
    const qs = new URLSearchParams({
      source: params.sourceId,
      width: String(params.width),
      quality: String(params.quality),
      t: String(Date.now())
    });
    const res = await fetch(buildApiUrl(`/api/screen/capture?${qs.toString()}`), {
      headers: {
        'X-Requested-With': 'XMLHttpRequest',
        ...(token ? { Authorization: `Bearer ${token}` } : {})
      }
    });
    if (!res.ok) {
      let msg = `HTTP ${res.status}`;
      try {
        const err = (await res.json()) as { error?: string };
        if (err?.error) msg = err.error;
      } catch {
        // ignore
      }
      throw new ApiError(res.status, msg);
    }
    return res.blob();
  }
};

export interface BridgeWsController {
  close: () => void;
  reconnectNow: () => void;
}

export function createBridgeWebSocket(handlers: {
  clientKind?: 'mobile' | 'desktop';
  onEvent: (event: WsEvent) => void;
  onStateChange: (state: 'connected' | 'reconnecting' | 'unauthorized') => void;
}): BridgeWsController {
  let disposed = false;
  let ws: WebSocket | null = null;
  let retryTimer: number | null = null;
  let heartbeatTimer: number | null = null;
  let pongTimer: number | null = null;
  let lastActivityAt = Date.now();
  let attempt = 0;

  const clearTimers = () => {
    if (retryTimer !== null) {
      window.clearTimeout(retryTimer);
      retryTimer = null;
    }
    if (heartbeatTimer !== null) {
      window.clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
    if (pongTimer !== null) {
      window.clearTimeout(pongTimer);
      pongTimer = null;
    }
  };

  const clearPongTimer = () => {
    if (pongTimer !== null) {
      window.clearTimeout(pongTimer);
      pongTimer = null;
    }
  };

  const clearHeartbeatTimer = () => {
    if (heartbeatTimer !== null) {
      window.clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
  };

  const forceReconnect = (resetAttempt = true) => {
    if (disposed) return;
    clearTimers();
    if (resetAttempt) attempt = 0;
    const prev = ws;
    ws = null;
    if (prev) {
      try {
        prev.close();
      } catch {
        // ignore
      }
    }
    handlers.onStateChange('reconnecting');
    connect();
  };

  const sendPing = (timeoutMs: number) => {
    if (disposed || !ws || ws.readyState !== WebSocket.OPEN) return;
    try {
      ws.send(JSON.stringify({ type: 'ping', ts: Date.now() }));
    } catch {
      forceReconnect(true);
      return;
    }
    if (pongTimer === null) {
      pongTimer = window.setTimeout(() => {
        pongTimer = null;
        if (!disposed && Date.now() - lastActivityAt >= timeoutMs - 200) {
          forceReconnect(true);
        }
      }, timeoutMs);
    }
  };

  const connect = () => {
    if (disposed) return;
    const token = getStoredToken();
    if (!token || (isNativeApp() && !getServerUrl())) {
      handlers.onStateChange('unauthorized');
      return;
    }

    const url = buildWsUrl(token, handlers.clientKind || 'mobile');
    let socket: WebSocket;
    try {
      socket = new WebSocket(url);
      ws = socket;
    } catch {
      handlers.onStateChange('reconnecting');
      retryTimer = window.setTimeout(connect, 2500);
      return;
    }

    socket.onopen = () => {
      if (disposed || ws !== socket) return;
      attempt = 0;
      lastActivityAt = Date.now();
      clearPongTimer();
      clearHeartbeatTimer();
      heartbeatTimer = window.setInterval(() => {
        sendPing(8000);
      }, 15000);
      handlers.onStateChange('connected');
    };

    socket.onmessage = (evt) => {
      if (disposed || ws !== socket) return;
      lastActivityAt = Date.now();
      clearPongTimer();
      try {
        const parsed = JSON.parse(String(evt.data)) as WsEvent;
        handlers.onEvent(parsed);
      } catch {
        // ignore
      }
    };

    socket.onerror = () => {
      // handled by onclose
    };

    socket.onclose = (evt) => {
      if (disposed || ws !== socket) return;
      ws = null;
      clearHeartbeatTimer();
      clearPongTimer();
      if (evt.code === 1008) {
        handlers.onStateChange('unauthorized');
        return;
      }
      handlers.onStateChange('reconnecting');
      const delay = Math.min(10000, 1000 * Math.pow(1.5, attempt));
      attempt += 1;
      retryTimer = window.setTimeout(connect, delay);
    };
  };

  const handleWake = () => {
    if (disposed) return;
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      forceReconnect(true);
      return;
    }
    sendPing(3500);
  };

  const handleVisibilityChange = () => {
    if (document.visibilityState === 'visible') {
      handleWake();
    }
  };

  document.addEventListener('visibilitychange', handleVisibilityChange);
  window.addEventListener('focus', handleWake);
  window.addEventListener('online', handleWake);

  connect();

  return {
    reconnectNow: () => forceReconnect(true),
    close: () => {
      disposed = true;
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      window.removeEventListener('focus', handleWake);
      window.removeEventListener('online', handleWake);
      clearTimers();
      const prev = ws;
      ws = null;
      if (prev) {
        try {
          prev.close();
        } catch {
          // ignore
        }
      }
    }
  };
}
