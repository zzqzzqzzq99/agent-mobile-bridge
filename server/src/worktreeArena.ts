import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import type { AgentId, ArenaRun } from './types.js';

const execFileAsync = promisify(execFile);
const MAX_DIFF_CHARS = 18000;

async function runGit(cwd: string, args: string[], timeoutMs = 15000): Promise<string> {
  const { stdout } = await execFileAsync('git', args, {
    cwd,
    windowsHide: true,
    timeout: timeoutMs,
    maxBuffer: 8 * 1024 * 1024,
    encoding: 'utf8'
  });
  return stdout;
}

export interface PreparedArenaWorktrees {
  baseBranch: string;
  baseSha: string;
  codexBranch: string;
  codexPath: string;
  agyBranch: string;
  agyPath: string;
}

export async function prepareArenaWorktrees(repoCwd: string, arenaId: string): Promise<PreparedArenaWorktrees> {
  const inside = (await runGit(repoCwd, ['rev-parse', '--is-inside-work-tree'])).trim();
  if (inside !== 'true') {
    throw new Error('当前目录不是 Git 仓库，无法创建沙箱竞技场 Worktree');
  }

  const baseSha = (await runGit(repoCwd, ['rev-parse', 'HEAD'])).trim();
  const baseBranch = (await runGit(repoCwd, ['rev-parse', '--abbrev-ref', 'HEAD'])).trim();

  const arenaRoot = path.join(repoCwd, '.agent-bridge', 'worktrees', arenaId);
  const codexPath = path.join(arenaRoot, 'codex');
  const agyPath = path.join(arenaRoot, 'antigravity');
  const codexBranch = `arena/${arenaId}/codex`;
  const agyBranch = `arena/${arenaId}/antigravity`;

  fs.mkdirSync(arenaRoot, { recursive: true });

  try {
    await runGit(repoCwd, ['worktree', 'add', '-b', codexBranch, codexPath, baseSha]);
    await runGit(repoCwd, ['worktree', 'add', '-b', agyBranch, agyPath, baseSha]);
  } catch (err) {
    // Best-effort rollback if the second worktree creation fails
    await runGit(repoCwd, ['worktree', 'remove', '--force', codexPath]).catch(() => {});
    await runGit(repoCwd, ['worktree', 'remove', '--force', agyPath]).catch(() => {});
    await runGit(repoCwd, ['worktree', 'prune']).catch(() => {});
    await runGit(repoCwd, ['branch', '-D', codexBranch]).catch(() => {});
    await runGit(repoCwd, ['branch', '-D', agyBranch]).catch(() => {});
    throw err;
  }

  return { baseBranch, baseSha, codexBranch, codexPath, agyBranch, agyPath };
}

export interface WorktreeMetrics {
  filesChanged: number;
  insertions: number;
  deletions: number;
  diffStat: string;
  diff: string;
}

export function parseNumstat(numstat: string): { filesChanged: number; insertions: number; deletions: number } {
  let filesChanged = 0;
  let insertions = 0;
  let deletions = 0;
  for (const line of numstat.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const parts = trimmed.split('\t');
    if (parts.length < 3) continue;
    filesChanged += 1;
    const add = Number(parts[0]);
    const del = Number(parts[1]);
    if (Number.isFinite(add)) insertions += add;
    if (Number.isFinite(del)) deletions += del;
  }
  return { filesChanged, insertions, deletions };
}

export async function collectWorktreeMetrics(worktreePath: string, _baseSha?: string): Promise<WorktreeMetrics> {
  if (!fs.existsSync(worktreePath)) {
    return { filesChanged: 0, insertions: 0, deletions: 0, diffStat: '', diff: '' };
  }

  // Stage untracked files inside the isolated worktree so numstat/diff capture everything accurately
  await runGit(worktreePath, ['add', '-A']);

  const [numstat, diffStatRaw, diffRaw] = await Promise.all([
    runGit(worktreePath, ['diff', '--cached', '--numstat']).catch(() => ''),
    runGit(worktreePath, ['diff', '--cached', '--stat']).catch(() => ''),
    runGit(worktreePath, ['diff', '--cached', '--no-color']).catch(() => '')
  ]);

  const counts = parseNumstat(numstat);
  const diff =
    diffRaw.length > MAX_DIFF_CHARS
      ? diffRaw.slice(0, MAX_DIFF_CHARS) + '\n\n... (diff 已截断)'
      : diffRaw;

  return {
    ...counts,
    diffStat: diffStatRaw.trimEnd(),
    diff
  };
}

export async function cleanupArenaWorktrees(arena: ArenaRun): Promise<void> {
  const repoCwd = arena.repoCwd;
  const targets = [
    { path: arena.codex.worktreePath, branch: arena.codex.branch },
    { path: arena.antigravity.worktreePath, branch: arena.antigravity.branch }
  ];

  for (const t of targets) {
    if (fs.existsSync(t.path)) {
      await runGit(repoCwd, ['worktree', 'remove', '--force', t.path]).catch(() => {});
    }
  }
  await runGit(repoCwd, ['worktree', 'prune']).catch(() => {});

  for (const t of targets) {
    if (t.branch) {
      await runGit(repoCwd, ['branch', '-D', t.branch]).catch(() => {});
    }
  }

  const arenaRoot = path.join(repoCwd, '.agent-bridge', 'worktrees', arena.id);
  try {
    if (fs.existsSync(arenaRoot)) {
      fs.rmSync(arenaRoot, { recursive: true, force: true });
    }
  } catch {
    // ignore cleanup errors on locked folders
  }
}

export async function applyArenaWinner(arena: ArenaRun, winner: AgentId): Promise<{ message: string }> {
  const winningBranch = winner === 'codex' ? arena.codex : arena.antigravity;
  const winnerLabel = winner === 'codex' ? 'Codex' : 'Antigravity';

  if (!fs.existsSync(winningBranch.worktreePath)) {
    throw new Error(`${winnerLabel} 的沙箱工作区已不存在`);
  }

  // Commit winner's isolated changes on its temporary arena branch
  await runGit(winningBranch.worktreePath, ['add', '-A']);
  const stagedStatus = (await runGit(winningBranch.worktreePath, ['diff', '--cached', '--name-only'])).trim();
  if (!stagedStatus) {
    await cleanupArenaWorktrees(arena);
    return { message: `${winnerLabel} 没有产生代码改动，已自动清理沙箱分支。` };
  }

  await runGit(winningBranch.worktreePath, [
    '-c', 'user.name=Agent Mobile Bridge',
    '-c', 'user.email=bridge@local',
    'commit',
    '-m',
    `feat(arena): apply ${winner} solution (${arena.id})`
  ]);

  // Ensure main repo has no conflicting uncommitted changes before merging
  const mainStatus = (await runGit(arena.repoCwd, ['status', '--porcelain'])).trim();
  const nonBridgeChanges = mainStatus
    .split(/\r?\n/)
    .filter((l) => l.trim() && !l.includes('.agent-bridge'));

  if (nonBridgeChanges.length > 0) {
    throw new Error('主工作区存在未提交改动，请先提交或暂存后再一键合并胜者分支（未丢弃任何沙箱代码）。');
  }

  const shortPrompt = arena.prompt.replace(/\s+/g, ' ').slice(0, 60);
  await runGit(arena.repoCwd, [
    '-c', 'user.name=Agent Mobile Bridge',
    '-c', 'user.email=bridge@local',
    'merge',
    '--no-ff',
    winningBranch.branch,
    '-m',
    `Merge arena winner (${winner}): ${shortPrompt}`
  ]);

  await cleanupArenaWorktrees(arena);
  return { message: `已将 ${winnerLabel} 方案（+${winningBranch.insertions} / -${winningBranch.deletions}）合并到主分支并清理全部沙箱 worktree。` };
}
