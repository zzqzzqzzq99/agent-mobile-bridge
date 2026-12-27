import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import type { AgyAdapter } from './adapters/agyAdapter.js';
import type { CodexAdapter } from './adapters/codexAdapter.js';
import type { AppConfig, ChatMessage, ToolEvent } from './types.js';

const execFileAsync = promisify(execFile);

export interface RecentSessionSummary {
  id: string;
  agent: 'codex' | 'antigravity';
  source: 'desktop' | 'cli';
  title: string;
  preview: string;
  cwd: string | null;
  updatedAt: number;
  resumableNatively: boolean;
  messageCount?: number;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function getBrainRoot(): string {
  return path.join(process.env.USERPROFILE || '', '.gemini', 'antigravity', 'brain');
}

function cleanUserPrompt(raw: string): string {
  if (!raw) return '';
  const reqMatch = raw.match(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/i);
  const body = reqMatch ? reqMatch[1] : raw;
  return body
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, '')
    .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/gi, '')
    .replace(/<SYSTEM_MESSAGE>[\s\S]*?<\/SYSTEM_MESSAGE>/gi, '')
    .trim();
}

function detectWorkspacePathFromText(text: string): string | null {
  const matches = text.match(/([A-Za-z]:\\[A-Za-z0-9_\u4e00-\u9fa5.\-/\\]+)/g);
  if (!matches) return null;
  for (const m of matches) {
    try {
      const cleaned = m.replace(/[),.;:`'"\]}]+$/, '');
      if (cleaned.length < 4) continue;
      if (fs.existsSync(cleaned) && fs.statSync(cleaned).isDirectory()) {
        return cleaned;
      }
      const parent = path.dirname(cleaned);
      if (parent && parent.length > 3 && fs.existsSync(parent) && fs.statSync(parent).isDirectory()) {
        return parent;
      }
    } catch {
      // ignore
    }
  }
  return null;
}

interface ParsedTranscriptTurn {
  role: 'user' | 'assistant';
  content: string;
  thinking: string;
  createdAt: number;
}

function parseTranscriptTurns(transcriptPath: string): ParsedTranscriptTurn[] {
  const raw = fs.readFileSync(transcriptPath, 'utf8');
  const lines = raw.split(/\r?\n/);
  const turns: ParsedTranscriptTurn[] = [];

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      continue;
    }

    const type = typeof obj.type === 'string' ? obj.type : '';
    const source = typeof obj.source === 'string' ? obj.source : '';
    const contentRaw = typeof obj.content === 'string' ? obj.content : '';
    const thinkingRaw = typeof obj.thinking === 'string' ? obj.thinking : '';
    const createdAtStr = typeof obj.created_at === 'string' ? obj.created_at : '';
    const ts = createdAtStr ? Date.parse(createdAtStr) || Date.now() : Date.now();

    if (type === 'USER_INPUT' && source !== 'SYSTEM') {
      const cleaned = cleanUserPrompt(contentRaw);
      if (cleaned) {
        turns.push({ role: 'user', content: cleaned, thinking: '', createdAt: ts });
      }
      continue;
    }

    if (type === 'PLANNER_RESPONSE') {
      const cleaned = contentRaw.trim();
      if (cleaned) {
        turns.push({
          role: 'assistant',
          content: cleaned,
          thinking: thinkingRaw.trim(),
          createdAt: ts
        });
      }
    }
  }

  return turns;
}

function scanAntigravityDesktopSessions(limit = 20): RecentSessionSummary[] {
  const root = getBrainRoot();
  if (!fs.existsSync(root)) return [];

  const entries: Array<{ id: string; transcriptPath: string; mtimeMs: number }> = [];
  for (const d of fs.readdirSync(root, { withFileTypes: true })) {
    if (!d.isDirectory() || !UUID_RE.test(d.name)) continue;
    const transcriptPath = path.join(root, d.name, '.system_generated', 'logs', 'transcript.jsonl');
    if (!fs.existsSync(transcriptPath)) continue;
    try {
      const st = fs.statSync(transcriptPath);
      entries.push({ id: d.name, transcriptPath, mtimeMs: st.mtimeMs });
    } catch {
      // ignore
    }
  }

  entries.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const results: RecentSessionSummary[] = [];

  for (const item of entries.slice(0, limit)) {
    try {
      const turns = parseTranscriptTurns(item.transcriptPath);
      if (turns.length === 0) continue;
      const firstUser = turns.find((t) => t.role === 'user');
      const lastTurn = turns[turns.length - 1];
      const titleSource = firstUser?.content || lastTurn.content;
      const title = titleSource.replace(/\s+/g, ' ').slice(0, 65) || 'Antigravity 桌面会话';
      const preview = lastTurn.content.replace(/\s+/g, ' ').slice(0, 140);
      const cwd =
        detectWorkspacePathFromText(firstUser?.content || '') ||
        detectWorkspacePathFromText(lastTurn.content) ||
        null;

      results.push({
        id: item.id,
        agent: 'antigravity',
        source: 'desktop',
        title,
        preview,
        cwd,
        updatedAt: Math.floor(item.mtimeMs),
        resumableNatively: false,
        messageCount: turns.length
      });
    } catch {
      // skip unreadable transcript
    }
  }

  return results;
}

export function readAntigravityBrainMessages(conversationId: string, roomId: string): {
  messages: Array<Omit<ChatMessage, 'id' | 'createdAt' | 'updatedAt'>>;
  title: string;
  cwd: string | null;
} {
  if (!UUID_RE.test(conversationId)) {
    throw new Error('Invalid Antigravity conversation ID');
  }
  const transcriptPath = path.join(getBrainRoot(), conversationId, '.system_generated', 'logs', 'transcript.jsonl');
  if (!fs.existsSync(transcriptPath)) {
    throw new Error('未找到该 Antigravity 桌面会话记录');
  }

  const turns = parseTranscriptTurns(transcriptPath);
  const firstUser = turns.find((t) => t.role === 'user');
  const title = (firstUser?.content || 'Antigravity 桌面会话').replace(/\s+/g, ' ').slice(0, 48);
  const cwd = firstUser ? detectWorkspacePathFromText(firstUser.content) : null;
  const recent = turns.slice(-40);

  const messages: Array<Omit<ChatMessage, 'id' | 'createdAt' | 'updatedAt'>> = recent.map((t) => ({
    roomId,
    role: t.role,
    kind: 'chat',
    agent: 'antigravity',
    content: t.content,
    thinking: t.thinking,
    tools: [] as ToolEvent[],
    status: 'done',
    meta: { conversationId }
  }));

  return { messages, title, cwd };
}

let agyCliCache: { items: RecentSessionSummary[]; ts: number } | null = null;

async function listAntigravityCliSessions(config: AppConfig): Promise<RecentSessionSummary[]> {
  if (!config.agyPath || !fs.existsSync(config.agyPath)) return [];
  if (agyCliCache && Date.now() - agyCliCache.ts < 15000) {
    return agyCliCache.items;
  }

  try {
    const { stdout } = await execFileAsync(config.agyPath, ['conversations', 'list'], {
      windowsHide: true,
      timeout: 5000,
      encoding: 'utf8'
    });
    const items: RecentSessionSummary[] = [];
    for (const line of stdout.split(/\r?\n/)) {
      const m = line.match(/^([0-9a-f-]{36})\s+\S+\s+\S+\s+(\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2})\s+(\S+)\s+(.*)$/i);
      if (!m) continue;
      const [, id, dateStr, , titleRaw] = m;
      const title = (titleRaw || '').trim() || 'Antigravity CLI 会话';
      const parsedTs = Date.parse(dateStr.replace(' ', 'T') + ':00') || Date.now();
      items.push({
        id,
        agent: 'antigravity',
        source: 'cli',
        title: title.slice(0, 65),
        preview: title.slice(0, 140),
        cwd: null,
        updatedAt: parsedTs,
        resumableNatively: true
      });
    }
    agyCliCache = { items, ts: Date.now() };
    return items;
  } catch {
    return [];
  }
}

export async function listRecentSessions(params: {
  agentFilter: 'all' | 'codex' | 'antigravity';
  config: AppConfig;
  codex: CodexAdapter;
  _agy?: AgyAdapter;
}): Promise<RecentSessionSummary[]> {
  const results: RecentSessionSummary[] = [];

  const tasks: Array<Promise<void>> = [];

  if (params.agentFilter === 'all' || params.agentFilter === 'codex') {
    tasks.push(
      params.codex
        .listThreads(20)
        .then((threads) => {
          for (const t of threads) {
            results.push({
              id: t.id,
              agent: 'codex',
              source: 'desktop',
              title: t.title,
              preview: t.preview,
              cwd: t.cwd || null,
              updatedAt: t.updatedAt,
              resumableNatively: true
            });
          }
        })
        .catch(() => {
          // Codex unavailable or busy
        })
    );
  }

  if (params.agentFilter === 'all' || params.agentFilter === 'antigravity') {
    tasks.push(
      Promise.resolve().then(() => {
        results.push(...scanAntigravityDesktopSessions(20));
      })
    );
    tasks.push(
      listAntigravityCliSessions(params.config).then((cliItems) => {
        for (const c of cliItems) {
          if (!results.some((r) => r.id === c.id)) {
            results.push(c);
          }
        }
      })
    );
  }

  await Promise.all(tasks);
  results.sort((a, b) => b.updatedAt - a.updatedAt);
  return results;
}
