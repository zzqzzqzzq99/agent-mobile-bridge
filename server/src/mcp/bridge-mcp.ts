/**
 * Optional lightweight stdio MCP server exposing `ask_codex` and `ask_antigravity`
 * via the local Agent Mobile Bridge gateway (http://127.0.0.1:8787).
 *
 * Register in ~/.codex/config.toml or ~/.gemini/config/mcp_config.json if you want
 * Codex and Antigravity to autonomously call each other through the bridge.
 */
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const CONFIG_PATH = path.resolve(__dirname, '..', '..', '..', 'config.local.json');

interface BridgeConfig {
  port?: number;
  accessToken?: string;
}

function loadConfig(): BridgeConfig {
  if (!fs.existsSync(CONFIG_PATH)) return {};
  return JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')) as BridgeConfig;
}

async function callBridge(pathname: string, method = 'GET', body?: unknown): Promise<unknown> {
  const cfg = loadConfig();
  const baseUrl = `http://127.0.0.1:${cfg.port || 8787}`;
  const res = await fetch(`${baseUrl}${pathname}`, {
    method,
    headers: {
      Authorization: `Bearer ${cfg.accessToken || ''}`,
      'Content-Type': 'application/json'
    },
    body: body ? JSON.stringify(body) : undefined
  });
  return res.json();
}

function reply(id: unknown, result: unknown): void {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n');
}

function replyError(id: unknown, message: string): void {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32000, message } }) + '\n');
}

const TOOLS = [
  {
    name: 'ask_codex',
    description: 'Send a prompt to local Codex via Agent Mobile Bridge and wait for the result.',
    inputSchema: {
      type: 'object',
      properties: {
        roomId: { type: 'string', description: 'Optional existing room ID. If omitted, uses cwd.' },
        cwd: { type: 'string', description: 'Workspace directory path when creating a room.' },
        prompt: { type: 'string', description: 'Instruction for Codex.' }
      },
      required: ['prompt']
    }
  },
  {
    name: 'ask_antigravity',
    description: 'Send a prompt to local Antigravity (agy) via Agent Mobile Bridge and wait for the result.',
    inputSchema: {
      type: 'object',
      properties: {
        roomId: { type: 'string', description: 'Optional existing room ID. If omitted, uses cwd.' },
        cwd: { type: 'string', description: 'Workspace directory path when creating a room.' },
        prompt: { type: 'string', description: 'Instruction for Antigravity.' }
      },
      required: ['prompt']
    }
  }
];

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on('line', async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let req: { id?: unknown; method?: string; params?: Record<string, unknown> };
  try {
    req = JSON.parse(trimmed) as typeof req;
  } catch {
    return;
  }

  if (req.method === 'initialize') {
    reply(req.id, {
      protocolVersion: '2024-11-05',
      capabilities: { tools: {} },
      serverInfo: { name: 'agent-mobile-bridge-mcp', version: '1.0.0' }
    });
    return;
  }

  if (req.method === 'notifications/initialized') return;

  if (req.method === 'tools/list') {
    reply(req.id, { tools: TOOLS });
    return;
  }

  if (req.method === 'tools/call') {
    const params = req.params || {};
    const toolName = String(params.name || '');
    const args = (params.arguments || {}) as { roomId?: string; cwd?: string; prompt?: string };
    const target = toolName === 'ask_codex' ? 'codex' : toolName === 'ask_antigravity' ? 'antigravity' : null;
    if (!target || !args.prompt) {
      replyError(req.id, 'Invalid tool call');
      return;
    }

    try {
      let roomId = args.roomId;
      if (!roomId) {
        const roomsRes = (await callBridge('/api/rooms')) as { rooms?: Array<{ id: string; cwd: string }> };
        const cwd = args.cwd || process.cwd();
        const found = (roomsRes.rooms || []).find((r) => r.cwd.toLowerCase() === path.resolve(cwd).toLowerCase());
        if (found) {
          roomId = found.id;
        } else {
          const created = (await callBridge('/api/rooms', 'POST', {
            name: path.basename(cwd),
            cwd,
            defaultAgent: target
          })) as { room?: { id: string } };
          roomId = created.room?.id;
        }
      }
      if (!roomId) throw new Error('Failed to resolve roomId');

      const res = (await callBridge(`/api/rooms/${encodeURIComponent(roomId)}/send`, 'POST', {
        target,
        prompt: args.prompt
      })) as { assistantMessage?: { content?: string; status?: string; meta?: { error?: string } } };

      const content = res.assistantMessage?.content || res.assistantMessage?.meta?.error || '(empty response)';
      reply(req.id, { content: [{ type: 'text', text: content }] });
    } catch (err) {
      replyError(req.id, err instanceof Error ? err.message : String(err));
    }
    return;
  }

  if (req.id !== undefined) {
    replyError(req.id, `Unsupported method: ${req.method}`);
  }
});
