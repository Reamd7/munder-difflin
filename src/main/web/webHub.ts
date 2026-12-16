/**
 * Unified Multi-Company Web Access Hub Server (Route 2).
 *
 * Runs on ONE configured port (default 17899) and serves:
 *   - Built renderer static assets (`out/renderer/`, asar-safe via `fs/promises`)
 *     or dev-mode reverse proxy to `ELECTRON_RENDERER_URL`
 *   - Token auth (`POST /api/auth/login`, `HttpOnly` session cookie, rate limit)
 *   - `GET /api/companies` (all live + remembered companies)
 *   - `POST /api/companies/open` (remotely launch a closed recent company)
 *   - `GET /api/bootstrap?company=<id>` (proxied to target floor's internal bridge)
 *   - `WS  /api/ws?company=<id>` (authenticated bidirectional WS proxy to target floor)
 */
import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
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
  private server: Server | null = null;
  private wss: WebSocketServer | null = null;
  private activeConfig: WebAccessConfig | null = null;
  private boundPort = 0;
  private boundHost = '127.0.0.1';
  private lastError: string | undefined;
  private readonly sessions = new Set<string>();
  private readonly authFailures = new Map<string, number[]>();
  private readonly proxyPairs = new Set<{ client: WebSocket; upstream: WebSocket }>();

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

  /** Start or reconfigure the unified Hub according to `config`. */
  async applyConfig(config: WebAccessConfig): Promise<{ ok: boolean; error?: string }> {
    this.lastError = undefined;
    if (!config.enabled) {
      await this.stop();
      this.activeConfig = config;
      return { ok: true };
    }

    const desiredHost = config.bindMode === 'lan' ? '0.0.0.0' : '127.0.0.1';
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

    await this.stop();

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

    const addr = srv.address();
    this.server = srv;
    this.wss = wss;
    this.boundHost = desiredHost;
    this.boundPort = addr && typeof addr !== 'string' ? addr.port : config.port;
    writeWebHubOwner(this.deps.sharedDir, {
      pid: process.pid,
      port: this.boundPort,
      bindHost: this.boundHost,
      since: new Date().toISOString()
    });
    this.deps.log?.(`[web-hub] listening on http://${this.boundHost}:${this.boundPort} (mode=${config.bindMode})`);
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
      await new Promise<void>((resolveClose) => srv.close(() => resolveClose()));
    }
    releaseWebHubOwner(this.deps.sharedDir, process.pid);
  }

  async kickAllClients(): Promise<number> {
    this.sessions.clear();
    let kicked = this.closeAllBrowserSockets('Disconnected by host');
    // Also notify all registered floors so any direct sessions close cleanly.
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
    const list = (this.authFailures.get(ip) ?? []).filter((t) => now - t < AUTH_WINDOW_MS);
    list.push(now);
    this.authFailures.set(ip, list);
  }

  private isAuthenticated(req: IncomingMessage, url: URL): boolean {
    const cookies = parseCookies(req.headers.cookie);
    const sid = cookies[SESSION_COOKIE];
    if (sid && this.sessions.has(sid)) return true;

    const auth = req.headers.authorization;
    if (typeof auth === 'string' && auth.startsWith('Bearer ')) {
      const tok = auth.slice(7).trim();
      if (tok && constantTimeEquals(tok, this.currentToken())) return true;
    }
    const qTok = url.searchParams.get('token')?.trim();
    if (qTok && constantTimeEquals(qTok, this.currentToken())) return true;
    return false;
  }

  private resolveTargetFloor(companyId: string | null): WebFloorRecord | null {
    const live = listLiveWebFloors(this.deps.sharedDir, this.isAliveFn());
    if (live.length === 0) return null;
    if (companyId) {
      const exact = live.find((f) => f.id === companyId);
      if (exact) return exact;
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

    // ─── Auth endpoints ────────────────────────────────────────────────────
    if (req.method === 'GET' && pathname === '/api/auth/status') {
      this.sendJson(res, 200, { authenticated: this.isAuthenticated(req, url) });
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
      const sid = randomBytes(24).toString('hex');
      this.sessions.add(sid);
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
      if (!this.isAuthenticated(req, url)) {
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
        // Wait briefly for the new floor to register in web-floors.json.
        const targetId = companyIdForHome(matched.harnessHome);
        const deadline = Date.now() + 8000;
        while (Date.now() < deadline) {
          const live = listLiveWebFloors(this.deps.sharedDir, this.isAliveFn());
          if (live.some((f) => f.id === targetId)) break;
          await new Promise((r) => setTimeout(r, 250));
        }
        this.sendJson(res, 200, { ok: true, companyId: targetId });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/bootstrap') {
        const requested = url.searchParams.get('company');
        const floor = this.resolveTargetFloor(requested);
        if (!floor) {
          this.sendJson(res, 503, { ok: false, error: 'No running company floor found' });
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

    if (url.pathname !== '/api/ws') {
      socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
      socket.destroy();
      return;
    }

    if (!this.isAuthenticated(req, url)) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }

    const floor = this.resolveTargetFloor(url.searchParams.get('company'));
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

  private async serveStaticAsset(pathname: string, res: ServerResponse): Promise<void> {
    const root = resolve(this.deps.rendererDistDir);
    const rel = pathname === '/' ? 'index.html' : decodeURIComponent(pathname).replace(/^\/+/, '');
    const candidate = resolve(root, rel);

    // Block path traversal outside rendererDistDir.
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
    // SPA fallback to index.html for extension-less routes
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
