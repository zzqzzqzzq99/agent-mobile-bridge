import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AppConfig } from './types.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const PROJECT_ROOT = path.resolve(__dirname, '..', '..');
export const CONFIG_PATH = path.join(PROJECT_ROOT, 'config.local.json');
export const DATA_DIR = path.join(PROJECT_ROOT, 'data');
export const WEB_DIST_DIR = path.join(PROJECT_ROOT, 'web', 'dist');

function findFirstExisting(candidates: Array<string | null | undefined>): string | null {
  for (const candidate of candidates) {
    if (!candidate) continue;
    try {
      if (fs.existsSync(candidate)) return candidate;
    } catch {
      // ignore
    }
  }
  return null;
}

export function detectCodexPaths(): { codexJsPath: string | null; codexCmdPath: string | null } {
  const appData = process.env.APPDATA || '';
  const codexJsPath = findFirstExisting([
    appData ? path.join(appData, 'npm', 'node_modules', '@openai', 'codex', 'bin', 'codex.js') : null
  ]);
  const codexCmdPath = findFirstExisting([
    appData ? path.join(appData, 'npm', 'codex.cmd') : null
  ]);
  return { codexJsPath, codexCmdPath };
}

export function detectAgyPath(): string | null {
  const localAppData = process.env.LOCALAPPDATA || '';
  const userProfile = process.env.USERPROFILE || '';
  const candidates: Array<string | null> = [
    localAppData ? path.join(localAppData, 'agy', 'bin', 'agy.exe') : null,
    userProfile ? path.join(userProfile, '.local', 'bin', 'agy.exe') : null
  ];

  // Check PATH entries too
  const pathEnv = process.env.PATH || '';
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    candidates.push(path.join(dir, 'agy.exe'));
    candidates.push(path.join(dir, 'agy.cmd'));
  }

  return findFirstExisting(candidates);
}

export function detectCloudflaredPath(): string | null {
  const candidates: Array<string | null> = [
    'C:\\Program Files (x86)\\cloudflared\\cloudflared.exe',
    'C:\\Program Files\\cloudflared\\cloudflared.exe'
  ];
  const pathEnv = process.env.PATH || '';
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    candidates.push(path.join(dir, 'cloudflared.exe'));
  }
  return findFirstExisting(candidates);
}

function getDefaultAllowedRoots(): string[] {
  const roots: string[] = [];
  if (fs.existsSync('D:\\')) roots.push('D:\\');
  if (process.env.USERPROFILE && fs.existsSync(process.env.USERPROFILE)) {
    roots.push(path.resolve(process.env.USERPROFILE));
  }
  if (roots.length === 0) roots.push(PROJECT_ROOT);
  return roots;
}

export function generateAccessToken(): string {
  return crypto.randomBytes(24).toString('hex');
}

export function loadOrCreateConfig(): AppConfig {
  const detectedCodex = detectCodexPaths();
  const detectedAgy = detectAgyPath();
  const detectedCf = detectCloudflaredPath();

  const defaults: AppConfig = {
    host: '127.0.0.1',
    port: Number(process.env.BRIDGE_PORT || 8787),
    accessToken: generateAccessToken(),
    allowedRoots: getDefaultAllowedRoots(),
    codexJsPath: detectedCodex.codexJsPath,
    codexCmdPath: detectedCodex.codexCmdPath,
    agyPath: detectedAgy,
    cloudflaredPath: detectedCf,
    tunnelName: null,
    tunnelUrl: null,
    codexApprovalPolicy: 'never',
    codexSandbox: 'workspace-write',
    agyMode: 'accept-edits',
    agySkipPermissions: true
  };

  let existing: Partial<AppConfig> = {};
  if (fs.existsSync(CONFIG_PATH)) {
    try {
      const raw = fs.readFileSync(CONFIG_PATH, 'utf8').replace(/^\uFEFF/, '');
      existing = JSON.parse(raw) as Partial<AppConfig>;
    } catch {
      existing = {};
    }
  }

  const merged: AppConfig = {
    ...defaults,
    ...existing,
    host: '127.0.0.1', // always bind strictly to loopback
    port: Number(process.env.BRIDGE_PORT || existing.port || defaults.port),
    accessToken:
      typeof existing.accessToken === 'string' && existing.accessToken.length >= 16
        ? existing.accessToken
        : defaults.accessToken,
    allowedRoots:
      Array.isArray(existing.allowedRoots) && existing.allowedRoots.length > 0
        ? existing.allowedRoots
        : defaults.allowedRoots,
    codexJsPath: findFirstExisting([existing.codexJsPath, defaults.codexJsPath]),
    codexCmdPath: findFirstExisting([existing.codexCmdPath, defaults.codexCmdPath]),
    agyPath: findFirstExisting([existing.agyPath, defaults.agyPath]),
    cloudflaredPath: findFirstExisting([existing.cloudflaredPath, defaults.cloudflaredPath])
  };

  saveConfig(merged);
  return merged;
}

export function saveConfig(config: AppConfig): void {
  fs.mkdirSync(path.dirname(CONFIG_PATH), { recursive: true });
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2), 'utf8');
}
