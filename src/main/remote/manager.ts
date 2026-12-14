/**
 * RemoteExecutionManager — Unified control-plane facade for Remote Machines
 * (Scheme A: SSH Direct + Scheme B: Outbound Agent Daemon).
 *
 * Bridges RemoteMachineStore, SshRemoteDriver, RemoteWorkerGateway, PtyManager,
 * HiveManager, and SuperAgentRuntime. Zero Electron imports.
 */
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import type { AgentProvider } from '../../shared/agentProvider';
import { isClaudeProvider, providerPreset } from '../../shared/agentProvider';
import {
  DEFAULT_REMOTE_GATEWAY_CONFIG,
  type RemoteBootstrapInfo,
  type RemoteDeviceSummary,
  type RemoteGatewayConfig,
  type RemoteGatewayStatus,
  type RemoteListDirResult,
  type RemoteMachineInput,
  type RemoteMachineRow,
  type RemoteMachineStatus,
  type RemoteMachineView,
  type RemoteMkdirResult,
  type RemoteProbeResult
} from '../../shared/remoteMachines';
import type { AgentSpawnOptions, SpawnResult } from '../../core/spawnAgent';
import type { PtyOwner } from '../../core/host';
import type { HiveManager } from '../hive';
import type { PtyManager } from '../pty';
import type { SqliteDatabase } from '../superagent/sqliteAdapter';
import type { TicketDeliverySnapshot, VerificationCommandResult } from '../../shared/superagent';
import { RemoteMachineStore } from './store';
import {
  buildSshAgentSpawn,
  collectSshRepoDiff,
  listSshRemoteDir,
  mkdirSshRemoteDir,
  probeSshMachine,
  runSshRepoVerify,
  type RemoteHookFile
} from './sshDriver';
import { RemoteWorkerGateway, type HandshakeRateLimitOptions } from './gateway';

const GATEWAY_KV_KEY = 'remote.gateway.config';

export interface RemoteExecutionManagerDeps {
  getDb: () => SqliteDatabase | null;
  getKv?: <T = unknown>(key: string) => T | undefined;
  setKv?: (key: string, value: unknown) => void;
  getDataDir?: () => string | null;
  getHive: () => HiveManager;
  getPtyManager: () => PtyManager;
  getLocalAnchorCwd: () => string;
  getWorkEndpoint: () => string | null;
  getWorkToken: () => string;
  handleWorkRpc: (method: string, pathname: string, body: unknown) => Promise<{ status: number; body: unknown }>;
  resolveResourcePath?: (filename: string) => string;
  onUpdated?: () => void;
  now?: () => number;
  handshakeTimeoutMs?: number;
  rateLimit?: HandshakeRateLimitOptions;
}

/** Remote ESM extension for Oh My Pi (`omp -e <path>`), posting lifecycle hooks to MD_WORK_ENDPOINT/work/hook. */
const REMOTE_OMP_HTTP_EXTENSION = `import http from 'node:http';
const ENDPOINT = process.env.MD_WORK_ENDPOINT || '';
const TOKEN = process.env.MD_WORK_TOKEN || '';
const AGENT = process.env.AGENT_ID || process.env.MD_WORKER_ID || null;
function post(payload) {
  try {
    if (!ENDPOINT || !TOKEN) return;
    payload.agent_id = payload.agent_id || AGENT;
    const url = new URL('/work/hook', ENDPOINT);
    const body = Buffer.from(JSON.stringify(payload), 'utf8');
    const req = http.request({
      hostname: url.hostname,
      port: url.port,
      path: url.pathname,
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'content-length': String(body.length),
        'authorization': 'Bearer ' + TOKEN
      },
      timeout: 5000
    });
    req.on('error', () => {});
    req.end(body);
  } catch (_) {}
}
export default function (pi) {
  if (!pi || typeof pi.on !== 'function') return false;
  let turnSent = false;
  pi.on('tool_call', (ev) => {
    post({ hook_event_name: 'PreToolUse', tool_name: ev && (ev.toolName || ev.name), tool_input: ev && (ev.input ?? ev.args) });
    return undefined;
  });
  pi.on('tool_result', (ev) => {
    post({ hook_event_name: 'PostToolUse', tool_name: ev && (ev.toolName || ev.name), tool_input: ev && (ev.input ?? ev.args) });
  });
  pi.on('agent_end', () => {
    turnSent = false;
    post({ hook_event_name: 'Stop' });
  });
  try {
    pi.on('session_start', (ev, ctx) => {
      const sid = (ev && (ev.sessionId || ev.session_id)) || (ctx && ctx.sessionManager && typeof ctx.sessionManager.getSessionId === 'function' ? ctx.sessionManager.getSessionId() : undefined);
      post({ hook_event_name: 'SessionStart', ...(sid ? { session_id: String(sid) } : {}) });
    });
  } catch (_) {}
  try {
    pi.on('input', (ev) => {
      const text = typeof ev === 'string' ? ev : (ev && (ev.text || ev.prompt));
      if (typeof text === 'string' && text.length > 0) {
        turnSent = true;
        post({ hook_event_name: 'UserPromptSubmit', prompt: text.slice(-4096) });
      }
      return undefined;
    });
  } catch (_) {}
  try {
    pi.on('before_agent_start', (ev) => {
      if (turnSent) return undefined;
      const text = ev && (ev.prompt || ev.text);
      if (typeof text === 'string' && text.length > 0) {
        turnSent = true;
        post({ hook_event_name: 'UserPromptSubmit', prompt: text.slice(-4096) });
      }
      return undefined;
    });
  } catch (_) {}
  return true;
}
`;

function buildRemoteClaudeSettings(): string {
  const hook = (ev: string) => ({
    hooks: [{ type: 'command', command: `"{{NODE_BIN}}" "{{MD_WORK_CLI}}" hook ${ev}`, timeout: 15 }]
  });
  return JSON.stringify({
    hooks: {
      SessionStart: [hook('SessionStart')],
      UserPromptSubmit: [hook('UserPromptSubmit')],
      PreToolUse: [{ matcher: '*', ...hook('PreToolUse') }],
      PostToolUse: [{ matcher: '*', ...hook('PostToolUse') }],
      Stop: [hook('Stop')]
    }
  }, null, 2);
}

export function buildRemoteProtocolPrompt(args: {
  agentId: string;
  agentName: string;
  role?: string;
  machineName: string;
  machineMode: 'ssh' | 'agent';
  remoteCwd: string;
}): string {
  return [
    `You are "${args.agentName}" (${args.agentId}), a remote Hive worker running on machine "${args.machineName}" (${args.machineMode.toUpperCase()}) in directory "${args.remoteCwd}".`,
    args.role ? `Role: ${args.role}` : '',
    '',
    'REMOTE HIVE & SUPER-AGENT PROTOCOL:',
    'Your control plane is connected via the authenticated tunnel in $MD_WORK_ENDPOINT (CLI helper at $MD_WORK_CLI).',
    'Do NOT try to access control-plane local filesystem paths directly; use $MD_WORK_CLI instead:',
    '1. Report task progress or completion:',
    '   node "$MD_WORK_CLI" report --state progress|ready|blocked|failed --summary "<concise summary>" [--reply "<reply for requester>"]',
    '2. Send Hive Mail to the orchestrator ("god") or another agent:',
    '   node "$MD_WORK_CLI" mail send --to god --act inform|done|ask --subject "<subject>" --body "<body>"',
    '3. Check and drain your Hive Mail inbox:',
    '   node "$MD_WORK_CLI" mail inbox --drain',
    '4. Search shared team memory:',
    '   node "$MD_WORK_CLI" memory search "<query>"',
    '5. Hand back an out-of-scope thread event:',
    '   node "$MD_WORK_CLI" handback --event <eventId> --reason "<reason>"'
  ].filter(Boolean).join('\n');
}

function defaultResolveResource(filename: string): string {
  const candidates = [
    join(process.cwd(), 'resources', filename),
    join(process.cwd(), 'out', 'resources', filename),
    resolve(__dirname, '..', '..', '..', 'resources', filename),
    resolve(__dirname, '..', 'resources', filename)
  ];
  const procRes = (process as unknown as { resourcesPath?: string }).resourcesPath;
  if (procRes) {
    candidates.unshift(join(procRes, 'resources', filename), join(procRes, filename));
  }
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  return candidates[0];
}

export class RemoteExecutionManager {
  readonly store: RemoteMachineStore;
  readonly gateway: RemoteWorkerGateway;
  private readonly sshSessionCounts = new Map<string, number>();
  private readonly sshLatency = new Map<string, number>();

  constructor(private readonly deps: RemoteExecutionManagerDeps) {
    this.store = new RemoteMachineStore({
      getDb: deps.getDb,
      getKv: deps.getKv,
      setKv: deps.setKv,
      getDataDir: deps.getDataDir,
      now: deps.now
    });
    this.gateway = new RemoteWorkerGateway({
      store: this.store,
      getWorkerScriptPath: () => this.resolveResource('md-remote-worker.cjs'),
      handleWorkRpc: deps.handleWorkRpc,
      onChanged: () => this.deps.onUpdated?.(),
      handshakeTimeoutMs: deps.handshakeTimeoutMs,
      rateLimit: deps.rateLimit,
      now: deps.now
    });
  }

  private resolveResource(filename: string): string {
    return this.deps.resolveResourcePath ? this.deps.resolveResourcePath(filename) : defaultResolveResource(filename);
  }

  private readMdWorkSource(): string {
    try {
      return readFileSync(this.resolveResource('md-work.cjs'), 'utf8');
    } catch {
      return '';
    }
  }

  async start(overrideConfig?: Partial<RemoteGatewayConfig>): Promise<RemoteGatewayStatus> {
    const saved = this.deps.getKv?.<Partial<RemoteGatewayConfig>>(GATEWAY_KV_KEY);
    const merged: RemoteGatewayConfig = {
      ...DEFAULT_REMOTE_GATEWAY_CONFIG,
      ...(saved && typeof saved === 'object' ? saved : {}),
      ...(overrideConfig ?? {})
    };
    return this.gateway.configure(merged);
  }

  async stop(): Promise<void> {
    await this.gateway.stop();
  }

  gatewayStatus(): RemoteGatewayStatus {
    return this.gateway.status();
  }

  async saveGatewayConfig(patch: Partial<RemoteGatewayConfig>): Promise<RemoteGatewayStatus> {
    const next = { ...this.gateway.getConfig(), ...patch };
    this.deps.setKv?.(GATEWAY_KV_KEY, next);
    return this.gateway.configure(next);
  }

  async resetGatewayIdentity(): Promise<RemoteGatewayStatus> {
    return this.gateway.resetIdentity();
  }

  listMachineDevices(machineId: string): RemoteDeviceSummary[] {
    return this.store.listDevices(machineId);
  }

  revokeMachineDevices(machineId: string): number {
    const count = this.store.revokeMachineDevices(machineId);
    this.gateway.disconnectMachine(machineId, 'Device credentials revoked');
    if (count > 0) {
      this.gateway.recordAudit('device.revoked', `Revoked ${count} device credential(s) for ${machineId}`, { machineId });
    }
    this.deps.onUpdated?.();
    return count;
  }

  createBootstrapTicket(machineId: string, ttlMs?: number): { ticketId: string; token: string; expiresAt: number } {
    return this.store.createBootstrapTicket(machineId, ttlMs);
  }

  private toView(row: RemoteMachineRow): RemoteMachineView {
    let status: RemoteMachineStatus = 'unknown';
    let activeSessionCount = 0;
    let latencyMs: number | null = null;
    let encrypted = false;
    let securityMode: RemoteMachineView['securityMode'] = 'none';
    let sasCode: string | null = null;
    let deviceId: string | null = null;
    let deviceFingerprint: string | null = null;
    const enrolledDeviceCount = row.mode === 'agent' ? this.store.listDevices(row.id).length : 0;
    if (row.mode === 'agent') {
      const online = this.gateway.isMachineOnline(row.id);
      status = online ? 'online' : (row.lastError ? 'error' : 'offline');
      activeSessionCount = this.gateway.activeSessionCount(row.id);
      latencyMs = this.gateway.latencyFor(row.id);
      const sec = this.gateway.securityFor(row.id);
      encrypted = sec.encrypted;
      securityMode = sec.securityMode;
      sasCode = sec.sasCode;
      deviceId = sec.deviceId;
      deviceFingerprint = sec.deviceFingerprint;
    } else {
      activeSessionCount = this.sshSessionCounts.get(row.id) ?? 0;
      latencyMs = this.sshLatency.get(row.id) ?? null;
      encrypted = true;
      securityMode = 'ssh';
      if (row.lastError) status = 'error';
      else if (row.lastSeenAt) status = 'online';
      else status = 'unknown';
    }
    return {
      id: row.id,
      name: row.name,
      mode: row.mode,
      enabled: row.enabled,
      sshHost: row.sshHost,
      sshPort: row.sshPort,
      sshIdentityFile: row.sshIdentityFile,
      sshExtraArgs: row.sshExtraArgs,
      keepaliveMode: row.keepaliveMode,
      defaultCwd: row.defaultCwd,
      tags: row.tags,
      status,
      platform: row.platform,
      arch: row.arch,
      hostname: row.hostname,
      detectedClis: row.detectedClis,
      activeSessionCount,
      latencyMs,
      encrypted,
      securityMode,
      sasCode,
      deviceId,
      deviceFingerprint,
      enrolledDeviceCount,
      lastSeenAt: row.lastSeenAt,
      lastError: row.lastError,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt
    };
  }

  listMachines(): RemoteMachineView[] {
    return this.store.list().map((r) => this.toView(r));
  }

  getMachineView(id: string): RemoteMachineView | null {
    const r = this.store.get(id);
    return r ? this.toView(r) : null;
  }

  async saveMachine(input: RemoteMachineInput): Promise<{ machine: RemoteMachineView; bootstrap?: RemoteBootstrapInfo }> {
    const { machine } = this.store.save(input);
    if (machine.mode === 'agent' && !this.gateway.status().running) {
      await this.gateway.configure({ enabled: true });
    }
    this.deps.onUpdated?.();
    return {
      machine: this.toView(machine),
      bootstrap: machine.mode === 'agent' ? this.getBootstrap(machine.id) : undefined
    };
  }

  deleteMachine(id: string): boolean {
    this.gateway.disconnectMachine(id);
    const ok = this.store.delete(id);
    this.deps.onUpdated?.();
    return ok;
  }

  rotateToken(id: string): RemoteBootstrapInfo {
    this.gateway.disconnectMachine(id);
    this.store.rotateToken(id);
    this.deps.onUpdated?.();
    return this.getBootstrap(id);
  }

  getBootstrap(id: string): RemoteBootstrapInfo {
    const machine = this.store.get(id);
    if (!machine) throw new Error(`Remote machine not found: ${id}`);
    const token = this.store.getToken(id);
    const ticket = this.store.createBootstrapTicket(id);
    const gw = this.gateway.status();
    const pin = gw.fingerprint;
    const tlsPin = gw.tlsEnabled ? gw.tlsFingerprint : null;
    const workerSha256 = gw.workerSha256;
    const cwdFlag = machine.defaultCwd && machine.defaultCwd !== '~'
      ? ` --cwd "${machine.defaultCwd}"`
      : '';
    const pinFlag = pin ? ` --pin "${pin}"` : '';
    const tlsPinFlag = tlsPin ? ` --tls-pin "${tlsPin}"` : '';
    const curlTlsFlag = gw.tlsEnabled ? 'k' : '';
    const psTlsFlag = gw.tlsEnabled ? ' -SkipCertificateCheck' : '';
    const bashVerify = workerSha256
      ? ` && node -e 'const c=require("crypto"),f=require("fs"),p=require("path").join(require("os").homedir(),".munder-worker.cjs");if(c.createHash("sha256").update(f.readFileSync(p)).digest("hex")!=="${workerSha256}"){console.error("worker.cjs integrity check failed");process.exit(1)}'`
      : '';
    const psVerify = workerSha256
      ? ` if ((Get-FileHash "$HOME\\.munder-worker.cjs" -Algorithm SHA256).Hash.ToLower() -ne "${workerSha256}") { throw "worker.cjs integrity check failed" };`
      : '';
    return {
      machineId: machine.id,
      machineName: machine.name,
      wsUrl: gw.wsUrl,
      scriptUrl: gw.scriptUrl,
      token,
      bootstrapToken: ticket.token,
      bootstrapExpiresAt: ticket.expiresAt,
      pin,
      tlsPin,
      workerSha256,
      powershellCommand: `irm "${gw.scriptUrl}"${psTlsFlag} -OutFile "$HOME\\.munder-worker.cjs";${psVerify} node "$HOME\\.munder-worker.cjs" --url "${gw.wsUrl}" --token "${ticket.token}"${pinFlag}${tlsPinFlag}${cwdFlag}`,
      bashCommand: `curl -fsSL${curlTlsFlag} "${gw.scriptUrl}" -o ~/.munder-worker.cjs${bashVerify} && node ~/.munder-worker.cjs --url "${gw.wsUrl}" --token "${ticket.token}"${pinFlag}${tlsPinFlag}${cwdFlag}`,
      localNodeCommand: `node md-remote-worker.cjs --url "${gw.wsUrl}" --token "${ticket.token}"${pinFlag}${tlsPinFlag}${cwdFlag}`
    };
  }

  async probeMachine(id: string): Promise<{ probe: RemoteProbeResult; machine: RemoteMachineView | null }> {
    const machine = this.store.get(id);
    if (!machine) return { probe: { ok: false, error: `Remote machine not found: ${id}` }, machine: null };
    if (machine.mode === 'agent') {
      const probe = await this.gateway.probeMachine(id);
      return { probe, machine: this.getMachineView(id) };
    }
    const probe = await probeSshMachine(machine);
    if (probe.ok && typeof probe.latencyMs === 'number') this.sshLatency.set(id, probe.latencyMs);
    this.store.recordProbe(id, probe);
    this.deps.onUpdated?.();
    return { probe, machine: this.getMachineView(id) };
  }

  async spawnRemoteAgent(
    opts: AgentSpawnOptions,
    provider: AgentProvider,
    machineId: string,
    owner: PtyOwner | null
  ): Promise<SpawnResult> {
    const machine = this.store.get(machineId);
    if (!machine) return { ok: false, error: `Remote machine not found: ${machineId}` };
    if (!machine.enabled) return { ok: false, error: `Remote machine "${machine.name}" is disabled` };

    const remoteCwd = (opts.remoteCwd ?? opts.cwd ?? machine.defaultCwd ?? '~').trim() || '~';
    const agentId = opts.hive?.id ?? opts.id;
    const agentName = opts.hive?.name ?? agentId;
    const hive = this.deps.getHive();
    const ptyManager = this.deps.getPtyManager();

    // Provision hive registry & mailbox on the control plane so roster, memory, and Watchdog track this agent
    if (opts.hive && hive.enabled()) {
      try {
        await hive.ensureAgent({
          ...opts.hive,
          cwd: remoteCwd,
          provider,
          remoteMachineId: machine.id,
          remoteCwd
        });
      } catch (e) {
        console.error('[remote] hive.ensureAgent failed:', e);
      }
    }

    const preset = providerPreset(provider);
    const protocolPrompt = opts.hive
      ? buildRemoteProtocolPrompt({
          agentId,
          agentName,
          role: opts.hive.role,
          machineName: machine.name,
          machineMode: machine.mode,
          remoteCwd
        })
      : undefined;

    const hookFiles: RemoteHookFile[] = [];
    const cliArgs = [...(opts.args ?? [])];
    let seedPrompt: string | undefined;

    if (protocolPrompt) {
      if (isClaudeProvider(provider)) {
        hookFiles.push({
          relPath: 'claude-settings.json',
          content: buildRemoteClaudeSettings(),
          argFlag: '--settings'
        });
        cliArgs.push('--append-system-prompt', protocolPrompt);
      } else if (provider === 'omp') {
        hookFiles.push({
          relPath: 'omp-http-bridge.mjs',
          content: REMOTE_OMP_HTTP_EXTENSION,
          argFlag: '-e'
        });
        cliArgs.push('--append-system-prompt', protocolPrompt);
      } else if (preset.seedDelivery === 'type-into-tui') {
        seedPrompt = protocolPrompt;
      } else if (preset.initialPromptFlag) {
        cliArgs.push(preset.initialPromptFlag, protocolPrompt);
      } else if (preset.positionalInitialPrompt) {
        cliArgs.push(protocolPrompt);
      }
    }

    const mdWorkSource = this.readMdWorkSource();

    if (machine.mode === 'ssh') {
      if (!ptyManager.isCommandAvailable('ssh')) {
        return { ok: false, error: 'Local OpenSSH client (`ssh`) is not installed on PATH' };
      }
      const workEndpoint = this.deps.getWorkEndpoint();
      const localWorkPort = workEndpoint ? Number(new URL(workEndpoint).port || 80) : 0;
      if (!localWorkPort) {
        return { ok: false, error: 'Super-Agent local loopback endpoint is not running yet' };
      }
      const plan = buildSshAgentSpawn({
        machine,
        agentId,
        remoteCwd,
        command: opts.command,
        args: cliArgs,
        env: opts.env ?? {},
        localWorkPort,
        workToken: this.deps.getWorkToken(),
        mdWorkSource,
        hookFiles,
        seedPrompt
      });
      const localAnchor = this.deps.getLocalAnchorCwd() || homedir();
      const res = ptyManager.spawn(
        {
          id: opts.id,
          cwd: localAnchor,
          command: plan.command,
          args: plan.args,
          cols: opts.cols,
          rows: opts.rows,
          env: opts.env
        },
        owner
      );
      if (!res.ok) return { ok: false, error: res.error ?? 'Failed to spawn SSH session' };
      this.sshSessionCounts.set(machine.id, (this.sshSessionCounts.get(machine.id) ?? 0) + 1);
      this.deps.onUpdated?.();
      return { ok: true, cwd: remoteCwd, ...(seedPrompt ? { seedPrompt } : {}) };
    }

    // Scheme B: Outbound WebSocket Agent Daemon
    const grid = ptyManager.gridFor(opts);
    const spawned = await this.gateway.spawnRemotePty(machine.id, {
      ptyId: opts.id,
      agentId,
      command: opts.command,
      args: cliArgs,
      remoteCwd,
      cols: grid.cols,
      rows: grid.rows,
      env: opts.env ?? {},
      mdWorkSource,
      hookFiles
    });
    if (!spawned.ok || !spawned.proc) {
      return { ok: false, error: spawned.error ?? `Failed to spawn on remote machine "${machine.name}"` };
    }
    const attached = ptyManager.spawnVirtual(
      {
        id: opts.id,
        cwd: spawned.resolvedCwd ?? remoteCwd,
        command: `${machine.name}:${opts.command}`,
        proc: spawned.proc
      },
      owner
    );
    if (!attached.ok) {
      spawned.proc.kill();
      return { ok: false, error: attached.error ?? 'Failed to attach remote virtual PTY' };
    }
    return {
      ok: true,
      cwd: spawned.resolvedCwd ?? remoteCwd,
      ...(seedPrompt ? { seedPrompt } : {})
    };
  }

  noteSshExit(machineId: string | undefined): void {
    if (!machineId) return;
    const cur = this.sshSessionCounts.get(machineId) ?? 0;
    if (cur <= 1) this.sshSessionCounts.delete(machineId);
    else this.sshSessionCounts.set(machineId, cur - 1);
    this.deps.onUpdated?.();
  }

  async verifyRemoteRepo(
    machineId: string,
    cwd: string,
    commands: string[],
    timeoutMs = 90_000
  ): Promise<{ ok: boolean; results?: VerificationCommandResult[]; error?: string }> {
    const machine = this.store.get(machineId);
    if (!machine) return { ok: false, error: `Remote machine not found: ${machineId}` };
    if (machine.mode === 'agent') {
      return this.gateway.verifyRemoteRepo(machineId, cwd, commands, timeoutMs);
    }
    return runSshRepoVerify(machine, cwd, commands, timeoutMs);
  }

  async collectRemoteDiff(
    machineId: string,
    cwd: string
  ): Promise<{
    ok: boolean;
    snapshot?: Omit<TicketDeliverySnapshot, 'ticketId' | 'assignmentId' | 'prUrl' | 'mergedAt' | 'mergeCommit' | 'updatedAt'>;
    error?: string;
  }> {
    const machine = this.store.get(machineId);
    if (!machine) return { ok: false, error: `Remote machine not found: ${machineId}` };
    if (machine.mode === 'agent') {
      return this.gateway.collectRemoteDiff(machineId, cwd);
    }
    return collectSshRepoDiff(machine, cwd);
  }

  async listRemoteDir(
    machineId: string,
    dirPath?: string,
    showHidden = false
  ): Promise<RemoteListDirResult> {
    const machine = this.store.get(machineId);
    if (!machine) return { ok: false, error: `Remote machine not found: ${machineId}` };
    const targetPath = (dirPath ?? '').trim() || machine.defaultCwd || '~';
    if (machine.mode === 'agent') {
      return this.gateway.listRemoteDir(machineId, targetPath, showHidden);
    }
    return listSshRemoteDir(machine, targetPath, showHidden);
  }

  async mkdirRemoteDir(machineId: string, dirPath: string): Promise<RemoteMkdirResult> {
    const machine = this.store.get(machineId);
    if (!machine) return { ok: false, error: `Remote machine not found: ${machineId}` };
    const trimmed = String(dirPath ?? '').trim();
    if (!trimmed) return { ok: false, error: 'Directory path is required' };
    if (machine.mode === 'agent') {
      return this.gateway.mkdirRemoteDir(machineId, trimmed);
    }
    return mkdirSshRemoteDir(machine, trimmed);
  }
}
