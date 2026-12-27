import { execFile, spawn, type ChildProcessByStdio } from 'node:child_process';
import fs from 'node:fs';
import type { Readable } from 'node:stream';
import { promisify } from 'node:util';
import type { AgentHealth, AppConfig, ToolEvent } from '../types.js';

const execFileAsync = promisify(execFile);

interface ActiveAgyRun {
  roomId: string;
  proc: ChildProcessByStdio<null, Readable, Readable>;
  cancelled: boolean;
}

export class AgyAdapter {
  private activeRuns = new Map<string, ActiveAgyRun>();
  private version: string | null = null;
  private cachedAuthState: AgentHealth['authState'] = 'unknown';
  private cachedDetail: string | undefined;

  constructor(private readonly config: AppConfig) {}

  private canLaunch(): boolean {
    return Boolean(this.config.agyPath && fs.existsSync(this.config.agyPath));
  }

  async getHealth(): Promise<AgentHealth> {
    if (!this.canLaunch()) {
      return {
        id: 'antigravity',
        label: 'Antigravity',
        installed: false,
        authState: 'error',
        binaryPath: null,
        detail: '未检测到 agy.exe，请安装 Antigravity CLI',
        running: false
      };
    }

    if (!this.version) {
      try {
        const { stdout } = await execFileAsync(this.config.agyPath!, ['--version'], {
          windowsHide: true,
          timeout: 8000,
          encoding: 'utf8'
        });
        this.version = stdout.trim().split(/\r?\n/)[0] || null;
      } catch {
        // ignore
      }
    }

    if (this.cachedAuthState === 'unknown') {
      try {
        const { stdout, stderr } = await execFileAsync(this.config.agyPath!, ['usage'], {
          windowsHide: true,
          timeout: 10000,
          encoding: 'utf8'
        });
        const combined = `${stdout}\n${stderr}`;
        if (/sign in|login|not authenticated|unauthorized/i.test(combined)) {
          this.cachedAuthState = 'auth_required';
          this.cachedDetail = '请在电脑终端运行 agy login 完成登录';
        } else {
          this.cachedAuthState = 'ready';
          this.cachedDetail = '已复用 Antigravity 登录态';
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (/sign in|login|not authenticated|unauthorized/i.test(msg)) {
          this.cachedAuthState = 'auth_required';
          this.cachedDetail = '请在电脑终端运行 agy login 完成登录';
        } else {
          // Many CLI builds return non-zero on usage without interactive TTY; mark ready if installed
          this.cachedAuthState = 'ready';
          this.cachedDetail = '已就绪';
        }
      }
    }

    return {
      id: 'antigravity',
      label: 'Antigravity',
      installed: true,
      authState: this.cachedAuthState,
      binaryPath: this.config.agyPath,
      version: this.version,
      detail: this.cachedDetail,
      running: this.activeRuns.size > 0
    };
  }

  async runTurn(params: {
    roomId: string;
    cwd: string;
    prompt: string;
    existingConversationId: string | null;
    readOnly?: boolean;
    model?: string;
    effort?: 'low' | 'medium' | 'high' | 'xhigh';
    onConversationId: (conversationId: string) => void;
    onTextDelta: (delta: string) => void;
    onThinkingDelta: (delta: string) => void;
    onToolEvent: (tool: ToolEvent) => void;
  }): Promise<{
    conversationId: string | null;
    status: 'done' | 'stopped' | 'error';
    error?: string;
    durationMs?: number;
    usage?: Record<string, unknown>;
    model?: string;
    effort?: string;
  }> {
    if (!this.canLaunch()) {
      throw new Error('Antigravity CLI (agy.exe) not found.');
    }

    const args: string[] = ['-p', params.prompt, '--output-format', 'stream-json'];
    if (params.existingConversationId) {
      args.push('--conversation', params.existingConversationId);
    }
    if (params.model) {
      args.push('--model', params.model);
    }
    if (params.effort) {
      args.push('--effort', params.effort);
    }
    if (params.readOnly) {
      args.push('--mode', 'plan');
    } else if (this.config.agySkipPermissions !== false) {
      args.push('--dangerously-skip-permissions');
    } else if (this.config.agyMode && this.config.agyMode !== 'default') {
      args.push('--mode', this.config.agyMode);
    }

    const startedAt = Date.now();
    let conversationId = params.existingConversationId;
    let sawAnyTextDelta = false;
    let stderrBuf = '';
    let stdoutBuf = '';
    let finalResultStatus: string | null = null;
    let finalResponseText = '';
    let finalUsage: Record<string, unknown> | undefined;
    let finalError: string | undefined;
    let resolvedModel: string | undefined = params.model;
    let deniedActions: Array<{ action?: string; display_name?: string }> = [];

    return new Promise((resolve) => {
      const proc = spawn(this.config.agyPath!, args, {
        cwd: params.cwd,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        env: {
          ...process.env,
          NO_COLOR: '1',
          PYTHONIOENCODING: 'utf-8'
        }
      });

      const active: ActiveAgyRun = { roomId: params.roomId, proc, cancelled: false };
      this.activeRuns.set(params.roomId, active);

      const handleJsonLine = (line: string) => {
        let evt: Record<string, unknown>;
        try {
          evt = JSON.parse(line) as Record<string, unknown>;
        } catch {
          return;
        }

        const eventName = typeof evt.event === 'string' ? evt.event : '';

        if (eventName === 'init') {
          const cid = typeof evt.conversation_id === 'string' ? evt.conversation_id : null;
          if (cid) {
            conversationId = cid;
            params.onConversationId(cid);
          }
          const initObj = evt.init && typeof evt.init === 'object' ? (evt.init as Record<string, unknown>) : undefined;
          if (typeof initObj?.model === 'string' && initObj.model) {
            resolvedModel = initObj.model;
          }
          return;
        }

        if (eventName === 'step_update' && evt.step_update && typeof evt.step_update === 'object') {
          const step = evt.step_update as Record<string, unknown>;
          if (typeof step.conversation_id === 'string' && step.conversation_id !== conversationId) {
            conversationId = step.conversation_id;
            params.onConversationId(step.conversation_id);
          }

          const stepType = typeof step.step_type === 'string' ? step.step_type : '';
          const state = typeof step.state === 'string' ? step.state : '';
          const stepIdx = step.step_index !== undefined ? String(step.step_index) : String(Date.now());

          if (stepType === 'user_input') return;

          if (typeof step.thinking_delta === 'string' && step.thinking_delta) {
            params.onThinkingDelta(step.thinking_delta);
          } else if ((stepType === 'thinking' || stepType === 'thought') && typeof step.text_delta === 'string' && step.text_delta) {
            params.onThinkingDelta(step.text_delta);
          }

          if (stepType === 'agent_response') {
            if (typeof step.text_delta === 'string' && step.text_delta) {
              sawAnyTextDelta = true;
              params.onTextDelta(step.text_delta);
            }
            if (step.usage && typeof step.usage === 'object') {
              finalUsage = step.usage as Record<string, unknown>;
            }
            return;
          }

          // Any other step type (tool calls, run_command, read_file, edit_file, etc.)
          if (stepType && stepType !== 'thinking' && stepType !== 'thought') {
            const toolInfo =
              step.tool_info && typeof step.tool_info === 'object'
                ? (step.tool_info as Record<string, unknown>)
                : undefined;
            const toolParams =
              toolInfo?.parameters && typeof toolInfo.parameters === 'object'
                ? (toolInfo.parameters as Record<string, unknown>)
                : undefined;
            const toolError =
              toolInfo?.error && typeof toolInfo.error === 'object'
                ? (toolInfo.error as Record<string, unknown>)
                : undefined;

            const toolName =
              typeof step.tool_name === 'string'
                ? step.tool_name
                : typeof toolInfo?.name === 'string'
                  ? toolInfo.name
                  : stepType;

            let title =
              typeof step.title === 'string' ? step.title : toolName;
            if (toolName === 'run_command' && typeof toolParams?.CommandLine === 'string') {
              title = `$ ${toolParams.CommandLine.replace(/\s+/g, ' ').slice(0, 120)}`;
            }

            let inputVal: string | undefined;
            if (toolName === 'run_command' && typeof toolParams?.CommandLine === 'string') {
              inputVal = toolParams.CommandLine.slice(0, 2000);
            } else if (toolParams) {
              inputVal = JSON.stringify(toolParams, null, 2).slice(0, 1500);
            } else if (typeof step.input === 'string') {
              inputVal = step.input.slice(0, 1500);
            } else if (step.tool_input) {
              inputVal = JSON.stringify(step.tool_input).slice(0, 1500);
            } else if (typeof step.text_delta === 'string') {
              inputVal = step.text_delta.slice(0, 1500);
            }

            let outputVal: string | undefined;
            if (typeof toolError?.message === 'string' && toolError.message) {
              outputVal = toolError.message.slice(0, 2500);
            } else if (typeof toolInfo?.output === 'string') {
              outputVal = toolInfo.output.slice(0, 2500);
            } else if (toolInfo?.result !== undefined) {
              outputVal =
                typeof toolInfo.result === 'string'
                  ? toolInfo.result.slice(0, 2500)
                  : JSON.stringify(toolInfo.result).slice(0, 2500);
            } else if (typeof step.output === 'string') {
              outputVal = step.output.slice(0, 2500);
            } else if (step.tool_output) {
              outputVal = JSON.stringify(step.tool_output).slice(0, 2500);
            }

            const toolStatus: ToolEvent['status'] =
              state === 'ERROR' || state === 'FAILED' || Boolean(toolError)
                ? 'failed'
                : state === 'DONE' || state === 'COMPLETED'
                  ? 'completed'
                  : 'running';

            params.onToolEvent({
              id: `agy_${stepIdx}`,
              name: toolName,
              title,
              input: inputVal,
              output: outputVal,
              status: toolStatus,
              startedAt: Date.now(),
              completedAt: toolStatus !== 'running' ? Date.now() : undefined
            });
          }
          return;
        }

        if (eventName === 'result' && evt.result && typeof evt.result === 'object') {
          const res = evt.result as Record<string, unknown>;
          if (typeof res.conversation_id === 'string' && res.conversation_id) {
            conversationId = res.conversation_id;
            params.onConversationId(res.conversation_id);
          }
          finalResultStatus = typeof res.status === 'string' ? res.status : null;
          if (typeof res.response === 'string') {
            finalResponseText = res.response;
          }
          if (typeof res.error === 'string') {
            finalError = res.error;
          }
          if (Array.isArray(res.denied_actions)) {
            deniedActions = res.denied_actions as Array<{ action?: string; display_name?: string }>;
          }
          if (res.usage && typeof res.usage === 'object') {
            finalUsage = res.usage as Record<string, unknown>;
          }
        }
      };

      proc.stdout.setEncoding('utf8');
      proc.stderr.setEncoding('utf8');

      proc.stdout.on('data', (chunk: string) => {
        stdoutBuf += chunk;
        let idx: number;
        while ((idx = stdoutBuf.indexOf('\n')) !== -1) {
          const line = stdoutBuf.slice(0, idx).trim();
          stdoutBuf = stdoutBuf.slice(idx + 1);
          if (line) handleJsonLine(line);
        }
      });

      proc.stderr.on('data', (chunk: string) => {
        stderrBuf = (stderrBuf + chunk).slice(-3000);
      });

      proc.on('error', (err) => {
        if (this.activeRuns.get(params.roomId) === active) {
          this.activeRuns.delete(params.roomId);
        }
        resolve({
          conversationId,
          status: 'error',
          error: err.message,
          durationMs: Date.now() - startedAt
        });
      });

      proc.on('close', (code) => {
        if (stdoutBuf.trim()) {
          handleJsonLine(stdoutBuf.trim());
        }
        if (this.activeRuns.get(params.roomId) === active) {
          this.activeRuns.delete(params.roomId);
        }

        if (active.cancelled) {
          resolve({
            conversationId,
            status: 'stopped',
            durationMs: Date.now() - startedAt,
            usage: finalUsage
          });
          return;
        }

        if (!sawAnyTextDelta && finalResponseText) {
          params.onTextDelta(finalResponseText);
        }

        const durationMs = Date.now() - startedAt;
        if (!sawAnyTextDelta && !finalResponseText.trim() && deniedActions.length > 0) {
          const names = deniedActions.map((d) => d.display_name || d.action || 'unknown').join(', ');
          resolve({
            conversationId,
            status: 'error',
            error: `工具执行被权限策略拒绝: ${names}（请在 config.local.json 确认 agySkipPermissions 为 true）`,
            durationMs,
            usage: finalUsage
          });
          return;
        }

        if (finalResultStatus === 'SUCCESS' || (code === 0 && !finalError)) {
          this.cachedAuthState = 'ready';
          resolve({
            conversationId,
            status: 'done',
            durationMs,
            usage: finalUsage,
            model: resolvedModel,
            effort: params.effort
          });
          return;
        }

        const errText = finalError || stderrBuf.trim() || `agy exited with code ${code}`;
        if (/sign in|login|not authenticated|unauthorized/i.test(errText)) {
          this.cachedAuthState = 'auth_required';
          this.cachedDetail = '请在电脑终端运行 agy login 完成登录';
        }
        resolve({
          conversationId,
          status: 'error',
          error: errText.slice(0, 1200),
          durationMs,
          usage: finalUsage
        });
      });
    });
  }

  async stopRoom(roomId: string): Promise<boolean> {
    const active = this.activeRuns.get(roomId);
    if (!active) return false;
    active.cancelled = true;
    const pid = active.proc.pid;
    if (pid && process.platform === 'win32') {
      try {
        await execFileAsync('taskkill', ['/PID', String(pid), '/T', '/F'], {
          windowsHide: true,
          timeout: 5000
        });
      } catch {
        try {
          active.proc.kill();
        } catch {
          // ignore
        }
      }
    } else {
      try {
        active.proc.kill('SIGTERM');
      } catch {
        // ignore
      }
    }
    return true;
  }

  dispose(): void {
    for (const roomId of this.activeRuns.keys()) {
      void this.stopRoom(roomId);
    }
  }
}
