import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import type { AgentHealth, AppConfig, ChatMessage, PendingApproval, ToolEvent } from '../types.js';

type RpcId = number | string;

interface PendingRpc {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

interface ActiveTurn {
  roomId: string;
  threadId: string;
  turnId: string | null;
  onTextDelta: (delta: string) => void;
  onThinkingDelta: (delta: string) => void;
  onToolEvent: (tool: ToolEvent) => void;
  onApproval: (approval: PendingApproval) => void;
  resolve: (result: {
    status: 'done' | 'stopped' | 'error';
    error?: string;
    turnId?: string;
    durationMs?: number;
    usage?: Record<string, unknown>;
    model?: string;
    effort?: string;
  }) => void;
  startedAt: number;
  settled: boolean;
  lastError?: string;
  model?: string;
  effort?: string;
}

interface StoredApproval {
  approval: PendingApproval;
  rpcId: RpcId;
  method: string;
  threadId: string;
  turnId: string;
}

export class CodexAdapter {
  private proc: ChildProcessWithoutNullStreams | null = null;
  private startPromise: Promise<void> | null = null;
  private stdoutBuf = '';
  private nextId = 1;
  private pendingRpcs = new Map<RpcId, PendingRpc>();
  private activeTurnsByThread = new Map<string, ActiveTurn>();
  private activeTurnsByRoom = new Map<string, ActiveTurn>();
  private pendingApprovals = new Map<string, StoredApproval>();
  private threadModels = new Map<string, { model?: string; effort?: string }>();
  private version: string | null = null;
  private authState: AgentHealth['authState'] = 'unknown';
  private authDetail: string | undefined;
  private lastStderr = '';

  constructor(
    private readonly config: AppConfig,
    private readonly onApprovalEvent: (type: 'required' | 'resolved', approval: PendingApproval) => void
  ) {}

  private canLaunch(): boolean {
    return Boolean(this.config.codexJsPath || this.config.codexCmdPath);
  }

  private spawnAppServer(): ChildProcessWithoutNullStreams {
    const baseEnv = {
      ...process.env,
      NO_COLOR: '1',
      PYTHONIOENCODING: 'utf-8'
    };

    if (this.config.codexJsPath && fs.existsSync(this.config.codexJsPath)) {
      return spawn(process.execPath, [this.config.codexJsPath, 'app-server', '--stdio'], {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        env: baseEnv
      });
    }

    if (this.config.codexCmdPath && fs.existsSync(this.config.codexCmdPath)) {
      return spawn('cmd.exe', ['/d', '/s', '/c', this.config.codexCmdPath, 'app-server', '--stdio'], {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        env: baseEnv
      });
    }

    throw new Error('Codex CLI not found. Please install @openai/codex.');
  }

  async ensureStarted(): Promise<void> {
    if (this.proc && !this.proc.killed && this.proc.exitCode === null) {
      if (this.startPromise) return this.startPromise;
      return;
    }

    if (this.startPromise) return this.startPromise;

    this.startPromise = (async () => {
      const proc = this.spawnAppServer();
      this.proc = proc;
      this.stdoutBuf = '';
      this.lastStderr = '';

      proc.stdout.setEncoding('utf8');
      proc.stderr.setEncoding('utf8');

      proc.stdout.on('data', (chunk: string) => {
        this.stdoutBuf += chunk;
        let idx: number;
        while ((idx = this.stdoutBuf.indexOf('\n')) !== -1) {
          const line = this.stdoutBuf.slice(0, idx).trim();
          this.stdoutBuf = this.stdoutBuf.slice(idx + 1);
          if (!line) continue;
          this.handleLine(line);
        }
      });

      proc.stderr.on('data', (chunk: string) => {
        this.lastStderr = (this.lastStderr + chunk).slice(-2000);
      });

      proc.on('exit', (code, signal) => {
        if (this.proc === proc) {
          this.proc = null;
          this.startPromise = null;
        }
        const errMsg = `codex app-server exited (code=${code}, signal=${signal})${this.lastStderr ? `: ${this.lastStderr.trim().slice(-300)}` : ''}`;
        for (const [id, pending] of this.pendingRpcs.entries()) {
          clearTimeout(pending.timer);
          pending.reject(new Error(errMsg));
          this.pendingRpcs.delete(id);
        }
        for (const turn of this.activeTurnsByThread.values()) {
          this.settleTurn(turn, { status: 'error', error: errMsg });
        }
        for (const stored of this.pendingApprovals.values()) {
          this.onApprovalEvent('resolved', stored.approval);
        }
        this.pendingApprovals.clear();
      });

      proc.on('error', (err) => {
        if (this.proc === proc) {
          this.proc = null;
          this.startPromise = null;
        }
        for (const turn of this.activeTurnsByThread.values()) {
          this.settleTurn(turn, { status: 'error', error: err.message });
        }
      });

      const initResult = (await this.sendRequest('initialize', {
        clientInfo: {
          name: 'agent-mobile-bridge',
          title: 'Agent Mobile Bridge',
          version: '1.0.0'
        },
        capabilities: {
          experimentalApi: true,
          requestAttestation: false
        }
      })) as { userAgent?: string; version?: string } | undefined;

      this.sendNotification('initialized', undefined);
      if (initResult?.userAgent) {
        const match = initResult.userAgent.match(/(\d+\.\d+\.\d+)/);
        this.version = match ? match[1] : initResult.userAgent;
      }

      // Check auth status using verified v2 RPC
      try {
        const authRes = (await this.sendRequest('getAuthStatus', { includeToken: false, refreshToken: false })) as
          | { authMethod?: string | null; requiresOpenaiAuth?: boolean }
          | undefined;
        if (authRes?.authMethod) {
          this.authState = 'ready';
          this.authDetail = `已登录 (${authRes.authMethod})`;
        } else if (authRes?.requiresOpenaiAuth) {
          this.authState = 'auth_required';
          this.authDetail = '请在电脑终端运行 codex login';
        } else {
          this.authState = 'ready';
        }
      } catch {
        // Fallback: try account/read
        try {
          const acc = (await this.sendRequest('account/read', { refreshToken: false })) as
            | { account?: { type?: string; email?: string } | null; requiresOpenaiAuth?: boolean }
            | undefined;
          if (acc?.account) {
            this.authState = 'ready';
            this.authDetail = acc.account.email ? `${acc.account.type} (${acc.account.email})` : acc.account.type;
          } else if (acc?.requiresOpenaiAuth) {
            this.authState = 'auth_required';
            this.authDetail = '请在电脑终端运行 codex login';
          } else {
            this.authState = 'unknown';
          }
        } catch {
          this.authState = 'unknown';
        }
      }
    })();

    try {
      await this.startPromise;
    } catch (err) {
      this.startPromise = null;
      throw err;
    }
  }

  private writeJson(obj: unknown): void {
    if (!this.proc || !this.proc.stdin.writable) {
      throw new Error('codex app-server stdin is not writable');
    }
    this.proc.stdin.write(JSON.stringify(obj) + '\n', 'utf8');
  }

  private sendNotification(method: string, params: unknown): void {
    const msg: Record<string, unknown> = { jsonrpc: '2.0', method };
    if (params !== undefined) msg.params = params;
    this.writeJson(msg);
  }

  private sendRequest(method: string, params: unknown, timeoutMs = 45000): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const id = this.nextId++;
      const timer = setTimeout(() => {
        this.pendingRpcs.delete(id);
        reject(new Error(`codex RPC timeout: ${method}`));
      }, timeoutMs);
      this.pendingRpcs.set(id, { resolve, reject, timer });
      try {
        const msg: Record<string, unknown> = { jsonrpc: '2.0', id, method };
        if (params !== undefined) msg.params = params;
        this.writeJson(msg);
      } catch (err) {
        clearTimeout(timer);
        this.pendingRpcs.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private sendResponse(id: RpcId, result: unknown): void {
    this.writeJson({ jsonrpc: '2.0', id, result });
  }

  private handleLine(line: string): void {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }

    const hasId = Object.prototype.hasOwnProperty.call(msg, 'id') && msg.id !== undefined && msg.id !== null;
    const hasMethod = typeof msg.method === 'string';

    // Response to our request
    if (hasId && !hasMethod) {
      const id = msg.id as RpcId;
      const pending = this.pendingRpcs.get(id);
      if (!pending) return;
      clearTimeout(pending.timer);
      this.pendingRpcs.delete(id);
      if (msg.error) {
        const errObj = msg.error as { message?: string; code?: number };
        pending.reject(new Error(errObj.message || JSON.stringify(errObj)));
      } else {
        pending.resolve(msg.result);
      }
      return;
    }

    // Server-initiated request (approvals, user input, etc.)
    if (hasId && hasMethod) {
      this.handleServerRequest(msg.id as RpcId, msg.method as string, (msg.params || {}) as Record<string, unknown>);
      return;
    }

    // Server notification
    if (hasMethod) {
      this.handleNotification(msg.method as string, (msg.params || {}) as Record<string, unknown>);
    }
  }

  private handleServerRequest(rpcId: RpcId, method: string, params: Record<string, unknown>): void {
    const threadId = typeof params.threadId === 'string' ? params.threadId : '';
    const turnId = typeof params.turnId === 'string' ? params.turnId : '';
    const turn = this.activeTurnsByThread.get(threadId);
    const roomId = turn?.roomId || '';

    if (method === 'item/commandExecution/requestApproval' || method === 'execCommandApproval') {
      const approval: PendingApproval = {
        id: `apr_${crypto.randomBytes(6).toString('hex')}`,
        roomId,
        agent: 'codex',
        kind: 'command',
        title: 'Codex 请求执行命令',
        command: typeof params.command === 'string' ? params.command : JSON.stringify(params.command || ''),
        cwd: typeof params.cwd === 'string' ? params.cwd : undefined,
        reason: typeof params.reason === 'string' ? params.reason : undefined,
        canAcceptForSession: true,
        createdAt: Date.now()
      };
      this.pendingApprovals.set(approval.id, { approval, rpcId, method, threadId, turnId });
      turn?.onApproval(approval);
      this.onApprovalEvent('required', approval);
      return;
    }

    if (method === 'item/fileChange/requestApproval' || method === 'applyPatchApproval') {
      const approval: PendingApproval = {
        id: `apr_${crypto.randomBytes(6).toString('hex')}`,
        roomId,
        agent: 'codex',
        kind: 'file_change',
        title: 'Codex 请求修改文件',
        reason: typeof params.reason === 'string' ? params.reason : undefined,
        grantRoot: typeof params.grantRoot === 'string' ? params.grantRoot : undefined,
        canAcceptForSession: true,
        createdAt: Date.now()
      };
      this.pendingApprovals.set(approval.id, { approval, rpcId, method, threadId, turnId });
      turn?.onApproval(approval);
      this.onApprovalEvent('required', approval);
      return;
    }

    if (method === 'item/permissions/requestApproval') {
      const approval: PendingApproval = {
        id: `apr_${crypto.randomBytes(6).toString('hex')}`,
        roomId,
        agent: 'codex',
        kind: 'permissions',
        title: 'Codex 请求额外权限',
        description: JSON.stringify(params.permissions || params, null, 2),
        reason: typeof params.reason === 'string' ? params.reason : undefined,
        canAcceptForSession: false,
        createdAt: Date.now()
      };
      this.pendingApprovals.set(approval.id, { approval, rpcId, method, threadId, turnId });
      turn?.onApproval(approval);
      this.onApprovalEvent('required', approval);
      return;
    }

    // Unsupported server request: reply safely with empty error/cancel so server never hangs
    this.writeJson({
      jsonrpc: '2.0',
      id: rpcId,
      error: { code: -32601, message: `Method not supported by mobile bridge: ${method}` }
    });
  }

  resolveApproval(approvalId: string, decision: 'approve' | 'decline', scope: 'once' | 'session' = 'once'): boolean {
    const stored = this.pendingApprovals.get(approvalId);
    if (!stored) return false;
    this.pendingApprovals.delete(approvalId);

    const { rpcId, method, approval } = stored;
    try {
      if (method === 'item/commandExecution/requestApproval') {
        const d = decision === 'approve' ? (scope === 'session' ? 'acceptForSession' : 'accept') : 'decline';
        this.sendResponse(rpcId, { decision: d });
      } else if (method === 'item/fileChange/requestApproval') {
        const d = decision === 'approve' ? (scope === 'session' ? 'acceptForSession' : 'accept') : 'decline';
        this.sendResponse(rpcId, { decision: d });
      } else if (method === 'execCommandApproval' || method === 'applyPatchApproval') {
        const d = decision === 'approve' ? (scope === 'session' ? 'approved_for_session' : 'approved') : 'denied';
        this.sendResponse(rpcId, { decision: d });
      } else if (method === 'item/permissions/requestApproval') {
        this.sendResponse(rpcId, {
          permissions: decision === 'approve' ? {} : {},
          scope: scope === 'session' ? 'session' : 'turn'
        });
      }
    } catch {
      // process may have exited
    }

    this.onApprovalEvent('resolved', approval);
    return true;
  }

  getPendingApprovals(roomId?: string): PendingApproval[] {
    const all = Array.from(this.pendingApprovals.values()).map((s) => s.approval);
    return roomId ? all.filter((a) => a.roomId === roomId) : all;
  }

  private handleNotification(method: string, params: Record<string, unknown>): void {
    const threadId = typeof params.threadId === 'string' ? params.threadId : '';
    const turn = this.activeTurnsByThread.get(threadId);
    if (!turn) return;

    if (method === 'item/agentMessage/delta') {
      const delta = typeof params.delta === 'string' ? params.delta : '';
      if (delta) turn.onTextDelta(delta);
      return;
    }

    if (method === 'item/reasoning/textDelta' || method === 'item/reasoning/summaryTextDelta') {
      const delta = typeof params.delta === 'string' ? params.delta : '';
      if (delta) turn.onThinkingDelta(delta);
      return;
    }

    if (method === 'item/plan/delta') {
      const delta = typeof params.delta === 'string' ? params.delta : '';
      if (delta) turn.onThinkingDelta(delta);
      return;
    }

    if (method === 'item/commandExecution/outputDelta') {
      const itemId = typeof params.itemId === 'string' ? params.itemId : 'cmd';
      const delta = typeof params.delta === 'string' ? params.delta : '';
      if (delta) {
        turn.onToolEvent({
          id: itemId,
          name: 'command',
          title: '执行命令',
          output: delta,
          status: 'running',
          startedAt: Date.now()
        });
      }
      return;
    }

    if (method === 'item/started' || method === 'item/completed') {
      const item = (params.item || {}) as Record<string, unknown>;
      const type = typeof item.type === 'string' ? item.type : '';
      const id = typeof item.id === 'string' ? item.id : `item_${Date.now()}`;
      const completed = method === 'item/completed';

      if (type === 'commandExecution') {
        const command = typeof item.command === 'string' ? item.command : '';
        const statusRaw = typeof item.status === 'string' ? item.status : completed ? 'completed' : 'running';
        const status: ToolEvent['status'] =
          statusRaw === 'failed' || statusRaw === 'declined'
            ? (statusRaw as ToolEvent['status'])
            : completed
              ? 'completed'
              : 'running';
        turn.onToolEvent({
          id,
          name: 'command',
          title: command ? `$ ${command.slice(0, 120)}` : '执行命令',
          input: command,
          output: typeof item.aggregatedOutput === 'string' ? item.aggregatedOutput : undefined,
          status,
          exitCode: typeof item.exitCode === 'number' ? item.exitCode : null,
          startedAt: Date.now(),
          completedAt: completed ? Date.now() : undefined
        });
        return;
      }

      if (type === 'fileChange') {
        const changes = Array.isArray(item.changes) ? (item.changes as Array<Record<string, unknown>>) : [];
        const paths = changes
          .map((c) => (typeof c.path === 'string' ? c.path : ''))
          .filter(Boolean)
          .slice(0, 6);
        const diffSummary = changes
          .map((c) => {
            const p = typeof c.path === 'string' ? c.path : '';
            const diff = typeof c.diff === 'string' ? c.diff.slice(0, 800) : '';
            return diff ? `--- ${p}\n${diff}` : p;
          })
          .filter(Boolean)
          .join('\n\n');
        turn.onToolEvent({
          id,
          name: 'file_change',
          title: paths.length > 0 ? `修改文件: ${paths.join(', ')}` : '修改文件',
          input: diffSummary,
          status: completed ? 'completed' : 'running',
          startedAt: Date.now(),
          completedAt: completed ? Date.now() : undefined
        });
        return;
      }

      if (type === 'mcpToolCall') {
        const server = typeof item.server === 'string' ? item.server : '';
        const tool = typeof item.tool === 'string' ? item.tool : '';
        turn.onToolEvent({
          id,
          name: 'mcp',
          title: `MCP: ${server}/${tool}`,
          input: item.arguments ? JSON.stringify(item.arguments).slice(0, 1000) : undefined,
          output: item.result ? JSON.stringify(item.result).slice(0, 1500) : undefined,
          status: completed ? (item.error ? 'failed' : 'completed') : 'running',
          startedAt: Date.now(),
          completedAt: completed ? Date.now() : undefined
        });
        return;
      }

      if (type === 'webSearch') {
        const query = typeof item.query === 'string' ? item.query : '网页搜索';
        turn.onToolEvent({
          id,
          name: 'web_search',
          title: `搜索: ${query.slice(0, 80)}`,
          status: completed ? 'completed' : 'running',
          startedAt: Date.now(),
          completedAt: completed ? Date.now() : undefined
        });
      }
      return;
    }

    if (method === 'model/rerouted') {
      const toModel = typeof params.toModel === 'string' ? params.toModel : undefined;
      if (toModel && threadId) {
        const prev = this.threadModels.get(threadId) || {};
        this.threadModels.set(threadId, { ...prev, model: toModel });
        turn.model = toModel;
      }
      return;
    }

    if (method === 'error') {
      const errObj = params.error as { message?: string } | undefined;
      if (errObj?.message) {
        turn.lastError = errObj.message;
      }
      return;
    }

    if (method === 'turn/started') {
      const t = params.turn as { id?: string } | undefined;
      if (t?.id) turn.turnId = t.id;
      return;
    }

    if (method === 'turn/completed') {
      const t = params.turn as {
        id?: string;
        status?: string;
        error?: { message?: string } | null;
        durationMs?: number | null;
      } | undefined;
      const statusRaw = t?.status || 'completed';
      const durationMs = typeof t?.durationMs === 'number' ? t.durationMs : Date.now() - turn.startedAt;
      if (statusRaw === 'interrupted') {
        this.settleTurn(turn, { status: 'stopped', turnId: t?.id, durationMs });
      } else if (statusRaw === 'failed') {
        this.settleTurn(turn, {
          status: 'error',
          error: t?.error?.message || turn.lastError || 'Codex turn failed',
          turnId: t?.id,
          durationMs
        });
      } else {
        this.settleTurn(turn, { status: 'done', turnId: t?.id, durationMs });
      }
    }
  }

  private settleTurn(
    turn: ActiveTurn,
    result: { status: 'done' | 'stopped' | 'error'; error?: string; turnId?: string; durationMs?: number }
  ): void {
    if (turn.settled) return;
    turn.settled = true;
    this.activeTurnsByThread.delete(turn.threadId);
    if (this.activeTurnsByRoom.get(turn.roomId) === turn) {
      this.activeTurnsByRoom.delete(turn.roomId);
    }
    // Clean any pending approvals tied to this turn
    for (const [id, stored] of this.pendingApprovals.entries()) {
      if (stored.threadId === turn.threadId) {
        this.pendingApprovals.delete(id);
        this.onApprovalEvent('resolved', stored.approval);
      }
    }
    turn.resolve({
      ...result,
      model: turn.model ?? this.threadModels.get(turn.threadId)?.model,
      effort: turn.effort ?? this.threadModels.get(turn.threadId)?.effort
    });
  }

  async ensureThread(cwd: string, existingThreadId: string | null): Promise<string> {
    await this.ensureStarted();

    const recordThreadMeta = (thread?: Record<string, unknown>) => {
      const id = typeof thread?.id === 'string' ? thread.id : '';
      if (!id) return;
      const model = typeof thread?.model === 'string' ? thread.model : undefined;
      const effort = typeof thread?.reasoningEffort === 'string' ? thread.reasoningEffort : undefined;
      this.threadModels.set(id, { model, effort });
    };

    if (existingThreadId) {
      try {
        const res = (await this.sendRequest('thread/resume', {
          threadId: existingThreadId,
          cwd,
          approvalPolicy: this.config.codexApprovalPolicy,
          sandbox: this.config.codexSandbox,
          excludeTurns: true
        })) as { thread?: Record<string, unknown> };
        if (res?.thread?.id) {
          recordThreadMeta(res.thread);
          return String(res.thread.id);
        }
      } catch {
        // Fall through to creating a fresh thread if old thread cannot be resumed
      }
    }

    const res = (await this.sendRequest('thread/start', {
      cwd,
      approvalPolicy: this.config.codexApprovalPolicy,
      sandbox: this.config.codexSandbox,
      threadSource: 'user'
    })) as { thread?: Record<string, unknown> };

    if (!res?.thread?.id) {
      throw new Error('Codex thread/start did not return thread.id');
    }
    recordThreadMeta(res.thread);
    return String(res.thread.id);
  }

  async runTurn(params: {
    roomId: string;
    cwd: string;
    prompt: string;
    existingThreadId: string | null;
    readOnly?: boolean;
    model?: string;
    effort?: 'low' | 'medium' | 'high' | 'xhigh';
    onThreadId: (threadId: string) => void;
    onTextDelta: (delta: string) => void;
    onThinkingDelta: (delta: string) => void;
    onToolEvent: (tool: ToolEvent) => void;
    onApproval: (approval: PendingApproval) => void;
  }): Promise<{
    threadId: string;
    turnId?: string;
    status: 'done' | 'stopped' | 'error';
    error?: string;
    durationMs?: number;
    model?: string;
    effort?: string;
  }> {
    const threadId = await this.ensureThread(params.cwd, params.existingThreadId);
    params.onThreadId(threadId);
    const meta = this.threadModels.get(threadId) || {};

    const sandboxPolicy = params.readOnly
      ? { type: 'readOnly', access: { type: 'fullAccess' }, networkAccess: false }
      : undefined;

    return new Promise((resolve) => {
      const turn: ActiveTurn = {
        roomId: params.roomId,
        threadId,
        turnId: null,
        onTextDelta: params.onTextDelta,
        onThinkingDelta: params.onThinkingDelta,
        onToolEvent: params.onToolEvent,
        onApproval: params.onApproval,
        startedAt: Date.now(),
        settled: false,
        model: params.model || meta.model,
        effort: params.effort || meta.effort,
        resolve: (res) => resolve({ threadId, ...res })
      };

      this.activeTurnsByThread.set(threadId, turn);
      this.activeTurnsByRoom.set(params.roomId, turn);

      const turnParams: Record<string, unknown> = {
        threadId,
        cwd: params.cwd,
        approvalPolicy: params.readOnly ? 'never' : this.config.codexApprovalPolicy,
        input: [
          {
            type: 'text',
            text: params.prompt,
            text_elements: []
          }
        ]
      };
      if (sandboxPolicy) turnParams.sandboxPolicy = sandboxPolicy;
      if (params.model) turnParams.model = params.model;
      if (params.effort) turnParams.effort = params.effort;

      this.sendRequest('turn/start', turnParams, 60000)
        .then((res) => {
          const r = res as { turn?: { id?: string } } | undefined;
          if (r?.turn?.id && !turn.turnId) {
            turn.turnId = r.turn.id;
          }
        })
        .catch((err) => {
          this.settleTurn(turn, {
            status: 'error',
            error: err instanceof Error ? err.message : String(err),
            durationMs: Date.now() - turn.startedAt
          });
        });
    });
  }

  async listThreads(limit = 20): Promise<Array<{
    id: string;
    title: string;
    preview: string;
    cwd: string;
    updatedAt: number;
    createdAt: number;
  }>> {
    await this.ensureStarted();
    const res = (await this.sendRequest('thread/list', {
      limit,
      sortKey: 'updated_at',
      sortDirection: 'desc',
      archived: false
    }, 15000)) as { data?: Array<Record<string, unknown>> } | undefined;

    const rows = Array.isArray(res?.data) ? res!.data : [];
    const toMs = (v: unknown): number => {
      const n = typeof v === 'number' ? v : 0;
      if (!n) return Date.now();
      return n < 1e12 ? Math.floor(n * 1000) : Math.floor(n);
    };

    return rows
      .filter((t) => typeof t.id === 'string' && t.id)
      .map((t) => {
        const name = typeof t.name === 'string' ? t.name.trim() : '';
        const preview = typeof t.preview === 'string' ? t.preview.trim() : '';
        const cwd =
          typeof t.cwd === 'string'
            ? t.cwd
            : Array.isArray(t.environments) && t.environments[0] && typeof (t.environments[0] as Record<string, unknown>).cwd === 'string'
              ? String((t.environments[0] as Record<string, unknown>).cwd)
              : '';
        return {
          id: String(t.id),
          title: (name || preview || 'Codex 会话').replace(/\s+/g, ' ').slice(0, 65),
          preview: preview.replace(/\s+/g, ' ').slice(0, 140),
          cwd,
          updatedAt: toMs(t.updatedAt ?? t.recencyAt ?? t.createdAt),
          createdAt: toMs(t.createdAt)
        };
      });
  }

  async readThreadHistory(threadId: string, roomId: string): Promise<{
    title: string;
    cwd: string;
    messages: Array<Omit<ChatMessage, 'id' | 'createdAt' | 'updatedAt'>>;
  }> {
    await this.ensureStarted();
    const res = (await this.sendRequest('thread/read', {
      threadId,
      includeTurns: true
    }, 20000)) as { thread?: Record<string, unknown> } | undefined;

    const thread = res?.thread || {};
    const name = typeof thread.name === 'string' ? thread.name.trim() : '';
    const preview = typeof thread.preview === 'string' ? thread.preview.trim() : '';
    const cwd =
      typeof thread.cwd === 'string'
        ? thread.cwd
        : Array.isArray(thread.environments) && thread.environments[0] && typeof (thread.environments[0] as Record<string, unknown>).cwd === 'string'
          ? String((thread.environments[0] as Record<string, unknown>).cwd)
          : '';
    const title = (name || preview || 'Codex 会话').replace(/\s+/g, ' ').slice(0, 48);

    const turns = Array.isArray(thread.turns) ? (thread.turns as Array<Record<string, unknown>>) : [];
    const collected: Array<Omit<ChatMessage, 'id' | 'createdAt' | 'updatedAt'>> = [];

    for (const turn of turns) {
      const items = Array.isArray(turn.items) ? (turn.items as Array<Record<string, unknown>>) : [];
      let pendingThinking = '';
      let pendingTools: ToolEvent[] = [];

      for (const item of items) {
        const type = typeof item.type === 'string' ? item.type : '';
        if (type === 'userMessage') {
          const contentArr = Array.isArray(item.content) ? (item.content as Array<Record<string, unknown>>) : [];
          const text = contentArr
            .filter((c) => c.type === 'text' && typeof c.text === 'string')
            .map((c) => String(c.text))
            .join('\n')
            .trim();
          if (text) {
            collected.push({
              roomId,
              role: 'user',
              kind: 'chat',
              agent: 'codex',
              content: text,
              thinking: '',
              tools: [],
              status: 'done',
              meta: { threadId }
            });
          }
          continue;
        }

        if (type === 'reasoning') {
          const summary = Array.isArray(item.summary) ? item.summary.map(String).join('\n') : '';
          const content = Array.isArray(item.content) ? item.content.map(String).join('\n') : '';
          const chunk = [summary, content].filter(Boolean).join('\n').trim();
          if (chunk) pendingThinking += (pendingThinking ? '\n' : '') + chunk;
          continue;
        }

        if (type === 'commandExecution') {
          const cmd = typeof item.command === 'string' ? item.command : '';
          pendingTools.push({
            id: typeof item.id === 'string' ? item.id : `cmd_${pendingTools.length}`,
            name: 'command',
            title: cmd ? `$ ${cmd.slice(0, 120)}` : '执行命令',
            input: cmd,
            output: typeof item.aggregatedOutput === 'string' ? item.aggregatedOutput.slice(0, 2000) : undefined,
            status: item.status === 'failed' ? 'failed' : 'completed',
            exitCode: typeof item.exitCode === 'number' ? item.exitCode : null,
            startedAt: Date.now(),
            completedAt: Date.now()
          });
          continue;
        }

        if (type === 'fileChange') {
          const changes = Array.isArray(item.changes) ? (item.changes as Array<Record<string, unknown>>) : [];
          const paths = changes.map((c) => (typeof c.path === 'string' ? c.path : '')).filter(Boolean).slice(0, 6);
          pendingTools.push({
            id: typeof item.id === 'string' ? item.id : `fc_${pendingTools.length}`,
            name: 'file_change',
            title: paths.length ? `修改文件: ${paths.join(', ')}` : '修改文件',
            status: 'completed',
            startedAt: Date.now(),
            completedAt: Date.now()
          });
          continue;
        }

        if (type === 'agentMessage') {
          const text = typeof item.text === 'string' ? item.text.trim() : '';
          if (text || pendingTools.length > 0) {
            collected.push({
              roomId,
              role: 'assistant',
              kind: 'chat',
              agent: 'codex',
              content: text,
              thinking: pendingThinking,
              tools: pendingTools,
              status: 'done',
              meta: { threadId }
            });
            pendingThinking = '';
            pendingTools = [];
          }
        }
      }

      if (pendingTools.length > 0 || pendingThinking) {
        collected.push({
          roomId,
          role: 'assistant',
          kind: 'chat',
          agent: 'codex',
          content: '',
          thinking: pendingThinking,
          tools: pendingTools,
          status: 'done',
          meta: { threadId }
        });
      }
    }

    return {
      title,
      cwd,
      messages: collected.slice(-60)
    };
  }

  async stopRoom(roomId: string): Promise<boolean> {
    const turn = this.activeTurnsByRoom.get(roomId);
    if (!turn || turn.settled) return false;

    if (turn.turnId) {
      try {
        await this.sendRequest('turn/interrupt', {
          threadId: turn.threadId,
          turnId: turn.turnId
        }, 8000);
        return true;
      } catch {
        // fall through to manual settle
      }
    }
    this.settleTurn(turn, { status: 'stopped', durationMs: Date.now() - turn.startedAt });
    return true;
  }

  async getHealth(): Promise<AgentHealth> {
    const installed = this.canLaunch();
    if (!installed) {
      return {
        id: 'codex',
        label: 'Codex',
        installed: false,
        authState: 'error',
        binaryPath: null,
        detail: '未检测到 @openai/codex，请运行 npm install -g @openai/codex',
        running: false
      };
    }

    if (this.authState === 'unknown') {
      try {
        await this.ensureStarted();
      } catch (err) {
        return {
          id: 'codex',
          label: 'Codex',
          installed: true,
          authState: 'error',
          binaryPath: this.config.codexJsPath || this.config.codexCmdPath,
          detail: err instanceof Error ? err.message : String(err),
          running: false
        };
      }
    }

    return {
      id: 'codex',
      label: 'Codex',
      installed: true,
      authState: this.authState,
      binaryPath: this.config.codexJsPath || this.config.codexCmdPath,
      version: this.version,
      detail: this.authDetail,
      running: this.activeTurnsByRoom.size > 0
    };
  }

  dispose(): void {
    if (this.proc && !this.proc.killed) {
      try {
        this.proc.kill();
      } catch {
        // ignore
      }
    }
    this.proc = null;
  }
}
