/**
 * Unified Multi-Company Web Access Hub Server (Route 2).
 *
 * Security & correctness invariants:
 *   - Strict same-origin validation on WS upgrades and mutating POSTs (blocks
 *     cross-port CSWSH from other localhost pages).
 *   - Sliding-window rate limiting on ALL token verification paths (login + Bearer).
 *   - No `?token=` query-string auth (prevents token leakage in URLs/logs).
 *   - Bounded session map with 24h sliding TTL and cap of 64 sessions.
 *   - Strict company routing: explicit `?company=<id>` NEVER silently falls back
 *     to another company if the target floor stops or restarts.
 *   - Dev-mode Vite HMR WebSocket upgrade proxying.
 *   - Loopback Hub control endpoints (`/internal/hub/*` authenticated via
 *     `X-Hub-Secret`) so secondary company windows can kick clients, read true
 *     Hub client count/errors, and apply config changes immediately.
 */
import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { connect as netConnect } from 'node:net';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { extname, join, resolve, sep } from 'node:path';
import { WebSocket, WebSocketServer } from 'ws';
import type { WebAccessConfig, WebAccessStatus, WebBootstrapPayload, WebCompanyInfo } from '../../shared/webAccess';
import {
  companyIdForHome,
  listAllWebCompanies,
  listLiveWebFloors,
  readWebHubOwner,
  releaseWebHubOwner,
  writeWebHubOwner,
  type WebFloorRecord
} from './floorRegistry';
import { detectWebAccessHosts } from './networkHosts';
import { readWebAccessConfig } from './webConfig';
import { pidAlive } from '../floorLock';

const SESSION_COOKIE = 'md_web_session';
const MAX_WS_PAYLOAD_BYTES = 16 * 1024 * 1024;
const AUTH_WINDOW_MS = 60_000;
const AUTH_MAX_FAILURES = 10;
const AUTH_MAX_TRACKED_IPS = 1024;
const SESSION_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_SESSIONS = 64;

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.wasm': 'application/wasm',
  '.map': 'application/json; charset=utf-8'
};

export interface WebHubDeps {
  sharedDir: string;
  /** Directory containing built renderer (`out/renderer`). */
  rendererDistDir: string;
  /** Dev server URL (`process.env.ELECTRON_RENDERER_URL`), when running `npm run dev`. */
  devRendererUrl?: string;
  /** Remembered recent hives (for listing/launching closed companies). */
  getRecentHives: () => string[];
  /** Launch a closed company floor (typically calls `floor:open` spawner). */
  openCompany?: (harnessHome: string) => Promise<{ ok: boolean; error?: string }>;
  /** Injectable liveness predicate for tests. */
  isAlive?: (pid: number) => boolean;
  log?: (line: string) => void;
}

function constantTimeEquals(a: string, b: string): boolean {
  const ba = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ba.length !== bb.length) return false;
  return timingSafeEqual(ba, bb);
}

function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) out[k] = decodeURIComponent(v);
  }
  return out;
}

function remoteIpOf(req: IncomingMessage): string {
  return req.socket.remoteAddress ?? 'unknown';
}

function isLoopbackIp(ip: string): boolean {
  return ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';
}

/** Strict same-origin check (host + exact port) to block cross-port CSWSH. */
export function isOriginAllowed(req: IncomingMessage): boolean {
  const origin = req.headers.origin;
  if (!origin) return true; // Non-browser clients (e.g. curl / Node tests) send no Origin
  const host = req.headers.host;
  if (!host) return false;
  try {
    const parsed = new URL(origin);
    return parsed.host.toLowerCase() === host.toLowerCase();
  } catch {
    return false;
  }
}

function readJsonBody(req: IncomingMessage, maxBytes = 64 * 1024): Promise<Record<string, unknown>> {
  return new Promise((resolveBody, rejectBody) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxBytes) {
        rejectBody(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) { resolveBody({}); return; }
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
        resolveBody(parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {});
      } catch {
        rejectBody(new Error('Invalid JSON body'));
      }
    });
    req.on('error', rejectBody);
  });
}

function httpGetJson(port: number, path: string, secret: string, timeoutMs = 5000): Promise<{ status: number; data: unknown }> {
  return new Promise((resolveReq, rejectReq) => {
    const req = httpRequest({
      hostname: '127.0.0.1',
      port,
      path,
      method: 'GET',
      headers: { 'x-floor-secret': secret },
      timeout: timeoutMs
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let data: unknown = null;
        try { data = JSON.parse(text); } catch { data = text; }
        resolveReq({ status: res.statusCode ?? 500, data });
      });
    });
    req.on('timeout', () => { req.destroy(new Error('Upstream floor timeout')); });
    req.on('error', rejectReq);
    req.end();
  });
}

function httpPostJson(port: number, path: string, secret: string, timeoutMs = 5000): Promise<{ status: number; data: unknown }> {
  return new Promise((resolveReq, rejectReq) => {
    const req = httpRequest({
      hostname: '127.0.0.1',
      port,
      path,
      method: 'POST',
      headers: { 'x-floor-secret': secret, 'content-length': '0' },
      timeout: timeoutMs
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let data: unknown = null;
        try { data = JSON.parse(text); } catch { data = text; }
        resolveReq({ status: res.statusCode ?? 500, data });
      });
    });
    req.on('timeout', () => { req.destroy(new Error('Upstream floor timeout')); });
    req.on('error', rejectReq);
    req.end();
  });
}

export class WebAccessHub {
  private readonly deps: WebHubDeps;
  private readonly hubSecret = randomBytes(24).toString('hex');
  private server: Server | null = null;
  private wss: WebSocketServer | null = null;
  private activeConfig: WebAccessConfig | null = null;
  private boundPort = 0;
  private boundHost = '127.0.0.1';
  private lastError: string | undefined;
  /** sid -> expiresAt epoch ms */
  private readonly sessions = new Map<string, number>();
  private readonly authFailures = new Map<string, number[]>();
  private readonly proxyPairs = new Set<{ client: WebSocket; upstream: WebSocket }>();
  /** Serializes applyConfig calls so interactive updates never race with 3s reconcile. */
  private applyChain: Promise<void> = Promise.resolve();

  constructor(deps: WebHubDeps) {
    this.deps = deps;
  }

  private isAliveFn(): (pid: number) => boolean {
    return this.deps.isAlive ?? pidAlive;
  }

  isRunning(): boolean {
    return this.server !== null && this.boundPort > 0;
  }

  getBoundPort(): number {
    return this.boundPort;
  }

  clearError(): void {
    this.lastError = undefined;
  }

  /** Start or reconfigure the unified Hub according to `config`.
   *  Serialized via `applyChain` and safe when invoked from `/internal/hub/apply`:
   *  when switching to a different port, binds the new listener first and tears
   *  down the previous server asynchronously via `deferOldClose` so the active
   *  HTTP response finishes without self-deadlocking `srv.close()`. */
  async applyConfig(config: WebAccessConfig, opts?: { deferOldClose?: boolean }): Promise<{ ok: boolean; error?: string }> {
    let outcome: { ok: boolean; error?: string } = { ok: true };
    const run = async () => {
      outcome = await this.applyConfigSerialized(config, opts);
    };
    this.applyChain = this.applyChain.then(run, run);
    await this.applyChain;
    return outcome;
  }

  private async applyConfigSerialized(config: WebAccessConfig, opts?: { deferOldClose?: boolean }): Promise<{ ok: boolean; error?: string }> {
    this.lastError = undefined;
    if (!config.enabled) {
      await this.stop();
      this.activeConfig = config;
      return { ok: true };
    }

    const desiredHost = config.bindMode === 'lan' ? '0.0.0.0' : '127.0.0.1';
    const samePortDifferentHost = this.server !== null && this.boundPort === config.port && this.boundHost !== desiredHost;
    const needsRestart =
      !this.server ||
      this.boundPort !== config.port ||
      this.boundHost !== desiredHost;

    // If token rotated, invalidate existing browser sessions immediately.
    if (this.activeConfig && this.activeConfig.token !== config.token) {
      this.sessions.clear();
      this.closeAllBrowserSockets('Access token rotated');
    }

    this.activeConfig = config;
    if (!needsRestart) return { ok: true };

    if (samePortDifferentHost) {
      await this.stop();
    }

    const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_WS_PAYLOAD_BYTES });
    const srv = createServer((req, res) => { void this.handleHttp(req, res); });
    srv.on('upgrade', (req, socket, head) => {
      this.handleUpgrade(req, socket, head, wss);
    });

    try {
      await new Promise<void>((resolveListen, rejectListen) => {
        srv.once('error', rejectListen);
        srv.listen(config.port, desiredHost, () => {
          srv.removeListener('error', rejectListen);
          resolveListen();
        });
      });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      const msg = code === 'EADDRINUSE'
        ? `Port ${config.port} is already in use`
        : (err instanceof Error ? err.message : String(err));
      this.lastError = msg;
      try { wss.close(); } catch { /* ignore */ }
      try { srv.close(); } catch { /* ignore */ }
      return { ok: false, error: msg };
    }

    const prevServer = this.server;
    const prevWss = this.wss;
    const addr = srv.address();
    this.server = srv;
    this.wss = wss;
    this.boundHost = desiredHost;
    this.boundPort = addr && typeof addr !== 'string' ? addr.port : config.port;
    writeWebHubOwner(this.deps.sharedDir, {
      pid: process.pid,
      port: this.boundPort,
      bindHost: this.boundHost,
      secret: this.hubSecret,
      since: new Date().toISOString()
    });
    this.deps.log?.(`[web-hub] listening on http://${this.boundHost}:${this.boundPort} (mode=${config.bindMode})`);

    if (prevServer) {
      const closeOld = () => {
        this.closeAllBrowserSockets('Web Access reconfigured');
        try { prevWss?.close(); } catch { /* ignore */ }
        try { (prevServer as Server & { closeAllConnections?: () => void }).closeAllConnections?.(); } catch { /* ignore */ }
        try { prevServer.close(); } catch { /* ignore */ }
      };
      if (opts?.deferOldClose) {
        setImmediate(closeOld);
      } else {
        closeOld();
      }
    }
    return { ok: true };
  }

  async stop(): Promise<void> {
    this.closeAllBrowserSockets('Web Access stopped');
    const wss = this.wss;
    const srv = this.server;
    this.wss = null;
    this.server = null;
    this.boundPort = 0;
    try { wss?.close(); } catch { /* ignore */ }
    if (srv) {
      try { (srv as Server & { closeAllConnections?: () => void }).closeAllConnections?.(); } catch { /* ignore */ }
      await new Promise<void>((resolveClose) => srv.close(() => resolveClose()));
    }
    releaseWebHubOwner(this.deps.sharedDir, process.pid);
  }

  async kickAllClients(): Promise<number> {
    this.sessions.clear();
    let kicked = this.closeAllBrowserSockets('Disconnected by host');
    const floors = listLiveWebFloors(this.deps.sharedDir, this.isAliveFn());
    await Promise.all(floors.map(async (f) => {
      try {
        const r = await httpPostJson(f.port, '/internal/kick', f.secret, 2000);
        const body = r.data as { kicked?: number } | null;
        if (typeof body?.kicked === 'number') kicked = Math.max(kicked, body.kicked);
      } catch { /* ignore unreachable floor */ }
    }));
    return kicked;
  }

  getStatus(): WebAccessStatus {
    const cfg = readWebAccessConfig(this.deps.sharedDir);
    const owner = readWebHubOwner(this.deps.sharedDir, this.isAliveFn());
    const running = this.isRunning() || owner !== null;
    const port = this.isRunning() ? this.boundPort : (owner?.port ?? cfg.port);
    const bindHost = this.isRunning() ? this.boundHost : (owner?.bindHost ?? (cfg.bindMode === 'lan' ? '0.0.0.0' : '127.0.0.1'));
    const companies = listAllWebCompanies(this.deps.sharedDir, this.deps.getRecentHives(), this.isAliveFn());
    return {
      enabled: cfg.enabled,
      running,
      isHubHost: this.isRunning(),
      hubPid: this.isRunning() ? process.pid : (owner?.pid ?? null),
      bindMode: cfg.bindMode,
      bindHost,
      port,
      token: cfg.token,
      allowRemoteFloorLaunch: cfg.allowRemoteFloorLaunch,
      hosts: detectWebAccessHosts({ port, bindMode: cfg.bindMode, token: cfg.token }),
      companies,
      connectedClients: this.proxyPairs.size,
      ...(this.lastError ? { error: this.lastError } : {})
    };
  }

  private closeAllBrowserSockets(reason: string): number {
    let count = 0;
    for (const pair of [...this.proxyPairs]) {
      count++;
      try { pair.client.close(4001, reason); } catch { /* ignore */ }
      try { pair.upstream.close(1000, reason); } catch { /* ignore */ }
    }
    this.proxyPairs.clear();
    return count;
  }

  private currentToken(): string {
    return this.activeConfig?.token ?? readWebAccessConfig(this.deps.sharedDir).token;
  }

  private isRateLimited(ip: string): boolean {
    const now = Date.now();
    const list = (this.authFailures.get(ip) ?? []).filter((t) => now - t < AUTH_WINDOW_MS);
    if (list.length === 0) {
      this.authFailures.delete(ip);
      return false;
    }
    this.authFailures.set(ip, list);
    return list.length >= AUTH_MAX_FAILURES;
  }

  private recordAuthFailure(ip: string): void {
    const now = Date.now();
    if (this.authFailures.size >= AUTH_MAX_TRACKED_IPS && !this.authFailures.has(ip)) {
      const oldestKey = this.authFailures.keys().next().value;
      if (oldestKey) this.authFailures.delete(oldestKey);
    }
    const list = (this.authFailures.get(ip) ?? []).filter((t) => now - t < AUTH_WINDOW_MS);
    list.push(now);
    this.authFailures.set(ip, list);
  }

  private createSession(): string {
    const now = Date.now();
    for (const [sid, exp] of this.sessions) {
      if (exp <= now) this.sessions.delete(sid);
    }
    while (this.sessions.size >= MAX_SESSIONS) {
      const oldest = this.sessions.keys().next().value;
      if (!oldest) break;
      this.sessions.delete(oldest);
    }
    const sid = randomBytes(24).toString('hex');
    this.sessions.set(sid, now + SESSION_TTL_MS);
    return sid;
  }

  private hasValidSession(req: IncomingMessage): boolean {
    const cookies = parseCookies(req.headers.cookie);
    const sid = cookies[SESSION_COOKIE];
    if (!sid) return false;
    const exp = this.sessions.get(sid);
    if (!exp) return false;
    const now = Date.now();
    if (exp <= now) {
      this.sessions.delete(sid);
      return false;
    }
    // Sliding TTL
    this.sessions.set(sid, now + SESSION_TTL_MS);
    return true;
  }

  /** Authenticate via session cookie OR rate-limited Authorization: Bearer header.
   *  Query-string `?token=` is deliberately NOT accepted. */
  private checkAuth(req: IncomingMessage): 'ok' | 'unauth' | 'rate-limited' {
    if (this.hasValidSession(req)) return 'ok';
    const auth = req.headers.authorization;
    if (typeof auth === 'string' && auth.startsWith('Bearer ')) {
      const ip = remoteIpOf(req);
      if (this.isRateLimited(ip)) return 'rate-limited';
      const tok = auth.slice(7).trim();
      if (tok && constantTimeEquals(tok, this.currentToken())) return 'ok';
      this.recordAuthFailure(ip);
      return 'unauth';
    }
    return 'unauth';
  }

  private isInternalHubRequest(req: IncomingMessage): boolean {
    if (!isLoopbackIp(remoteIpOf(req))) return false;
    const hdr = req.headers['x-hub-secret'];
    const raw = Array.isArray(hdr) ? hdr[0] : hdr;
    return typeof raw === 'string' && raw.length > 0 && constantTimeEquals(raw, this.hubSecret);
  }

  /** Strict company resolution: when `companyId` is explicitly specified, NEVER
   *  silently fall back to another company if the requested floor is offline. */
  private resolveTargetFloor(companyId: string | null): WebFloorRecord | null {
    const live = listLiveWebFloors(this.deps.sharedDir, this.isAliveFn());
    if (live.length === 0) return null;
    if (companyId && companyId.trim()) {
      return live.find((f) => f.id === companyId.trim()) ?? null;
    }
    return live.find((f) => f.isPrimary) ?? live[0];
  }

  private sendJson(res: ServerResponse, status: number, body: unknown, extraHeaders?: Record<string, string>): void {
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...extraHeaders
    });
    res.end(JSON.stringify(body));
  }

  private async handleHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const pathname = url.pathname;

    // ─── Loopback Internal Hub Control (for secondary floor Settings UI) ──
    if (pathname.startsWith('/internal/hub/')) {
      if (!this.isInternalHubRequest(req)) {
        this.sendJson(res, 401, { ok: false, error: 'Unauthorized' });
        return;
      }
      if (req.method === 'GET' && pathname === '/internal/hub/status') {
        this.sendJson(res, 200, { ok: true, status: this.getStatus() });
        return;
      }
      if (req.method === 'POST' && pathname === '/internal/hub/apply') {
        const nextCfg = readWebAccessConfig(this.deps.sharedDir);
        const desiredHost = nextCfg.bindMode === 'lan' ? '0.0.0.0' : '127.0.0.1';
        const mustCloseCurrentFirst =
          !nextCfg.enabled ||
          (this.server !== null && this.boundPort === nextCfg.port && this.boundHost !== desiredHost);
        if (mustCloseCurrentFirst) {
          // Respond BEFORE closing the current listener so `srv.close()` never
          // deadlocks waiting on this very HTTP request connection.
          const projected: WebAccessStatus = {
            ...this.getStatus(),
            enabled: nextCfg.enabled,
            running: nextCfg.enabled,
            bindMode: nextCfg.bindMode,
            bindHost: desiredHost,
            port: nextCfg.port,
            token: nextCfg.token,
            allowRemoteFloorLaunch: nextCfg.allowRemoteFloorLaunch,
            hosts: detectWebAccessHosts({ port: nextCfg.port, bindMode: nextCfg.bindMode, token: nextCfg.token })
          };
          this.sendJson(res, 200, { ok: true, status: projected }, { Connection: 'close' });
          setImmediate(() => { void this.applyConfig(nextCfg); });
          return;
        }
        const applied = await this.applyConfig(nextCfg, { deferOldClose: true });
        this.sendJson(res, 200, { ok: applied.ok, error: applied.error, status: this.getStatus() }, { Connection: 'close' });
        return;
      }
      if (req.method === 'POST' && pathname === '/internal/hub/kick') {
        const kicked = await this.kickAllClients();
        this.sendJson(res, 200, { ok: true, kicked });
        return;
      }
      this.sendJson(res, 404, { ok: false, error: 'Not found' });
      return;
    }

    // ─── Origin check for all mutating API requests ───────────────────────
    if (pathname.startsWith('/api/') && req.method !== 'GET' && req.method !== 'HEAD') {
      if (!isOriginAllowed(req)) {
        this.sendJson(res, 403, { ok: false, error: 'Forbidden cross-origin request' });
        return;
      }
    }

    // ─── Auth endpoints ────────────────────────────────────────────────────
    if (req.method === 'GET' && pathname === '/api/auth/status') {
      const auth = this.checkAuth(req);
      if (auth === 'rate-limited') {
        this.sendJson(res, 429, { authenticated: false, error: 'Too many failed attempts' });
        return;
      }
      this.sendJson(res, 200, { authenticated: auth === 'ok' });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/auth/login') {
      const ip = remoteIpOf(req);
      if (this.isRateLimited(ip)) {
        this.sendJson(res, 429, { ok: false, error: 'Too many failed attempts. Please wait a minute.' });
        return;
      }
      let body: Record<string, unknown>;
      try {
        body = await readJsonBody(req);
      } catch (e) {
        this.sendJson(res, 400, { ok: false, error: e instanceof Error ? e.message : 'Bad request' });
        return;
      }
      const token = typeof body.token === 'string' ? body.token.trim() : '';
      if (!token || !constantTimeEquals(token, this.currentToken())) {
        this.recordAuthFailure(ip);
        this.sendJson(res, 401, { ok: false, error: 'Invalid access token' });
        return;
      }
      const sid = this.createSession();
      this.sendJson(res, 200, { ok: true }, {
        'Set-Cookie': `${SESSION_COOKIE}=${encodeURIComponent(sid)}; HttpOnly; SameSite=Lax; Path=/`
      });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/auth/logout') {
      const cookies = parseCookies(req.headers.cookie);
      if (cookies[SESSION_COOKIE]) this.sessions.delete(cookies[SESSION_COOKIE]);
      this.sendJson(res, 200, { ok: true }, {
        'Set-Cookie': `${SESSION_COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`
      });
      return;
    }

    // ─── Protected API endpoints ───────────────────────────────────────────
    if (pathname.startsWith('/api/')) {
      const auth = this.checkAuth(req);
      if (auth === 'rate-limited') {
        this.sendJson(res, 429, { ok: false, error: 'Too many failed attempts' });
        return;
      }
      if (auth !== 'ok') {
        this.sendJson(res, 401, { ok: false, error: 'Unauthorized' });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/companies') {
        const cfg = readWebAccessConfig(this.deps.sharedDir);
        const companies = listAllWebCompanies(this.deps.sharedDir, this.deps.getRecentHives(), this.isAliveFn());
        this.sendJson(res, 200, {
          ok: true,
          companies,
          allowRemoteFloorLaunch: cfg.allowRemoteFloorLaunch
        });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/companies/open') {
        const cfg = readWebAccessConfig(this.deps.sharedDir);
        if (!cfg.allowRemoteFloorLaunch) {
          this.sendJson(res, 403, { ok: false, error: 'Remote company launch is disabled in Web Access settings' });
          return;
        }
        if (!this.deps.openCompany) {
          this.sendJson(res, 501, { ok: false, error: 'Company launcher unavailable on this host' });
          return;
        }
        let body: Record<string, unknown>;
        try {
          body = await readJsonBody(req);
        } catch (e) {
          this.sendJson(res, 400, { ok: false, error: e instanceof Error ? e.message : 'Bad request' });
          return;
        }
        const harnessHome = typeof body.harnessHome === 'string' ? body.harnessHome.trim() : '';
        if (!harnessHome) {
          this.sendJson(res, 400, { ok: false, error: 'Missing harnessHome' });
          return;
        }
        const knownCompanies = listAllWebCompanies(this.deps.sharedDir, this.deps.getRecentHives(), this.isAliveFn());
        const matched = knownCompanies.find((c) => c.harnessHome === harnessHome || c.id === companyIdForHome(harnessHome));
        if (!matched) {
          this.sendJson(res, 403, { ok: false, error: 'Only remembered companies can be launched from Web Access' });
          return;
        }
        if (matched.running) {
          this.sendJson(res, 200, { ok: true, companyId: matched.id, alreadyRunning: true });
          return;
        }
        const opened = await this.deps.openCompany(matched.harnessHome);
        if (!opened.ok) {
          this.sendJson(res, 500, { ok: false, error: opened.error ?? 'Failed to launch company' });
          return;
        }
        const targetId = companyIdForHome(matched.harnessHome);
        let registered = false;
        const deadline = Date.now() + 8000;
        while (Date.now() < deadline) {
          const live = listLiveWebFloors(this.deps.sharedDir, this.isAliveFn());
          if (live.some((f) => f.id === targetId)) { registered = true; break; }
          await new Promise((r) => setTimeout(r, 200));
        }
        if (!registered) {
          this.sendJson(res, 504, { ok: false, error: `Company "${matched.name}" did not register with Web Hub in time` });
          return;
        }
        this.sendJson(res, 200, { ok: true, companyId: targetId });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/bootstrap') {
        const requested = url.searchParams.get('company');
        const floor = this.resolveTargetFloor(requested);
        if (!floor) {
          this.sendJson(res, 503, {
            ok: false,
            code: requested ? 'company-offline' : 'no-floor',
            error: requested
              ? `Requested company (${requested}) is not currently running`
              : 'No running company floor found'
          });
          return;
        }
        try {
          const upstream = await httpGetJson(floor.port, '/internal/bootstrap', floor.secret, 5000);
          if (upstream.status !== 200 || !upstream.data || typeof upstream.data !== 'object') {
            this.sendJson(res, 502, { ok: false, error: 'Failed to load company bootstrap' });
            return;
          }
          const cfg = readWebAccessConfig(this.deps.sharedDir);
          const companies: WebCompanyInfo[] = listAllWebCompanies(
            this.deps.sharedDir,
            this.deps.getRecentHives(),
            this.isAliveFn()
          );
          const payload: WebBootstrapPayload = {
            ...(upstream.data as Omit<WebBootstrapPayload, 'companies' | 'allowRemoteFloorLaunch'>),
            companies,
            allowRemoteFloorLaunch: cfg.allowRemoteFloorLaunch
          };
          this.sendJson(res, 200, { ok: true, bootstrap: payload });
        } catch (err) {
          this.sendJson(res, 502, { ok: false, error: err instanceof Error ? err.message : 'Upstream error' });
        }
        return;
      }

      this.sendJson(res, 404, { ok: false, error: 'Unknown API endpoint' });
      return;
    }

    // ─── Frontend static assets or Dev Vite proxy ──────────────────────────
    if (this.deps.devRendererUrl) {
      this.proxyToDevServer(req, res, this.deps.devRendererUrl);
      return;
    }
    await this.serveStaticAsset(pathname, res);
  }

  private handleUpgrade(req: IncomingMessage, socket: import('node:stream').Duplex, head: Buffer, wss: WebSocketServer): void {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');

    // In dev mode, proxy Vite HMR WebSocket upgrades transparently.
    if (url.pathname !== '/api/ws') {
      if (this.deps.devRendererUrl) {
        this.proxyDevWsUpgrade(req, socket, head, this.deps.devRendererUrl);
        return;
      }
      socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
      socket.destroy();
      return;
    }

    // Strict same-origin check blocks cross-port CSWSH from other localhost pages.
    if (!isOriginAllowed(req)) {
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
      socket.destroy();
      return;
    }

    const auth = this.checkAuth(req);
    if (auth === 'rate-limited') {
      socket.write('HTTP/1.1 429 Too Many Requests\r\n\r\n');
      socket.destroy();
      return;
    }
    if (auth !== 'ok') {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }

    const requested = url.searchParams.get('company');
    const floor = this.resolveTargetFloor(requested);
    if (!floor) {
      socket.write('HTTP/1.1 503 Service Unavailable\r\n\r\n');
      socket.destroy();
      return;
    }

    wss.handleUpgrade(req, socket, head, (clientWs) => {
      const upstreamWs = new WebSocket(`ws://127.0.0.1:${floor.port}/internal/ws`, {
        headers: { 'x-floor-secret': floor.secret },
        maxPayload: MAX_WS_PAYLOAD_BYTES
      });
      const pair = { client: clientWs, upstream: upstreamWs };
      this.proxyPairs.add(pair);

      const pendingFromClient: Array<{ data: import('ws').RawData; isBinary: boolean }> = [];
      const cleanup = () => {
        this.proxyPairs.delete(pair);
        if (clientWs.readyState === WebSocket.OPEN || clientWs.readyState === WebSocket.CONNECTING) {
          try { clientWs.close(); } catch { /* ignore */ }
        }
        if (upstreamWs.readyState === WebSocket.OPEN || upstreamWs.readyState === WebSocket.CONNECTING) {
          try { upstreamWs.close(); } catch { /* ignore */ }
        }
      };

      upstreamWs.on('open', () => {
        for (const item of pendingFromClient.splice(0)) {
          if (upstreamWs.readyState === WebSocket.OPEN) {
            upstreamWs.send(item.data, { binary: item.isBinary });
          }
        }
      });

      upstreamWs.on('message', (data, isBinary) => {
        if (clientWs.readyState === WebSocket.OPEN) {
          clientWs.send(data, { binary: isBinary });
        }
      });

      clientWs.on('message', (data, isBinary) => {
        if (upstreamWs.readyState === WebSocket.OPEN) {
          upstreamWs.send(data, { binary: isBinary });
        } else if (upstreamWs.readyState === WebSocket.CONNECTING) {
          pendingFromClient.push({ data, isBinary });
        }
      });

      upstreamWs.on('close', (code, reason) => {
        this.proxyPairs.delete(pair);
        if (clientWs.readyState === WebSocket.OPEN) {
          try { clientWs.close(code >= 1000 && code < 5000 ? code : 1000, reason.toString()); } catch { /* ignore */ }
        }
      });
      clientWs.on('close', () => cleanup());
      upstreamWs.on('error', () => cleanup());
      clientWs.on('error', () => cleanup());
    });
  }

  private proxyDevWsUpgrade(req: IncomingMessage, clientSocket: import('node:stream').Duplex, head: Buffer, devUrl: string): void {
    const target = new URL(devUrl);
    const port = Number(target.port) || 80;
    const upstream = netConnect(port, target.hostname, () => {
      const headerLines = [`${req.method ?? 'GET'} ${req.url ?? '/'} HTTP/1.1`];
      for (let i = 0; i < req.rawHeaders.length; i += 2) {
        const k = req.rawHeaders[i];
        const v = req.rawHeaders[i + 1];
        if (k.toLowerCase() === 'host') {
          headerLines.push(`Host: ${target.host}`);
        } else {
          headerLines.push(`${k}: ${v}`);
        }
      }
      upstream.write(headerLines.join('\r\n') + '\r\n\r\n');
      if (head.length > 0) upstream.write(head);
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });
    upstream.on('error', () => { try { clientSocket.destroy(); } catch { /* ignore */ } });
    clientSocket.on('error', () => { try { upstream.destroy(); } catch { /* ignore */ } });
  }

  private async serveStaticAsset(pathname: string, res: ServerResponse): Promise<void> {
    const root = resolve(this.deps.rendererDistDir);
    const rel = pathname === '/' ? 'index.html' : decodeURIComponent(pathname).replace(/^\/+/, '');
    const candidate = resolve(root, rel);

    if (candidate !== root && !candidate.startsWith(root + sep)) {
      res.writeHead(403);
      res.end('Forbidden');
      return;
    }

    const tryServe = async (filePath: string): Promise<boolean> => {
      try {
        const bytes = await readFile(filePath);
        const ext = extname(filePath).toLowerCase();
        res.writeHead(200, {
          'Content-Type': MIME_TYPES[ext] ?? 'application/octet-stream',
          'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=31536000, immutable'
        });
        res.end(bytes);
        return true;
      } catch {
        return false;
      }
    };

    if (await tryServe(candidate)) return;
    if (!extname(rel)) {
      if (await tryServe(join(root, 'index.html'))) return;
    }
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not found');
  }

  private proxyToDevServer(req: IncomingMessage, res: ServerResponse, devUrl: string): void {
    const target = new URL(devUrl);
    const proxyReq = httpRequest({
      hostname: target.hostname,
      port: target.port || 80,
      path: req.url ?? '/',
      method: req.method,
      headers: { ...req.headers, host: target.host }
    }, (proxyRes) => {
      res.writeHead(proxyRes.statusCode ?? 502, proxyRes.headers);
      proxyRes.pipe(res);
    });
    proxyReq.on('error', (err) => {
      if (!res.headersSent) {
        res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end(`Dev server proxy error: ${err.message}`);
      }
    });
    req.pipe(proxyReq);
  }
}
