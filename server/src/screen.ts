import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const CAPTURE_PY_PATH = path.resolve(__dirname, '..', 'scripts', 'capture_screen.py');
const WINDOW_CTRL_PY_PATH = path.resolve(__dirname, '..', 'scripts', 'window_control.py');

export interface ScreenSource {
  id: string;
  kind: 'monitor' | 'window';
  title: string;
  appName?: string;
  width: number;
  height: number;
  priority: number;
}

interface NsImage {
  width: number;
  height: number;
  toJpeg(): Promise<Buffer>;
}

interface NsMonitor {
  id(): number;
  name(): string;
  width(): number;
  height(): number;
  isPrimary(): boolean;
  captureImage(): Promise<NsImage>;
}

interface NsWindow {
  id(): number;
  appName(): string;
  title(): string;
  width(): number;
  height(): number;
  isMinimized(): boolean;
  captureImage(): Promise<NsImage>;
}

interface NodeScreenshotsModule {
  Monitor: { all(): NsMonitor[] };
  Window: { all(): NsWindow[] };
}

let nsModulePromise: Promise<NodeScreenshotsModule | null> | null = null;

async function getNodeScreenshots(): Promise<NodeScreenshotsModule | null> {
  if (!nsModulePromise) {
    nsModulePromise = import('node-screenshots')
      .then((m) => m as unknown as NodeScreenshotsModule)
      .catch(() => null);
  }
  return nsModulePromise;
}

function findPythonPath(preferredPath?: string | null): string | null {
  const candidates: string[] = [];
  if (preferredPath) candidates.push(preferredPath);
  if (process.env.PYTHON_PATH) candidates.push(process.env.PYTHON_PATH);

  const pathEnv = process.env.PATH || '';
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    // Skip Microsoft Store app execution alias stub
    if (dir.toLowerCase().includes('windowsapps')) continue;
    candidates.push(path.join(dir, 'python.exe'));
  }

  if (process.env.LOCALAPPDATA) {
    const pyRoot = path.join(process.env.LOCALAPPDATA, 'Programs', 'Python');
    if (fs.existsSync(pyRoot)) {
      try {
        for (const entry of fs.readdirSync(pyRoot, { withFileTypes: true })) {
          if (entry.isDirectory()) {
            candidates.push(path.join(pyRoot, entry.name, 'python.exe'));
          }
        }
      } catch {
        // ignore
      }
    }
  }

  for (const c of candidates) {
    if (c && fs.existsSync(c)) return c;
  }
  return null;
}

function runPythonCapture(args: string[], stdinBuf?: Buffer, preferredPythonPath?: string | null): Promise<Buffer> {
  const py = findPythonPath(preferredPythonPath);
  if (!py || !fs.existsSync(CAPTURE_PY_PATH)) {
    return Promise.reject(new Error('Python Pillow fallback not available'));
  }
  return new Promise((resolve, reject) => {
    const proc = spawn(py, [CAPTURE_PY_PATH, ...args], {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe']
    });
    const chunks: Buffer[] = [];
    let errText = '';
    const timer = setTimeout(() => {
      try { proc.kill(); } catch { /* ignore */ }
      reject(new Error('Screen capture timeout'));
    }, 8000);

    proc.stdout.on('data', (d: Buffer) => chunks.push(d));
    proc.stderr.on('data', (d: Buffer) => { errText += d.toString('utf8'); });
    proc.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    proc.on('close', (code) => {
      clearTimeout(timer);
      const out = Buffer.concat(chunks);
      if (code === 0 && out.length > 2 && out[0] === 0xff && out[1] === 0xd8) {
        resolve(out);
      } else {
        reject(new Error(errText.trim() || `Python capture exited ${code}`));
      }
    });

    if (stdinBuf) {
      proc.stdin.end(stdinBuf);
    } else {
      proc.stdin.end();
    }
  });
}

function computeWindowPriority(title: string, appName: string): number {
  const combined = `${title} ${appName}`.toLowerCase();
  if (combined.includes('antigravity')) return 1;
  if (combined.includes('codex') || combined.includes('chatgpt')) return 2;
  if (combined.includes('visual studio code') || combined.includes('code')) return 3;
  if (combined.includes('terminal') || combined.includes('powershell') || combined.includes('cmd')) return 4;
  if (combined.includes('chrome') || combined.includes('edge')) return 5;
  return 10;
}

export async function listScreenSources(): Promise<{ sources: ScreenSource[]; backend: 'node-screenshots' | 'python-pil' }> {
  const ns = await getNodeScreenshots();
  if (!ns) {
    return {
      backend: 'python-pil',
      sources: [{ id: 'monitor:primary', kind: 'monitor', title: '主屏幕', width: 0, height: 0, priority: 0 }]
    };
  }

  const sources: ScreenSource[] = [];
  try {
    const monitors = ns.Monitor.all();
    for (const m of monitors) {
      const w = m.width();
      const h = m.height();
      sources.push({
        id: `monitor:${m.id()}`,
        kind: 'monitor',
        title: `${m.isPrimary() ? '主屏幕' : m.name()} (${w}×${h})`,
        width: w,
        height: h,
        priority: m.isPrimary() ? 0 : 20
      });
    }
  } catch {
    // ignore
  }

  try {
    const windows = ns.Window.all();
    for (const win of windows) {
      try {
        if (win.isMinimized()) continue;
        const w = win.width();
        const h = win.height();
        if (w < 240 || h < 180) continue;
        const title = (win.title() || '').trim();
        if (!title) continue;
        const appName = (win.appName() || '').trim();
        // Skip noisy OS shell overlays
        if (/^(program manager|windows input experience|settings)$/i.test(title)) continue;
        const shortTitle = title.length > 36 ? title.slice(0, 36) + '…' : title;
        sources.push({
          id: `window:${win.id()}`,
          kind: 'window',
          title: appName && !title.toLowerCase().includes(appName.toLowerCase())
            ? `${appName} · ${shortTitle}`
            : shortTitle,
          appName,
          width: w,
          height: h,
          priority: computeWindowPriority(title, appName)
        });
      } catch {
        // skip individual window errors
      }
    }
  } catch {
    // ignore
  }

  if (sources.length === 0) {
    sources.push({ id: 'monitor:primary', kind: 'monitor', title: '主屏幕', width: 0, height: 0, priority: 0 });
  }

  sources.sort((a, b) => a.priority - b.priority || (b.width * b.height) - (a.width * a.height));
  return { backend: 'node-screenshots', sources };
}

interface CachedFrame {
  buffer: Buffer;
  width: number;
  height: number;
  sourceTitle: string;
  ts: number;
}

const frameCache = new Map<string, CachedFrame>();
const CACHE_TTL_MS = 800;

export async function captureScreenJpeg(params: {
  sourceId?: string;
  maxWidth?: number;
  quality?: number;
  pythonPath?: string | null;
}): Promise<{ buffer: Buffer; width: number; height: number; sourceTitle: string }> {
  const sourceId = (params.sourceId || 'monitor:primary').trim();
  const maxWidth = Math.max(480, Math.min(1920, Number(params.maxWidth || 960)));
  const quality = Math.max(30, Math.min(90, Number(params.quality || 65)));
  const cacheKey = `${sourceId}|${maxWidth}|${quality}`;
  const cached = frameCache.get(cacheKey);
  if (cached && Date.now() - cached.ts < CACHE_TTL_MS) {
    return { buffer: cached.buffer, width: cached.width, height: cached.height, sourceTitle: cached.sourceTitle };
  }

  const ns = await getNodeScreenshots();
  let rawJpeg: Buffer | null = null;
  let width = 0;
  let height = 0;
  let sourceTitle = '主屏幕';

  if (ns) {
    try {
      if (sourceId.startsWith('window:')) {
        const targetId = Number(sourceId.slice(7));
        const win = ns.Window.all().find((w) => w.id() === targetId);
        if (!win) {
          throw new Error('目标窗口已关闭或最小化，请切换其他画面');
        }
        sourceTitle = win.title() || win.appName() || '窗口';
        const img = await win.captureImage();
        width = img.width;
        height = img.height;
        rawJpeg = await img.toJpeg();
      } else {
        const monitors = ns.Monitor.all();
        let target: NsMonitor | undefined;
        if (sourceId.startsWith('monitor:') && sourceId !== 'monitor:primary') {
          const targetId = Number(sourceId.slice(8));
          target = monitors.find((m) => m.id() === targetId);
        }
        if (!target) {
          target = monitors.find((m) => m.isPrimary()) || monitors[0];
        }
        if (!target) throw new Error('未检测到可用屏幕');
        sourceTitle = target.isPrimary() ? '主屏幕' : target.name();
        const img = await target.captureImage();
        width = img.width;
        height = img.height;
        rawJpeg = await img.toJpeg();
      }
    } catch (err) {
      if (sourceId.startsWith('window:')) {
        throw err instanceof Error ? err : new Error(String(err));
      }
      // Fall through to Python PIL for monitor capture
      rawJpeg = null;
    }
  }

  let finalBuffer: Buffer;
  if (rawJpeg) {
    // Resize & compress for fast 4G/5G delivery when Pillow is available
    if (width > maxWidth || rawJpeg.length > 140 * 1024) {
      try {
        finalBuffer = await runPythonCapture(['--resize', String(maxWidth), String(quality)], rawJpeg, params.pythonPath);
      } catch {
        finalBuffer = rawJpeg;
      }
    } else {
      finalBuffer = rawJpeg;
    }
  } else {
    finalBuffer = await runPythonCapture([String(maxWidth), String(quality)], undefined, params.pythonPath);
  }

  if (finalBuffer.length < 2 || finalBuffer[0] !== 0xff || finalBuffer[1] !== 0xd8) {
    throw new Error('截屏输出不是有效的 JPEG 图片');
  }

  frameCache.set(cacheKey, { buffer: finalBuffer, width, height, sourceTitle, ts: Date.now() });
  return { buffer: finalBuffer, width, height, sourceTitle };
}

export async function controlDesktopWindow(params: {
  action: 'tile_ai' | 'focus_antigravity' | 'focus_codex' | 'focus_workbench' | 'hide_qr' | 'focus_window';
  hwnd?: number;
  pythonPath?: string | null;
}): Promise<{ ok: boolean; message: string; found?: { antigravity: boolean; codex: boolean; workbench?: boolean; qrHidden: number } }> {
  const py = findPythonPath(params.pythonPath);
  if (!py || !fs.existsSync(WINDOW_CTRL_PY_PATH)) {
    throw new Error('未找到 Python 环境，无法执行远程窗口控制');
  }
  const args = [WINDOW_CTRL_PY_PATH, params.action];
  if (params.action === 'focus_window' && params.hwnd) {
    args.push(String(params.hwnd));
  }

  const out = await new Promise<string>((resolve, reject) => {
    const proc = spawn(py, args, {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, PYTHONIOENCODING: 'utf-8' }
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      try { proc.kill(); } catch { /* ignore */ }
      reject(new Error('窗口控制超时'));
    }, 6000);
    proc.stdout.on('data', (d: Buffer) => { stdout += d.toString('utf8'); });
    proc.stderr.on('data', (d: Buffer) => { stderr += d.toString('utf8'); });
    proc.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    proc.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(stdout.trim());
      else reject(new Error(stderr.trim() || stdout.trim() || `window_control exited ${code}`));
    });
  });

  // Invalidate frame cache so the next screenshot immediately reflects the new window layout
  frameCache.clear();
  return JSON.parse(out) as { ok: boolean; message: string; found?: { antigravity: boolean; codex: boolean; workbench?: boolean; qrHidden: number } };
}
