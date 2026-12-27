import type { AgyAdapter } from './adapters/agyAdapter.js';
import type { CodexAdapter } from './adapters/codexAdapter.js';
import { recordTurnToProjectJournal } from './projectJournal.js';
import type { Store } from './store.js';
import type { ActiveRun, AgentId, ChatMessage, CollabMode, ReasoningEffortLevel, Room, ToolEvent, WsEvent } from './types.js';
import { getHandoffGitSnippet, withWorkspaceLock } from './workspace.js';

export type BroadcastFn = (event: WsEvent) => void;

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

  constructor(
    private readonly store: Store,
    private readonly codex: CodexAdapter,
    private readonly agy: AgyAdapter,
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

  async runCollab(params: { roomId: string; mode: CollabMode; prompt: string }): Promise<void> {
    const room = this.store.getRoom(params.roomId);
    if (!room) throw new Error(`Room not found: ${params.roomId}`);
    const userPrompt = params.prompt.trim();
    if (!userPrompt) throw new Error('Prompt cannot be empty');

    const modeLabels: Record<CollabMode, string> = {
      plan_build: '协同：Antigravity 规划 → Codex 实现',
      build_review: '协同：Codex 实现 → Antigravity 审查',
      compare: '协同：Codex 与 Antigravity 并行对比'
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

    const noticeMsg = this.store.addMessage({
      roomId: room.id,
      role: 'system',
      kind: 'notice',
      content: `启动${modeLabels[params.mode]}`,
      thinking: '',
      tools: [],
      status: 'done',
      meta: { collabMode: params.mode }
    });
    this.broadcast({ type: 'message_created', roomId: room.id, payload: noticeMsg, ts: Date.now() });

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

      if (planMsg.status !== 'done') return;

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

      if (buildMsg.status !== 'done') return;

      await this.handoff({
        roomId: room.id,
        fromMessageId: buildMsg.id,
        targetAgent: 'antigravity',
        instruction: `请审查 Codex 的改动与当前 git diff，重点检查潜在 Bug、遗漏边界条件、安全问题及改进建议。\n原始需求：${userPrompt}`,
        collabMode: 'build_review'
      });
    }
  }

  async stopRoom(roomId: string): Promise<{ stopped: boolean }> {
    const [a, b] = await Promise.all([this.codex.stopRoom(roomId), this.agy.stopRoom(roomId)]);
    return { stopped: a || b };
  }
}
