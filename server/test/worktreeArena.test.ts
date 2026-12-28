import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import type { ArenaRun } from '../src/types.js';
import { applyArenaWinner, collectWorktreeMetrics, parseNumstat, prepareArenaWorktrees } from '../src/worktreeArena.js';

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

describe('worktreeArena', () => {
  it('parses git numstat output accurately', () => {
    const parsed = parseNumstat('12\t3\tsrc/index.ts\n5\t0\tsrc/new.ts\n');
    assert.deepEqual(parsed, { filesChanged: 2, insertions: 17, deletions: 3 });
  });

  it('creates isolated worktrees, collects diff metrics, merges winner, and cleans up', async () => {
    const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'amb-arena-test-'));
    try {
      git(repoDir, ['init', '-b', 'main']);
      git(repoDir, ['config', 'user.name', 'Test User']);
      git(repoDir, ['config', 'user.email', 'test@example.com']);
      fs.writeFileSync(path.join(repoDir, 'README.md'), '# Arena Test\n', 'utf8');
      git(repoDir, ['add', '.']);
      git(repoDir, ['commit', '-m', 'init']);

      const prep = await prepareArenaWorktrees(repoDir, 't01');
      assert.equal(prep.baseBranch, 'main');
      assert.ok(fs.existsSync(prep.codexPath));
      assert.ok(fs.existsSync(prep.agyPath));

      // Concurrent isolated edits
      fs.writeFileSync(path.join(prep.codexPath, 'solution.txt'), 'codex-winner\nline2\n', 'utf8');
      fs.writeFileSync(path.join(prep.agyPath, 'solution.txt'), 'agy-alt\n', 'utf8');

      // Main repo must stay completely clean during parallel execution
      assert.equal(fs.existsSync(path.join(repoDir, 'solution.txt')), false);

      const codexMetrics = await collectWorktreeMetrics(prep.codexPath, prep.baseSha);
      const agyMetrics = await collectWorktreeMetrics(prep.agyPath, prep.baseSha);
      assert.equal(codexMetrics.filesChanged, 1);
      assert.equal(codexMetrics.insertions, 2);
      assert.equal(agyMetrics.filesChanged, 1);
      assert.equal(agyMetrics.insertions, 1);
      assert.ok(codexMetrics.diff.includes('codex-winner'));

      const arena: ArenaRun = {
        id: 't01',
        roomId: 'room_test',
        repoCwd: repoDir,
        baseBranch: prep.baseBranch,
        baseSha: prep.baseSha,
        prompt: 'Implement solution.txt',
        status: 'ready',
        codex: {
          agent: 'codex',
          branch: prep.codexBranch,
          worktreePath: prep.codexPath,
          status: 'done',
          ...codexMetrics,
          summary: 'codex done'
        },
        antigravity: {
          agent: 'antigravity',
          branch: prep.agyBranch,
          worktreePath: prep.agyPath,
          status: 'done',
          ...agyMetrics,
          summary: 'agy done'
        },
        createdAt: Date.now(),
        updatedAt: Date.now()
      };

      await applyArenaWinner(arena, 'codex');

      // Winning change merged into main (normalize CRLF on Windows Git autocrlf)
      assert.equal(
        fs.readFileSync(path.join(repoDir, 'solution.txt'), 'utf8').replace(/\r\n/g, '\n'),
        'codex-winner\nline2\n'
      );

      // Both temporary worktrees and arena branches cleaned up
      assert.equal(fs.existsSync(prep.codexPath), false);
      assert.equal(fs.existsSync(prep.agyPath), false);
      const branches = git(repoDir, ['branch', '--list', 'arena/*']);
      assert.equal(branches, '');
    } finally {
      fs.rmSync(repoDir, { recursive: true, force: true });
    }
  });
});
