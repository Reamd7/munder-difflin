/**
 * Per-Floor Internal Loopback Bridge (127.0.0.1:0).
 *
 * Every running company/floor process runs one instance bound strictly to
 * `127.0.0.1` with a random ephemeral port and a 32-byte `internalSecret`.
 * The unified Web Hub (which may live in this process or another floor process)
 * proxies authenticated browser `/api/bootstrap` and `WS /api/ws?company=<id>`
 * traffic to this internal bridge using `X-Floor-Secret`.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { WebSocketServer, WebSocket } from 'ws';
import type { WebRpcClientMessage, WebRpcServerMessage } from '../../shared/webAccess';
import { decodeWireValue, encodeWireValue, type IpcTapRegistry } from './ipcTap';
import type { PtyClientCoordinator } from './ptyClientCoordinator';
import { evaluateWebInvokePolicy, shouldForwardBroadcastToWeb } from './webPolicy';

const MAX_CLIENT_BUFFERED_BYTES = 4 * 1024 * 1024; // 4 MiB backpressure cap
const MAX_WS_PAYLOAD_BYTES = 16 * 1024 * 1024;     // 16 MiB (e.g. file upload/drop)
/** Matches TerminalProbes' 300ms timeout: a Web client whose reply arrives past
 *  this deadline already caused a `screen-unread` timeout and MUST NOT reset its
 *  miss counter or un-suspend itself. After 2 consecutive timed-out probe windows
 *  (background/locked phone, high WAN RTT, or stalled browser), the client is
 *  suspended from headless probing so it cannot deadlock the floor. */
const PROBE_CLIENT_DEADLINE_MS = 300;
const PROBE_MAX_CONSECUTIVE_MISSES = 2;

export interface FloorInternalBridgeDeps {
  tap: IpcTapRegistry;
  ptyCoordinator?: PtyClientCoordinator;
  getCompanyId: () => string;
  getCompanyName: () => string;
  getHarnessHome: () => string | null;
  getRoster: () => unknown;
  getAppVersion: () => string;
  getPlatform?: () => string;
  hasDesktopWindow?: () => boolean;
  getRunningPtyCount?: () => number;
  openDesktopWindow?: () => void;
  closeToHeadless?: () => void;
  requestQuit?: () => void;
  log?: (line: string) => void;
}

export interface FloorInternalBridgeInfo {
  port: number;
  secret: string;
}

function constantTimeEquals(a: string, b: string): boolean {
  const ba = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ba.length !== bb.length) return false;
  return timingSafeEqual(ba, bb);
}

export class FloorInternalBridge {
  private readonly deps: FloorInternalBridgeDeps;
  private readonly secret: string;
  private server: Server | null = null;
  private wss: WebSocketServer | null = null;
  private port = 0;
  private readonly clients = new Map<WebSocket, string>();
  /** Web clients that have actively mounted `onTerminalProbe` in `<App />`
   *  (excludes clients still loading WebShell or crashed in RootBoundary). */
  private readonly probeMounted = new Set<WebSocket>();
  /** Mounted Web clients temporarily suspended after consecutive probe timeouts
   *  (e.g. locked mobile tab or WAN RTT > 300ms); re-armed on a timely reply,
   *  explicit probe re-mount, or active human `pty:write` (`wake !== false`). */
  private readonly probeSuspended = new Set<WebSocket>();
  private readonly probeMissed = new Map<WebSocket, number>();
  private readonly probeLastTimeoutAt = new Map<WebSocket, number>();
  private readonly probePending = new Map<WebSocket, Map<number, ReturnType<typeof setTimeout>>>();
  private nextClientSeq = 1;
  private unsubBroadcast: (() => void) | null = null;
  /** Deduplicate rapid identical `pty:data:*` frames when both `PtyManager.broadcastTap`
   *  and `wc.send` hook emit the same chunk. */
  private lastPtyFrame: { channel: string; payload: unknown; at: number } | null = null;

  constructor(deps: FloorInternalBridgeDeps, secret?: string) {
    this.deps = deps;
    this.secret = secret ?? randomBytes(32).toString('hex');
  }

  async start(): Promise<FloorInternalBridgeInfo> {
    if (this.server && this.port > 0) {
      return { port: this.port, secret: this.secret };
    }
    const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_WS_PAYLOAD_BYTES });
    const srv = createServer((req, res) => this.handleHttp(req, res));

    srv.on('upgrade', (req, socket, head) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (url.pathname !== '/internal/ws') {
        socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
        socket.destroy();
        return;
      }
      if (!this.isAuthorized(req)) {
        socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
        socket.destroy();
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => {
        this.attachClient(ws);
      });
    });

    await new Promise<void>((resolve, reject) => {
      srv.once('error', reject);
      srv.listen(0, '127.0.0.1', () => {
        srv.removeListener('error', reject);
        resolve();
      });
    });

    const addr = srv.address();
    if (!addr || typeof addr === 'string') {
      srv.close();
      throw new Error('Failed to bind internal loopback floor bridge');
    }

    this.server = srv;
    this.wss = wss;
    this.port = addr.port;
    this.unsubBroadcast = this.deps.tap.onBroadcast((channel, args) => {
      this.broadcast(channel, args);
    });
    this.deps.log?.(`[web-floor] internal bridge listening on 127.0.0.1:${this.port}`);
    return { port: this.port, secret: this.secret };
  }

  async stop(): Promise<void> {
    this.unsubBroadcast?.();
    this.unsubBroadcast = null;
    for (const [ws, cid] of this.clients) {
      this.clearProbeState(ws);
      this.deps.ptyCoordinator?.detachWebClient(cid);
      try { ws.close(1001, 'Floor shutting down'); } catch { /* ignore */ }
    }
    this.clients.clear();
    const wss = this.wss;
    const srv = this.server;
    this.wss = null;
    this.server = null;
    this.port = 0;
    try { wss?.close(); } catch { /* ignore */ }
    if (srv) {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  }

  getInfo(): FloorInternalBridgeInfo | null {
    return this.port > 0 ? { port: this.port, secret: this.secret } : null;
  }

  clientCount(): number {
    return this.clients.size;
  }

  kickAll(reason = 'Disconnected by host'): number {
    let count = 0;
    for (const [ws, cid] of this.clients) {
      count++;
      this.clearProbeState(ws);
      this.deps.ptyCoordinator?.detachWebClient(cid);
      try {
        this.sendJson(ws, { type: 'kicked', reason });
        ws.close(4001, reason);
      } catch { /* ignore */ }
    }
    this.clients.clear();
    return count;
  }

  /** Forward an event emitted directly by `PtyManager` (covers headless/closed-window case).
   *  Returns true only when at least one live Web client received it. */
  emitPtyEvent(channel: string, payload: unknown): boolean {
    const now = Date.now();
    this.lastPtyFrame = { channel, payload, at: now };
    return this.broadcast(channel, [payload], true) > 0;
  }

  private isAuthorized(req: IncomingMessage): boolean {
    const hdr = req.headers['x-floor-secret'];
    const raw = Array.isArray(hdr) ? hdr[0] : hdr;
    return typeof raw === 'string' && raw.length > 0 && constantTimeEquals(raw, this.secret);
  }

  private handleHttp(req: IncomingMessage, res: ServerResponse): void {
    if (!this.isAuthorized(req)) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'Unauthorized' }));
      return;
    }
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (req.method === 'GET' && url.pathname === '/internal/bootstrap') {
      const payload = {
        companyId: this.deps.getCompanyId(),
        companyName: this.deps.getCompanyName(),
        harnessHome: this.deps.getHarnessHome(),
        platform: this.deps.getPlatform?.() ?? process.platform,
        appVersion: this.deps.getAppVersion(),
        roster: this.deps.getRoster()
      };
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(payload));
      return;
    }
    if (req.method === 'GET' && url.pathname === '/internal/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        ok: true,
        companyId: this.deps.getCompanyId(),
        clients: this.clients.size,
        hasDesktopWindow: this.deps.hasDesktopWindow?.() ?? false,
        ptyCount: this.deps.getRunningPtyCount?.() ?? 0
      }));
      return;
    }
    if (req.method === 'POST' && url.pathname === '/internal/window/show') {
      try { this.deps.openDesktopWindow?.(); } catch { /* ignore */ }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.method === 'POST' && url.pathname === '/internal/window/hide') {
      try { this.deps.closeToHeadless?.(); } catch { /* ignore */ }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.method === 'POST' && url.pathname === '/internal/quit') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      setImmediate(() => {
        try { this.deps.requestQuit?.(); } catch { /* ignore */ }
      });
      return;
    }
    if (req.method === 'POST' && url.pathname === '/internal/kick') {
      const kicked = this.kickAll('Session revoked by host');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, kicked }));
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: false, error: 'Not found' }));
  }

  private attachClient(ws: WebSocket): void {
    const clientId = `web-${this.nextClientSeq++}`;
    this.clients.set(ws, clientId);
    this.deps.ptyCoordinator?.attachWebClient(clientId);
    const cleanup = () => {
      this.clearProbeState(ws);
      if (this.clients.delete(ws)) {
        this.deps.ptyCoordinator?.detachWebClient(clientId);
      }
    };
    ws.on('close', cleanup);
    ws.on('error', cleanup);
    ws.on('message', (raw) => {
      void this.handleClientMessage(ws, clientId, raw);
    });
  }

  private async handleClientMessage(ws: WebSocket, clientId: string, raw: unknown): Promise<void> {
    let msg: WebRpcClientMessage;
    try {
      const text = typeof raw === 'string' ? raw : Buffer.isBuffer(raw) ? raw.toString('utf8') : String(raw);
      msg = JSON.parse(text) as WebRpcClientMessage;
    } catch {
      return;
    }
    if (!msg || typeof msg !== 'object') return;

    if (msg.type === 'ping') {
      this.sendJson(ws, { type: 'pong', ts: msg.ts });
      return;
    }

    if (msg.type === 'send') {
      if (typeof msg.channel !== 'string') return;
      const args = Array.isArray(msg.args) ? msg.args.map((a) => decodeWireValue(a)) : [];
      if (msg.channel === 'terminal:probe:ready') {
        const ready = Boolean((args[0] as { ready?: unknown } | undefined)?.ready);
        if (ready) {
          this.probeMounted.add(ws);
          this.probeSuspended.delete(ws);
          this.probeMissed.delete(ws);
          this.probeLastTimeoutAt.delete(ws);
        } else {
          this.clearProbeState(ws);
        }
        return;
      }
      if (msg.channel === 'terminal:probe:reply') {
        const replyId = (args[0] as { id?: unknown } | undefined)?.id;
        this.markProbeReplied(ws, typeof replyId === 'number' ? replyId : null);
      }
      this.deps.tap.dispatchSend(msg.channel, args, { __webClientId: clientId });
      return;
    }

    if (msg.type === 'invoke') {
      const id = msg.id;
      if (typeof id !== 'number' || typeof msg.channel !== 'string') return;
      const policy = evaluateWebInvokePolicy(msg.channel);
      if (policy.action === 'deny') {
        this.sendJson(ws, { type: 'result', id, ok: false, error: policy.error });
        return;
      }
      if (policy.action === 'mock') {
        this.sendJson(ws, { type: 'result', id, ok: true, value: encodeWireValue(policy.value) });
        return;
      }
      const args = Array.isArray(msg.args) ? msg.args.map((a) => decodeWireValue(a)) : [];
      // Multi-client PTY arbitration for simultaneous Web + Desktop viewers:
      if (this.deps.ptyCoordinator) {
        if (msg.channel === 'pty:write' && typeof args[0] === 'string') {
          const wake = args[2] !== false;
          if (!this.deps.ptyCoordinator.onWrite(clientId, args[0], wake)) {
            this.sendJson(ws, { type: 'result', id, ok: true, value: { ok: true, suppressed: 'secondary-report' } });
            return;
          }
        }
        if (msg.channel === 'pty:resize' && typeof args[0] === 'string' && typeof args[1] === 'number' && typeof args[2] === 'number') {
          this.deps.ptyCoordinator.onResize(clientId, args[0], args[1], args[2]);
          this.sendJson(ws, { type: 'result', id, ok: true, value: { ok: true } });
          return;
        }
      }
      // Only genuine human typing (`wake !== false`, after coordinator arbitration)
      // re-arms probing on a previously suspended tab; automatic xterm DA1/CPR/OSC
      // reports (`wake === false`) must never un-suspend a stalled/slow client.
      if (msg.channel === 'pty:write' && args[2] !== false && this.probeMounted.has(ws)) {
        this.probeSuspended.delete(ws);
        this.probeMissed.delete(ws);
        this.probeLastTimeoutAt.delete(ws);
      }
      try {
        const result = await this.deps.tap.invoke(msg.channel, args, { __webClientId: clientId });
        this.sendJson(ws, { type: 'result', id, ok: true, value: encodeWireValue(result) });
      } catch (err) {
        const error = err instanceof Error ? err.message : String(err);
        this.sendJson(ws, { type: 'result', id, ok: false, error });
      }
    }
  }

  private broadcast(channel: string, args: unknown[], fromDirectPtyTap = false): number {
    if (this.clients.size === 0) return 0;
    if (!shouldForwardBroadcastToWeb(channel)) return 0;
    // Desktop probes are handled directly by the Desktop window; never mirror
    // them via ipcTap to Web clients. Headless probes arrive via emitPtyEvent
    // (`fromDirectPtyTap === true`) and go only to mounted, responsive clients.
    const isTerminalProbe = channel === 'terminal:probe';
    if (isTerminalProbe && !fromDirectPtyTap) return 0;

    // Avoid sending duplicate pty:data/exit when PtyManager emits directly AND
    // immediately calls wc.send() on the desktop window.
    if (!fromDirectPtyTap && (channel.startsWith('pty:data:') || channel.startsWith('pty:exit:'))) {
      const last = this.lastPtyFrame;
      if (last && last.channel === channel && last.payload === args[0] && Date.now() - last.at < 50) {
        return 0;
      }
    }

    const wire: WebRpcServerMessage = {
      type: 'event',
      channel,
      args: args.map((a) => encodeWireValue(a))
    };
    let text: string;
    try {
      text = JSON.stringify(wire);
    } catch {
      return 0;
    }
    const isPtyStream = channel.startsWith('pty:data:');
    const probeId = isTerminalProbe && args[0] && typeof args[0] === 'object'
      ? (args[0] as { id?: unknown }).id
      : undefined;
    let sent = 0;
    for (const ws of this.clients.keys()) {
      if (ws.readyState !== WebSocket.OPEN) continue;
      if (isTerminalProbe && (!this.probeMounted.has(ws) || this.probeSuspended.has(ws))) continue;
      // Drop high-volume PTY chunks for stalled mobile clients so main never backs up.
      if (isPtyStream && ws.bufferedAmount > MAX_CLIENT_BUFFERED_BYTES) continue;
      try {
        ws.send(text);
        sent++;
        if (isTerminalProbe && typeof probeId === 'number') this.trackProbePending(ws, probeId);
      } catch { /* ignore */ }
    }
    return sent;
  }

  private trackProbePending(ws: WebSocket, probeId: number): void {
    let map = this.probePending.get(ws);
    if (!map) { map = new Map(); this.probePending.set(ws, map); }
    const existing = map.get(probeId);
    if (existing) clearTimeout(existing);
    const timer = setTimeout(() => {
      map?.delete(probeId);
      if (!this.probeMounted.has(ws)) return;
      // Coalesce concurrent probes expiring during one brief GC blip into a
      // single missed probe window so one 350ms pause never trips >=2 misses.
      const now = Date.now();
      const prevTimeout = this.probeLastTimeoutAt.get(ws) ?? 0;
      if (now - prevTimeout < PROBE_CLIENT_DEADLINE_MS) return;
      this.probeLastTimeoutAt.set(ws, now);
      const misses = (this.probeMissed.get(ws) ?? 0) + 1;
      this.probeMissed.set(ws, misses);
      if (misses >= PROBE_MAX_CONSECUTIVE_MISSES) this.probeSuspended.add(ws);
    }, PROBE_CLIENT_DEADLINE_MS);
    timer.unref?.();
    map.set(probeId, timer);
  }

  private markProbeReplied(ws: WebSocket, probeId: number | null): void {
    if (probeId === null) return;
    const map = this.probePending.get(ws);
    const timer = map?.get(probeId);
    // Late replies (arriving AFTER PROBE_CLIENT_DEADLINE_MS already expired and
    // TerminalProbes already timed out as `screen-unread`) have no pending entry
    // and MUST NOT reset misses or un-suspend a slow/throttled client.
    if (!timer) return;
    clearTimeout(timer);
    map!.delete(probeId);
    this.probeMissed.delete(ws);
    this.probeLastTimeoutAt.delete(ws);
    this.probeSuspended.delete(ws);
  }

  private clearProbeState(ws: WebSocket): void {
    const map = this.probePending.get(ws);
    if (map) {
      for (const t of map.values()) clearTimeout(t);
      this.probePending.delete(ws);
    }
    this.probeMounted.delete(ws);
    this.probeSuspended.delete(ws);
    this.probeMissed.delete(ws);
    this.probeLastTimeoutAt.delete(ws);
  }

  private sendJson(ws: WebSocket, payload: WebRpcServerMessage): void {
    if (ws.readyState !== WebSocket.OPEN) return;
    try { ws.send(JSON.stringify(payload)); } catch { /* ignore */ }
  }
}
