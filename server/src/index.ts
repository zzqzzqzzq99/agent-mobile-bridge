import fs from 'node:fs';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import path from 'node:path';
import QRCode from 'qrcode';
import { WebSocket, WebSocketServer } from 'ws';
import { AgyAdapter } from './adapters/agyAdapter.js';
import { CodexAdapter } from './adapters/codexAdapter.js';
import { sendUnauthorized, verifyRequestAuth } from './auth.js';
import {
  WEB_DIST_DIR,
  generateAccessToken,
  loadOrCreateConfig,
  saveConfig
} from './config.js';
import { Orchestrator } from './orchestrator.js';
import { readProjectJournal } from './projectJournal.js';
import { listRecentSessions, readAntigravityBrainMessages } from './recentSessions.js';
import { captureScreenJpeg, controlDesktopWindow, listScreenSources } from './screen.js';
import { Store } from './store.js';
import type { AgentId, CollabMode, ReasoningEffortLevel, WsEvent } from './types.js';
import { getGitSummary, isPathAllowed, listDirectories } from './workspace.js';

const config = loadOrCreateConfig();
const store = new Store();
store.markOrphanedStreamingMessagesStopped();

const startedAt = Date.now();
const wsClients = new Set<WebSocket>();
let pairingState: {
  publicBase: string | null;
  tunnelLabel: string;
  updatedAt: number;
} = {
  publicBase: config.tunnelUrl || null,
  tunnelLabel: config.tunnelName ? 'Cloudflare Named Tunnel' : '',
  updatedAt: Date.now()
};

function broadcast(event: WsEvent): void {
  const payload = JSON.stringify(event);
  for (const ws of wsClients) {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(payload);
    }
  }
}

const codex = new CodexAdapter(config, (type, approval) => {
  broadcast({
    type: type === 'required' ? 'approval_required' : 'approval_resolved',
    roomId: approval.roomId,
    payload: approval,
    ts: Date.now()
  });
});

const agy = new AgyAdapter(config);
const orchestrator = new Orchestrator(store, codex, agy, broadcast);

function sendJson(res: ServerResponse, status: number, data: unknown): void {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(JSON.stringify(data));
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > 2 * 1024 * 1024) {
      throw new Error('Request body too large');
    }
    chunks.push(buf);
  }
  if (chunks.length === 0) return {};
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (!text) return {};
  return JSON.parse(text) as Record<string, unknown>;
}

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2'
};

function serveStatic(req: IncomingMessage, res: ServerResponse, pathname: string): void {
  if (!fs.existsSync(WEB_DIST_DIR)) {
    res.writeHead(503, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Frontend not built yet. Run: npm run build:web');
    return;
  }

  let safePath = path.normalize(pathname).replace(/^(\.\.[/\\])+/, '');
  if (safePath === '/' || safePath === '\\') safePath = '/index.html';
  let filePath = path.join(WEB_DIST_DIR, safePath);

  if (!filePath.startsWith(WEB_DIST_DIR)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }

  if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
    // SPA fallback
    filePath = path.join(WEB_DIST_DIR, 'index.html');
  }

  const ext = path.extname(filePath).toLowerCase();
  const contentType = MIME_TYPES[ext] || 'application/octet-stream';
  const cacheControl = ext === '.html' || safePath === '/sw.js' ? 'no-cache' : 'public, max-age=3600';

  res.writeHead(200, {
    'Content-Type': contentType,
    'Cache-Control': cacheControl,
    'X-Content-Type-Options': 'nosniff'
  });
  fs.createReadStream(filePath).pipe(res);
}

function applyCors(req: IncomingMessage, res: ServerResponse): void {
  const origin = req.headers.origin;
  if (typeof origin === 'string' && origin.trim()) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
  } else {
    res.setHeader('Access-Control-Allow-Origin', '*');
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, X-Bridge-Token, X-Requested-With');
  res.setHeader('Access-Control-Max-Age', '86400');
}

const server = http.createServer(async (req, res) => {
  try {
    applyCors(req, res);
    const url = new URL(req.url || '/', `http://${config.host}:${config.port}`);
    const pathname = url.pathname;
    const method = req.method || 'GET';

    // Handle CORS preflight requests (needed by Capacitor WebView origin https://localhost)
    if (method === 'OPTIONS' && pathname.startsWith('/api/')) {
      res.writeHead(204);
      res.end();
      return;
    }

    // Public minimal health probe
    if (method === 'GET' && pathname === '/api/health') {
      sendJson(res, 200, { ok: true, uptimeSec: Math.floor((Date.now() - startedAt) / 1000) });
      return;
    }

    // All other /api/* endpoints require auth token
    if (pathname.startsWith('/api/')) {
      const auth = verifyRequestAuth(req, config);
      if (!auth.ok) {
        sendUnauthorized(res, auth.status, auth.error);
        return;
      }

      if (method === 'GET' && pathname === '/api/status') {
        const [codexHealth, agyHealth] = await Promise.all([codex.getHealth(), agy.getHealth()]);
        sendJson(res, 200, {
          ok: true,
          uptimeSec: Math.floor((Date.now() - startedAt) / 1000),
          agents: [codexHealth, agyHealth],
          activeRuns: orchestrator.getActiveRuns(),
          pendingApprovals: codex.getPendingApprovals(),
          allowedRoots: config.allowedRoots
        });
        return;
      }

      if (method === 'POST' && pathname === '/api/token/rotate') {
        const nextToken = generateAccessToken();
        config.accessToken = nextToken;
        saveConfig(config);
        sendJson(res, 200, { ok: true, accessToken: nextToken });
        return;
      }

      if (method === 'GET' && pathname === '/api/fs/list') {
        const requested = url.searchParams.get('path') || undefined;
        try {
          const listing = listDirectories(requested, config.allowedRoots);
          sendJson(res, 200, { ok: true, ...listing });
        } catch (err) {
          sendJson(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
        }
        return;
      }

      if (method === 'GET' && pathname === '/api/screen/sources') {
        const result = await listScreenSources();
        sendJson(res, 200, { ok: true, ...result });
        return;
      }

      if (method === 'GET' && pathname === '/api/screen/capture') {
        const sourceId = url.searchParams.get('source') || 'monitor:primary';
        const maxWidth = Number(url.searchParams.get('width') || 960);
        const quality = Number(url.searchParams.get('quality') || 65);
        try {
          const shot = await captureScreenJpeg({
            sourceId,
            maxWidth,
            quality,
            pythonPath: config.pythonPath
          });
          res.writeHead(200, {
            'Content-Type': 'image/jpeg',
            'Content-Length': shot.buffer.length,
            'Cache-Control': 'no-store',
            'X-Screen-Source': encodeURIComponent(shot.sourceTitle)
          });
          res.end(shot.buffer);
        } catch (err) {
          sendJson(res, 500, { ok: false, error: err instanceof Error ? err.message : String(err) });
        }
        return;
      }

      if (method === 'GET' && pathname === '/api/pairing') {
        const localUrl = `http://${config.host}:${config.port}/?token=${config.accessToken}`;
        const mobileUrl = pairingState.publicBase
          ? `${pairingState.publicBase.replace(/\/+$/, '')}/?token=${config.accessToken}`
          : localUrl;
        let qrSvg = '';
        try {
          qrSvg = await QRCode.toString(mobileUrl, {
            type: 'svg',
            errorCorrectionLevel: 'L',
            margin: 3,
            color: { dark: '#000000', light: '#ffffff' }
          });
        } catch {
          qrSvg = '';
        }
        sendJson(res, 200, {
          ok: true,
          publicBase: pairingState.publicBase,
          tunnelLabel: pairingState.tunnelLabel,
          localUrl,
          mobileUrl,
          qrSvg,
          updatedAt: pairingState.updatedAt
        });
        return;
      }

      if (method === 'POST' && pathname === '/api/pairing') {
        const body = await readJsonBody(req);
        const publicBase = typeof body.publicBase === 'string' ? body.publicBase.trim().replace(/\/+$/, '') : null;
        const tunnelLabel = typeof body.tunnelLabel === 'string' ? body.tunnelLabel.trim() : '';
        pairingState = {
          publicBase: publicBase || null,
          tunnelLabel,
          updatedAt: Date.now()
        };
        sendJson(res, 200, { ok: true, pairing: pairingState });
        return;
      }

      if (method === 'POST' && pathname === '/api/screen/window') {
        const body = await readJsonBody(req);
        const actionRaw = typeof body.action === 'string' ? body.action : '';
        if (!['tile_ai', 'focus_antigravity', 'focus_codex', 'focus_workbench', 'hide_qr', 'focus_window'].includes(actionRaw)) {
          sendJson(res, 400, { ok: false, error: 'Invalid window action' });
          return;
        }
        const hwnd = typeof body.hwnd === 'number' ? body.hwnd : undefined;
        try {
          const result = await controlDesktopWindow({
            action: actionRaw as 'tile_ai' | 'focus_antigravity' | 'focus_codex' | 'focus_workbench' | 'hide_qr' | 'focus_window',
            hwnd,
            pythonPath: config.pythonPath
          });
          sendJson(res, 200, result);
        } catch (err) {
          sendJson(res, 500, { ok: false, error: err instanceof Error ? err.message : String(err) });
        }
        return;
      }

      if (method === 'GET' && pathname === '/api/recent') {
        const agentParam = url.searchParams.get('agent') || 'all';
        const agentFilter =
          agentParam === 'codex' || agentParam === 'antigravity' ? agentParam : 'all';
        const sessions = await listRecentSessions({ agentFilter, config, codex, _agy: agy });
        sendJson(res, 200, { ok: true, sessions });
        return;
      }

      const openCodexMatch = pathname.match(/^\/api\/recent\/codex\/([^/]+)\/open$/);
      if (openCodexMatch && method === 'POST') {
        const threadId = decodeURIComponent(openCodexMatch[1]);
        const body = await readJsonBody(req);
        const refresh = body.refresh === true;
        let room = store.listRooms().find((r) => r.codexThreadId === threadId) || null;
        let hydratedCount = 0;

        if (!room || refresh || store.getMessages(room.id).length === 0) {
          const history = await codex.readThreadHistory(threadId, room?.id || 'pending');
          const safeCwd =
            history.cwd && isPathAllowed(history.cwd, config.allowedRoots) && fs.existsSync(history.cwd)
              ? history.cwd
              : config.allowedRoots[0];

          if (!room) {
            room = store.createRoom({
              name: history.title || 'Codex 桌面会话',
              cwd: safeCwd,
              defaultAgent: 'codex'
            });
            store.updateRoom(room.id, { codexThreadId: threadId });
          }

          if (store.getMessages(room.id).length === 0) {
            let lastHydratedId: string | null = null;
            for (const m of history.messages) {
              const saved = store.addMessage({ ...m, roomId: room.id });
              lastHydratedId = saved.id;
              hydratedCount += 1;
            }
            if (lastHydratedId) {
              store.updateRoom(room.id, { codexSyncedMessageId: lastHydratedId });
            }
            if (hydratedCount > 0) {
              store.addMessage({
                roomId: room.id,
                role: 'system',
                kind: 'notice',
                content: `已同步 Codex 桌面端最近 ${hydratedCount} 条记录，继续发送消息将无缝延续原上下文。`,
                thinking: '',
                tools: [],
                status: 'done',
                meta: { threadId }
              });
            }
            store.flushSync();
          }
          broadcast({ type: 'room_updated', roomId: room.id, payload: room, ts: Date.now() });
        }

        sendJson(res, 200, { ok: true, room, hydratedCount });
        return;
      }

      const openAgyMatch = pathname.match(/^\/api\/recent\/antigravity\/([^/]+)\/open$/);
      if (openAgyMatch && method === 'POST') {
        const conversationId = decodeURIComponent(openAgyMatch[1]);
        const body = await readJsonBody(req);
        const source = body.source === 'cli' ? 'cli' : 'desktop';
        const reqCwd = typeof body.cwd === 'string' ? body.cwd.trim() : '';
        const reqTitle = typeof body.title === 'string' ? body.title.trim() : '';

        let room = store.listRooms().find((r) => r.agyConversationId === conversationId) || null;
        let hydratedCount = 0;

        if (!room) {
          let title = reqTitle || (source === 'cli' ? 'Antigravity CLI 会话' : 'Antigravity 桌面会话');
          let detectedCwd: string | null = null;
          let parsedMessages: Array<Omit<import('./types.js').ChatMessage, 'id' | 'createdAt' | 'updatedAt'>> = [];

          if (source === 'desktop') {
            try {
              const brain = readAntigravityBrainMessages(conversationId, 'pending');
              title = reqTitle || brain.title;
              detectedCwd = brain.cwd;
              parsedMessages = brain.messages;
            } catch {
              // ignore if transcript missing
            }
          }

          const candidateCwd = reqCwd || detectedCwd || '';
          const safeCwd =
            candidateCwd && isPathAllowed(candidateCwd, config.allowedRoots) && fs.existsSync(candidateCwd)
              ? candidateCwd
              : config.allowedRoots[0];

          room = store.createRoom({
            name: title.slice(0, 48),
            cwd: safeCwd,
            defaultAgent: 'antigravity'
          });

          if (source === 'cli') {
            store.updateRoom(room.id, { agyConversationId: conversationId });
          }

          let lastHydratedId: string | null = null;
          for (const m of parsedMessages) {
            const saved = store.addMessage({ ...m, roomId: room.id });
            lastHydratedId = saved.id;
            hydratedCount += 1;
          }
          if (source === 'cli' && lastHydratedId) {
            store.updateRoom(room.id, { agySyncedMessageId: lastHydratedId });
          }

          if (source === 'desktop') {
            store.addMessage({
              roomId: room.id,
              role: 'system',
              kind: 'notice',
              content:
                hydratedCount > 0
                  ? `已导入 Antigravity 桌面端近期 ${hydratedCount} 条进度。可直接发消息，或点上方最后一条回复的「转交 Codex / Antigravity」带着前情提要继续。`
                  : '已创建房间。可直接开始发送指令。',
              thinking: '',
              tools: [],
              status: 'done',
              meta: { conversationId }
            });
          } else {
            store.addMessage({
              roomId: room.id,
              role: 'system',
              kind: 'notice',
              content: '已关联 Antigravity CLI 会话，继续发送消息将延续原上下文。',
              thinking: '',
              tools: [],
              status: 'done',
              meta: { conversationId }
            });
          }
          store.flushSync();
          broadcast({ type: 'room_updated', roomId: room.id, payload: room, ts: Date.now() });
        }

        sendJson(res, 200, { ok: true, room, hydratedCount });
        return;
      }

      if (method === 'GET' && pathname === '/api/rooms') {
        sendJson(res, 200, { ok: true, rooms: store.listRooms() });
        return;
      }

      if (method === 'POST' && pathname === '/api/rooms') {
        const body = await readJsonBody(req);
        const cwd = typeof body.cwd === 'string' ? body.cwd.trim() : '';
        const name = typeof body.name === 'string' ? body.name.trim() : '';
        const defaultAgent: AgentId = body.defaultAgent === 'antigravity' ? 'antigravity' : 'codex';
        if (!cwd) {
          sendJson(res, 400, { ok: false, error: 'cwd is required' });
          return;
        }
        if (!isPathAllowed(cwd, config.allowedRoots)) {
          sendJson(res, 403, { ok: false, error: 'cwd is outside allowedRoots' });
          return;
        }
        if (!fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) {
          sendJson(res, 400, { ok: false, error: `Directory does not exist: ${cwd}` });
          return;
        }
        const room = store.createRoom({ name, cwd, defaultAgent });
        broadcast({ type: 'room_updated', roomId: room.id, payload: room, ts: Date.now() });
        sendJson(res, 201, { ok: true, room });
        return;
      }

      const roomMatch = pathname.match(/^\/api\/rooms\/([^/]+)(\/.*)?$/);
      if (roomMatch) {
        const roomId = decodeURIComponent(roomMatch[1]);
        const sub = roomMatch[2] || '';
        const room = store.getRoom(roomId);
        if (!room) {
          sendJson(res, 404, { ok: false, error: 'Room not found' });
          return;
        }

        if (method === 'DELETE' && sub === '') {
          await orchestrator.stopRoom(roomId);
          store.deleteRoom(roomId);
          broadcast({ type: 'room_deleted', roomId, payload: { id: roomId }, ts: Date.now() });
          sendJson(res, 200, { ok: true });
          return;
        }

        if (method === 'GET' && sub === '/messages') {
          sendJson(res, 200, {
            ok: true,
            room,
            messages: store.getMessages(roomId),
            arenas: store.listArenas(roomId),
            activeRuns: orchestrator.getActiveRuns(roomId),
            pendingApprovals: codex.getPendingApprovals(roomId)
          });
          return;
        }

        if (method === 'GET' && sub === '/arenas') {
          sendJson(res, 200, { ok: true, arenas: store.listArenas(roomId) });
          return;
        }

        if (method === 'GET' && sub === '/git') {
          const summary = await getGitSummary(room.cwd);
          sendJson(res, 200, { ok: true, ...summary });
          return;
        }

        if (method === 'GET' && sub === '/journal') {
          const journal = readProjectJournal(room);
          sendJson(res, 200, {
            ok: true,
            exists: journal.exists,
            inProject: journal.paths.inProject,
            worklogPath: journal.paths.worklogPath,
            latestContextPath: journal.paths.latestContextPath,
            content: journal.content,
            codexThreadId: room.codexThreadId,
            agyConversationId: room.agyConversationId
          });
          return;
        }

        if (method === 'POST' && sub === '/cwd') {
          const body = await readJsonBody(req);
          const nextCwd = typeof body.cwd === 'string' ? body.cwd.trim() : '';
          if (!nextCwd) {
            sendJson(res, 400, { ok: false, error: 'cwd is required' });
            return;
          }
          if (!isPathAllowed(nextCwd, config.allowedRoots)) {
            sendJson(res, 403, { ok: false, error: 'cwd is outside allowedRoots' });
            return;
          }
          if (!fs.existsSync(nextCwd) || !fs.statSync(nextCwd).isDirectory()) {
            sendJson(res, 400, { ok: false, error: `Directory does not exist: ${nextCwd}` });
            return;
          }
          const resolved = path.resolve(nextCwd);
          const updatedRoom = store.updateRoom(roomId, { cwd: resolved });
          store.flushSync();
          if (updatedRoom) {
            broadcast({ type: 'room_updated', roomId, payload: updatedRoom, ts: Date.now() });
          }
          sendJson(res, 200, { ok: true, room: updatedRoom });
          return;
        }

        if (method === 'POST' && sub === '/send') {
          const body = await readJsonBody(req);
          const prompt = typeof body.prompt === 'string' ? body.prompt : '';
          const target: AgentId = body.target === 'antigravity' ? 'antigravity' : 'codex';
          const asyncMode = body.async === true;
          const model = typeof body.model === 'string' && body.model.trim() ? body.model.trim() : undefined;
          const effortRaw = typeof body.effort === 'string' ? body.effort : undefined;
          const effort: ReasoningEffortLevel | undefined =
            effortRaw && ['default', 'low', 'medium', 'high', 'xhigh'].includes(effortRaw)
              ? (effortRaw as ReasoningEffortLevel)
              : undefined;

          if (!prompt.trim()) {
            sendJson(res, 400, { ok: false, error: 'prompt is required' });
            return;
          }

          if (asyncMode) {
            void orchestrator.sendDirect({ roomId, target, prompt, model, effort }).catch(() => {
              // errors already pushed as turn_error events
            });
            sendJson(res, 202, { ok: true, accepted: true });
            return;
          }

          const result = await orchestrator.sendDirect({ roomId, target, prompt, model, effort });
          sendJson(res, 200, { ok: true, ...result });
          return;
        }

        if (method === 'POST' && sub === '/handoff') {
          const body = await readJsonBody(req);
          const targetAgent: AgentId = body.targetAgent === 'antigravity' ? 'antigravity' : 'codex';
          const fromMessageId = typeof body.fromMessageId === 'string' ? body.fromMessageId : undefined;
          const instruction = typeof body.instruction === 'string' ? body.instruction : undefined;
          const asyncMode = body.async === true;

          if (asyncMode) {
            void orchestrator.handoff({ roomId, fromMessageId, targetAgent, instruction }).catch(() => {
              // errors pushed via WS
            });
            sendJson(res, 202, { ok: true, accepted: true });
            return;
          }

          const result = await orchestrator.handoff({ roomId, fromMessageId, targetAgent, instruction });
          sendJson(res, 200, { ok: true, ...result });
          return;
        }

        if (method === 'POST' && sub === '/collab') {
          const body = await readJsonBody(req);
          const modeRaw = typeof body.mode === 'string' ? body.mode : '';
          const prompt = typeof body.prompt === 'string' ? body.prompt : '';
          if (!['plan_build', 'build_review', 'compare', 'auto_review_loop', 'worktree_arena'].includes(modeRaw)) {
            sendJson(res, 400, { ok: false, error: 'Invalid collab mode' });
            return;
          }
          if (!prompt.trim()) {
            sendJson(res, 400, { ok: false, error: 'prompt is required' });
            return;
          }

          const asyncMode = body.async !== false;
          if (asyncMode) {
            void orchestrator.runCollab({ roomId, mode: modeRaw as CollabMode, prompt }).catch(() => {
              // errors pushed via WS
            });
            sendJson(res, 202, { ok: true, accepted: true });
            return;
          }

          await orchestrator.runCollab({ roomId, mode: modeRaw as CollabMode, prompt });
          sendJson(res, 200, { ok: true });
          return;
        }

        if (method === 'POST' && sub === '/stop') {
          const resStop = await orchestrator.stopRoom(roomId);
          sendJson(res, 200, { ok: true, ...resStop });
          return;
        }
      }

      const arenaMatch = pathname.match(/^\/api\/arenas\/([^/]+)\/(apply|discard)$/);
      if (arenaMatch && method === 'POST') {
        const arenaId = decodeURIComponent(arenaMatch[1]);
        const op = arenaMatch[2];
        try {
          if (op === 'apply') {
            const body = await readJsonBody(req);
            const winner: AgentId = body.winner === 'antigravity' ? 'antigravity' : 'codex';
            const arena = await orchestrator.applyArena(arenaId, winner);
            sendJson(res, 200, { ok: true, arena });
          } else {
            const arena = await orchestrator.discardArena(arenaId);
            sendJson(res, 200, { ok: true, arena });
          }
        } catch (err) {
          sendJson(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
        }
        return;
      }

      const approvalMatch = pathname.match(/^\/api\/approvals\/([^/]+)$/);
      if (approvalMatch && method === 'POST') {
        const approvalId = decodeURIComponent(approvalMatch[1]);
        const body = await readJsonBody(req);
        const decision = body.decision === 'approve' ? 'approve' : 'decline';
        const scope = body.scope === 'session' ? 'session' : 'once';
        const resolved = codex.resolveApproval(approvalId, decision, scope);
        if (!resolved) {
          sendJson(res, 404, { ok: false, error: 'Approval not found or already resolved' });
          return;
        }
        sendJson(res, 200, { ok: true, approvalId, decision, scope });
        return;
      }

      sendJson(res, 404, { ok: false, error: `Unknown endpoint: ${method} ${pathname}` });
      return;
    }

    serveStatic(req, res, pathname);
  } catch (err) {
    console.error('[HTTP ERROR]', err);
    if (!res.headersSent) {
      sendJson(res, 500, { ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  }
});

const wss = new WebSocketServer({ noServer: true });

server.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url || '/', `http://${config.host}:${config.port}`);
  if (url.pathname !== '/ws') {
    socket.destroy();
    return;
  }
  const auth = verifyRequestAuth(req, config);
  if (!auth.ok) {
    socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
    socket.destroy();
    return;
  }
  wss.handleUpgrade(req, socket, head, (ws) => {
    wss.emit('connection', ws, req);
  });
});

wss.on('connection', (ws, req) => {
  wsClients.add(ws);
  let isAlive = true;
  const wsUrl = new URL(req.url || '/ws', `http://${config.host}:${config.port}`);
  const clientKind = wsUrl.searchParams.get('client') || 'unknown';
  ws.send(
    JSON.stringify({
      type: 'connected',
      payload: {
        activeRuns: orchestrator.getActiveRuns(),
        pendingApprovals: codex.getPendingApprovals()
      },
      ts: Date.now()
    } satisfies WsEvent)
  );

  if (clientKind === 'mobile') {
    broadcast({
      type: 'client_connected',
      payload: { client: 'mobile' },
      ts: Date.now()
    });
  }

  ws.on('pong', () => {
    isAlive = true;
  });

  ws.on('message', (raw) => {
    isAlive = true;
    try {
      const text = typeof raw === 'string' ? raw : raw.toString('utf8');
      const parsed = JSON.parse(text) as { type?: unknown };
      if (parsed?.type === 'ping' && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'pong', payload: null, ts: Date.now() } satisfies WsEvent));
      }
    } catch {
      // ignore malformed client messages
    }
  });

  const pingInterval = setInterval(() => {
    if (!isAlive) {
      clearInterval(pingInterval);
      ws.terminate();
      return;
    }
    if (ws.readyState === WebSocket.OPEN) {
      isAlive = false;
      ws.ping();
    }
  }, 25000);

  ws.on('close', () => {
    clearInterval(pingInterval);
    wsClients.delete(ws);
  });
});

server.listen(config.port, config.host, () => {
  console.log(`[Bridge] Listening strictly on http://${config.host}:${config.port}`);
  console.log(`[Bridge] Allowed roots: ${config.allowedRoots.join(', ')}`);
  console.log(`[Bridge] Codex JS: ${config.codexJsPath || 'NOT FOUND'}`);
  console.log(`[Bridge] Antigravity CLI: ${config.agyPath || 'NOT FOUND'}`);
});

function shutdown(): void {
  store.flushSync();
  codex.dispose();
  agy.dispose();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 2000).unref();
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
