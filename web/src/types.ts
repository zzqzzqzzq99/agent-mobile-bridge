export type AgentId = 'codex' | 'antigravity';
export type ReasoningEffortLevel = 'default' | 'low' | 'medium' | 'high' | 'xhigh';
export type MessageRole = 'user' | 'assistant' | 'system';
export type MessageKind = 'chat' | 'handoff' | 'notice' | 'error';
export type CollabMode = 'plan_build' | 'build_review' | 'compare' | 'auto_review_loop' | 'worktree_arena';
export type ToolStatus = 'running' | 'completed' | 'failed' | 'declined';

export interface ToolEvent {
  id: string;
  name: string;
  title: string;
  input?: string;
  output?: string;
  status: ToolStatus;
  exitCode?: number | null;
  startedAt: number;
  completedAt?: number;
}

export interface ChatMessage {
  id: string;
  roomId: string;
  role: MessageRole;
  kind: MessageKind;
  agent?: AgentId;
  content: string;
  thinking: string;
  tools: ToolEvent[];
  status: 'streaming' | 'done' | 'error' | 'stopped';
  meta?: {
    fromAgent?: AgentId;
    toAgent?: AgentId;
    collabMode?: CollabMode;
    durationMs?: number;
    usage?: Record<string, unknown>;
    error?: string;
    threadId?: string;
    turnId?: string;
    conversationId?: string;
    model?: string;
    effort?: string;
    syncedCount?: number;
  };
  createdAt: number;
  updatedAt: number;
}

export interface Room {
  id: string;
  name: string;
  cwd: string;
  codexThreadId: string | null;
  agyConversationId: string | null;
  codexSyncedMessageId?: string | null;
  agySyncedMessageId?: string | null;
  defaultAgent: AgentId;
  createdAt: number;
  updatedAt: number;
  lastMessagePreview?: string;
}

export interface PendingApproval {
  id: string;
  roomId: string;
  agent: AgentId;
  kind: 'command' | 'file_change' | 'permissions' | 'other';
  title: string;
  description?: string;
  command?: string;
  cwd?: string;
  reason?: string;
  grantRoot?: string;
  canAcceptForSession: boolean;
  createdAt: number;
}

export interface AgentHealth {
  id: AgentId;
  label: string;
  installed: boolean;
  authState: 'ready' | 'auth_required' | 'unknown' | 'error';
  binaryPath: string | null;
  version?: string | null;
  detail?: string;
  running: boolean;
}

export interface ActiveRun {
  roomId: string;
  agent: AgentId;
  messageId: string;
  startedAt: number;
}

export interface DirEntry {
  name: string;
  path: string;
  isGitRepo: boolean;
}

export interface GitSummary {
  isGitRepo: boolean;
  branch: string;
  status: string;
  diffStat: string;
  diff: string;
  truncated: boolean;
  error?: string;
}

export interface ScreenSource {
  id: string;
  kind: 'monitor' | 'window';
  title: string;
  appName?: string;
  width: number;
  height: number;
  priority: number;
}

export interface RecentSessionSummary {
  id: string;
  agent: AgentId;
  source: 'desktop' | 'cli';
  title: string;
  preview: string;
  cwd: string | null;
  updatedAt: number;
  resumableNatively: boolean;
  messageCount?: number;
}

export interface ArenaBranchMetrics {
  agent: AgentId;
  branch: string;
  worktreePath: string;
  status: 'running' | 'done' | 'error' | 'stopped';
  model?: string;
  durationMs?: number;
  filesChanged: number;
  insertions: number;
  deletions: number;
  diffStat: string;
  diff: string;
  summary: string;
  error?: string;
}

export interface ArenaRun {
  id: string;
  roomId: string;
  repoCwd: string;
  baseBranch: string;
  baseSha: string;
  prompt: string;
  status: 'running' | 'ready' | 'merged' | 'discarded' | 'error';
  winner?: AgentId;
  mergeMessage?: string;
  error?: string;
  codex: ArenaBranchMetrics;
  antigravity: ArenaBranchMetrics;
  createdAt: number;
  updatedAt: number;
}

export interface WsEvent {
  type:
    | 'connected'
    | 'message_created'
    | 'message_updated'
    | 'stream_delta'
    | 'thinking_delta'
    | 'tool_event'
    | 'turn_done'
    | 'turn_error'
    | 'approval_required'
    | 'approval_resolved'
    | 'room_updated'
    | 'room_deleted'
    | 'runs_updated'
    | 'arena_updated'
    | 'status_update'
    | 'client_connected'
    | 'pong';
  roomId?: string;
  payload: unknown;
  ts: number;
}
