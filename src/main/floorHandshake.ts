/**
 * New Floor launch readiness handshake, boot logging, and window show-guard.
 *
 * Pure Node (zero Electron imports) so every state transition — ready signal,
 * focused-existing, explicit boot refusal, early child exit, 15s timeout with
 * child teardown, and BrowserWindow show fallback (did-fail-load /
 * render-process-gone / timeout) — is directly unit-tested in Node 22.
 */
import { randomBytes } from 'node:crypto';
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  truncateSync,
  writeFileSync,
  writeSync
} from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { describeFloorLock, type FloorLock } from './floorLock';

export const FLOOR_READY_FILE = 'boot-ready.json';
export const FLOOR_BOOT_LOG_FILE = 'boot.log';
export const FLOOR_READY_TIMEOUT_MS = 15_000;
export const WINDOW_SHOW_TIMEOUT_MS = 12_000;
const MAX_BOOT_LOG_BYTES = 256 * 1024;

export interface FloorReadySignal {
  token: string;
  state: 'ready' | 'focused-existing' | 'failed';
  pid: number;
  ts: string;
  source?: string;
  reason?: string;
  detail?: string;
}

export function createFloorLaunchToken(): string {
  return `floor-${Date.now()}-${randomBytes(4).toString('hex')}`;
}

export function floorReadySignalPath(dataDir: string): string {
  return join(dataDir, FLOOR_READY_FILE);
}

export function floorBootLogPath(dataDir: string): string {
  return join(dataDir, FLOOR_BOOT_LOG_FILE);
}

/** Atomically record the child floor's boot outcome so the parent's `floor:open`
 *  handshake resolves with real window readiness or an exact failure reason. */
export function writeFloorReadySignal(
  dataDir: string,
  signal: Omit<FloorReadySignal, 'ts'> & { ts?: string }
): void {
  if (!dataDir || !signal.token) return;
  try {
    mkdirSync(dataDir, { recursive: true });
    const file = floorReadySignalPath(dataDir);
    const tmp = `${file}.${process.pid}.${randomBytes(3).toString('hex')}.tmp`;
    const payload: FloorReadySignal = {
      ...signal,
      ts: signal.ts ?? new Date().toISOString()
    };
    writeFileSync(tmp, JSON.stringify(payload, null, 2), 'utf8');
    renameSync(tmp, file);
  } catch { /* best-effort; parent timeout/log tail still catches failures */ }
}

export function readFloorReadySignal(dataDir: string): FloorReadySignal | null {
  try {
    const file = floorReadySignalPath(dataDir);
    if (!existsSync(file)) return null;
    const raw = JSON.parse(readFileSync(file, 'utf8')) as Partial<FloorReadySignal>;
    if (!raw || typeof raw !== 'object' || typeof raw.token !== 'string' || typeof raw.state !== 'string') {
      return null;
    }
    if (raw.state !== 'ready' && raw.state !== 'focused-existing' && raw.state !== 'failed') {
      return null;
    }
    return {
      token: raw.token,
      state: raw.state,
      pid: typeof raw.pid === 'number' ? raw.pid : 0,
      ts: typeof raw.ts === 'string' ? raw.ts : '',
      source: typeof raw.source === 'string' ? raw.source : undefined,
      reason: typeof raw.reason === 'string' ? raw.reason : undefined,
      detail: typeof raw.detail === 'string' ? raw.detail : undefined
    };
  } catch {
    return null;
  }
}

/** Open `<dataDir>/boot.log` for append so spawned floor stdout/stderr are
 *  persisted instead of dropped to `stdio: 'ignore'`. Caller MUST close `fd`
 *  in the parent right after `spawn()` returns. */
export function openFloorBootLog(dataDir: string, header?: string): { fd: number; logPath: string } | null {
  try {
    mkdirSync(dataDir, { recursive: true });
    const logPath = floorBootLogPath(dataDir);
    try {
      if (existsSync(logPath) && statSync(logPath).size > MAX_BOOT_LOG_BYTES) {
        truncateSync(logPath, 0);
      }
    } catch { /* ignore rotation failure */ }
    const fd = openSync(logPath, 'a', 0o600);
    const banner = `\n--- [${new Date().toISOString()}] ${header ?? 'floor spawn'} ---\n`;
    try { writeSync(fd, banner); } catch { /* ignore */ }
    return { fd, logPath };
  } catch {
    return null;
  }
}

export function closeFdQuietly(fd: number | null | undefined): void {
  if (typeof fd !== 'number') return;
  try { closeSync(fd); } catch { /* ignore */ }
}

export function readBootLogTail(logPath: string | null | undefined, maxChars = 500): string {
  if (!logPath) return '';
  try {
    if (!existsSync(logPath)) return '';
    const txt = readFileSync(logPath, 'utf8').trim();
    if (!txt) return '';
    const lines = txt.split(/\r?\n/).filter((l) => l.trim() && !l.startsWith('--- ['));
    const joined = lines.slice(-6).join(' | ').trim();
    return joined.length > maxChars ? joined.slice(-maxChars) : joined;
  } catch {
    return '';
  }
}

export interface SpawnedChildLike {
  pid?: number;
  exitCode?: number | null;
  once: (event: string, listener: (...args: any[]) => void) => unknown;
  removeListener?: (event: string, listener: (...args: any[]) => void) => unknown;
  off?: (event: string, listener: (...args: any[]) => void) => unknown;
  unref?: () => void;
  kill?: (signal?: NodeJS.Signals | number) => boolean;
}

export interface WaitForFloorReadyOptions {
  child: SpawnedChildLike;
  dataDir: string;
  launchToken: string;
  logPath?: string | null;
  timeoutMs?: number;
  pollMs?: number;
  killProcess?: (pid: number) => void;
}

export type FloorHandshakeResult =
  | { ok: true; state: 'ready' | 'focused-existing'; pid: number }
  | { ok: false; error: string; reason: 'spawn-error' | 'exited-early' | 'boot-failed' | 'timeout' };

function defaultKillChildTree(pid: number): void {
  if (!Number.isInteger(pid) || pid <= 0) return;
  if (process.platform === 'win32') {
    try {
      spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, timeout: 4000 });
    } catch { /* already gone */ }
    return;
  }
  try { process.kill(pid, 'SIGTERM'); } catch { /* already gone */ }
}

/** Wait until the spawned floor process confirms its window is shown (or that an
 *  existing floor window was focused), fails explicitly, exits early, or times out. */
export function waitForFloorReady(opts: WaitForFloorReadyOptions): Promise<FloorHandshakeResult> {
  const {
    child,
    dataDir,
    launchToken,
    logPath,
    timeoutMs = FLOOR_READY_TIMEOUT_MS,
    pollMs = 100,
    killProcess = defaultKillChildTree
  } = opts;

  return new Promise<FloorHandshakeResult>((resolve) => {
    let settled = false;
    let pollTimer: ReturnType<typeof setInterval> | null = null;
    let timeoutTimer: ReturnType<typeof setTimeout> | null = null;

    const cleanup = () => {
      if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
      if (timeoutTimer) { clearTimeout(timeoutTimer); timeoutTimer = null; }
      const rm = child.off ?? child.removeListener;
      if (typeof rm === 'function') {
        rm.call(child, 'error', onError);
        rm.call(child, 'exit', onExit);
        rm.call(child, 'spawn', onSpawn);
      }
    };

    const finish = (res: FloorHandshakeResult) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (res.ok) {
        try { child.unref?.(); } catch { /* ignore */ }
      }
      resolve(res);
    };

    const checkSignal = (): boolean => {
      const sig = readFloorReadySignal(dataDir);
      if (!sig || sig.token !== launchToken) return false;
      if (sig.state === 'ready' || sig.state === 'focused-existing') {
        finish({ ok: true, state: sig.state, pid: sig.pid || child.pid || 0 });
        return true;
      }
      const detail = sig.detail || sig.reason || 'new floor refused to start';
      finish({ ok: false, reason: 'boot-failed', error: detail });
      return true;
    };

    const onSpawn = () => {
      // Do NOT resolve on spawn alone — wait for the child's window-shown handshake.
      checkSignal();
    };

    const onError = (err: Error) => {
      finish({ ok: false, reason: 'spawn-error', error: err?.message || String(err) });
    };

    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      // Child may have written boot-ready.json right before exiting (e.g. focused-existing or boot-failed).
      if (checkSignal()) return;
      const tail = readBootLogTail(logPath);
      const how = signal ? `signal ${signal}` : `code ${code ?? 'unknown'}`;
      const suffix = tail ? ` — ${tail}` : (logPath ? ` (see ${logPath})` : '');
      finish({
        ok: false,
        reason: 'exited-early',
        error: `New floor process exited before showing a window (${how})${suffix}`
      });
    };

    child.once('spawn', onSpawn);
    child.once('error', onError);
    child.once('exit', onExit);

    pollTimer = setInterval(() => {
      checkSignal();
    }, Math.max(20, pollMs));

    timeoutTimer = setTimeout(() => {
      if (checkSignal()) return;
      const pid = child.pid;
      if (typeof pid === 'number' && pid > 0) {
        try { killProcess(pid); } catch { /* ignore */ }
      } else {
        try { child.kill?.('SIGTERM'); } catch { /* ignore */ }
      }
      const tail = readBootLogTail(logPath);
      const secs = Math.round(timeoutMs / 1000);
      const suffix = tail ? ` — ${tail}` : (logPath ? ` (see ${logPath})` : '');
      finish({
        ok: false,
        reason: 'timeout',
        error: `Timed out after ${secs}s waiting for the new floor window to appear${suffix}`
      });
    }, Math.max(100, timeoutMs));
  });
}

// ─── P0-3: BrowserWindow show:false fallback guard ──────────────────────────

export interface WindowWebContentsLike {
  on(event: 'did-fail-load', listener: (evt: unknown, errorCode: number, errorDescription: string, validatedURL: string, isMainFrame?: boolean) => void): unknown;
  on(event: 'render-process-gone', listener: (evt: unknown, details: { reason?: string; exitCode?: number }) => void): unknown;
  loadURL?: (url: string) => unknown;
}

export interface WindowLike {
  isDestroyed: () => boolean;
  show: () => void;
  once(event: 'ready-to-show', listener: () => void): unknown;
  once(event: 'closed', listener: () => void): unknown;
  webContents: WindowWebContentsLike;
}

export type WindowShowSource = 'ready-to-show' | 'did-fail-load' | 'render-process-gone' | 'timeout';

export interface WindowShowGuardOptions {
  timeoutMs?: number;
  onShown?: (source: WindowShowSource, detail?: string) => void;
  onLoadFailed?: (errorCode: number, errorDescription: string, validatedURL: string) => void;
}

export function buildWindowLoadErrorHtml(errorCode: number, errorDescription: string, validatedURL: string): string {
  const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] || c));
  const html = `<!doctype html><html><head><meta charset="utf-8"><title>Munder Difflin — Window Load Error</title><style>body{font-family:system-ui,-apple-system,sans-serif;background:#f7f1e3;color:#2b2135;margin:0;padding:32px;display:flex;align-items:center;justify-content:center;min-height:100vh;box-sizing:border-box}.card{max-width:560px;background:#fffdf8;border:2px solid #2b2135;padding:24px;box-shadow:4px 4px 0 #2b2135}h1{margin:0 0 12px;font-size:18px}p{margin:8px 0;font-size:14px;line-height:1.5}code{background:#efe5d0;padding:2px 6px;font-size:12px;word-break:break-all}button{margin-top:16px;padding:8px 16px;font-size:14px;background:#2b2135;color:#fffdf8;border:none;cursor:pointer}</style></head><body><div class="card"><h1>Window failed to load</h1><p>The Munder Difflin interface could not load (<code>${esc(String(errorCode))} ${esc(errorDescription)}</code>).</p>${validatedURL ? `<p>URL: <code>${esc(validatedURL)}</code></p>` : ''}<p>Your agents and workspace data are untouched. Try reloading or restarting the app.</p><button onclick="location.reload()">Reload</button></div></body></html>`;
  return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
}

/** Guarantee that a `show: false` BrowserWindow can NEVER remain permanently
 *  hidden if `ready-to-show` never fires (renderer load failure, crash, or hang). */
export function installWindowShowGuard(
  win: WindowLike,
  opts: WindowShowGuardOptions = {}
): { reveal: (source: WindowShowSource, detail?: string) => void; dispose: () => void } {
  const timeoutMs = opts.timeoutMs ?? WINDOW_SHOW_TIMEOUT_MS;
  let shown = false;
  let loadErrorHandled = false;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const clearTimer = () => {
    if (timer) { clearTimeout(timer); timer = null; }
  };

  const reveal = (source: WindowShowSource, detail?: string) => {
    clearTimer();
    if (shown) return;
    shown = true;
    if (!win.isDestroyed()) {
      try { win.show(); } catch { /* ignore */ }
    }
    try { opts.onShown?.(source, detail); } catch { /* ignore */ }
  };

  win.once('ready-to-show', () => reveal('ready-to-show'));
  win.once('closed', clearTimer);

  win.webContents.on('did-fail-load', (_evt: unknown, errorCode: number, errorDescription: string, validatedURL: string, isMainFrame?: boolean) => {
    // Ignore subframe failures and ERR_ABORTED (-3, e.g. dev HMR navigation)
    if (isMainFrame === false || errorCode === -3) return;
    if (typeof validatedURL === 'string' && validatedURL.startsWith('data:text/html')) return;
    try { opts.onLoadFailed?.(errorCode, errorDescription, validatedURL ?? ''); } catch { /* ignore */ }
    if (!loadErrorHandled && !win.isDestroyed() && typeof win.webContents.loadURL === 'function') {
      loadErrorHandled = true;
      try { win.webContents.loadURL(buildWindowLoadErrorHtml(errorCode, errorDescription, validatedURL ?? '')); } catch { /* ignore */ }
    }
    reveal('did-fail-load', `${errorCode}: ${errorDescription}`);
  });

  win.webContents.on('render-process-gone', (_evt: unknown, details?: { reason?: string; exitCode?: number }) => {
    reveal('render-process-gone', details?.reason ?? 'crashed');
  });

  if (timeoutMs > 0) {
    timer = setTimeout(() => {
      timer = null;
      reveal('timeout', `ready-to-show timed out after ${timeoutMs}ms`);
    }, timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();
  }

  return { reveal, dispose: clearTimer };
}

export interface BootConflictDecision {
  action: 'fail-to-parent' | 'prompt-with-window';
  detail: string;
}

/** Pure decision rule for a boot-time `.floor-lock` conflict:
 *  - Spawned floor children NEVER block on a windowless native dialog; they fail
 *    immediately and report back to the parent floor's picker.
 *  - Standalone launches open a visible parent window and use async dialogs so
 *    Windows can never bury a modal behind other windows and freeze startup. */
export function decideFloorBootConflict(opts: {
  isFloorChild: boolean;
  lock: FloorLock;
  currentHome: string | null;
  hiveRoot: string;
}): BootConflictDecision {
  const label = opts.currentHome ?? opts.hiveRoot;
  const detail = `The folder ${label} is already open in another floor of Munder Difflin (${describeFloorLock(opts.lock)}).`;
  return {
    action: opts.isFloorChild ? 'fail-to-parent' : 'prompt-with-window',
    detail
  };
}
