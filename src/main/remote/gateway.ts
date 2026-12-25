/**
 * RemoteWorkerGateway — Scheme B (Outbound WebSocket gateway for No-SSH / NAT machines).
 *
 * Exposes:
 *   GET /remote/worker.cjs  -> serves zero-dependency `resources/md-remote-worker.cjs`
 *   GET /remote/health      -> liveness JSON
 *   WS  /remote/ws          -> authenticated per-machine outbound WebSocket tunnel
 *
 * Multiplexes interactive remote PTYs (`VirtualPtyProcess`) + `/work/*` RPCs over
 * the single outbound connection. Zero Electron imports.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { createServer as createHttpsServer, type Server as HttpsServer } from 'node:https';
import { randomBytes } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { networkInterfaces } from 'node:os';
import { WebSocketServer, type WebSocket } from 'ws';
import {
  DEFAULT_REMOTE_GATEWAY_CONFIG,
  type RemoteDirEntry,
  type RemoteEncryptionMode,
  type RemoteGatewayConfig,
  type RemoteGatewayStatus,
  type RemoteListDirResult,
  type RemoteMkdirResult,
  type RemoteProbeResult,
  type RemoteSecurityAuditEvent,
  type RemoteSecurityAuditKind,
  type RemoteSecurityMode
} from '../../shared/remoteMachines';
import type { TicketDeliverySnapshot, VerificationCommandResult } from '../../shared/superagent';
import type { VirtualPtyProcess } from '../pty';
import type { RemoteMachineStore } from './store';
import type { RemoteHookFile } from './sshDriver';
import {
  MAX_HELLO_BYTES,
  SECURE_LINK_PROTOCOL_VERSION,
  SecureChannel,
  computeX25519Shared,
  deriveSessionKeys,
  generateEphemeralX25519,
  generateNonceB64,
  importX25519PublicKey,
  isValidNonceB64,
  sha256HexBytes,
  type ClientEncHello,
  type GatewayIdentityRuntime,
  type GatewayTlsCertRecord,
  type ServerEncHello
} from './crypto';

export interface RemotePtySpawnRequest {
  ptyId: string;
  agentId: string;
  command: string;
  args: string[];
  remoteCwd: string;
  cols: number;
  rows: number;
  env: Record<string, string>;
  mdWorkSource: string;
  hookFiles?: RemoteHookFile[];
  /** When true, omit global md-work.cjs & MD_WORK_* credentials (department-private RSI Canary worker isolation). */
  isolatedRsi?: boolean;
}

interface ActiveVirtualPty {
  ptyId: string;
  agentId: string;
  sessionId: string;
  cols: number;
  rows: number;
  pid: number;
  command: string;
  dataListeners: Set<(data: string) => void>;
  exitListeners: Set<(e: { exitCode: number; signal?: number }) => void>;
  pendingData: string[];
  pendingDataBytes: number;
  spawned: boolean;
  exited: boolean;
  exitInfo: { exitCode: number; signal?: number } | null;
  killedByHost: boolean;
  superseded: boolean;
}

interface PendingRpc {
  resolve: (res: { ok: boolean; data?: Record<string, unknown>; error?: string }) => void;
  timer: ReturnType<typeof setTimeout>;
  onSuccess?: () => void;
}

interface ConnectedNode {
  machineId: string;
  ws: WebSocket;
  connectedAt: number;
  latencyMs: number | null;
  encrypted: boolean;
  securityMode: RemoteSecurityMode;
  sasCode: string | null;
  deviceId: string | null;
  deviceFingerprint: string | null;
  remoteIp: string;
  channel: SecureChannel | null;
  ptys: Map<string, ActiveVirtualPty>;
  pendingRpc: Map<string, PendingRpc>;
  heartbeatTimer: ReturnType<typeof setInterval> | null;
  heartbeatAlive: boolean;
  orphanSweepTimer: ReturnType<typeof setTimeout> | null;
  supportsSessionId: boolean;
  supportsReplace: boolean;
}

export interface HandshakeRateLimitOptions {
  maxAttempts?: number;
  windowMs?: number;
}

export interface RemoteWorkerGatewayDeps {
  store: RemoteMachineStore;
  getWorkerScriptPath: () => string;
  handleWorkRpc: (
    method: string,
    pathname: string,
    body: unknown,
    ctx?: { authenticatedCallerId?: string | null; machineId?: string }
  ) => Promise<{ status: number; body: unknown }>;
  onChanged?: () => void;
  onMachineReconnected?: (machineId: string) => void;
  onSecurityEvent?: (ev: RemoteSecurityAuditEvent) => void;
  handshakeTimeoutMs?: number;
  heartbeatIntervalMs?: number;
  rateLimit?: HandshakeRateLimitOptions;
  now?: () => number;
}

export function detectCandidateHosts(): string[] {
  const ifaces = networkInterfaces();
  const tailscale: string[] = [];
  const lan: string[] = [];
  const other: string[] = [];
  for (const entries of Object.values(ifaces)) {
    if (!entries) continue;
    for (const info of entries) {
      if (info.family !== 'IPv4' || info.internal) continue;
      const ip = info.address;
      if (ip.startsWith('100.')) tailscale.push(ip);
      else if (ip.startsWith('192.168.') || ip.startsWith('10.') || /^172\.(1[6-9]|2\d|3[01])\./.test(ip)) lan.push(ip);
      else if (!ip.startsWith('169.254.')) other.push(ip);
    }
  }
  const unique = [...new Set([...tailscale, ...lan, ...other])];
  return unique.length > 0 ? unique : ['127.0.0.1'];
}

function extractBearer(req: IncomingMessage): string {
  const auth = req.headers.authorization;
  if (typeof auth === 'string' && auth.startsWith('Bearer ')) {
    return auth.slice(7).trim();
  }
  try {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const q = url.searchParams.get('token');
    if (q) return q.trim();
  } catch { /* ignore */ }
  return '';
}

function normalizeEncryptionMode(mode: unknown, fallback: RemoteEncryptionMode = 'auto'): RemoteEncryptionMode {
  if (mode === 'require' || mode === 'off' || mode === 'auto') return mode;
  return fallback;
}

function remoteIpOf(req: IncomingMessage): string {
  const addr = req.socket?.remoteAddress || 'unknown';
  return addr.replace(/^::ffff:/, '');
}

const MAX_PENDING_PER_IP = 8;
const MAX_PENDING_GLOBAL = 64;
const MAX_AUDIT_EVENTS = 100;
const DEFAULT_RATE_LIMIT_MAX_ATTEMPTS = 12;
const DEFAULT_RATE_LIMIT_WINDOW_MS = 60_000;
const DEFAULT_HEARTBEAT_INTERVAL_MS = 20_000;
const MIN_HEARTBEAT_INTERVAL_MS = 50;
const MAX_HEARTBEAT_INTERVAL_MS = 300_000;
const ORPHAN_SWEEP_DELAY_MS = 5_000;
const MAX_PENDING_PTY_DATA_BYTES = 256 * 1024;

export class RemoteWorkerGateway {
  private config: RemoteGatewayConfig = { ...DEFAULT_REMOTE_GATEWAY_CONFIG };
  private httpServer: Server | HttpsServer | null = null;
  private wss: WebSocketServer | null = null;
  private boundPort = DEFAULT_REMOTE_GATEWAY_CONFIG.port;
  private lastError: string | null = null;
  private readonly nodes = new Map<string, ConnectedNode>();
  private readonly pendingByIp = new Map<string, number>();
  private pendingGlobal = 0;
  private readonly rateHitsByIp = new Map<string, number[]>();
  private readonly auditEvents: RemoteSecurityAuditEvent[] = [];
  private failedHandshakeCount = 0;
  private rateLimitedCount = 0;
  private workerHashCache: { path: string; mtimeMs: number; size: number; sha256: string } | null = null;

  constructor(private readonly deps: RemoteWorkerGatewayDeps) {}

  private now(): number {
    return this.deps.now ? this.deps.now() : Date.now();
  }

  recordAudit(kind: RemoteSecurityAuditKind, detail: string, opts?: { machineId?: string | null; remoteIp?: string | null }): RemoteSecurityAuditEvent {
    const ev: RemoteSecurityAuditEvent = {
      id: `aud_${this.now()}_${randomBytes(3).toString('hex')}`,
      ts: this.now(),
      kind,
      machineId: opts?.machineId ?? null,
      remoteIp: opts?.remoteIp ?? null,
      detail
    };
    this.auditEvents.push(ev);
    if (this.auditEvents.length > MAX_AUDIT_EVENTS) {
      this.auditEvents.splice(0, this.auditEvents.length - MAX_AUDIT_EVENTS);
    }
    if (kind === 'handshake.failed' || kind === 'handshake.ticket_expired' || kind === 'handshake.rejected_plaintext') {
      this.failedHandshakeCount += 1;
    } else if (kind === 'handshake.rate_limited') {
      this.rateLimitedCount += 1;
    }
    try { this.deps.onSecurityEvent?.(ev); } catch { /* ignore */ }
    return ev;
  }

  getAuditEvents(): RemoteSecurityAuditEvent[] {
    return [...this.auditEvents];
  }

  private consumeRateLimit(remoteIp: string): boolean {
    const maxAttempts = this.deps.rateLimit?.maxAttempts ?? DEFAULT_RATE_LIMIT_MAX_ATTEMPTS;
    const windowMs = this.deps.rateLimit?.windowMs ?? DEFAULT_RATE_LIMIT_WINDOW_MS;
    if (maxAttempts <= 0 || windowMs <= 0) return true;
    const ts = this.now();
    const cutoff = ts - windowMs;
    const prev = this.rateHitsByIp.get(remoteIp) ?? [];
    const recent = prev.filter((t) => t > cutoff);
    if (recent.length >= maxAttempts) {
      this.rateHitsByIp.set(remoteIp, recent);
      return false;
    }
    recent.push(ts);
    this.rateHitsByIp.set(remoteIp, recent);
    // Keep map bounded under IP spoofing / churn
    if (this.rateHitsByIp.size > 512) {
      for (const [ip, hits] of this.rateHitsByIp) {
        if (hits.every((t) => t <= cutoff)) this.rateHitsByIp.delete(ip);
      }
    }
    return true;
  }

  getIdentity(): GatewayIdentityRuntime {
    return this.deps.store.getOrCreateGatewayIdentity();
  }

  getTlsCert(): GatewayTlsCertRecord | null {
    if (!this.config.tlsEnabled) return null;
    const hosts = [...detectCandidateHosts()];
    if (this.config.publicHost) hosts.push(this.config.publicHost);
    return this.deps.store.getOrCreateGatewayTlsCert(hosts);
  }

  encryptionMode(): RemoteEncryptionMode {
    return normalizeEncryptionMode(this.config.encryption, 'auto');
  }

  workerSha256(): string {
    try {
      const scriptPath = this.deps.getWorkerScriptPath();
      const st = statSync(scriptPath);
      if (
        this.workerHashCache
        && this.workerHashCache.path === scriptPath
        && this.workerHashCache.mtimeMs === st.mtimeMs
        && this.workerHashCache.size === st.size
      ) {
        return this.workerHashCache.sha256;
      }
      const buf = readFileSync(scriptPath);
      const sha256 = sha256HexBytes(buf);
      this.workerHashCache = { path: scriptPath, mtimeMs: st.mtimeMs, size: st.size, sha256 };
      return sha256;
    } catch {
      return '';
    }
  }

  getConfig(): RemoteGatewayConfig {
    return {
      ...this.config,
      encryption: this.encryptionMode(),
      tlsEnabled: Boolean(this.config.tlsEnabled)
    };
  }

  isMachineOnline(machineId: string): boolean {
    const n = this.nodes.get(machineId);
    return Boolean(n && n.ws.readyState === 1);
  }

  activeSessionCount(machineId: string): number {
    return this.nodes.get(machineId)?.ptys.size ?? 0;
  }

  latencyFor(machineId: string): number | null {
    return this.nodes.get(machineId)?.latencyMs ?? null;
  }

  securityFor(machineId: string): {
    encrypted: boolean;
    securityMode: RemoteSecurityMode;
    sasCode: string | null;
    deviceId: string | null;
    deviceFingerprint: string | null;
  } {
    const n = this.nodes.get(machineId);
    if (!n || n.ws.readyState !== 1) {
      return { encrypted: false, securityMode: 'none', sasCode: null, deviceId: null, deviceFingerprint: null };
    }
    return {
      encrypted: n.encrypted,
      securityMode: n.securityMode,
      sasCode: n.sasCode,
      deviceId: n.deviceId,
      deviceFingerprint: n.deviceFingerprint
    };
  }

  async resetIdentity(): Promise<RemoteGatewayStatus> {
    this.deps.store.resetGatewayIdentity();
    if (this.config.tlsEnabled) {
      const hosts = [...detectCandidateHosts()];
      if (this.config.publicHost) hosts.push(this.config.publicHost);
      this.deps.store.resetGatewayTlsCert(hosts);
    }
    for (const machineId of [...this.nodes.keys()]) {
      this.disconnectMachine(machineId, 'Gateway identity rotated');
    }
    this.recordAudit('identity.reset', 'Gateway X25519 identity rotated');
    if (this.config.tlsEnabled && this.httpServer) {
      await this.stop();
      await this.start();
    } else {
      this.deps.onChanged?.();
    }
    return this.status();
  }

  status(): RemoteGatewayStatus {
    const candidates = detectCandidateHosts();
    const publicHost = (this.config.publicHost ?? '').trim() || candidates[0] || '127.0.0.1';
    const port = this.httpServer ? this.boundPort : this.config.port;
    const tlsEnabled = Boolean(this.config.tlsEnabled);
    const scheme = tlsEnabled || publicHost.startsWith('https://') ? 'https' : 'http';
    const cleanHost = publicHost.replace(/^https?:\/\//, '').replace(/\/+$/, '');
    const hostPort = cleanHost.includes(':') ? cleanHost : `${cleanHost}:${port}`;
    const wsScheme = scheme === 'https' ? 'wss' : 'ws';
    const identity = this.getIdentity();
    const tlsCert = tlsEnabled ? this.getTlsCert() : null;
    return {
      enabled: this.config.enabled,
      running: Boolean(this.httpServer),
      port,
      bindHost: this.config.bindHost,
      publicHost,
      candidateHosts: candidates,
      wsUrl: `${wsScheme}://${hostPort}/remote/ws`,
      scriptUrl: `${scheme}://${hostPort}/remote/worker.cjs`,
      connectedMachines: this.nodes.size,
      encryption: this.encryptionMode(),
      fingerprint: identity.fingerprint,
      fingerprintHex: identity.fingerprintHex,
      workerSha256: this.workerSha256(),
      tlsEnabled,
      tlsFingerprint: tlsCert?.fingerprint ?? null,
      failedHandshakeCount: this.failedHandshakeCount,
      rateLimitedCount: this.rateLimitedCount,
      recentAuditEvents: this.auditEvents.slice(-20).reverse(),
      lastError: this.lastError
    };
  }

  async configure(next: Partial<RemoteGatewayConfig>): Promise<RemoteGatewayStatus> {
    const prevEncryption = this.encryptionMode();
    const nextEncryption = normalizeEncryptionMode(next.encryption, prevEncryption);
    const nextTls = typeof next.tlsEnabled === 'boolean' ? next.tlsEnabled : Boolean(this.config.tlsEnabled);
    const merged: RemoteGatewayConfig = {
      enabled: next.enabled ?? this.config.enabled,
      port: typeof next.port === 'number' && Number.isFinite(next.port) && next.port >= 0 && next.port <= 65535
        ? Math.round(next.port)
        : this.config.port,
      bindHost: typeof next.bindHost === 'string' && next.bindHost.trim()
        ? next.bindHost.trim()
        : this.config.bindHost,
      publicHost: typeof next.publicHost === 'string' ? next.publicHost.trim() : this.config.publicHost,
      encryption: nextEncryption,
      tlsEnabled: nextTls
    };
    const needRestart = this.httpServer !== null && (
      !merged.enabled
      || merged.port !== this.config.port
      || merged.bindHost !== this.config.bindHost
      || Boolean(merged.tlsEnabled) !== Boolean(this.config.tlsEnabled)
    );
    this.config = merged;
    if (needRestart) await this.stop();
    if (merged.enabled && !this.httpServer) {
      await this.start();
    }
    // Switching to `require` immediately disconnects any active plaintext or legacy static-token connections.
    if (nextEncryption === 'require') {
      for (const [machineId, node] of [...this.nodes.entries()]) {
        if (!node.encrypted || node.securityMode === 'psk-static') {
          this.disconnectMachine(machineId, 'Encryption required');
        }
      }
    }
    this.deps.onChanged?.();
    return this.status();
  }

  async start(): Promise<RemoteGatewayStatus> {
    if (this.httpServer) return this.status();
    if (!this.config.enabled) return this.status();
    this.lastError = null;
    try {
      const wss = new WebSocketServer({ noServer: true, maxPayload: 4 * 1024 * 1024 });
      const tlsCert = this.config.tlsEnabled ? this.getTlsCert() : null;
      const srv: Server | HttpsServer = tlsCert
        ? createHttpsServer({ key: tlsCert.keyPem, cert: tlsCert.certPem }, (req, res) => this.handleHttp(req, res))
        : createServer((req, res) => this.handleHttp(req, res));

      srv.on('upgrade', (req, socket, head) => {
        const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
        if (pathname !== '/remote/ws') {
          socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
          socket.destroy();
          return;
        }
        const remoteIp = remoteIpOf(req);
        if (!this.consumeRateLimit(remoteIp)) {
          this.recordAudit('handshake.rate_limited', `Handshake rate limit exceeded for ${remoteIp}`, { remoteIp });
          this.deps.onChanged?.();
          socket.write('HTTP/1.1 429 Too Many Requests\r\nContent-Type: text/plain\r\n\r\nRate limit exceeded\r\n');
          socket.destroy();
          return;
        }
        const token = extractBearer(req);
        if (token) {
          if (this.encryptionMode() === 'require') {
            this.recordAudit('handshake.rejected_plaintext', `Rejected legacy plaintext WS upgrade from ${remoteIp} (require mode)`, { remoteIp });
            this.deps.onChanged?.();
            socket.write('HTTP/1.1 426 Upgrade Required\r\nContent-Type: text/plain\r\n\r\nEncryption required\r\n');
            socket.destroy();
            return;
          }
          const machine = this.deps.store.verifyToken(token);
          if (!machine) {
            this.recordAudit('handshake.failed', `Invalid legacy Bearer token from ${remoteIp}`, { remoteIp });
            this.deps.onChanged?.();
            socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
            socket.destroy();
            return;
          }
          this.recordAudit('handshake.plaintext', `Legacy plaintext worker connected for ${machine.id}`, { machineId: machine.id, remoteIp });
          wss.handleUpgrade(req, socket, head, (ws) => {
            this.onNodeConnected(machine.id, ws, {
              encrypted: false,
              securityMode: 'plaintext',
              channel: null,
              sasCode: null,
              deviceId: null,
              deviceFingerprint: null,
              remoteIp
            });
          });
          return;
        }

        // Encrypted Noise-lite handshake path (no plaintext Bearer/query token on wire)
        const ipPending = this.pendingByIp.get(remoteIp) ?? 0;
        if (this.pendingGlobal >= MAX_PENDING_GLOBAL || ipPending >= MAX_PENDING_PER_IP) {
          this.recordAudit('handshake.rate_limited', `Pending handshake cap exceeded for ${remoteIp}`, { remoteIp });
          this.deps.onChanged?.();
          socket.write('HTTP/1.1 429 Too Many Requests\r\n\r\n');
          socket.destroy();
          return;
        }
        wss.handleUpgrade(req, socket, head, (ws) => {
          this.handleEncryptedHandshake(ws, remoteIp);
        });
      });

      await new Promise<void>((resolve, reject) => {
        srv.once('error', reject);
        srv.listen(this.config.port, this.config.bindHost, () => {
          const addr = srv.address();
          this.boundPort = typeof addr === 'object' && addr ? addr.port : this.config.port;
          this.httpServer = srv;
          this.wss = wss;
          resolve();
        });
      });
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err);
    }
    this.deps.onChanged?.();
    return this.status();
  }

  async stop(): Promise<void> {
    for (const node of this.nodes.values()) {
      this.cleanupNode(node, 'Gateway stopped');
      try { node.ws.close(1001, 'Gateway stopped'); } catch { /* ignore */ }
    }
    this.nodes.clear();

    if (this.wss) {
      const w = this.wss;
      this.wss = null;
      await new Promise<void>((r) => w.close(() => r()));
    }
    if (this.httpServer) {
      const s = this.httpServer;
      this.httpServer = null;
      await new Promise<void>((r) => {
        (s as Server & { closeAllConnections?: () => void }).closeAllConnections?.();
        s.close(() => r());
      });
    }
    this.deps.onChanged?.();
  }

  disconnectMachine(machineId: string, reason = 'Disconnected by host'): void {
    const node = this.nodes.get(machineId);
    if (!node) return;
    this.nodes.delete(machineId);
    this.cleanupNode(node, reason);
    try { node.ws.close(1000, reason); } catch { /* ignore */ }
    this.deps.onChanged?.();
  }

  private handleHttp(req: IncomingMessage, res: ServerResponse): void {
    const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    if (req.method === 'GET' && pathname === '/remote/health') {
      const buf = Buffer.from(JSON.stringify({ ok: true, connected: this.nodes.size }), 'utf8');
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'content-length': String(buf.length) });
      res.end(buf);
      return;
    }
    if (req.method === 'GET' && pathname === '/remote/worker.cjs') {
      try {
        const script = readFileSync(this.deps.getWorkerScriptPath(), 'utf8');
        const buf = Buffer.from(script, 'utf8');
        res.writeHead(200, {
          'content-type': 'text/javascript; charset=utf-8',
          'content-length': String(buf.length),
          'cache-control': 'no-store'
        });
        res.end(buf);
      } catch (e) {
        res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
        res.end(`Failed to read md-remote-worker.cjs: ${e instanceof Error ? e.message : String(e)}`);
      }
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: false, error: 'Not found' }));
  }

  private handleEncryptedHandshake(ws: WebSocket, remoteIp: string): void {
    this.pendingGlobal += 1;
    this.pendingByIp.set(remoteIp, (this.pendingByIp.get(remoteIp) ?? 0) + 1);
    let pendingReleased = false;
    const releasePending = () => {
      if (pendingReleased) return;
      pendingReleased = true;
      this.pendingGlobal = Math.max(0, this.pendingGlobal - 1);
      const cur = (this.pendingByIp.get(remoteIp) ?? 1) - 1;
      if (cur <= 0) this.pendingByIp.delete(remoteIp);
      else this.pendingByIp.set(remoteIp, cur);
    };

    let state: 'await_hello' | 'await_auth' | 'done' = 'await_hello';
    let machineId = '';
    let channel: SecureChannel | null = null;
    let securityMode: RemoteSecurityMode = 'psk-static';
    let authKind: 'device' | 'bootstrap' | 'static' = 'static';
    let bootstrapTicketId: string | null = null;
    let deviceId: string | null = null;
    let deviceFingerprint: string | null = null;

    const timeoutMs = this.deps.handshakeTimeoutMs ?? 10_000;
    const refuse = (reason: string, closeCode = 4401, auditKind: RemoteSecurityAuditKind = 'handshake.failed') => {
      if (state === 'done') return;
      state = 'done';
      clearTimeout(timer);
      releasePending();
      this.recordAudit(auditKind, `Handshake refused (${reason})`, {
        machineId: machineId || null,
        remoteIp
      });
      this.deps.onChanged?.();
      try {
        if (ws.readyState === 1) {
          ws.send(JSON.stringify({ type: 'enc.refuse', reason }));
        }
      } catch { /* ignore */ }
      try { ws.close(closeCode, reason); } catch { /* ignore */ }
    };

    const timer = setTimeout(() => refuse('handshake-timeout', 4408), timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();

    const onHandshakeClose = () => {
      clearTimeout(timer);
      releasePending();
    };
    const onHandshakeError = () => {
      clearTimeout(timer);
      releasePending();
    };

    const onHandshakeMessage = (raw: unknown) => {
      if (state === 'done') return;
      const text = Buffer.isBuffer(raw) ? raw.toString('utf8') : String(raw);
      if (state === 'await_hello' && Buffer.byteLength(text, 'utf8') > MAX_HELLO_BYTES) {
        refuse('protocol-error', 4400);
        return;
      }
      let msg: Record<string, unknown>;
      try {
        const parsed = JSON.parse(text) as unknown;
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          refuse('protocol-error', 4400);
          return;
        }
        msg = parsed as Record<string, unknown>;
      } catch {
        refuse('protocol-error', 4400);
        return;
      }

      if (state === 'await_hello') {
        if (
          msg.type !== 'enc.hello'
          || msg.v !== SECURE_LINK_PROTOCOL_VERSION
          || typeof msg.keyId !== 'string'
          || msg.keyId.length < 8
          || msg.keyId.length > 64
          || typeof msg.eph !== 'string'
          || !isValidNonceB64(msg.nonce)
        ) {
          refuse('protocol-error', 4400);
          return;
        }
        authKind = msg.authKind === 'device' || msg.authKind === 'bootstrap' ? msg.authKind : 'static';
        const wHello: ClientEncHello = {
          type: 'enc.hello',
          v: 1,
          authKind,
          keyId: msg.keyId,
          ...(typeof msg.machine === 'string' && msg.machine ? { machine: msg.machine } : {}),
          ...(typeof msg.deviceId === 'string' && msg.deviceId ? { deviceId: msg.deviceId } : {}),
          eph: msg.eph,
          nonce: msg.nonce
        };

        let peerEph;
        try {
          peerEph = importX25519PublicKey(wHello.eph);
        } catch {
          refuse('protocol-error', 4400);
          return;
        }

        let tokenHashHex = '';
        let peerDevicePubKey: ReturnType<typeof importX25519PublicKey> | null = null;

        if (authKind === 'device') {
          const found = this.deps.store.lookupDeviceByKeyId(wHello.keyId, wHello.deviceId, wHello.machine);
          if (!found) {
            refuse('auth-failed', 4401);
            return;
          }
          try {
            peerDevicePubKey = importX25519PublicKey(found.device.devicePubKey);
          } catch {
            refuse('auth-failed', 4401);
            return;
          }
          machineId = found.machine.id;
          deviceId = found.device.deviceId;
          deviceFingerprint = found.device.deviceFingerprint;
          tokenHashHex = found.device.secretHash;
          securityMode = 'device-bound';
        } else if (authKind === 'bootstrap') {
          const found = this.deps.store.lookupBootstrapByKeyId(wHello.keyId, wHello.machine);
          if (found.status === 'expired') {
            machineId = found.machineId;
            refuse('ticket-expired', 4401, 'handshake.ticket_expired');
            return;
          }
          if (found.status !== 'ok') {
            refuse('auth-failed', 4401);
            return;
          }
          machineId = found.machine.id;
          bootstrapTicketId = found.ticket.id;
          tokenHashHex = found.ticket.tokenHash;
          securityMode = 'device-enrolled';
        } else {
          // Static legacy token (`mdr_`): allowed in `auto` / `off`, disallowed in `require` mode.
          if (this.encryptionMode() === 'require') {
            refuse('encryption-required', 4426);
            return;
          }
          const machine = this.deps.store.findMachineByStaticKeyId(wHello.keyId, wHello.machine);
          if (!machine || !machine.tokenHash) {
            refuse('auth-failed', 4401);
            return;
          }
          machineId = machine.id;
          tokenHashHex = machine.tokenHash;
          securityMode = 'psk-static';
        }

        try {
          const identity = this.getIdentity();
          const gwEph = generateEphemeralX25519();
          const gHello: ServerEncHello = {
            type: 'enc.hello',
            v: 1,
            eph: gwEph.publicKeyB64,
            static: identity.publicKeyDerB64,
            nonce: generateNonceB64()
          };
          const dh1 = computeX25519Shared(identity.privateKey, peerEph.publicKey);
          const dh2 = computeX25519Shared(gwEph.privateKey, peerEph.publicKey);
          const dh3 = peerDevicePubKey
            ? computeX25519Shared(gwEph.privateKey, peerDevicePubKey.publicKey)
            : undefined;
          const keys = deriveSessionKeys({
            role: 'gateway',
            wHello,
            gHello,
            tokenHashHex,
            dh1,
            dh2,
            dh3
          });
          channel = new SecureChannel(keys);
          state = 'await_auth';
          ws.send(JSON.stringify(gHello));
          ws.send(JSON.stringify(channel.seal({
            type: 'enc.ready',
            machineId,
            sas: channel.sasCode,
            authKind
          })));
        } catch {
          refuse('auth-failed', 4401);
        }
        return;
      }

      if (state === 'await_auth' && channel) {
        if (msg.type !== 'enc') {
          refuse('protocol-error', 4402);
          return;
        }
        let authMsg: Record<string, unknown>;
        try {
          authMsg = channel.open(msg);
        } catch {
          refuse('auth-failed', 4401);
          return;
        }
        if (authMsg.type !== 'enc.auth') {
          refuse('protocol-error', 4400);
          return;
        }

        let enrolledPayload: Record<string, unknown> | null = null;
        if (authKind === 'bootstrap') {
          if (!bootstrapTicketId || typeof authMsg.devicePubKey !== 'string' || !authMsg.devicePubKey) {
            refuse('protocol-error', 4400);
            return;
          }
          const enrolled = this.deps.store.consumeBootstrapAndEnrollDevice(
            bootstrapTicketId,
            machineId,
            authMsg.devicePubKey
          );
          if (!enrolled.ok) {
            refuse(enrolled.reason === 'ticket-expired' ? 'ticket-expired' : 'auth-failed', 4401,
              enrolled.reason === 'ticket-expired' ? 'handshake.ticket_expired' : 'handshake.failed');
            return;
          }
          deviceId = enrolled.deviceId;
          deviceFingerprint = enrolled.deviceFingerprint;
          enrolledPayload = {
            type: 'enc.enrolled',
            machineId,
            deviceId: enrolled.deviceId,
            deviceSecret: enrolled.deviceSecret,
            deviceFingerprint: enrolled.deviceFingerprint,
            gatewayFingerprint: this.getIdentity().fingerprint
          };
          this.recordAudit('device.enrolled', `Enrolled persistent device ${enrolled.deviceId} for ${machineId}`, {
            machineId,
            remoteIp
          });
        } else if (authKind === 'device' && deviceId) {
          this.deps.store.touchDevice(deviceId);
        }

        state = 'done';
        clearTimeout(timer);
        releasePending();
        ws.removeListener('message', onHandshakeMessage);
        ws.removeListener('close', onHandshakeClose);
        ws.removeListener('error', onHandshakeError);

        const caps = Array.isArray(authMsg.capabilities)
          ? authMsg.capabilities.filter((x): x is string => typeof x === 'string')
          : [];
        const node = this.onNodeConnected(machineId, ws, {
          encrypted: true,
          securityMode,
          channel,
          sasCode: channel.sasCode,
          deviceId,
          deviceFingerprint,
          remoteIp,
          supportsSessionId: caps.includes('pty.sessionId'),
          supportsReplace: caps.includes('pty.replace')
        });

        if (enrolledPayload) {
          this.sendJson(node, enrolledPayload);
        }

        const reportedActivePtys = Array.isArray(authMsg.activePtyIds)
          ? authMsg.activePtyIds.filter((x): x is string => typeof x === 'string' && x.length > 0)
          : [];
        if (reportedActivePtys.length > 0) {
          this.scheduleOrphanSweep(node, reportedActivePtys);
        }

        this.recordAudit('handshake.ok', `Encrypted session (${securityMode}, SAS ${channel.sasCode})`, {
          machineId: node.machineId,
          remoteIp
        });

        this.deps.store.recordProbe(node.machineId, {
          ok: true,
          platform: typeof authMsg.platform === 'string' ? authMsg.platform : null,
          arch: typeof authMsg.arch === 'string' ? authMsg.arch : null,
          hostname: typeof authMsg.hostname === 'string' ? authMsg.hostname : null,
          defaultCwd: typeof authMsg.defaultCwd === 'string' ? authMsg.defaultCwd : undefined,
          detectedClis: Array.isArray(authMsg.detectedClis)
            ? authMsg.detectedClis.filter((x): x is string => typeof x === 'string')
            : []
        });
        this.deps.onChanged?.();
        try { this.deps.onMachineReconnected?.(machineId); } catch { /* ignore */ }
      }
    };

    ws.on('message', onHandshakeMessage);
    ws.once('close', onHandshakeClose);
    ws.once('error', onHandshakeError);
  }

  private onNodeConnected(
    machineId: string,
    ws: WebSocket,
    sec: {
      encrypted: boolean;
      securityMode: RemoteSecurityMode;
      channel: SecureChannel | null;
      sasCode: string | null;
      deviceId: string | null;
      deviceFingerprint: string | null;
      remoteIp: string;
      supportsSessionId?: boolean;
      supportsReplace?: boolean;
    }
  ): ConnectedNode {
    const prior = this.nodes.get(machineId);
    if (prior) {
      this.nodes.delete(machineId);
      this.cleanupNode(prior, 'Replaced by newer connection');
      try { prior.ws.close(1000, 'Replaced by newer connection'); } catch { /* ignore */ }
    }
    const node: ConnectedNode = {
      machineId,
      ws,
      connectedAt: Date.now(),
      latencyMs: null,
      encrypted: sec.encrypted,
      securityMode: sec.securityMode,
      sasCode: sec.sasCode,
      deviceId: sec.deviceId,
      deviceFingerprint: sec.deviceFingerprint,
      remoteIp: sec.remoteIp,
      channel: sec.channel,
      ptys: new Map(),
      pendingRpc: new Map(),
      heartbeatTimer: null,
      heartbeatAlive: true,
      orphanSweepTimer: null,
      supportsSessionId: sec.supportsSessionId === true,
      supportsReplace: sec.supportsReplace === true
    };
    this.nodes.set(machineId, node);
    this.deps.onChanged?.();

    const rawHb = this.deps.heartbeatIntervalMs;
    const hbMs = rawHb === 0
      ? 0
      : (typeof rawHb === 'number' && Number.isFinite(rawHb)
        ? Math.min(Math.max(MIN_HEARTBEAT_INTERVAL_MS, rawHb), MAX_HEARTBEAT_INTERVAL_MS)
        : DEFAULT_HEARTBEAT_INTERVAL_MS);
    if (hbMs > 0) {
      node.heartbeatTimer = setInterval(() => {
        if (this.nodes.get(machineId) !== node) {
          if (node.heartbeatTimer) { clearInterval(node.heartbeatTimer); node.heartbeatTimer = null; }
          return;
        }
        if (!node.heartbeatAlive) {
          if (node.heartbeatTimer) { clearInterval(node.heartbeatTimer); node.heartbeatTimer = null; }
          try { ws.terminate(); } catch { /* ignore */ }
          return;
        }
        node.heartbeatAlive = false;
        try { ws.ping(); } catch { /* ignore */ }
      }, hbMs);
      if (typeof node.heartbeatTimer.unref === 'function') node.heartbeatTimer.unref();
    }
    ws.on('pong', () => { node.heartbeatAlive = true; });
    ws.on('ping', () => { node.heartbeatAlive = true; });

    ws.on('message', (raw) => {
      let msg: Record<string, unknown>;
      try {
        const parsed = JSON.parse(String(raw)) as unknown;
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
        msg = parsed as Record<string, unknown>;
      } catch {
        return;
      }
      if (node.channel) {
        if (msg.type !== 'enc') {
          this.recordAudit('frame.crypto_error', 'Plaintext frame rejected on encrypted channel', {
            machineId: node.machineId,
            remoteIp: node.remoteIp
          });
          this.deps.onChanged?.();
          try { ws.close(4402, 'Plaintext rejected on encrypted channel'); } catch { /* ignore */ }
          return;
        }
        try {
          msg = node.channel.open(msg);
        } catch (err) {
          this.recordAudit(
            'frame.crypto_error',
            err instanceof Error ? err.message : 'Encrypted frame verification failed',
            { machineId: node.machineId, remoteIp: node.remoteIp }
          );
          this.deps.onChanged?.();
          try { ws.close(4402, 'Encrypted frame verification failed'); } catch { /* ignore */ }
          return;
        }
      }
      node.heartbeatAlive = true;
      void this.handleNodeMessage(node, msg);
    });

    ws.on('close', () => {
      if (node.heartbeatTimer) {
        clearInterval(node.heartbeatTimer);
        node.heartbeatTimer = null;
      }
      if (node.orphanSweepTimer) {
        clearTimeout(node.orphanSweepTimer);
        node.orphanSweepTimer = null;
      }
      if (this.nodes.get(machineId) !== node) return;
      this.nodes.delete(machineId);
      this.cleanupNode(node, 'Remote worker disconnected');
      this.deps.onChanged?.();
    });

    ws.on('error', () => { /* close fires next */ });
    return node;
  }

  /** Re-arm heartbeats after host sleep/wake so a healthy tunnel gets a fresh
   *  probe ping rather than terminating immediately on the first post-wake tick. */
  resetHeartbeatsOnResume(): void {
    for (const node of this.nodes.values()) {
      node.heartbeatAlive = true;
      if (node.ws.readyState === 1) {
        try { node.ws.ping(); } catch { /* ignore */ }
      }
    }
  }

  /** Locate the online machine currently tracking `ptyId` (including in-flight spawns). */
  findMachineForPty(ptyId: string): string | null {
    for (const [machineId, node] of this.nodes.entries()) {
      if (node.ptys.has(ptyId)) return machineId;
    }
    return null;
  }

  private scheduleOrphanSweep(node: ConnectedNode, reportedPtyIds: string[]): void {
    if (node.orphanSweepTimer) {
      clearTimeout(node.orphanSweepTimer);
      node.orphanSweepTimer = null;
    }
    node.orphanSweepTimer = setTimeout(() => {
      node.orphanSweepTimer = null;
      if (this.nodes.get(node.machineId) !== node || node.ws.readyState !== 1) return;
      for (const orphanId of reportedPtyIds) {
        if (!node.ptys.has(orphanId)) {
          this.sendJson(node, { type: 'pty.kill', ptyId: orphanId });
        }
      }
    }, ORPHAN_SWEEP_DELAY_MS);
    if (typeof node.orphanSweepTimer.unref === 'function') node.orphanSweepTimer.unref();
  }

  private cleanupNode(node: ConnectedNode, reason: string): void {
    if (node.heartbeatTimer) {
      clearInterval(node.heartbeatTimer);
      node.heartbeatTimer = null;
    }
    if (node.orphanSweepTimer) {
      clearTimeout(node.orphanSweepTimer);
      node.orphanSweepTimer = null;
    }
    for (const rpc of node.pendingRpc.values()) {
      clearTimeout(rpc.timer);
      rpc.resolve({ ok: false, error: reason });
    }
    node.pendingRpc.clear();
    this.emitAllPtyExit(node, 1);
  }

  private emitAllPtyExit(node: ConnectedNode, exitCode: number): void {
    for (const pty of node.ptys.values()) {
      if (pty.exited) continue;
      pty.exited = true;
      pty.exitInfo = { exitCode };
      for (const cb of pty.exitListeners) {
        try { cb({ exitCode }); } catch { /* ignore */ }
      }
    }
    node.ptys.clear();
  }

  private async handleNodeMessage(node: ConnectedNode, msg: Record<string, unknown>): Promise<void> {
    const type = String(msg.type ?? '');

    if (type === 'hello') {
      const caps = Array.isArray(msg.capabilities)
        ? msg.capabilities.filter((x): x is string => typeof x === 'string')
        : [];
      if (caps.includes('pty.sessionId')) node.supportsSessionId = true;
      if (caps.includes('pty.replace')) node.supportsReplace = true;
      const reportedActivePtys = Array.isArray(msg.activePtyIds)
        ? msg.activePtyIds.filter((x): x is string => typeof x === 'string' && x.length > 0)
        : [];
      if (reportedActivePtys.length > 0) {
        this.scheduleOrphanSweep(node, reportedActivePtys);
      }
      this.deps.store.recordProbe(node.machineId, {
        ok: true,
        platform: typeof msg.platform === 'string' ? msg.platform : null,
        arch: typeof msg.arch === 'string' ? msg.arch : null,
        hostname: typeof msg.hostname === 'string' ? msg.hostname : null,
        defaultCwd: typeof msg.defaultCwd === 'string' ? msg.defaultCwd : undefined,
        detectedClis: Array.isArray(msg.detectedClis) ? msg.detectedClis.filter((x): x is string => typeof x === 'string') : []
      });
      this.deps.onChanged?.();
      try { this.deps.onMachineReconnected?.(node.machineId); } catch { /* ignore */ }
      return;
    }

    if (type === 'rpc.res' && typeof msg.reqId === 'string') {
      const pending = node.pendingRpc.get(msg.reqId);
      if (pending) {
        clearTimeout(pending.timer);
        node.pendingRpc.delete(msg.reqId);
        if (msg.ok === true) pending.onSuccess?.();
        pending.resolve({
          ok: msg.ok === true,
          data: (msg.data && typeof msg.data === 'object' ? msg.data : undefined) as Record<string, unknown> | undefined,
          error: typeof msg.error === 'string' ? msg.error : undefined
        });
      }
      return;
    }

    if (type === 'work.rpc' && typeof msg.reqId === 'string') {
      try {
        const method = typeof msg.method === 'string' ? msg.method : 'POST';
        const pathname = typeof msg.path === 'string' ? msg.path : '/work/status';
        // Resolve the authoritative caller from host-tracked live PTYs on this remote node
        // (bound to the per-PTY loopback bearer token inside md-remote-worker.cjs).
        const claimedPtyId = typeof msg.ptyId === 'string' ? msg.ptyId.trim() : '';
        const trackedPty = claimedPtyId ? node.ptys.get(claimedPtyId) : undefined;
        const authenticatedCallerId = trackedPty && !trackedPty.exited ? trackedPty.agentId : null;
        if (
          !authenticatedCallerId
          && (
            pathname === '/work/hire'
            || pathname === '/work/skill/write'
            || pathname === '/work/org'
            || pathname === '/work/org/list'
            || pathname === '/work/org/departments'
            || pathname === '/work/org/assign'
          )
        ) {
          this.sendJson(node, {
            type: 'work.rpc.res',
            reqId: msg.reqId,
            status: 403,
            body: {
              ok: false,
              error: 'Privileged remote RPC requires an active per-PTY session token (upgrade/restart md-remote-worker.cjs)'
            }
          });
          return;
        }
        const out = await this.deps.handleWorkRpc(method, pathname, msg.body, {
          authenticatedCallerId,
          machineId: node.machineId
        });
        this.sendJson(node, { type: 'work.rpc.res', reqId: msg.reqId, status: out.status, body: out.body });
      } catch (e) {
        this.sendJson(node, {
          type: 'work.rpc.res',
          reqId: msg.reqId,
          status: 500,
          body: { ok: false, error: e instanceof Error ? e.message : String(e) }
        });
      }
      return;
    }

    if (type === 'pty.data' && typeof msg.ptyId === 'string' && typeof msg.data === 'string') {
      const pty = node.ptys.get(msg.ptyId);
      if (pty && !pty.exited) {
        const msgSid = typeof msg.sessionId === 'string' && msg.sessionId ? msg.sessionId : null;
        if (msgSid ? msgSid !== pty.sessionId : !pty.spawned) return;
        if (pty.dataListeners.size > 0) {
          for (const cb of pty.dataListeners) {
            try { cb(msg.data); } catch { /* ignore */ }
          }
        } else {
          let chunk = msg.data;
          let chunkBytes = Buffer.byteLength(chunk, 'utf8');
          if (chunkBytes > MAX_PENDING_PTY_DATA_BYTES) {
            chunk = Buffer.from(chunk, 'utf8').subarray(chunkBytes - MAX_PENDING_PTY_DATA_BYTES).toString('utf8');
            chunkBytes = Buffer.byteLength(chunk, 'utf8');
            pty.pendingData.length = 0;
            pty.pendingDataBytes = 0;
          }
          pty.pendingData.push(chunk);
          pty.pendingDataBytes += chunkBytes;
          while (pty.pendingDataBytes > MAX_PENDING_PTY_DATA_BYTES && pty.pendingData.length > 1) {
            const dropped = pty.pendingData.shift()!;
            pty.pendingDataBytes -= Buffer.byteLength(dropped, 'utf8');
          }
        }
      }
      return;
    }

    if (type === 'pty.exit' && typeof msg.ptyId === 'string') {
      const pty = node.ptys.get(msg.ptyId);
      if (pty && !pty.exited) {
        const msgSid = typeof msg.sessionId === 'string' && msg.sessionId ? msg.sessionId : null;
        if (msgSid ? msgSid !== pty.sessionId : !pty.spawned) return;
        pty.exited = true;
        node.ptys.delete(msg.ptyId);
        const exitCode = typeof msg.exitCode === 'number' ? msg.exitCode : 0;
        const signal = typeof msg.signal === 'number' ? msg.signal : undefined;
        pty.exitInfo = { exitCode, signal };
        for (const cb of pty.exitListeners) {
          try { cb({ exitCode, signal }); } catch { /* ignore */ }
        }
        this.deps.onChanged?.();
      }
    }
  }

  private sendJson(node: ConnectedNode, obj: Record<string, unknown>): boolean {
    if (node.ws.readyState !== 1) return false;
    try {
      const wire = node.channel ? node.channel.seal(obj) : obj;
      node.ws.send(JSON.stringify(wire));
      return true;
    } catch {
      return false;
    }
  }

  private sendRpc(
    node: ConnectedNode,
    type: string,
    payload?: Record<string, unknown>,
    timeoutMs = 15_000,
    onSuccess?: () => void
  ): Promise<{ ok: boolean; data?: Record<string, unknown>; error?: string }> {
    return new Promise((resolve) => {
      const reqId = `gw-${Date.now()}-${randomBytes(4).toString('hex')}`;
      const timer = setTimeout(() => {
        node.pendingRpc.delete(reqId);
        resolve({ ok: false, error: `Remote RPC ${type} timed out` });
      }, timeoutMs);
      node.pendingRpc.set(reqId, { resolve, timer, onSuccess });
      const sent = this.sendJson(node, { type, reqId, ...(payload ? { payload } : {}) });
      if (!sent) {
        clearTimeout(timer);
        node.pendingRpc.delete(reqId);
        resolve({ ok: false, error: 'Remote WebSocket is not open' });
      }
    });
  }

  async probeMachine(machineId: string): Promise<RemoteProbeResult> {
    const node = this.nodes.get(machineId);
    if (!node || node.ws.readyState !== 1) {
      return { ok: false, error: 'Remote worker agent is offline. Run its bootstrap command on the remote machine.' };
    }
    const started = Date.now();
    const res = await this.sendRpc(node, 'node.probe', undefined, 10_000);
    const latencyMs = Date.now() - started;
    if (!res.ok) return { ok: false, latencyMs, error: res.error ?? 'Probe failed' };
    node.latencyMs = latencyMs;
    const d = res.data ?? {};
    const probe: RemoteProbeResult = {
      ok: true,
      latencyMs,
      platform: typeof d.platform === 'string' ? d.platform : null,
      arch: typeof d.arch === 'string' ? d.arch : null,
      hostname: typeof d.hostname === 'string' ? d.hostname : null,
      defaultCwd: typeof d.defaultCwd === 'string' ? d.defaultCwd : undefined,
      detectedClis: Array.isArray(d.detectedClis) ? d.detectedClis.filter((x): x is string => typeof x === 'string') : []
    };
    this.deps.store.recordProbe(machineId, probe);
    this.deps.onChanged?.();
    return probe;
  }

  async spawnRemotePty(
    machineId: string,
    req: RemotePtySpawnRequest
  ): Promise<{ ok: boolean; proc?: VirtualPtyProcess; resolvedCwd?: string; error?: string }> {
    const node = this.nodes.get(machineId);
    if (!node || node.ws.readyState !== 1) {
      return { ok: false, error: 'Remote worker agent is offline. Start md-remote-worker.cjs on that machine first.' };
    }

    const sessionId = `s-${Date.now()}-${randomBytes(4).toString('hex')}`;
    const prev = node.ptys.get(req.ptyId);
    if (prev) {
      prev.superseded = true;
      if (!prev.exited) {
        prev.exited = true;
        prev.exitInfo = { exitCode: 1 };
        for (const cb of prev.exitListeners) {
          try { cb({ exitCode: 1 }); } catch { /* ignore */ }
        }
      }
    }
    const active: ActiveVirtualPty = {
      ptyId: req.ptyId,
      agentId: req.agentId,
      sessionId,
      cols: req.cols,
      rows: req.rows,
      pid: 0,
      command: req.command,
      dataListeners: new Set(),
      exitListeners: new Set(),
      pendingData: [],
      pendingDataBytes: 0,
      spawned: false,
      exited: false,
      exitInfo: null,
      killedByHost: false,
      superseded: false
    };
    // Register BEFORE rpc resolves so early startup stdout bytes are buffered cleanly
    node.ptys.set(req.ptyId, active);

    const markSpawnedIfLive = () => {
      if (!active.superseded && !active.killedByHost) active.spawned = true;
    };
    let res = await this.sendRpc(
      node,
      'pty.spawn',
      { ...(req as unknown as Record<string, unknown>), sessionId, replace: true },
      20_000,
      markSpawnedIfLive
    );

    // Backward compatibility: older md-remote-worker.cjs ignores `replace: true` and rejects
    // with `pty already exists`. Explicitly kill the orphaned id once and retry.
    if (
      !res.ok
      && !node.supportsReplace
      && !active.superseded
      && !active.killedByHost
      && this.nodes.get(machineId) === node
      && node.ws.readyState === 1
      && /pty already exists/i.test(res.error ?? '')
    ) {
      this.sendJson(node, { type: 'pty.kill', ptyId: req.ptyId });
      await new Promise((r) => setTimeout(r, 150));
      if (!active.superseded && !active.killedByHost && this.nodes.get(machineId) === node && node.ws.readyState === 1) {
        node.ptys.set(req.ptyId, active);
        res = await this.sendRpc(
          node,
          'pty.spawn',
          { ...(req as unknown as Record<string, unknown>), sessionId, replace: true },
          20_000,
          markSpawnedIfLive
        );
      }
    }

    if (res.ok && res.data?.sessionId === sessionId) {
      node.supportsSessionId = true;
      node.supportsReplace = true;
    }

    if (!res.ok) {
      if (node.ptys.get(req.ptyId) === active) node.ptys.delete(req.ptyId);
      if (
        !active.superseded
        && !active.killedByHost
        && /timed out/i.test(res.error ?? '')
        && this.nodes.get(machineId) === node
        && node.ws.readyState === 1
      ) {
        // Cancel a slow remote spawn so it cannot finish after timeout as an orphan.
        this.sendJson(node, {
          type: 'pty.kill',
          ptyId: active.ptyId,
          ...(node.supportsSessionId ? { sessionId } : {})
        });
      }
      return { ok: false, error: res.error ?? 'Remote pty.spawn failed' };
    }
    if (active.superseded || active.killedByHost) {
      if (node.ptys.get(req.ptyId) === active) node.ptys.delete(req.ptyId);
      // Only send pty.kill if the worker scopes kills by sessionId OR no replacement owns ptyId.
      if (
        this.nodes.get(machineId) === node
        && node.ws.readyState === 1
        && (node.supportsSessionId || !node.ptys.has(active.ptyId))
      ) {
        this.sendJson(node, {
          type: 'pty.kill',
          ptyId: active.ptyId,
          ...(node.supportsSessionId ? { sessionId } : {})
        });
      }
      return { ok: false, error: active.killedByHost ? 'Remote PTY killed during spawn' : 'Remote PTY spawn superseded' };
    }
    if (this.nodes.get(machineId) !== node || node.ws.readyState !== 1) {
      return { ok: false, error: 'Remote worker disconnected during spawn' };
    }
    active.spawned = true;
    active.pid = typeof res.data?.pid === 'number' ? res.data.pid : 0;
    const resolvedCwd = typeof res.data?.resolvedCwd === 'string' ? res.data.resolvedCwd : req.remoteCwd;
    this.deps.onChanged?.();

    const proc: VirtualPtyProcess = {
      get pid() { return active.pid; },
      get cols() { return active.cols; },
      get rows() { return active.rows; },
      get process() { return active.command; },
      write: (data: string) => {
        if (active.exited) return;
        this.sendJson(node, { type: 'pty.input', ptyId: active.ptyId, sessionId: active.sessionId, data });
      },
      resize: (cols: number, rows: number) => {
        active.cols = cols;
        active.rows = rows;
        if (active.exited) return;
        this.sendJson(node, { type: 'pty.resize', ptyId: active.ptyId, sessionId: active.sessionId, cols, rows });
      },
      kill: () => {
        if (active.killedByHost) return;
        const wasExited = active.exited;
        active.killedByHost = true;
        active.exited = true;
        const owned = node.ptys.get(active.ptyId) === active;
        if (owned) {
          node.ptys.delete(active.ptyId);
        }
        // On legacy workers without sessionId scoping, never send an unscoped pty.kill
        // after this instance has already exited (a newer session may now own ptyId).
        if (!wasExited || node.supportsSessionId) {
          this.sendJson(node, {
            type: 'pty.kill',
            ptyId: active.ptyId,
            ...(node.supportsSessionId ? { sessionId: active.sessionId } : {})
          });
        }
        this.deps.onChanged?.();
      },
      onData: (cb) => {
        active.dataListeners.add(cb);
        if (active.pendingData.length > 0) {
          const buffered = active.pendingData.splice(0);
          active.pendingDataBytes = 0;
          for (const chunk of buffered) {
            try { cb(chunk); } catch { /* ignore */ }
          }
        }
        return { dispose: () => { active.dataListeners.delete(cb); } };
      },
      onExit: (cb) => {
        let disposed = false;
        active.exitListeners.add(cb);
        if (active.exited && !active.killedByHost && !active.superseded) {
          const info = active.exitInfo ?? { exitCode: 1 };
          // Defer to next macrotask (`setImmediate`) rather than microtask so
          // `spawnAgentCore` finishes recording `ptyToAgent` / `agentRuns` first.
          setImmediate(() => {
            if (!disposed && !active.killedByHost && !active.superseded && active.exitListeners.has(cb)) {
              try { cb(info); } catch { /* ignore */ }
            }
          });
        }
        return { dispose: () => { disposed = true; active.exitListeners.delete(cb); } };
      }
    };
    return { ok: true, proc, resolvedCwd };
  }

  /** Force-kill a remote PTY by id on an online worker even if the host-side
   *  virtual PTY wrapper was already dropped (e.g. post-disconnect orphan cleanup). */
  killRemotePty(machineId: string, ptyId: string): boolean {
    const node = this.nodes.get(machineId);
    if (!node || node.ws.readyState !== 1) return false;
    const active = node.ptys.get(ptyId);
    if (active) {
      active.killedByHost = true;
      active.exited = true;
      node.ptys.delete(ptyId);
    }
    const sent = this.sendJson(node, { type: 'pty.kill', ptyId });
    if (active) this.deps.onChanged?.();
    return sent;
  }

  async verifyRemoteRepo(
    machineId: string,
    cwd: string,
    commands: string[],
    timeoutMs = 90_000
  ): Promise<{ ok: boolean; results?: VerificationCommandResult[]; error?: string }> {
    const node = this.nodes.get(machineId);
    if (!node || node.ws.readyState !== 1) {
      return { ok: false, error: 'Remote worker agent is offline' };
    }
    const rpcTimeout = Math.max(20_000, timeoutMs * Math.max(1, commands.length) + 15_000);
    const res = await this.sendRpc(node, 'repo.verify', { cwd, commands, timeoutMs }, rpcTimeout);
    if (!res.ok) return { ok: false, error: res.error ?? 'Remote verification failed' };
    const results = Array.isArray(res.data?.results)
      ? (res.data.results as VerificationCommandResult[])
      : [];
    return { ok: true, results };
  }

  async collectRemoteDiff(
    machineId: string,
    cwd: string
  ): Promise<{
    ok: boolean;
    snapshot?: Omit<TicketDeliverySnapshot, 'ticketId' | 'assignmentId' | 'prUrl' | 'mergedAt' | 'mergeCommit' | 'updatedAt'>;
    error?: string;
  }> {
    const node = this.nodes.get(machineId);
    if (!node || node.ws.readyState !== 1) {
      return { ok: false, error: 'Remote worker agent is offline' };
    }
    const res = await this.sendRpc(node, 'repo.diff', { cwd }, 30_000);
    if (!res.ok) return { ok: false, error: res.error ?? 'Remote diff collection failed' };
    const snapshot = res.data?.snapshot as Omit<TicketDeliverySnapshot, 'ticketId' | 'assignmentId' | 'prUrl' | 'mergedAt' | 'mergeCommit' | 'updatedAt'> | undefined;
    return snapshot ? { ok: true, snapshot } : { ok: false, error: 'Remote diff snapshot missing' };
  }

  async listRemoteDir(
    machineId: string,
    dirPath?: string,
    showHidden = false
  ): Promise<RemoteListDirResult> {
    const node = this.nodes.get(machineId);
    if (!node || node.ws.readyState !== 1) {
      return { ok: false, error: 'Remote worker agent is offline. Start md-remote-worker.cjs on that machine first.' };
    }
    const payload: Record<string, unknown> = { showHidden: Boolean(showHidden) };
    if (typeof dirPath === 'string' && dirPath.trim()) payload.path = dirPath.trim();
    const res = await this.sendRpc(node, 'fs.listDir', payload, 15_000);
    if (!res.ok) return { ok: false, error: res.error ?? 'Remote listDir failed' };
    const d = res.data ?? {};
    const rawEntries = Array.isArray(d.entries) ? d.entries : [];
    const entries: RemoteDirEntry[] = rawEntries
      .filter((e): e is Record<string, unknown> => Boolean(e && typeof e === 'object'))
      .map((e) => ({
        name: String(e.name ?? ''),
        path: String(e.path ?? ''),
        isDir: e.isDir !== false,
        isGitRepo: e.isGitRepo === true
      }))
      .filter((e) => e.name.length > 0 && e.path.length > 0);
    return {
      ok: true,
      cwd: typeof d.cwd === 'string' ? d.cwd : undefined,
      parent: typeof d.parent === 'string' ? d.parent : null,
      home: typeof d.home === 'string' ? d.home : undefined,
      platform: typeof d.platform === 'string' ? d.platform : undefined,
      entries
    };
  }

  async mkdirRemoteDir(machineId: string, dirPath: string): Promise<RemoteMkdirResult> {
    const trimmed = String(dirPath ?? '').trim();
    if (!trimmed) return { ok: false, error: 'Directory path is required' };
    const node = this.nodes.get(machineId);
    if (!node || node.ws.readyState !== 1) {
      return { ok: false, error: 'Remote worker agent is offline. Start md-remote-worker.cjs on that machine first.' };
    }
    const res = await this.sendRpc(node, 'fs.mkdir', { path: trimmed }, 15_000);
    if (!res.ok) return { ok: false, error: res.error ?? 'Remote mkdir failed' };
    return {
      ok: true,
      path: typeof res.data?.path === 'string' ? res.data.path : trimmed
    };
  }

  async workspaceFsOp(
    machineId: string,
    op: string,
    payload: Record<string, unknown>,
    timeoutMs = 20_000
  ): Promise<{ ok: true; data: Record<string, unknown> } | { ok: false; error: string }> {
    const node = this.nodes.get(machineId);
    if (!node || node.ws.readyState !== 1) {
      return { ok: false, error: 'Remote worker agent is offline. Start md-remote-worker.cjs on that machine first.' };
    }
    const res = await this.sendRpc(node, op, payload, timeoutMs);
    if (!res.ok) return { ok: false, error: res.error ?? `Remote ${op} failed` };
    return { ok: true, data: res.data ?? {} };
  }

  async workspaceGitOp(
    machineId: string,
    op: string,
    payload: Record<string, unknown>,
    timeoutMs = 15_000
  ): Promise<{ ok: true; data: Record<string, unknown> } | { ok: false; error: string }> {
    const node = this.nodes.get(machineId);
    if (!node || node.ws.readyState !== 1) {
      return { ok: false, error: 'Remote worker agent is offline. Start md-remote-worker.cjs on that machine first.' };
    }
    const res = await this.sendRpc(node, op, payload, timeoutMs);
    if (!res.ok) return { ok: false, error: res.error ?? `Remote ${op} failed` };
    return { ok: true, data: res.data ?? {} };
  }

  async rsiOp(
    machineId: string,
    op: 'rsi.pushBundle' | 'rsi.pushGitBundle' | 'rsi.pullGitBundle' | 'rsi.renderWorkerWorkspace' | 'rsi.pullWorkerTelemetry',
    payload: Record<string, unknown>,
    timeoutMs = 60_000
  ): Promise<{ ok: true; data: Record<string, unknown> } | { ok: false; error: string }> {
    const node = this.nodes.get(machineId);
    if (!node || node.ws.readyState !== 1) {
      return { ok: false, error: 'Remote worker agent is offline. Start md-remote-worker.cjs on that machine first.' };
    }
    const res = await this.sendRpc(node, op, payload, timeoutMs);
    if (!res.ok) return { ok: false, error: res.error ?? `Remote ${op} failed` };
    return { ok: true, data: res.data ?? {} };
  }
}
