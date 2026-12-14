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
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { networkInterfaces } from 'node:os';
import { WebSocketServer, type WebSocket } from 'ws';
import {
  DEFAULT_REMOTE_GATEWAY_CONFIG,
  type RemoteDirEntry,
  type RemoteGatewayConfig,
  type RemoteGatewayStatus,
  type RemoteListDirResult,
  type RemoteMkdirResult,
  type RemoteProbeResult
} from '../../shared/remoteMachines';
import type { TicketDeliverySnapshot, VerificationCommandResult } from '../../shared/superagent';
import type { VirtualPtyProcess } from '../pty';
import type { RemoteMachineStore } from './store';
import type { RemoteHookFile } from './sshDriver';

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
}

interface ActiveVirtualPty {
  ptyId: string;
  cols: number;
  rows: number;
  pid: number;
  command: string;
  dataListeners: Set<(data: string) => void>;
  exitListeners: Set<(e: { exitCode: number; signal?: number }) => void>;
  exited: boolean;
}

interface PendingRpc {
  resolve: (res: { ok: boolean; data?: Record<string, unknown>; error?: string }) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface ConnectedNode {
  machineId: string;
  ws: WebSocket;
  connectedAt: number;
  latencyMs: number | null;
  ptys: Map<string, ActiveVirtualPty>;
  pendingRpc: Map<string, PendingRpc>;
}

export interface RemoteWorkerGatewayDeps {
  store: RemoteMachineStore;
  getWorkerScriptPath: () => string;
  handleWorkRpc: (method: string, pathname: string, body: unknown) => Promise<{ status: number; body: unknown }>;
  onChanged?: () => void;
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

export class RemoteWorkerGateway {
  private config: RemoteGatewayConfig = { ...DEFAULT_REMOTE_GATEWAY_CONFIG };
  private httpServer: Server | null = null;
  private wss: WebSocketServer | null = null;
  private boundPort = DEFAULT_REMOTE_GATEWAY_CONFIG.port;
  private lastError: string | null = null;
  private readonly nodes = new Map<string, ConnectedNode>();

  constructor(private readonly deps: RemoteWorkerGatewayDeps) {}

  getConfig(): RemoteGatewayConfig {
    return { ...this.config };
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

  status(): RemoteGatewayStatus {
    const candidates = detectCandidateHosts();
    const publicHost = (this.config.publicHost ?? '').trim() || candidates[0] || '127.0.0.1';
    const port = this.httpServer ? this.boundPort : this.config.port;
    const scheme = publicHost.startsWith('https://') ? 'https' : 'http';
    const cleanHost = publicHost.replace(/^https?:\/\//, '').replace(/\/+$/, '');
    const hostPort = cleanHost.includes(':') ? cleanHost : `${cleanHost}:${port}`;
    const wsScheme = scheme === 'https' ? 'wss' : 'ws';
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
      lastError: this.lastError
    };
  }

  async configure(next: Partial<RemoteGatewayConfig>): Promise<RemoteGatewayStatus> {
    const merged: RemoteGatewayConfig = {
      enabled: next.enabled ?? this.config.enabled,
      port: typeof next.port === 'number' && Number.isFinite(next.port) && next.port >= 0 && next.port <= 65535
        ? Math.round(next.port)
        : this.config.port,
      bindHost: typeof next.bindHost === 'string' && next.bindHost.trim()
        ? next.bindHost.trim()
        : this.config.bindHost,
      publicHost: typeof next.publicHost === 'string' ? next.publicHost.trim() : this.config.publicHost
    };
    const needRestart = this.httpServer !== null && (
      !merged.enabled || merged.port !== this.config.port || merged.bindHost !== this.config.bindHost
    );
    this.config = merged;
    if (needRestart) await this.stop();
    if (merged.enabled && !this.httpServer) {
      await this.start();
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
      const srv = createServer((req, res) => this.handleHttp(req, res));

      srv.on('upgrade', (req, socket, head) => {
        const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
        if (pathname !== '/remote/ws') {
          socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
          socket.destroy();
          return;
        }
        const token = extractBearer(req);
        const machine = this.deps.store.verifyToken(token);
        if (!machine) {
          socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
          socket.destroy();
          return;
        }
        wss.handleUpgrade(req, socket, head, (ws) => {
          this.onNodeConnected(machine.id, ws);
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
      for (const rpc of node.pendingRpc.values()) {
        clearTimeout(rpc.timer);
        rpc.resolve({ ok: false, error: 'Gateway stopped' });
      }
      node.pendingRpc.clear();
      this.emitAllPtyExit(node, 1);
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

  disconnectMachine(machineId: string): void {
    const node = this.nodes.get(machineId);
    if (!node) return;
    this.nodes.delete(machineId);
    this.emitAllPtyExit(node, 1);
    try { node.ws.close(1000, 'Disconnected by host'); } catch { /* ignore */ }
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

  private onNodeConnected(machineId: string, ws: WebSocket): void {
    const prior = this.nodes.get(machineId);
    if (prior) {
      this.nodes.delete(machineId);
      this.emitAllPtyExit(prior, 1);
      try { prior.ws.close(1000, 'Replaced by newer connection'); } catch { /* ignore */ }
    }
    const node: ConnectedNode = {
      machineId,
      ws,
      connectedAt: Date.now(),
      latencyMs: null,
      ptys: new Map(),
      pendingRpc: new Map()
    };
    this.nodes.set(machineId, node);
    this.deps.onChanged?.();

    ws.on('message', (raw) => {
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(String(raw)) as Record<string, unknown>;
      } catch {
        return;
      }
      void this.handleNodeMessage(node, msg);
    });

    ws.on('close', () => {
      if (this.nodes.get(machineId) !== node) return;
      this.nodes.delete(machineId);
      for (const rpc of node.pendingRpc.values()) {
        clearTimeout(rpc.timer);
        rpc.resolve({ ok: false, error: 'Remote worker disconnected' });
      }
      node.pendingRpc.clear();
      this.emitAllPtyExit(node, 1);
      this.deps.onChanged?.();
    });

    ws.on('error', () => { /* close fires next */ });
  }

  private emitAllPtyExit(node: ConnectedNode, exitCode: number): void {
    for (const pty of node.ptys.values()) {
      if (pty.exited) continue;
      pty.exited = true;
      for (const cb of pty.exitListeners) {
        try { cb({ exitCode }); } catch { /* ignore */ }
      }
    }
    node.ptys.clear();
  }

  private async handleNodeMessage(node: ConnectedNode, msg: Record<string, unknown>): Promise<void> {
    const type = String(msg.type ?? '');

    if (type === 'hello') {
      this.deps.store.recordProbe(node.machineId, {
        ok: true,
        platform: typeof msg.platform === 'string' ? msg.platform : null,
        arch: typeof msg.arch === 'string' ? msg.arch : null,
        hostname: typeof msg.hostname === 'string' ? msg.hostname : null,
        defaultCwd: typeof msg.defaultCwd === 'string' ? msg.defaultCwd : undefined,
        detectedClis: Array.isArray(msg.detectedClis) ? msg.detectedClis.filter((x): x is string => typeof x === 'string') : []
      });
      this.deps.onChanged?.();
      return;
    }

    if (type === 'rpc.res' && typeof msg.reqId === 'string') {
      const pending = node.pendingRpc.get(msg.reqId);
      if (pending) {
        clearTimeout(pending.timer);
        node.pendingRpc.delete(msg.reqId);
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
        const out = await this.deps.handleWorkRpc(method, pathname, msg.body);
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
        for (const cb of pty.dataListeners) {
          try { cb(msg.data); } catch { /* ignore */ }
        }
      }
      return;
    }

    if (type === 'pty.exit' && typeof msg.ptyId === 'string') {
      const pty = node.ptys.get(msg.ptyId);
      if (pty && !pty.exited) {
        pty.exited = true;
        node.ptys.delete(msg.ptyId);
        const exitCode = typeof msg.exitCode === 'number' ? msg.exitCode : 0;
        const signal = typeof msg.signal === 'number' ? msg.signal : undefined;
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
      node.ws.send(JSON.stringify(obj));
      return true;
    } catch {
      return false;
    }
  }

  private sendRpc(
    node: ConnectedNode,
    type: string,
    payload?: Record<string, unknown>,
    timeoutMs = 15_000
  ): Promise<{ ok: boolean; data?: Record<string, unknown>; error?: string }> {
    return new Promise((resolve) => {
      const reqId = `gw-${Date.now()}-${randomBytes(4).toString('hex')}`;
      const timer = setTimeout(() => {
        node.pendingRpc.delete(reqId);
        resolve({ ok: false, error: `Remote RPC ${type} timed out` });
      }, timeoutMs);
      node.pendingRpc.set(reqId, { resolve, timer });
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

    const active: ActiveVirtualPty = {
      ptyId: req.ptyId,
      cols: req.cols,
      rows: req.rows,
      pid: 0,
      command: req.command,
      dataListeners: new Set(),
      exitListeners: new Set(),
      exited: false
    };
    // Register BEFORE rpc resolves so early startup stdout bytes are never dropped
    node.ptys.set(req.ptyId, active);

    const res = await this.sendRpc(node, 'pty.spawn', req as unknown as Record<string, unknown>, 20_000);
    if (!res.ok) {
      node.ptys.delete(req.ptyId);
      return { ok: false, error: res.error ?? 'Remote pty.spawn failed' };
    }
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
        this.sendJson(node, { type: 'pty.input', ptyId: active.ptyId, data });
      },
      resize: (cols: number, rows: number) => {
        active.cols = cols;
        active.rows = rows;
        if (active.exited) return;
        this.sendJson(node, { type: 'pty.resize', ptyId: active.ptyId, cols, rows });
      },
      kill: () => {
        if (active.exited) return;
        active.exited = true;
        node.ptys.delete(active.ptyId);
        this.sendJson(node, { type: 'pty.kill', ptyId: active.ptyId });
        this.deps.onChanged?.();
      },
      onData: (cb) => {
        active.dataListeners.add(cb);
        return { dispose: () => { active.dataListeners.delete(cb); } };
      },
      onExit: (cb) => {
        active.exitListeners.add(cb);
        return { dispose: () => { active.exitListeners.delete(cb); } };
      }
    };
    return { ok: true, proc, resolvedCwd };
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
}
