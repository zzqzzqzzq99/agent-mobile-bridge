import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { Orchestrator, parseReviewVerdict, type AgyLike, type CodexLike } from '../src/orchestrator.js';
import { Store } from '../src/store.js';
import type { WsEvent } from '../src/types.js';

function createTempStore(): { store: Store; dir: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'amb-orch-test-'));
  return { store: new Store(dir), dir };
}

describe('orchestrator', () => {
  it('routes @codex and @agy mentions accurately', () => {
    const { store, dir } = createTempStore();
    try {
      const orch = new Orchestrator(
        store,
        { runTurn: async () => { throw new Error('unused'); }, stopRoom: async () => false },
        { runTurn: async () => { throw new Error('unused'); }, stopRoom: async () => false },
        () => {}
      );
      assert.deepEqual(orch.detectMentionTarget('@codex refactor auth', 'antigravity'), {
        target: 'codex',
        cleanPrompt: 'refactor auth'
      });
      assert.deepEqual(orch.detectMentionTarget('@agy: review diff', 'codex'), {
        target: 'antigravity',
        cleanPrompt: 'review diff'
      });
      assert.deepEqual(orch.detectMentionTarget('plain prompt', 'codex'), {
        target: 'codex',
        cleanPrompt: 'plain prompt'
      });
      store.flushSync();
    } finally {
      store.flushSync();
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it('syncs cross-agent delta context via room watermarks without duplicating native turns', async () => {
    const { store, dir } = createTempStore();
    try {
      const codexPrompts: string[] = [];
      const agyPrompts: string[] = [];

      const mockCodex: CodexLike = {
        runTurn: async (p) => {
          codexPrompts.push(p.prompt);
          p.onThreadId('thread_mock');
          p.onTextDelta('Codex reply');
          return { threadId: 'thread_mock', status: 'done', model: 'gpt-6.3-astra', effort: p.effort || 'high', durationMs: 120 };
        },
        stopRoom: async () => false
      };

      const mockAgy: AgyLike = {
        runTurn: async (p) => {
          agyPrompts.push(p.prompt);
          p.onConversationId('conv_mock');
          p.onTextDelta('Agy reply');
          return { conversationId: 'conv_mock', status: 'done', model: 'gemini-4-neon', effort: p.effort || 'medium', durationMs: 90 };
        },
        stopRoom: async () => false
      };

      const events: WsEvent[] = [];
      const orch = new Orchestrator(store, mockCodex, mockAgy, (e) => events.push(e));
      const room = store.createRoom({ name: 'sync-test', cwd: dir, defaultAgent: 'antigravity' });

      // Turn 1: Antigravity (fresh room -> no cross-agent sync)
      const t1 = await orch.sendDirect({ roomId: room.id, target: 'antigravity', prompt: 'Remember CODE_99', effort: 'low' });
      assert.equal(t1.assistantMessage.meta?.syncedCount, undefined);
      assert.equal(agyPrompts[0].includes('自动同步'), false);

      // Turn 2: Switch to Codex -> should auto-sync Turn 1 (2 messages)
      const t2 = await orch.sendDirect({ roomId: room.id, target: 'codex', prompt: 'What is the code?', effort: 'low' });
      assert.equal(t2.assistantMessage.meta?.syncedCount, 2);
      assert.equal(t2.assistantMessage.meta?.model, 'gpt-6.3-astra');
      assert.equal(codexPrompts[0].includes('CODE_99'), true);

      // Turn 3: Switch back to Antigravity -> should auto-sync Turn 2 (2 messages), NOT Turn 1
      const t3 = await orch.sendDirect({ roomId: room.id, target: 'antigravity', prompt: 'Continue', effort: 'low' });
      assert.equal(t3.assistantMessage.meta?.syncedCount, 2);
      assert.equal(agyPrompts[1].includes('Codex reply'), true);
      assert.equal(agyPrompts[1].includes('Remember CODE_99'), false);
      assert.ok(events.length > 0);
      store.flushSync();
      await new Promise((r) => setTimeout(r, 80));
    } finally {
      store.flushSync();
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it('parses review verdicts accurately', () => {
    assert.equal(parseReviewVerdict('Looks solid.\nVERDICT: APPROVED'), 'approved');
    assert.equal(parseReviewVerdict('Missing null check.\nVERDICT: CHANGES_REQUESTED'), 'changes_requested');
    assert.equal(parseReviewVerdict('无明显问题，可以合入'), 'approved');
    assert.equal(parseReviewVerdict('这里存在严重 Bug，建议修复'), 'changes_requested');
  });

  it('runs autonomous multi-round review loop until APPROVED', async () => {
    const { store, dir } = createTempStore();
    try {
      let codexCalls = 0;
      let agyCalls = 0;

      const mockCodex: CodexLike = {
        runTurn: async (p) => {
          codexCalls += 1;
          p.onTextDelta(`Codex implementation attempt #${codexCalls}`);
          return { threadId: 't_loop', status: 'done', model: 'gpt-6.3-astra' };
        },
        stopRoom: async () => false
      };

      const mockAgy: AgyLike = {
        runTurn: async (p) => {
          agyCalls += 1;
          if (agyCalls === 1) {
            p.onTextDelta('Found edge case on empty input.\nVERDICT: CHANGES_REQUESTED');
          } else {
            p.onTextDelta('Edge case fixed cleanly.\nVERDICT: APPROVED');
          }
          return { conversationId: 'c_loop', status: 'done' };
        },
        stopRoom: async () => false
      };

      const orch = new Orchestrator(store, mockCodex, mockAgy, () => {});
      const room = store.createRoom({ name: 'loop-test', cwd: dir, defaultAgent: 'codex' });

      await orch.runCollab({
        roomId: room.id,
        mode: 'auto_review_loop',
        prompt: 'Implement input validator',
        maxRounds: 2
      });

      assert.equal(codexCalls, 2);
      assert.equal(agyCalls, 2);
      const msgs = store.getMessages(room.id);
      assert.equal(msgs.some((m) => m.content.includes('VERDICT: APPROVED')), true);
      store.flushSync();
      await new Promise((r) => setTimeout(r, 80));
    } finally {
      store.flushSync();
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });
});
