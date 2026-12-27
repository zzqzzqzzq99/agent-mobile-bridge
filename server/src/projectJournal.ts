import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from './config.js';
import type { ChatMessage, Room } from './types.js';
import { getHandoffGitSnippet } from './workspace.js';

export interface JournalWriteResult {
  journalDir: string;
  worklogPath: string;
  latestContextPath: string;
  inProject: boolean;
}

function isDriveRoot(dirPath: string): boolean {
  const resolved = path.resolve(dirPath);
  const parsed = path.parse(resolved);
  return resolved.toLowerCase() === parsed.root.toLowerCase();
}

function findGitRoot(startDir: string): string | null {
  let cur = path.resolve(startDir);
  for (let i = 0; i < 8; i++) {
    try {
      const dotGit = path.join(cur, '.git');
      if (fs.existsSync(dotGit)) return cur;
    } catch {
      return null;
    }
    const parent = path.dirname(cur);
    if (!parent || parent === cur) break;
    cur = parent;
  }
  return null;
}

/**
 * Add `.agent-bridge/` to `<gitRoot>/.git/info/exclude` so the local worklog
 * lives inside the project directory without dirtying `git status` or `.gitignore`.
 */
function ensureLocalGitExclude(projectDir: string): void {
  const gitRoot = findGitRoot(projectDir);
  if (!gitRoot) return;
  try {
    const dotGit = path.join(gitRoot, '.git');
    if (!fs.statSync(dotGit).isDirectory()) return;
    const infoDir = path.join(dotGit, 'info');
    const excludePath = path.join(infoDir, 'exclude');
    fs.mkdirSync(infoDir, { recursive: true });
    let content = '';
    if (fs.existsSync(excludePath)) {
      content = fs.readFileSync(excludePath, 'utf8');
    }
    const lines = content.split(/\r?\n/).map((l) => l.trim());
    if (!lines.includes('.agent-bridge/') && !lines.includes('.agent-bridge')) {
      const prefix = content.length > 0 && !content.endsWith('\n') ? '\n' : '';
      fs.appendFileSync(
        excludePath,
        `${prefix}# Agent Mobile Bridge local context & chain-of-thought logs\n.agent-bridge/\n`,
        'utf8'
      );
    }
  } catch {
    // Non-fatal: skip if .git/info/exclude cannot be modified
  }
}

export function resolveJournalPaths(room: Room): JournalWriteResult {
  const resolvedCwd = path.resolve(room.cwd);
  const canWriteInProject =
    !isDriveRoot(resolvedCwd) &&
    fs.existsSync(resolvedCwd) &&
    (() => {
      try {
        return fs.statSync(resolvedCwd).isDirectory();
      } catch {
        return false;
      }
    })();

  const journalDir = canWriteInProject
    ? path.join(resolvedCwd, '.agent-bridge')
    : path.join(DATA_DIR, 'journals', room.id);

  return {
    journalDir,
    worklogPath: path.join(journalDir, 'worklog.md'),
    latestContextPath: path.join(journalDir, 'latest-context.md'),
    inProject: canWriteInProject
  };
}

function formatLocalTimestamp(ts: number): string {
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(
    d.getMinutes()
  )}:${pad(d.getSeconds())}`;
}

function renderTurnMarkdown(params: {
  room: Room;
  userPrompt: string;
  assistantMsg: ChatMessage;
  gitSnippet: string;
}): string {
  const { room, userPrompt, assistantMsg, gitSnippet } = params;
  const agentLabel = assistantMsg.agent === 'codex' ? 'Codex' : 'Antigravity';
  const sessionId =
    assistantMsg.agent === 'codex'
      ? assistantMsg.meta?.threadId || room.codexThreadId || ''
      : assistantMsg.meta?.conversationId || room.agyConversationId || '';
  const durationStr =
    assistantMsg.meta?.durationMs !== undefined
      ? `${(assistantMsg.meta.durationMs / 1000).toFixed(1)}s`
      : '-';

  const lines: string[] = [];
  lines.push(`## [${formatLocalTimestamp(assistantMsg.updatedAt || Date.now())}] ${agentLabel} · ${assistantMsg.status}`);
  lines.push('');
  lines.push(`- **房间**: ${room.name} (\`${room.id}\`)`);
  lines.push(`- **项目目录**: \`${room.cwd}\``);
  if (sessionId) {
    const resumeCmd =
      assistantMsg.agent === 'codex' ? `codex resume ${sessionId}` : `agy -r ${sessionId}`;
    lines.push(`- **会话 ID**: \`${sessionId}\`（电脑终端接管：\`${resumeCmd}\`）`);
  }
  lines.push(`- **耗时**: ${durationStr}`);
  lines.push('');

  if (userPrompt.trim()) {
    lines.push('### 用户指令');
    lines.push('');
    lines.push(userPrompt.trim());
    lines.push('');
  }

  if (assistantMsg.thinking && assistantMsg.thinking.trim()) {
    lines.push('### 思维链（Chain of Thought）');
    lines.push('');
    lines.push('<details open>');
    lines.push(`<summary>完整思考过程（${assistantMsg.thinking.trim().length} 字）</summary>`);
    lines.push('');
    lines.push('```text');
    lines.push(assistantMsg.thinking.trim());
    lines.push('```');
    lines.push('</details>');
    lines.push('');
  }

  if (assistantMsg.tools.length > 0) {
    lines.push(`### 工具与命令执行（${assistantMsg.tools.length} 步）`);
    lines.push('');
    for (const tool of assistantMsg.tools) {
      const exitPart =
        tool.exitCode !== undefined && tool.exitCode !== null ? ` (exit ${tool.exitCode})` : '';
      lines.push(`- **[${tool.status}]** \`${tool.name}\`: ${tool.title}${exitPart}`);
      if (tool.input && tool.input.trim()) {
        lines.push('  - 输入: `' + tool.input.trim().replace(/\r?\n/g, ' ').slice(0, 300) + '`');
      }
      if (tool.output && tool.output.trim()) {
        lines.push('  - 输出摘要: `' + tool.output.trim().replace(/\r?\n/g, ' ').slice(0, 400) + '`');
      }
    }
    lines.push('');
  }

  lines.push('### 回复内容');
  lines.push('');
  lines.push(assistantMsg.content.trim() || (assistantMsg.meta?.error ? `（错误：${assistantMsg.meta.error}）` : '（无文本输出）'));
  lines.push('');

  if (assistantMsg.meta?.error) {
    lines.push(`> **错误信息**: ${assistantMsg.meta.error}`);
    lines.push('');
  }

  if (gitSnippet.trim()) {
    lines.push('### 执行后 Git 状态');
    lines.push('');
    lines.push('```text');
    lines.push(gitSnippet.trim());
    lines.push('```');
    lines.push('');
  }

  lines.push('---');
  lines.push('');
  return lines.join('\n');
}

export async function recordTurnToProjectJournal(params: {
  room: Room;
  userPrompt: string;
  assistantMsg: ChatMessage;
  recentMessages: ChatMessage[];
}): Promise<JournalWriteResult | null> {
  try {
    const paths = resolveJournalPaths(params.room);
    fs.mkdirSync(paths.journalDir, { recursive: true });
    if (paths.inProject) {
      ensureLocalGitExclude(params.room.cwd);
    }

    const gitSnippet = await getHandoffGitSnippet(params.room.cwd).catch(() => '');

    if (!fs.existsSync(paths.worklogPath)) {
      const header = [
        `# 双模工作台 · 项目工作日志与思维链记录`,
        '',
        `> 本文件由 **Agent Mobile Bridge** 自动写入，记录手机端与电脑端协同期间的每一轮指令、完整思维链（Chain of Thought）、工具执行及最终结论。`,
        `> 已自动加入本地 \`.git/info/exclude\`，不会污染 Git 提交记录。`,
        '',
        '---',
        ''
      ].join('\n');
      fs.writeFileSync(paths.worklogPath, header, 'utf8');
    }

    const entry = renderTurnMarkdown({
      room: params.room,
      userPrompt: params.userPrompt,
      assistantMsg: params.assistantMsg,
      gitSnippet
    });
    fs.appendFileSync(paths.worklogPath, entry, 'utf8');

    // Also update latest-context.md for quick desktop AI pickup
    const recentChat = params.recentMessages
      .filter((m) => (m.role === 'user' || m.role === 'assistant') && m.content.trim())
      .slice(-8);

    const latestLines: string[] = [
      `# 最新手机远程工作上下文（${formatLocalTimestamp(Date.now())}）`,
      '',
      `- **房间**: ${params.room.name}`,
      `- **项目目录**: \`${params.room.cwd}\``,
      params.room.codexThreadId ? `- **Codex 线程**: \`${params.room.codexThreadId}\`` : '',
      params.room.agyConversationId
        ? `- **Antigravity CLI 会话**: \`${params.room.agyConversationId}\`（终端接管：\`agy -r ${params.room.agyConversationId}\`）`
        : '',
      `- **完整思维链与历史日志**: \`${paths.worklogPath}\``,
      '',
      '## 近期对话摘要',
      ''
    ].filter(Boolean);

    for (const m of recentChat) {
      const who =
        m.role === 'user' ? '用户' : m.agent === 'codex' ? 'Codex' : 'Antigravity';
      latestLines.push(`### [${formatLocalTimestamp(m.updatedAt || m.createdAt)}] ${who}`);
      if (m.thinking && m.thinking.trim()) {
        latestLines.push(`> 思考摘要：${m.thinking.trim().replace(/\s+/g, ' ').slice(0, 400)}`);
      }
      if (m.tools.length > 0) {
        const toolNames = m.tools.map((t) => `${t.title}(${t.status})`).slice(0, 6).join('；');
        latestLines.push(`> 执行动作：${toolNames}`);
      }
      latestLines.push('');
      latestLines.push(m.content.trim().slice(0, 1800));
      latestLines.push('');
    }

    if (gitSnippet.trim()) {
      latestLines.push('## 当前工作区 Git 状态');
      latestLines.push('');
      latestLines.push('```text');
      latestLines.push(gitSnippet.trim());
      latestLines.push('```');
      latestLines.push('');
    }

    fs.writeFileSync(paths.latestContextPath, latestLines.join('\n'), 'utf8');
    return paths;
  } catch (err) {
    console.warn('[Journal] Failed to write project journal:', err);
    return null;
  }
}

export function readProjectJournal(room: Room, maxChars = 40000): {
  paths: JournalWriteResult;
  exists: boolean;
  content: string;
} {
  const paths = resolveJournalPaths(room);
  if (!fs.existsSync(paths.worklogPath)) {
    return { paths, exists: false, content: '' };
  }
  const raw = fs.readFileSync(paths.worklogPath, 'utf8');
  const content = raw.length > maxChars ? '…（已截断更早记录，完整内容请直接打开文件）\n\n' + raw.slice(-maxChars) : raw;
  return { paths, exists: true, content };
}
