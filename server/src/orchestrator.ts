import crypto from 'node:crypto';
import type { AgyAdapter } from './adapters/agyAdapter.js';
import type { CodexAdapter } from './adapters/codexAdapter.js';
import { recordTurnToProjectJournal } from './projectJournal.js';
import type { Store } from './store.js';
import type { ActiveRun, AgentId, ArenaRun, ChatMessage, CollabMode, ReasoningEffortLevel, Room, ToolEvent, WsEvent } from './types.js';
import { getHandoffGitSnippet, withWorkspaceLock } from './workspace.js';
import { applyArenaWinner, cleanupArenaWorktrees, collectWorktreeMetrics, prepareArenaWorktrees } from './worktreeArena.js';

export type BroadcastFn = (event: WsEvent) => void;
export type CodexLike = Pick<CodexAdapter, 'runTurn' | 'stopRoom'>;
export type AgyLike = Pick<AgyAdapter, 'runTurn' | 'stopRoom'>;

export function parseReviewVerdict(text: string): 'approved' | 'changes_requested' | 'unknown' {
  if (!text) return 'unknown';
  if (/VERDICT\s*[:：]\s*APPROVED\b/i.test(text)) return 'approved';
  if (/VERDICT\s*[:：]\s*CHANGES_REQUESTED\b/i.test(text)) return 'changes_requested';
  if (/审查通过|无明显问题|可以合入|LGTM\b/i.test(text) && !/需要修改|待修复|严重问题|Bug/i.test(text)) {
    return 'approved';
  }
  if (/待修复|需要修改|存在.*Bug|建议修复/i.test(text)) {
    return 'changes_requested';
  }
  return 'unknown';
}

function upsertTool(list: ToolEvent[], tool: ToolEvent): void {
  const existing = list.find((t) => t.id === tool.id);
  if (!existing) {
    list.push({ ...tool });
    return;
  }
  if (tool.title && tool.title !== '执行命令') existing.title = tool.title;
  if (tool.input) existing.input = tool.input;
  if (tool.output) {
    // Delta outputs append if running command output, otherwise replace when completed
    if (tool.status === 'running' && existing.output && !tool.completedAt) {
      existing.output = (existing.output + tool.output).slice(-8000);
    } else {
      existing.output = tool.output.slice(-8000);
    }
  }
  existing.status = tool.status;
  if (tool.exitCode !== undefined) existing.exitCode = tool.exitCode;
  if (tool.completedAt) existing.completedAt = tool.completedAt;
}

export class Orchestrator {
  private activeRuns = new Map<string, ActiveRun[]>();
  private cancelledCollabRooms = new Set<string>();

  constructor(
    private readonly store: Store,
    private readonly codex: CodexLike,
    private readonly agy: AgyLike,
    private readonly broadcast: BroadcastFn
  ) {}

  getActiveRuns(roomId?: string): ActiveRun[] {
    if (roomId) return [...(this.activeRuns.get(roomId) || [])];
    const all: ActiveRun[] = [];
    for (const list of this.activeRuns.values()) {
      all.push(...list);
    }
    return all;
  }

  private addActiveRun(run: ActiveRun): void {
    const list = this.activeRuns.get(run.roomId) || [];
    list.push(run);
    this.activeRuns.set(run.roomId, list);
    this.broadcast({ type: 'runs_updated', roomId: run.roomId, payload: this.getActiveRuns(run.roomId), ts: Date.now() });
  }

  private removeActiveRun(roomId: string, messageId: string): void {
    const list = (this.activeRuns.get(roomId) || []).filter((r) => r.messageId !== messageId);
    if (list.length > 0) this.activeRuns.set(roomId, list);
    else this.activeRuns.delete(roomId);
    this.broadcast({ type: 'runs_updated', roomId, payload: this.getActiveRuns(roomId), ts: Date.now() });
  }

  detectMentionTarget(prompt: string, fallback: AgentId): { target: AgentId; cleanPrompt: string } {
    const trimmed = prompt.trim();
    const codexMatch = trimmed.match(/^@codex\b[:：,\s]*/i);
    if (codexMatch) {
      return { target: 'codex', cleanPrompt: trimmed.slice(codexMatch[0].length).trim() || trimmed };
    }
    const agyMatch = trimmed.match(/^@(agy|antigravity)\b[:：,\s]*/i);
    if (agyMatch) {
      return { target: 'antigravity', cleanPrompt: trimmed.slice(agyMatch[0].length).trim() || trimmed };
    }
    return { target: fallback, cleanPrompt: trimmed };
  }

  private async buildCrossAgentDeltaContext(
    room: Room,
    target: AgentId,
    messagesBeforeCurrent: ChatMessage[]
  ): Promise<{ prefixText: string; syncedCount: number }> {
    const lastSeenId = target === 'codex' ? room.codexSyncedMessageId : room.agySyncedMessageId;
    const meaningful = messagesBeforeCurrent.filter(
      (m) => (m.role === 'user' || m.role === 'assistant') && (m.content.trim().length > 0 || m.tools.length > 0)
    );
    if (meaningful.length === 0) return { prefixText: '', syncedCount: 0 };

    let candidates: ChatMessage[];
    if (lastSeenId) {
      const idx = meaningful.findIndex((m) => m.id === lastSeenId);
      const after = idx >= 0 ? meaningful.slice(idx + 1) : meaningful;
      // Only feed turns that were NOT handled natively by this target agent
      candidates = after.filter((m) => m.agent !== target || Boolean(m.meta?.collabMode));
    } else {
      // First time this agent speaks in this room: give it recent history (e.g., imported desktop thread or prior agent turns)
      candidates = meaningful;
    }

    if (candidates.length === 0) return { prefixText: '', syncedCount: 0 };

    const slice = candidates.slice(-8);
    let body = '';
    let included = 0;
    for (const m of slice) {
      const who = m.role === 'user' ? '用户' : m.agent === 'codex' ? 'Codex' : 'Antigravity';
      const toolHint =
        m.tools.length > 0
          ? `（工具：${m.tools
              .slice(0, 4)
              .map((t) => t.title.slice(0, 40))
              .join('；')}）`
          : '';
      const text = m.content.trim().slice(0, 900);
      const chunk = `[${who}] ${text}${toolHint}\n\n`;
      if (body.length + chunk.length > 4800 && included > 0) break;
      body += chunk;
      included += 1;
    }

    if (included === 0) return { prefixText: '', syncedCount: 0 };
    const gitSnippet = await getHandoffGitSnippet(room.cwd);
    const prefixText = [
      `【自动同步的跨 Agent 增量上下文（${included} 条）】你与另一位 Agent 共享同一个工作区，以下是自你上次发言以来新增的对话与进展，请在此基础上无缝继续：`,
      body.trim(),
      gitSnippet ? `【当前工作区 Git 状态】\n${gitSnippet}` : ''
    ]
      .filter(Boolean)
      .join('\n\n');

    return { prefixText, syncedCount: included };
  }

  async sendDirect(params: {
    roomId: string;
    target: AgentId;
    prompt: string;
    recordUserMessage?: boolean;
    readOnly?: boolean;
    model?: string;
    effort?: ReasoningEffortLevel;
    meta?: ChatMessage['meta'];
  }): Promise<{ target: AgentId; assistantMessage: ChatMessage }> {
    const room = this.store.getRoom(params.roomId);
    if (!room) throw new Error(`Room not found: ${params.roomId}`);

    const { target, cleanPrompt } = params.recordUserMessage !== false
      ? this.detectMentionTarget(params.prompt, params.target)
      : { target: params.target, cleanPrompt: params.prompt.trim() };

    if (!cleanPrompt) throw new Error('Prompt cannot be empty');

    this.store.updateRoom(room.id, { defaultAgent: target });

    const messagesBefore = this.store.getMessages(room.id);
    let effectivePrompt = cleanPrompt;
    let syncedCount = 0;

    if (params.recordUserMessage !== false) {
      const delta = await this.buildCrossAgentDeltaContext(room, target, messagesBefore);
      if (delta.syncedCount > 0) {
        syncedCount = delta.syncedCount;
        effectivePrompt = `${delta.prefixText}\n\n【当前用户指令】\n${cleanPrompt}`;
      }
    }

    if (params.recordUserMessage !== false) {
      const userMsg = this.store.addMessage({
        roomId: room.id,
        role: 'user',
        kind: 'chat',
        agent: target,
        content: cleanPrompt,
        thinking: '',
        tools: [],
        status: 'done'
      });
      this.broadcast({ type: 'message_created', roomId: room.id, payload: userMsg, ts: Date.now() });
    }

    const normalizedEffort =
      params.effort && params.effort !== 'default' ? params.effort : undefined;

    const assistantMessage = await this.executeAgentTurn({
      roomId: room.id,
      cwd: room.cwd,
      agent: target,
      prompt: effectivePrompt,
      journalPrompt: cleanPrompt,
      readOnly: params.readOnly,
      model: params.model,
      effort: normalizedEffort,
      meta: {
        ...params.meta,
        ...(syncedCount > 0 ? { syncedCount } : {}),
        ...(params.model ? { model: params.model } : {}),
        ...(normalizedEffort ? { effort: normalizedEffort } : {})
      }
    });

    return { target, assistantMessage };
  }

  private async executeAgentTurn(params: {
    roomId: string;
    cwd: string;
    agent: AgentId;
    prompt: string;
    journalPrompt?: string;
    readOnly?: boolean;
    model?: string;
    effort?: 'low' | 'medium' | 'high' | 'xhigh';
    meta?: ChatMessage['meta'];
  }): Promise<ChatMessage> {
    const assistantMsg = this.store.addMessage({
      roomId: params.roomId,
      role: 'assistant',
      kind: 'chat',
      agent: params.agent,
      content: '',
      thinking: '',
      tools: [],
      status: 'streaming',
      meta: params.meta
    });
    this.broadcast({ type: 'message_created', roomId: params.roomId, payload: assistantMsg, ts: Date.now() });

    const run = async (): Promise<ChatMessage> => {
      const latestRoom = this.store.getRoom(params.roomId);
      if (!latestRoom) {
        const updated = this.store.updateMessage(params.roomId, assistantMsg.id, (m) => {
          m.status = 'error';
          m.meta = { ...m.meta, error: 'Room was deleted' };
        })!;
        return updated;
      }

      this.addActiveRun({
        roomId: params.roomId,
        agent: params.agent,
        messageId: assistantMsg.id,
        startedAt: Date.now()
      });

      const onTextDelta = (delta: string) => {
        this.store.updateMessage(params.roomId, assistantMsg.id, (m) => {
          m.content += delta;
        });
        this.broadcast({
          type: 'stream_delta',
          roomId: params.roomId,
          payload: { messageId: assistantMsg.id, agent: params.agent, delta },
          ts: Date.now()
        });
      };

      const onThinkingDelta = (delta: string) => {
        this.store.updateMessage(params.roomId, assistantMsg.id, (m) => {
          m.thinking += delta;
        });
        this.broadcast({
          type: 'thinking_delta',
          roomId: params.roomId,
          payload: { messageId: assistantMsg.id, agent: params.agent, delta },
          ts: Date.now()
        });
      };

      const onToolEvent = (tool: ToolEvent) => {
        this.store.updateMessage(params.roomId, assistantMsg.id, (m) => {
          upsertTool(m.tools, tool);
        });
        this.broadcast({
          type: 'tool_event',
          roomId: params.roomId,
          payload: { messageId: assistantMsg.id, agent: params.agent, tool },
          ts: Date.now()
        });
      };

      try {
        if (params.agent === 'codex') {
          const result = await this.codex.runTurn({
            roomId: params.roomId,
            cwd: params.cwd,
            prompt: params.prompt,
            existingThreadId: latestRoom.codexThreadId,
            readOnly: params.readOnly,
            model: params.model,
            effort: params.effort,
            onThreadId: (threadId) => {
              const updatedRoom = this.store.updateRoom(params.roomId, { codexThreadId: threadId });
              if (updatedRoom) {
                this.broadcast({ type: 'room_updated', roomId: params.roomId, payload: updatedRoom, ts: Date.now() });
              }
            },
            onTextDelta,
            onThinkingDelta,
            onToolEvent,
            onApproval: () => {
              // broadcast handled by server approval hook
            }
          });

          const finalMsg = this.store.updateMessage(params.roomId, assistantMsg.id, (m) => {
            m.status = result.status;
            m.meta = {
              ...m.meta,
              threadId: result.threadId,
              turnId: result.turnId,
              durationMs: result.durationMs,
              error: result.error,
              model: result.model ?? m.meta?.model,
              effort: result.effort ?? m.meta?.effort
            };
          })!;

          if (result.status === 'done') {
            const syncedRoom = this.store.updateRoom(params.roomId, { codexSyncedMessageId: finalMsg.id });
            if (syncedRoom) {
              this.broadcast({ type: 'room_updated', roomId: params.roomId, payload: syncedRoom, ts: Date.now() });
            }
          }

          this.broadcast({
            type: result.status === 'error' ? 'turn_error' : 'turn_done',
            roomId: params.roomId,
            payload: finalMsg,
            ts: Date.now()
          });
          const refreshedRoom = this.store.getRoom(params.roomId);
          if (refreshedRoom) {
            void recordTurnToProjectJournal({
              room: refreshedRoom,
              userPrompt: params.journalPrompt ?? params.prompt,
              assistantMsg: finalMsg,
              recentMessages: this.store.getMessages(params.roomId)
            });
          }
          return finalMsg;
        } else {
          const result = await this.agy.runTurn({
            roomId: params.roomId,
            cwd: params.cwd,
            prompt: params.prompt,
            existingConversationId: latestRoom.agyConversationId,
            readOnly: params.readOnly,
            model: params.model,
            effort: params.effort,
            onConversationId: (conversationId) => {
              const updatedRoom = this.store.updateRoom(params.roomId, { agyConversationId: conversationId });
              if (updatedRoom) {
                this.broadcast({ type: 'room_updated', roomId: params.roomId, payload: updatedRoom, ts: Date.now() });
              }
            },
            onTextDelta,
            onThinkingDelta,
            onToolEvent
          });

          const finalMsg = this.store.updateMessage(params.roomId, assistantMsg.id, (m) => {
            m.status = result.status;
            m.meta = {
              ...m.meta,
              conversationId: result.conversationId || undefined,
              durationMs: result.durationMs,
              usage: result.usage,
              error: result.error,
              model: result.model ?? m.meta?.model,
              effort: result.effort ?? m.meta?.effort
            };
          })!;

          if (result.status === 'done') {
            const syncedRoom = this.store.updateRoom(params.roomId, { agySyncedMessageId: finalMsg.id });
            if (syncedRoom) {
              this.broadcast({ type: 'room_updated', roomId: params.roomId, payload: syncedRoom, ts: Date.now() });
            }
          }

          this.broadcast({
            type: result.status === 'error' ? 'turn_error' : 'turn_done',
            roomId: params.roomId,
            payload: finalMsg,
            ts: Date.now()
          });
          const refreshedRoom = this.store.getRoom(params.roomId);
          if (refreshedRoom) {
            void recordTurnToProjectJournal({
              room: refreshedRoom,
              userPrompt: params.journalPrompt ?? params.prompt,
              assistantMsg: finalMsg,
              recentMessages: this.store.getMessages(params.roomId)
            });
          }
          return finalMsg;
        }
      } catch (err) {
        const errorText = err instanceof Error ? err.message : String(err);
        const finalMsg = this.store.updateMessage(params.roomId, assistantMsg.id, (m) => {
          m.status = 'error';
          m.meta = { ...m.meta, error: errorText };
        })!;
        this.broadcast({ type: 'turn_error', roomId: params.roomId, payload: finalMsg, ts: Date.now() });
        return finalMsg;
      } finally {
        this.removeActiveRun(params.roomId, assistantMsg.id);
      }
    };

    // Read-only runs (like Compare mode) can run in parallel; mutating runs use the workspace lock
    if (params.readOnly) {
      return run();
    }
    return withWorkspaceLock(params.cwd, run);
  }

  async handoff(params: {
    roomId: string;
    fromMessageId?: string;
    targetAgent: AgentId;
    instruction?: string;
    collabMode?: CollabMode;
  }): Promise<{ divider: ChatMessage; assistantMessage: ChatMessage }> {
    const room = this.store.getRoom(params.roomId);
    if (!room) throw new Error(`Room not found: ${params.roomId}`);

    let sourceMsg: ChatMessage | null = null;
    if (params.fromMessageId) {
      sourceMsg = this.store.getMessage(room.id, params.fromMessageId);
    } else {
      const msgs = this.store.getMessages(room.id);
      for (let i = msgs.length - 1; i >= 0; i--) {
        if (msgs[i].role === 'assistant' && msgs[i].content.trim()) {
          sourceMsg = msgs[i];
          break;
        }
      }
    }

    const fromAgent: AgentId = sourceMsg?.agent || (params.targetAgent === 'codex' ? 'antigravity' : 'codex');
    const gitSnippet = await getHandoffGitSnippet(room.cwd);
    const sourceLabel = fromAgent === 'codex' ? 'Codex' : 'Antigravity';
    const targetLabel = params.targetAgent === 'codex' ? 'Codex' : 'Antigravity';
    const instruction = params.instruction?.trim() || '请基于以上结论和当前工作区状态继续推进。';

    const divider = this.store.addMessage({
      roomId: room.id,
      role: 'system',
      kind: 'handoff',
      content: `已将 ${sourceLabel} 的结果转交给 ${targetLabel}${params.instruction?.trim() ? `：${params.instruction.trim()}` : ''}`,
      thinking: '',
      tools: [],
      status: 'done',
      meta: { fromAgent, toAgent: params.targetAgent, collabMode: params.collabMode }
    });
    this.broadcast({ type: 'message_created', roomId: room.id, payload: divider, ts: Date.now() });

    const sourceExcerpt = sourceMsg?.content ? sourceMsg.content.slice(0, 6000) : '（无上一条消息内容）';
    const handoffPrompt = [
      `【协同交接】以下是来自 ${sourceLabel} 的上一阶段输出：`,
      '```markdown',
      sourceExcerpt,
      '```',
      gitSnippet ? `\n【当前工作区 Git 状态】\n${gitSnippet}\n` : '',
      `【你的任务】\n${instruction}`
    ]
      .filter(Boolean)
      .join('\n\n');

    const assistantMessage = await this.executeAgentTurn({
      roomId: room.id,
      cwd: room.cwd,
      agent: params.targetAgent,
      prompt: handoffPrompt,
      journalPrompt: `[转交自 ${sourceLabel}] ${instruction}`,
      meta: { fromAgent, toAgent: params.targetAgent, collabMode: params.collabMode }
    });

    return { divider, assistantMessage };
  }

  async runCollab(params: { roomId: string; mode: CollabMode; prompt: string; maxRounds?: number }): Promise<void> {
    const room = this.store.getRoom(params.roomId);
    if (!room) throw new Error(`Room not found: ${params.roomId}`);
    const userPrompt = params.prompt.trim();
    if (!userPrompt) throw new Error('Prompt cannot be empty');

    this.cancelledCollabRooms.delete(room.id);

    const modeLabels: Record<CollabMode, string> = {
      plan_build: '协同：Antigravity 规划 → Codex 实现',
      build_review: '协同：Codex 实现 → Antigravity 审查',
      compare: '协同：Codex 与 Antigravity 并行对比',
      auto_review_loop: '协同：自动互审闭环（Codex 实现 ↔ Antigravity 审查）',
      worktree_arena: '协同：Git Worktree 并行沙箱竞技场（Codex vs Antigravity）'
    };

    const userMsg = this.store.addMessage({
      roomId: room.id,
      role: 'user',
      kind: 'chat',
      content: userPrompt,
      thinking: '',
      tools: [],
      status: 'done',
      meta: { collabMode: params.mode }
    });
    this.broadcast({ type: 'message_created', roomId: room.id, payload: userMsg, ts: Date.now() });

    const emitNotice = (content: string) => {
      const msg = this.store.addMessage({
        roomId: room.id,
        role: 'system',
        kind: 'notice',
        content,
        thinking: '',
        tools: [],
        status: 'done',
        meta: { collabMode: params.mode }
      });
      this.broadcast({ type: 'message_created', roomId: room.id, payload: msg, ts: Date.now() });
    };

    emitNotice(`启动${modeLabels[params.mode]}`);

    if (params.mode === 'compare') {
      const readOnlyPrompt = `${userPrompt}\n\n（注意：当前为双模型并行对比分析模式，请保持只读，不要修改磁盘文件。）`;
      await Promise.all([
        this.executeAgentTurn({
          roomId: room.id,
          cwd: room.cwd,
          agent: 'codex',
          prompt: readOnlyPrompt,
          readOnly: true,
          meta: { collabMode: 'compare' }
        }),
        this.executeAgentTurn({
          roomId: room.id,
          cwd: room.cwd,
          agent: 'antigravity',
          prompt: readOnlyPrompt,
          readOnly: true,
          meta: { collabMode: 'compare' }
        })
      ]);
      return;
    }

    if (params.mode === 'plan_build') {
      const planPrompt = [
        userPrompt,
        '',
        '请先进行只读分析并给出清晰、可执行的分步实现方案（涉及的文件、改动要点、验证方式）。不要直接修改文件，下一步会交由 Codex 执行实施。'
      ].join('\n');

      const planMsg = await this.executeAgentTurn({
        roomId: room.id,
        cwd: room.cwd,
        agent: 'antigravity',
        prompt: planPrompt,
        readOnly: true,
        meta: { collabMode: 'plan_build' }
      });

      if (planMsg.status !== 'done' || this.cancelledCollabRooms.has(room.id)) return;

      await this.handoff({
        roomId: room.id,
        fromMessageId: planMsg.id,
        targetAgent: 'codex',
        instruction: `请严格按照上述方案完成实现，并做必要的验证。\n原始需求：${userPrompt}`,
        collabMode: 'plan_build'
      });
      return;
    }

    if (params.mode === 'build_review') {
      const buildMsg = await this.executeAgentTurn({
        roomId: room.id,
        cwd: room.cwd,
        agent: 'codex',
        prompt: userPrompt,
        meta: { collabMode: 'build_review' }
      });

      if (buildMsg.status !== 'done' || this.cancelledCollabRooms.has(room.id)) return;

      await this.handoff({
        roomId: room.id,
        fromMessageId: buildMsg.id,
        targetAgent: 'antigravity',
        instruction: `请审查 Codex 的改动与当前 git diff，重点检查潜在 Bug、遗漏边界条件、安全问题及改进建议。\n原始需求：${userPrompt}`,
        collabMode: 'build_review'
      });
      return;
    }

    if (params.mode === 'auto_review_loop') {
      const maxRounds = Math.max(1, Math.min(3, params.maxRounds ?? 2));
      let lastImplMsg = await this.executeAgentTurn({
        roomId: room.id,
        cwd: room.cwd,
        agent: 'codex',
        prompt: userPrompt,
        meta: { collabMode: 'auto_review_loop' }
      });

      for (let round = 1; round <= maxRounds; round += 1) {
        if (lastImplMsg.status !== 'done' || this.cancelledCollabRooms.has(room.id)) {
          emitNotice(`⏹ 自动互审闭环在第 ${round} 轮前已终止`);
          return;
        }

        emitNotice(`🔍 第 ${round}/${maxRounds} 轮：Antigravity 正在审查 Codex 的改动…`);
        const gitSnippet = await getHandoffGitSnippet(room.cwd);
        const reviewPrompt = [
          `【自动互审闭环 · 第 ${round}/${maxRounds} 轮】`,
          `原始需求：${userPrompt}`,
          '',
          `Codex 本轮说明：\n${lastImplMsg.content.slice(0, 5000)}`,
          gitSnippet ? `\n当前工作区 Git 状态：\n${gitSnippet}` : '',
          '',
          '请进行严格的代码审查（重点关注逻辑 Bug、边界条件、安全问题与测试覆盖）。',
          '最后一行必须严格输出以下两种结论之一：',
          '- `VERDICT: APPROVED`（没有必须修复的问题，可通过）',
          '- `VERDICT: CHANGES_REQUESTED`（存在必须修复的问题，并在上方列出具体修改项）'
        ]
          .filter(Boolean)
          .join('\n');

        const reviewMsg = await this.executeAgentTurn({
          roomId: room.id,
          cwd: room.cwd,
          agent: 'antigravity',
          prompt: reviewPrompt,
          readOnly: true,
          meta: { collabMode: 'auto_review_loop' }
        });

        if (reviewMsg.status !== 'done' || this.cancelledCollabRooms.has(room.id)) {
          emitNotice(`⏹ 自动互审闭环在第 ${round} 轮审查时已终止`);
          return;
        }

        const verdict = parseReviewVerdict(reviewMsg.content);
        if (verdict === 'approved') {
          emitNotice(`✅ 第 ${round}/${maxRounds} 轮自动互审通过（VERDICT: APPROVED），闭环完成！`);
          return;
        }

        if (round >= maxRounds) {
          emitNotice(`ℹ️ 已完成全部 ${maxRounds} 轮自动互审闭环，请结合最终审查意见人工拍板。`);
          return;
        }

        emitNotice(`🔁 第 ${round}/${maxRounds} 轮发现待修复项，自动交回 Codex 进入第 ${round + 1} 轮修复…`);
        lastImplMsg = await this.executeAgentTurn({
          roomId: room.id,
          cwd: room.cwd,
          agent: 'codex',
          prompt: [
            `【自动互审闭环 · 第 ${round + 1}/${maxRounds} 轮修复】`,
            `Antigravity 审查发现了以下需要修复的问题：\n${reviewMsg.content.slice(0, 5000)}`,
            '',
            '请逐项修复并执行必要验证，完成后简明总结改动内容。'
          ].join('\n'),
          meta: { collabMode: 'auto_review_loop' }
        });
      }
      return;
    }

    if (params.mode === 'worktree_arena') {
      const arenaId = `arena_${crypto.randomBytes(4).toString('hex')}`;
      let prepared;
      try {
        prepared = await prepareArenaWorktrees(room.cwd, arenaId);
      } catch (err) {
        emitNotice(`❌ 无法启动沙箱竞技场：${err instanceof Error ? err.message : String(err)}`);
        return;
      }

      const now = Date.now();
      const arena: ArenaRun = {
        id: arenaId,
        roomId: room.id,
        repoCwd: room.cwd,
        baseBranch: prepared.baseBranch,
        baseSha: prepared.baseSha,
        prompt: userPrompt,
        status: 'running',
        codex: {
          agent: 'codex',
          branch: prepared.codexBranch,
          worktreePath: prepared.codexPath,
          status: 'running',
          filesChanged: 0,
          insertions: 0,
          deletions: 0,
          diffStat: '',
          diff: '',
          summary: ''
        },
        antigravity: {
          agent: 'antigravity',
          branch: prepared.agyBranch,
          worktreePath: prepared.agyPath,
          status: 'running',
          filesChanged: 0,
          insertions: 0,
          deletions: 0,
          diffStat: '',
          diff: '',
          summary: ''
        },
        createdAt: now,
        updatedAt: now
      };
      this.store.saveArena(arena);
      this.broadcast({ type: 'arena_updated', roomId: room.id, payload: arena, ts: Date.now() });

      const arenaPrompt = (agentName: string) =>
        [
          `【Git Worktree 并行沙箱竞技场 · ${agentName} 赛道】`,
          '你当前位于一个完全独立的 Git Worktree 分支中，另一位 Agent 正在另一条分支并行实现同一需求。',
          '请直接在本目录完成实现与必要验证（无需切换分支或提交），尽量保持改动简洁清晰。',
          '',
          `需求：\n${userPrompt}`
        ].join('\n');

      const runBranch = async (agent: AgentId) => {
        const branchMeta = agent === 'codex' ? arena.codex : arena.antigravity;
        const startedAt = Date.now();
        let textBuf = '';
        try {
          if (agent === 'codex') {
            const res = await this.codex.runTurn({
              roomId: `${room.id}:arena:${arenaId}:codex`,
              cwd: branchMeta.worktreePath,
              prompt: arenaPrompt('Codex'),
              existingThreadId: null,
              onThreadId: () => {},
              onTextDelta: (d) => { textBuf += d; },
              onThinkingDelta: () => {},
              onToolEvent: () => {},
              onApproval: () => {}
            });
            branchMeta.status = res.status;
            branchMeta.model = res.model;
            branchMeta.durationMs = res.durationMs ?? Date.now() - startedAt;
            branchMeta.error = res.error;
          } else {
            const res = await this.agy.runTurn({
              roomId: `${room.id}:arena:${arenaId}:antigravity`,
              cwd: branchMeta.worktreePath,
              prompt: arenaPrompt('Antigravity'),
              existingConversationId: null,
              onConversationId: () => {},
              onTextDelta: (d) => { textBuf += d; },
              onThinkingDelta: () => {},
              onToolEvent: () => {}
            });
            branchMeta.status = res.status;
            branchMeta.model = res.model;
            branchMeta.durationMs = res.durationMs ?? Date.now() - startedAt;
            branchMeta.error = res.error;
          }

          branchMeta.summary = textBuf.trim().slice(0, 1200);
          const metrics = await collectWorktreeMetrics(branchMeta.worktreePath, arena.baseSha);
          Object.assign(branchMeta, metrics);
        } catch (err) {
          branchMeta.status = 'error';
          branchMeta.error = err instanceof Error ? err.message : String(err);
          branchMeta.durationMs = Date.now() - startedAt;
        }
        arena.updatedAt = Date.now();
        this.store.saveArena(arena);
        this.broadcast({ type: 'arena_updated', roomId: room.id, payload: arena, ts: Date.now() });
      };

      await Promise.all([runBranch('codex'), runBranch('antigravity')]);

      arena.status = arena.codex.status === 'error' && arena.antigravity.status === 'error' ? 'error' : 'ready';
      arena.updatedAt = Date.now();
      this.store.saveArena(arena);
      this.store.flushSync();
      this.broadcast({ type: 'arena_updated', roomId: room.id, payload: arena, ts: Date.now() });

      emitNotice(
        `🏁 沙箱竞技场完成！Codex：${arena.codex.filesChanged} 文件 (+${arena.codex.insertions}/-${arena.codex.deletions}) ｜ Antigravity：${arena.antigravity.filesChanged} 文件 (+${arena.antigravity.insertions}/-${arena.antigravity.deletions})。请在下方竞技场卡片中对比 Diff 并一键合并胜者。`
      );
    }
  }

  async applyArena(arenaId: string, winner: AgentId): Promise<ArenaRun> {
    const arena = this.store.getArena(arenaId);
    if (!arena) throw new Error('Arena run not found');
    const result = await applyArenaWinner(arena, winner);
    const updated = this.store.updateArena(arenaId, (a) => {
      a.status = 'merged';
      a.winner = winner;
      a.mergeMessage = result.message;
    })!;
    this.store.flushSync();
    this.broadcast({ type: 'arena_updated', roomId: updated.roomId, payload: updated, ts: Date.now() });
    const notice = this.store.addMessage({
      roomId: updated.roomId,
      role: 'system',
      kind: 'notice',
      content: `🏆 ${result.message}`,
      thinking: '',
      tools: [],
      status: 'done',
      meta: { collabMode: 'worktree_arena' }
    });
    this.broadcast({ type: 'message_created', roomId: updated.roomId, payload: notice, ts: Date.now() });
    return updated;
  }

  async discardArena(arenaId: string): Promise<ArenaRun> {
    const arena = this.store.getArena(arenaId);
    if (!arena) throw new Error('Arena run not found');
    await cleanupArenaWorktrees(arena);
    const updated = this.store.updateArena(arenaId, (a) => {
      a.status = 'discarded';
      a.mergeMessage = '已丢弃并清理全部沙箱 worktree 与临时分支。';
    })!;
    this.store.flushSync();
    this.broadcast({ type: 'arena_updated', roomId: updated.roomId, payload: updated, ts: Date.now() });
    return updated;
  }

  async stopRoom(roomId: string): Promise<{ stopped: boolean }> {
    this.cancelledCollabRooms.add(roomId);
    const [a, b] = await Promise.all([this.codex.stopRoom(roomId), this.agy.stopRoom(roomId)]);
    return { stopped: a || b };
  }
}
