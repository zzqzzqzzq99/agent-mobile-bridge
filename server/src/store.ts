import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from './config.js';
import type { AgentId, ArenaRun, ChatMessage, Room } from './types.js';

interface PersistedData {
  rooms: Room[];
  messages: Record<string, ChatMessage[]>;
  arenas: Record<string, ArenaRun[]>;
}

const MAX_MESSAGES_PER_ROOM = 400;

export class Store {
  private readonly filePath: string;
  private data: PersistedData;
  private saveTimer: NodeJS.Timeout | null = null;

  constructor(dataDir: string = DATA_DIR) {
    fs.mkdirSync(dataDir, { recursive: true });
    this.filePath = path.join(dataDir, 'rooms.json');
    this.data = this.load();
  }

  private load(): PersistedData {
    if (!fs.existsSync(this.filePath)) {
      return { rooms: [], messages: {}, arenas: {} };
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf8')) as Partial<PersistedData>;
      return {
        rooms: Array.isArray(parsed.rooms) ? parsed.rooms : [],
        messages: parsed.messages && typeof parsed.messages === 'object' ? parsed.messages : {},
        arenas: parsed.arenas && typeof parsed.arenas === 'object' ? parsed.arenas : {}
      };
    } catch {
      return { rooms: [], messages: {}, arenas: {} };
    }
  }

  private scheduleSave(): void {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.flushSync();
    }, 150);
  }

  flushSync(): void {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const tmpPath = `${this.filePath}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(this.data, null, 2), 'utf8');
    fs.renameSync(tmpPath, this.filePath);
  }

  listRooms(): Room[] {
    return [...this.data.rooms].sort((a, b) => b.updatedAt - a.updatedAt);
  }

  getRoom(roomId: string): Room | null {
    return this.data.rooms.find((r) => r.id === roomId) || null;
  }

  createRoom(params: { name: string; cwd: string; defaultAgent?: AgentId }): Room {
    const now = Date.now();
    const room: Room = {
      id: `room_${crypto.randomBytes(6).toString('hex')}`,
      name: params.name.trim() || path.basename(params.cwd) || '新工作区',
      cwd: path.resolve(params.cwd),
      codexThreadId: null,
      agyConversationId: null,
      codexSyncedMessageId: null,
      agySyncedMessageId: null,
      defaultAgent: params.defaultAgent || 'codex',
      createdAt: now,
      updatedAt: now
    };
    this.data.rooms.push(room);
    this.data.messages[room.id] = [];
    this.flushSync();
    return room;
  }

  updateRoom(
    roomId: string,
    patch: Partial<
      Pick<
        Room,
        | 'name'
        | 'cwd'
        | 'codexThreadId'
        | 'agyConversationId'
        | 'codexSyncedMessageId'
        | 'agySyncedMessageId'
        | 'defaultAgent'
        | 'lastMessagePreview'
      >
    >
  ): Room | null {
    const room = this.getRoom(roomId);
    if (!room) return null;
    Object.assign(room, patch, { updatedAt: Date.now() });
    this.scheduleSave();
    return room;
  }

  deleteRoom(roomId: string): boolean {
    const idx = this.data.rooms.findIndex((r) => r.id === roomId);
    if (idx === -1) return false;
    this.data.rooms.splice(idx, 1);
    delete this.data.messages[roomId];
    delete this.data.arenas[roomId];
    this.flushSync();
    return true;
  }

  listArenas(roomId: string): ArenaRun[] {
    const list = this.data.arenas[roomId];
    return list ? [...list].sort((a, b) => b.createdAt - a.createdAt) : [];
  }

  getArena(arenaId: string): ArenaRun | null {
    for (const list of Object.values(this.data.arenas)) {
      const found = list.find((a) => a.id === arenaId);
      if (found) return found;
    }
    return null;
  }

  saveArena(arena: ArenaRun): ArenaRun {
    if (!this.data.arenas[arena.roomId]) {
      this.data.arenas[arena.roomId] = [];
    }
    const list = this.data.arenas[arena.roomId];
    const idx = list.findIndex((a) => a.id === arena.id);
    if (idx >= 0) list[idx] = arena;
    else list.push(arena);
    this.scheduleSave();
    return arena;
  }

  updateArena(arenaId: string, updater: (arena: ArenaRun) => void): ArenaRun | null {
    const arena = this.getArena(arenaId);
    if (!arena) return null;
    updater(arena);
    arena.updatedAt = Date.now();
    this.scheduleSave();
    return arena;
  }

  getMessages(roomId: string): ChatMessage[] {
    return this.data.messages[roomId] ? [...this.data.messages[roomId]] : [];
  }

  getMessage(roomId: string, messageId: string): ChatMessage | null {
    const list = this.data.messages[roomId];
    if (!list) return null;
    return list.find((m) => m.id === messageId) || null;
  }

  addMessage(msg: Omit<ChatMessage, 'id' | 'createdAt' | 'updatedAt'> & { id?: string }): ChatMessage {
    const now = Date.now();
    const full: ChatMessage = {
      ...msg,
      id: msg.id || `msg_${crypto.randomBytes(6).toString('hex')}`,
      createdAt: now,
      updatedAt: now
    };
    if (!this.data.messages[full.roomId]) {
      this.data.messages[full.roomId] = [];
    }
    const list = this.data.messages[full.roomId];
    list.push(full);
    if (list.length > MAX_MESSAGES_PER_ROOM) {
      list.splice(0, list.length - MAX_MESSAGES_PER_ROOM);
    }

    const previewSource = full.content.trim() || (full.kind === 'handoff' ? '已转交任务' : '');
    if (previewSource) {
      const preview = previewSource.replace(/\s+/g, ' ').slice(0, 80);
      this.updateRoom(full.roomId, { lastMessagePreview: preview });
    } else {
      this.updateRoom(full.roomId, {});
    }

    this.scheduleSave();
    return full;
  }

  updateMessage(roomId: string, messageId: string, updater: (msg: ChatMessage) => void): ChatMessage | null {
    const msg = this.getMessage(roomId, messageId);
    if (!msg) return null;
    updater(msg);
    msg.updatedAt = Date.now();
    if (msg.content.trim()) {
      const preview = msg.content.trim().replace(/\s+/g, ' ').slice(0, 80);
      const room = this.getRoom(roomId);
      if (room) {
        room.lastMessagePreview = preview;
        room.updatedAt = msg.updatedAt;
      }
    }
    this.scheduleSave();
    return msg;
  }

  markOrphanedStreamingMessagesStopped(): void {
    let changed = false;
    for (const list of Object.values(this.data.messages)) {
      for (const msg of list) {
        if (msg.status === 'streaming') {
          msg.status = 'stopped';
          msg.updatedAt = Date.now();
          changed = true;
        }
      }
    }
    if (changed) this.flushSync();
  }
}
