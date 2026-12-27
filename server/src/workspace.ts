import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export function normalizeForCompare(p: string): string {
  const resolved = path.resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export function isPathAllowed(targetPath: string, allowedRoots: string[]): boolean {
  const target = normalizeForCompare(targetPath);
  for (const root of allowedRoots) {
    const r = normalizeForCompare(root);
    const rootWithSep = r.endsWith(path.sep) ? r : r + path.sep;
    if (target === r || target.startsWith(rootWithSep)) {
      return true;
    }
  }
  return false;
}

export interface DirEntry {
  name: string;
  path: string;
  isGitRepo: boolean;
}

export function listDirectories(requestedPath: string | undefined, allowedRoots: string[]): {
  currentPath: string;
  parentPath: string | null;
  roots: string[];
  entries: DirEntry[];
} {
  const roots = allowedRoots.filter((r) => fs.existsSync(r)).map((r) => path.resolve(r));
  const fallback = roots[0] || process.cwd();
  const currentPath = requestedPath && requestedPath.trim() ? path.resolve(requestedPath.trim()) : fallback;

  if (!isPathAllowed(currentPath, roots)) {
    throw new Error(`Access denied: path outside allowed roots (${roots.join(', ')})`);
  }
  if (!fs.existsSync(currentPath) || !fs.statSync(currentPath).isDirectory()) {
    throw new Error(`Directory not found: ${currentPath}`);
  }

  const parentCandidate = path.dirname(currentPath);
  const parentPath =
    normalizeForCompare(parentCandidate) !== normalizeForCompare(currentPath) && isPathAllowed(parentCandidate, roots)
      ? parentCandidate
      : null;

  const dirents = fs.readdirSync(currentPath, { withFileTypes: true });
  const entries: DirEntry[] = [];
  for (const d of dirents) {
    if (!d.isDirectory()) continue;
    // Skip noisy system folders on Windows
    if (['$RECYCLE.BIN', 'System Volume Information', 'node_modules', '.git'].includes(d.name)) continue;
    if (d.name.startsWith('.')) continue;
    const full = path.join(currentPath, d.name);
    let isGitRepo = false;
    try {
      isGitRepo = fs.existsSync(path.join(full, '.git'));
    } catch {
      // ignore permission errors
    }
    entries.push({ name: d.name, path: full, isGitRepo });
  }
  entries.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));

  return { currentPath, parentPath, roots, entries };
}

export interface GitSummary {
  isGitRepo: boolean;
  branch: string;
  status: string;
  diffStat: string;
  diff: string;
  truncated: boolean;
  error?: string;
}

const MAX_DIFF_CHARS = 18000;

async function runGit(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', args, {
    cwd,
    windowsHide: true,
    timeout: 10000,
    maxBuffer: 4 * 1024 * 1024,
    encoding: 'utf8'
  });
  return stdout;
}

export async function getGitSummary(cwd: string): Promise<GitSummary> {
  try {
    const inside = (await runGit(cwd, ['rev-parse', '--is-inside-work-tree'])).trim();
    if (inside !== 'true') {
      return { isGitRepo: false, branch: '', status: '', diffStat: '', diff: '', truncated: false };
    }
  } catch {
    return { isGitRepo: false, branch: '', status: '', diffStat: '', diff: '', truncated: false };
  }

  try {
    const [branch, status, diffStat, rawDiff] = await Promise.all([
      runGit(cwd, ['rev-parse', '--abbrev-ref', 'HEAD']).then((s) => s.trim()).catch(() => ''),
      runGit(cwd, ['status', '--short']).then((s) => s.trimEnd()).catch(() => ''),
      runGit(cwd, ['diff', '--stat']).then((s) => s.trimEnd()).catch(() => ''),
      runGit(cwd, ['diff', '--no-color']).catch(() => '')
    ]);

    let stagedDiff = '';
    if (!rawDiff.trim()) {
      stagedDiff = await runGit(cwd, ['diff', '--cached', '--no-color']).catch(() => '');
    }
    const combined = rawDiff.trim() ? rawDiff : stagedDiff;
    const truncated = combined.length > MAX_DIFF_CHARS;
    return {
      isGitRepo: true,
      branch,
      status,
      diffStat,
      diff: truncated ? combined.slice(0, MAX_DIFF_CHARS) + '\n\n... (diff 已截断)' : combined,
      truncated
    };
  } catch (err) {
    return {
      isGitRepo: true,
      branch: '',
      status: '',
      diffStat: '',
      diff: '',
      truncated: false,
      error: err instanceof Error ? err.message : String(err)
    };
  }
}

export async function getHandoffGitSnippet(cwd: string): Promise<string> {
  const summary = await getGitSummary(cwd);
  if (!summary.isGitRepo) return '';
  const parts: string[] = [];
  if (summary.branch) parts.push(`当前分支: ${summary.branch}`);
  if (summary.status) parts.push(`git status --short:\n${summary.status.slice(0, 2000)}`);
  if (summary.diffStat) parts.push(`git diff --stat:\n${summary.diffStat.slice(0, 2000)}`);
  return parts.join('\n\n');
}

// Per-workspace async mutex so mutating Codex and Antigravity runs never clobber each other
const locks = new Map<string, Promise<void>>();

export async function withWorkspaceLock<T>(cwd: string, fn: () => Promise<T>): Promise<T> {
  const key = normalizeForCompare(cwd);
  const previous = locks.get(key) || Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  locks.set(key, previous.then(() => current));

  await previous;
  try {
    return await fn();
  } finally {
    release();
    if (locks.get(key) === current) {
      locks.delete(key);
    }
  }
}
