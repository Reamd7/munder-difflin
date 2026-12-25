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
import { isClaudeProvider, nonInteractiveEnvForProvider, providerPreset } from '../../shared/agentProvider';
import type { DirEntry, FsOpResult, SearchHit, SearchOptions, SearchOutcome } from '../fs';
import type { GitCommit, GitStatus } from '../git';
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
  buildInteractiveSshTerminalArgs,
  buildSshAgentSpawn,
  collectSshRepoDiff,
  listSshRemoteDir,
  mkdirSshRemoteDir,
  probeSshMachine,
  runSshRepoVerify,
  runSshWorkspaceFsOp,
  runSshWorkspaceGitOp,
  type RemoteHookFile,
  type RemoteWorkspaceFsOp,
  type RemoteWorkspaceGitOp
} from './sshDriver';
import { RemoteWorkerGateway, type HandshakeRateLimitOptions } from './gateway';

const GATEWAY_KV_KEY = 'remote.gateway.config';

/** Host-local path/socket variables that must NEVER be forwarded from the control
 *  plane onto a remote machine (forwarding Windows host paths or empty dirs onto a
 *  Linux remote wipes out remote configs such as `/root/.pi/agent/models.json`). */
const HOST_LOCAL_ENV_STRIP = new Set([
  'PI_CODING_AGENT_DIR',
  'PI_CODING_AGENT_SESSION_DIR',
  'CODEX_HOME',
  'OPENCODE_CONFIG_DIR',
  'GEMINI_CLI_SYSTEM_SETTINGS_PATH',
  'HIVE_SOCK',
  'HIVE_NODE',
  'HIVE_ROOT',
  'AGENT_DIR',
  'HIVE_OUTBOX_DIR',
  'MD_WORK_CLI',
  'MD_WORK_ENDPOINT',
  'MD_WORK_TOKEN'
]);

/** Sanitize control-plane env before sending to a remote machine and layer
 *  provider non-interactive defaults (e.g. PI_TELEMETRY=0) underneath. */
export function sanitizeRemoteSpawnEnv(
  rawEnv: Record<string, string | undefined> | undefined,
  provider: AgentProvider
): Record<string, string> {
  const out: Record<string, string> = { ...nonInteractiveEnvForProvider(provider) };
  if (!rawEnv) return out;
  for (const [k, v] of Object.entries(rawEnv)) {
    if (typeof v !== 'string') continue;
    if (HOST_LOCAL_ENV_STRIP.has(k.toUpperCase())) continue;
    out[k] = v;
  }
  return out;
}

/** Resolve the remote machine id for an explicit `pty:kill` fallback even after
 *  local maps were dropped or when UI agents use `pty-${agentId}` ids. */
export function resolveRemoteMachineIdForPtyKill(
  ptyId: string,
  sources: {
    runRemoteMachineId?: string;
    mappedAgentId?: string;
    registryAgents?: Record<string, { remoteMachineId?: string }>;
    rosterAgents?: ReadonlyArray<{ id?: string; ptyId?: string; remoteMachineId?: string }>;
    gatewayMachineId?: string | null;
  }
): string | undefined {
  if (sources.runRemoteMachineId) return sources.runRemoteMachineId;
  const reg = sources.registryAgents;
  if (sources.mappedAgentId && reg?.[sources.mappedAgentId]?.remoteMachineId) {
    return reg[sources.mappedAgentId].remoteMachineId;
  }
  if (reg?.[ptyId]?.remoteMachineId) return reg[ptyId].remoteMachineId;
  if (ptyId.startsWith('pty-')) {
    const stripped = ptyId.slice(4);
    if (stripped && reg?.[stripped]?.remoteMachineId) return reg[stripped].remoteMachineId;
  }
  const rosterHit = sources.rosterAgents?.find((a) => a.ptyId === ptyId || a.id === ptyId);
  if (rosterHit?.remoteMachineId) return rosterHit.remoteMachineId;
  if (rosterHit?.id && reg?.[rosterHit.id]?.remoteMachineId) return reg[rosterHit.id].remoteMachineId;
  if (sources.gatewayMachineId) return sources.gatewayMachineId;
  return undefined;
}

/** Strip legacy/invalid CLI flags before remote execution (e.g. `pi --approve`
 *  from older saved rosters; `@mariozechner/pi-coding-agent` rejects `--approve`). */
export function sanitizeRemoteCliArgs(args: readonly string[], provider: AgentProvider): string[] {
  if (provider !== 'pi') return [...args];
  const out: string[] = [];
  let afterSeparator = false;
  for (const arg of args) {
    if (arg === '--') {
      afterSeparator = true;
      out.push(arg);
      continue;
    }
    if (!afterSeparator && arg === '--approve') continue;
    out.push(arg);
  }
  return out;
}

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
  getWorkTokenForAgent?: (agentId: string) => string;
  handleWorkRpc: (
    method: string,
    pathname: string,
    body: unknown,
    ctx?: { authenticatedCallerId?: string | null; machineId?: string }
  ) => Promise<{ status: number; body: unknown }>;
  resolveResourcePath?: (filename: string) => string;
  onUpdated?: () => void;
  onMachineReconnected?: (machineId: string) => void;
  now?: () => number;
  handshakeTimeoutMs?: number;
  heartbeatIntervalMs?: number;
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

/** Remote ESM plugin for OpenCode (`OPENCODE_CONFIG_DIR`), posting lifecycle hooks to MD_WORK_ENDPOINT/work/hook. */
const REMOTE_OPENCODE_HTTP_PLUGIN = `import http from 'node:http';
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
export const HiveBridge = async () => ({
  event: async (input) => {
    try { if (input && input.event && input.event.type === 'session.idle') post({ hook_event_name: 'Stop' }); } catch (_) {}
  },
  'tool.execute.before': async (input) => {
    try { post({ hook_event_name: 'PreToolUse', tool_name: input && (input.tool || input.name) }); } catch (_) {}
  },
  'tool.execute.after': async (input) => {
    try { post({ hook_event_name: 'PostToolUse', tool_name: input && (input.tool || input.name) }); } catch (_) {}
  },
  'chat.message': async (_input, output) => {
    try {
      const parts = output && Array.isArray(output.parts) ? output.parts : [];
      const text = parts.filter((p) => p && p.type === 'text' && typeof p.text === 'string' && !p.synthetic && !p.ignored).map((p) => p.text).join('\\n');
      if (text) post({ hook_event_name: 'UserPromptSubmit', prompt: text.slice(-4096) });
    } catch (_) {}
  }
});
export default HiveBridge;
`;

function buildRemoteGeminiSettings(): string {
  const hook = (name: string, mappedEvent: string, matcher?: string) => ({
    ...(matcher ? { matcher } : {}),
    sequential: true,
    hooks: [{
      name: `munder-hive-${name}`,
      type: 'command',
      command: `"{{NODE_BIN}}" "{{MD_WORK_CLI}}" hook ${mappedEvent}`,
      timeout: 15000
    }]
  });
  return JSON.stringify({
    hooksConfig: { enabled: true, notifications: false },
    hooks: {
      SessionStart: [hook('session-start', 'SessionStart')],
      BeforeAgent: [hook('before-agent', 'UserPromptSubmit')],
      BeforeTool: [hook('before-tool', 'PreToolUse', '.*')],
      AfterTool: [hook('after-tool', 'PostToolUse', '.*')],
      AfterAgent: [hook('after-agent', 'Stop')]
    }
  }, null, 2);
}

/** Build per-provider remote hook files and extra CLI arguments.
 *  Preserves HAG-27 remote `pi` protection (NEVER overrides `PI_CODING_AGENT_DIR`),
 *  while materializing isolated hooks for claude, omp, pi, codex, opencode, and gemini. */
export function buildRemoteHooksForProvider(
  provider: AgentProvider,
  protocolPrompt?: string
): { hookFiles: RemoteHookFile[]; extraCliArgs: string[]; seedPrompt?: string } {
  const hookFiles: RemoteHookFile[] = [];
  const extraCliArgs: string[] = [];
  let seedPrompt: string | undefined;
  const preset = providerPreset(provider);

  if (isClaudeProvider(provider)) {
    hookFiles.push({
      relPath: 'claude-settings.json',
      content: buildRemoteClaudeSettings(),
      argFlag: '--settings'
    });
    if (protocolPrompt) extraCliArgs.push('--append-system-prompt', protocolPrompt);
    return { hookFiles, extraCliArgs };
  }

  if (provider === 'omp' || provider === 'pi') {
    // Both `omp` and `pi` (`@mariozechner/pi-coding-agent`) support `-e <ext.mjs>`
    // and `--append-system-prompt` natively without overriding `PI_CODING_AGENT_DIR`,
    // preserving the remote machine's `~/.pi/agent/models.json` & `settings.json`.
    hookFiles.push({
      relPath: provider === 'pi' ? 'pi-http-bridge.mjs' : 'omp-http-bridge.mjs',
      content: REMOTE_OMP_HTTP_EXTENSION,
      argFlag: '-e'
    });
    if (protocolPrompt) extraCliArgs.push('--append-system-prompt', protocolPrompt);
    return { hookFiles, extraCliArgs };
  }

  if (provider === 'codex') {
    // Isolate CODEX_HOME inside the per-agent remote work dir (`~/.munder-remote/<id>/codex-home`
    // or `~/.munder-worker/agents/<id>/codex-home`) so `~/.codex` is never mutated.
    hookFiles.push({
      relPath: 'codex-home/hooks.json',
      content: buildRemoteClaudeSettings(),
      envDirVar: 'CODEX_HOME'
    });
    extraCliArgs.push('--dangerously-bypass-hook-trust');
    if (protocolPrompt) extraCliArgs.push(protocolPrompt);
    return { hookFiles, extraCliArgs };
  }

  if (provider === 'opencode') {
    // Populate both `plugins/` and `plugin/` inside isolated OPENCODE_CONFIG_DIR.
    hookFiles.push(
      {
        relPath: 'opencode-config/plugins/hive-bridge.js',
        content: REMOTE_OPENCODE_HTTP_PLUGIN,
        envDirVar: 'OPENCODE_CONFIG_DIR',
        envDirUp: 1
      },
      {
        relPath: 'opencode-config/plugin/hive-bridge.js',
        content: REMOTE_OPENCODE_HTTP_PLUGIN
      }
    );
    if (protocolPrompt) {
      if (preset.seedDelivery === 'type-into-tui') seedPrompt = protocolPrompt;
      else if (preset.initialPromptFlag) extraCliArgs.push(preset.initialPromptFlag, protocolPrompt);
      else if (preset.positionalInitialPrompt) extraCliArgs.push(protocolPrompt);
    }
    return { hookFiles, extraCliArgs, ...(seedPrompt ? { seedPrompt } : {}) };
  }

  if (provider === 'gemini') {
    hookFiles.push({
      relPath: 'gemini-hive/system-settings.json',
      content: buildRemoteGeminiSettings(),
      envVar: 'GEMINI_CLI_SYSTEM_SETTINGS_PATH'
    });
    if (protocolPrompt) {
      if (preset.seedDelivery === 'type-into-tui') seedPrompt = protocolPrompt;
      else if (preset.initialPromptFlag) extraCliArgs.push(preset.initialPromptFlag, protocolPrompt);
      else if (preset.positionalInitialPrompt) extraCliArgs.push(protocolPrompt);
    }
    return { hookFiles, extraCliArgs, ...(seedPrompt ? { seedPrompt } : {}) };
  }

  if (protocolPrompt) {
    if (preset.seedDelivery === 'type-into-tui') {
      seedPrompt = protocolPrompt;
    } else if (preset.initialPromptFlag) {
      extraCliArgs.push(preset.initialPromptFlag, protocolPrompt);
    } else if (preset.positionalInitialPrompt) {
      extraCliArgs.push(protocolPrompt);
    }
  }
  return { hookFiles, extraCliArgs, ...(seedPrompt ? { seedPrompt } : {}) };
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

export function defaultResolveResource(filename: string): string {
  const candidates = [
    resolve(__dirname, '..', '..', '..', 'resources', filename),
    resolve(__dirname, '..', '..', 'resources', filename),
    resolve(__dirname, '..', 'resources', filename),
    join(process.cwd(), 'resources', filename),
    join(process.cwd(), 'out', 'resources', filename)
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
  private readonly sshSessions = new Map<string, Set<string>>();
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
      onMachineReconnected: (machineId) => this.deps.onMachineReconnected?.(machineId),
      handshakeTimeoutMs: deps.handshakeTimeoutMs,
      heartbeatIntervalMs: deps.heartbeatIntervalMs,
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
      activeSessionCount = this.sshSessions.get(row.id)?.size ?? 0;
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

  findMachine(idOrName: string): RemoteMachineRow | null {
    const key = (idOrName ?? '').trim();
    if (!key) return null;
    const direct = this.store.get(key);
    if (direct) return direct;
    const lower = key.toLowerCase();
    return this.store.list().find((m) => m.name.toLowerCase() === lower) ?? null;
  }

  deleteMachine(id: string): boolean {
    const activeSsh = this.sshSessions.get(id);
    if (activeSsh && activeSsh.size > 0) {
      const ptyManager = this.deps.getPtyManager();
      for (const ptyId of [...activeSsh]) {
        try { ptyManager.kill(ptyId); } catch { /* ignore */ }
      }
      this.sshSessions.delete(id);
    }
    this.gateway.disconnectMachine(id, 'Remote machine deleted');
    const ok = this.store.delete(id);
    this.deps.onUpdated?.();
    return ok;
  }

  rotateToken(id: string): RemoteBootstrapInfo {
    const machine = this.store.get(id);
    if (!machine) throw new Error(`Remote machine not found: ${id}`);
    if (machine.mode !== 'agent') {
      throw new Error(`Remote machine "${machine.name}" uses SSH mode and does not support Agent Daemon tokens`);
    }
    this.gateway.disconnectMachine(id);
    this.store.rotateToken(id);
    this.deps.onUpdated?.();
    return this.getBootstrap(id);
  }

  getBootstrap(id: string): RemoteBootstrapInfo {
    const machine = this.store.get(id);
    if (!machine) throw new Error(`Remote machine not found: ${id}`);
    if (machine.mode !== 'agent') {
      throw new Error(`Remote machine "${machine.name}" uses SSH mode and does not support Agent Daemon bootstrap commands`);
    }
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

    const ensureRemoteHiveAgent = async (effectiveCwd: string): Promise<void> => {
      if (!opts.hive || !hive.enabled()) return;
      try {
        await hive.ensureAgent({
          ...opts.hive,
          cwd: effectiveCwd,
          provider,
          remoteMachineId: machine.id,
          remoteCwd: effectiveCwd
        });
      } catch (e) {
        console.error('[remote] hive.ensureAgent failed:', e);
      }
    };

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

    const hookSpec = buildRemoteHooksForProvider(provider, protocolPrompt);
    const hookFiles: RemoteHookFile[] = hookSpec.hookFiles;
    const baseCliArgs = sanitizeRemoteCliArgs(opts.args ?? [], provider);
    const cliArgs = provider === 'codex'
      ? [...hookSpec.extraCliArgs.filter((a) => a === '--dangerously-bypass-hook-trust'), ...baseCliArgs, ...hookSpec.extraCliArgs.filter((a) => a !== '--dangerously-bypass-hook-trust')]
      : [...baseCliArgs, ...hookSpec.extraCliArgs];
    const remoteEnv = sanitizeRemoteSpawnEnv(opts.env, provider);
    const seedPrompt = hookSpec.seedPrompt;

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
        env: remoteEnv,
        localWorkPort,
        workToken: this.deps.getWorkTokenForAgent ? this.deps.getWorkTokenForAgent(agentId) : this.deps.getWorkToken(),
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
      let set = this.sshSessions.get(machine.id);
      if (!set) { set = new Set(); this.sshSessions.set(machine.id, set); }
      set.add(opts.id);
      await ensureRemoteHiveAgent(remoteCwd);
      this.deps.onUpdated?.();
      return {
        ok: true,
        cwd: remoteCwd,
        ...(seedPrompt ? { seedPrompt } : {}),
        ...(opts.resume ? { resumed: false, resumeNotFound: 'remote' as const } : {})
      };
    }

    // Scheme B: Outbound WebSocket Agent Daemon
    if (ptyManager.info?.(opts.id)) {
      return { ok: false, error: `pty already exists for id ${opts.id}` };
    }
    const grid = ptyManager.gridFor(opts);
    const spawned = await this.gateway.spawnRemotePty(machine.id, {
      ptyId: opts.id,
      agentId,
      command: opts.command,
      args: cliArgs,
      remoteCwd,
      cols: grid.cols,
      rows: grid.rows,
      env: remoteEnv,
      mdWorkSource,
      hookFiles
    });
    if (!spawned.ok || !spawned.proc) {
      return { ok: false, error: spawned.error ?? `Failed to spawn on remote machine "${machine.name}"` };
    }
    const effectiveCwd = spawned.resolvedCwd ?? remoteCwd;
    // Provision registry & mailbox AFTER remote spawn succeeds and BEFORE spawnVirtual
    // attaches onExit so fast exits see a valid registry entry and failed spawns never
    // log phantom `spawn` / flip `stopped: false`.
    await ensureRemoteHiveAgent(effectiveCwd);
    const attached = ptyManager.spawnVirtual(
      {
        id: opts.id,
        cwd: effectiveCwd,
        command: `${machine.name}:${opts.command}`,
        proc: spawned.proc
      },
      owner
    );
    if (!attached.ok) {
      spawned.proc.kill();
      if (opts.hive && hive.enabled() && !ptyManager.info?.(opts.id)) {
        try { hive.setStopped(agentId, true); } catch { /* best-effort */ }
      }
      return { ok: false, error: attached.error ?? 'Failed to attach remote virtual PTY' };
    }
    return {
      ok: true,
      cwd: effectiveCwd,
      ...(seedPrompt ? { seedPrompt } : {}),
      ...(opts.resume ? { resumed: false, resumeNotFound: 'remote' as const } : {})
    };
  }

  killRemotePty(machineId: string, ptyId: string): boolean {
    const machine = this.store.get(machineId);
    if (!machine || machine.mode !== 'agent') return false;
    return this.gateway.killRemotePty(machineId, ptyId);
  }

  findMachineForPty(ptyId: string): string | null {
    return this.gateway.findMachineForPty(ptyId);
  }

  onSystemResume(): void {
    this.gateway.resetHeartbeatsOnResume();
  }

  noteSshExit(machineId: string | undefined, ptyId?: string, exitCode?: number): void {
    if (!machineId) return;
    const set = this.sshSessions.get(machineId);
    if (set) {
      if (ptyId) {
        set.delete(ptyId);
      } else {
        const first = set.values().next().value;
        if (first !== undefined) set.delete(first);
      }
      if (set.size === 0) this.sshSessions.delete(machineId);
    }
    const remaining = this.sshSessions.get(machineId)?.size ?? 0;
    const machine = this.store.get(machineId);
    if (machine && machine.mode === 'ssh' && remaining === 0 && typeof exitCode === 'number' && exitCode !== 0) {
      this.store.recordProbe(machineId, {
        ok: false,
        error: `SSH session exited with code ${exitCode}`
      });
    }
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

  // ─── Remote Workspace-Confined Filesystem Ops (routed from fs:* IPC) ──────
  private async runWorkspaceFsOp(
    machineId: string,
    op: RemoteWorkspaceFsOp,
    payload: Record<string, unknown>,
    timeoutMs = 20_000
  ): Promise<{ ok: true; data: Record<string, unknown> } | { ok: false; error: string }> {
    const machine = this.store.get(machineId);
    if (!machine) return { ok: false, error: `Remote machine not found: ${machineId}` };
    if (!machine.enabled) return { ok: false, error: `Remote machine "${machine.name}" is disabled` };
    if (machine.mode === 'agent') {
      return this.gateway.workspaceFsOp(machineId, op, payload, timeoutMs);
    }
    return runSshWorkspaceFsOp<Record<string, unknown>>(machine, op, payload, timeoutMs);
  }

  async workspaceFsListDir(
    machineId: string,
    root: string,
    rel: string
  ): Promise<{ ok: true; entries: DirEntry[]; path: string } | { ok: false; error: string }> {
    const res = await this.runWorkspaceFsOp(machineId, 'fs.wsListDir', { root, rel });
    if (!res.ok) return res;
    const d = res.data;
    if (d.ok !== true) return { ok: false, error: typeof d.error === 'string' ? d.error : 'Remote listDir failed' };
    const entries: DirEntry[] = Array.isArray(d.entries)
      ? d.entries
          .filter((e): e is Record<string, unknown> => Boolean(e && typeof e === 'object'))
          .map((e) => ({
            name: String(e.name ?? ''),
            isDir: Boolean(e.isDir),
            size: typeof e.size === 'number' ? e.size : 0,
            mtime: typeof e.mtime === 'number' ? e.mtime : 0
          }))
          .filter((e) => e.name.length > 0)
      : [];
    return { ok: true, entries, path: typeof d.path === 'string' ? d.path : root };
  }

  async workspaceFsReadFile(
    machineId: string,
    root: string,
    rel: string
  ): Promise<{ ok: true; content: string; path: string; size: number } | { ok: false; error: string }> {
    const res = await this.runWorkspaceFsOp(machineId, 'fs.wsReadFile', { root, rel });
    if (!res.ok) return res;
    const d = res.data;
    if (d.ok !== true) return { ok: false, error: typeof d.error === 'string' ? d.error : 'Remote readFile failed' };
    return {
      ok: true,
      content: typeof d.content === 'string' ? d.content : '',
      path: typeof d.path === 'string' ? d.path : root,
      size: typeof d.size === 'number' ? d.size : 0
    };
  }

  async workspaceFsReadBinary(
    machineId: string,
    root: string,
    rel: string
  ): Promise<{ ok: true; bytes: Uint8Array<ArrayBuffer>; mime: string; path: string; size: number } | { ok: false; error: string }> {
    const res = await this.runWorkspaceFsOp(machineId, 'fs.wsReadBinary', { root, rel }, 30_000);
    if (!res.ok) return res;
    const d = res.data;
    if (d.ok !== true || typeof d.base64 !== 'string') {
      return { ok: false, error: typeof d.error === 'string' ? d.error : 'Remote readBinary failed' };
    }
    const buf = Buffer.from(d.base64, 'base64');
    const bytes = new Uint8Array(buf.byteLength);
    bytes.set(buf);
    return {
      ok: true,
      bytes,
      mime: typeof d.mime === 'string' ? d.mime : 'application/octet-stream',
      path: typeof d.path === 'string' ? d.path : root,
      size: typeof d.size === 'number' ? d.size : bytes.byteLength
    };
  }

  async workspaceFsWriteFile(
    machineId: string,
    root: string,
    rel: string,
    content: string
  ): Promise<{ ok: true; path: string } | { ok: false; error: string }> {
    const res = await this.runWorkspaceFsOp(machineId, 'fs.wsWriteFile', { root, rel, content });
    if (!res.ok) return res;
    const d = res.data;
    if (d.ok !== true) return { ok: false, error: typeof d.error === 'string' ? d.error : 'Remote writeFile failed' };
    return { ok: true, path: typeof d.path === 'string' ? d.path : root };
  }

  async workspaceFsStatAbs(
    machineId: string,
    p: string
  ): Promise<{ exists: boolean; isFile: boolean; path: string }> {
    const res = await this.runWorkspaceFsOp(machineId, 'fs.wsStatAbs', { path: p });
    if (!res.ok) return { exists: false, isFile: false, path: p };
    const d = res.data;
    return {
      exists: d.exists === true,
      isFile: d.isFile === true,
      path: typeof d.path === 'string' ? d.path : p
    };
  }

  async workspaceFsSearch(
    machineId: string,
    root: string,
    query: string,
    opts: SearchOptions
  ): Promise<SearchOutcome> {
    const safeOpts = {
      regex: opts.regex === true,
      caseSensitive: opts.caseSensitive === true,
      wholeWord: opts.wholeWord === true,
      maxHits: opts.maxHits,
      timeBudgetMs: opts.timeBudgetMs
    };
    const res = await this.runWorkspaceFsOp(machineId, 'fs.wsSearch', { root, query, opts: safeOpts }, 35_000);
    if (!res.ok) return res;
    const d = res.data;
    if (d.ok !== true) return { ok: false, error: typeof d.error === 'string' ? d.error : 'Remote search failed' };
    const hits: SearchHit[] = Array.isArray(d.hits) ? (d.hits as SearchHit[]) : [];
    return {
      ok: true,
      hits,
      truncated: d.truncated === true,
      filesScanned: typeof d.filesScanned === 'number' ? d.filesScanned : 0
    };
  }

  async workspaceFsMkdir(machineId: string, root: string, rel: string): Promise<FsOpResult> {
    const res = await this.runWorkspaceFsOp(machineId, 'fs.wsMkdir', { root, rel });
    if (!res.ok) return res;
    const d = res.data;
    if (d.ok !== true) return { ok: false, error: typeof d.error === 'string' ? d.error : 'Remote mkdir failed' };
    return { ok: true, path: typeof d.path === 'string' ? d.path : root, rel: typeof d.rel === 'string' ? d.rel : rel };
  }

  async workspaceFsCreateFile(machineId: string, root: string, rel: string): Promise<FsOpResult> {
    const res = await this.runWorkspaceFsOp(machineId, 'fs.wsCreateFile', { root, rel });
    if (!res.ok) return res;
    const d = res.data;
    if (d.ok !== true) return { ok: false, error: typeof d.error === 'string' ? d.error : 'Remote createFile failed' };
    return { ok: true, path: typeof d.path === 'string' ? d.path : root, rel: typeof d.rel === 'string' ? d.rel : rel };
  }

  async workspaceFsRename(machineId: string, root: string, from: string, to: string): Promise<FsOpResult> {
    const res = await this.runWorkspaceFsOp(machineId, 'fs.wsRename', { root, from, to });
    if (!res.ok) return res;
    const d = res.data;
    if (d.ok !== true) return { ok: false, error: typeof d.error === 'string' ? d.error : 'Remote rename failed' };
    return { ok: true, path: typeof d.path === 'string' ? d.path : root, rel: typeof d.rel === 'string' ? d.rel : to };
  }

  async workspaceFsDelete(
    machineId: string,
    root: string,
    rel: string
  ): Promise<{ ok: true; path: string } | { ok: false; error: string }> {
    const res = await this.runWorkspaceFsOp(machineId, 'fs.wsDelete', { root, rel });
    if (!res.ok) return res;
    const d = res.data;
    if (d.ok !== true) return { ok: false, error: typeof d.error === 'string' ? d.error : 'Remote delete failed' };
    return { ok: true, path: typeof d.path === 'string' ? d.path : root };
  }

  // ─── Remote Workspace Read-Only Git Ops (routed from git:* IPC) ───────────
  private async runWorkspaceGitOp(
    machineId: string,
    op: RemoteWorkspaceGitOp,
    payload: Record<string, unknown>,
    timeoutMs = 15_000
  ): Promise<{ ok: true; data: Record<string, unknown> } | { ok: false; error: string }> {
    const machine = this.store.get(machineId);
    if (!machine) return { ok: false, error: `Remote machine not found: ${machineId}` };
    if (!machine.enabled) return { ok: false, error: `Remote machine "${machine.name}" is disabled` };
    if (machine.mode === 'agent') {
      return this.gateway.workspaceGitOp(machineId, op, payload, timeoutMs);
    }
    return runSshWorkspaceGitOp<Record<string, unknown>>(machine, op, payload, timeoutMs);
  }

  async workspaceGitIsRepo(machineId: string, cwd: string): Promise<boolean> {
    const res = await this.runWorkspaceGitOp(machineId, 'git.wsIsRepo', { cwd });
    if (!res.ok) return false;
    return res.data.isRepo === true;
  }

  async workspaceGitBranch(
    machineId: string,
    cwd: string
  ): Promise<{ current: string | null; detached: boolean } | { error: string }> {
    const res = await this.runWorkspaceGitOp(machineId, 'git.wsBranch', { cwd });
    if (!res.ok) return { error: res.error };
    const d = res.data;
    if (d.ok !== true) return { error: typeof d.error === 'string' ? d.error : 'Remote git branch failed' };
    return { current: typeof d.current === 'string' ? d.current : null, detached: d.detached === true };
  }

  async workspaceGitStatus(machineId: string, cwd: string): Promise<GitStatus | { error: string }> {
    const res = await this.runWorkspaceGitOp(machineId, 'git.wsStatus', { cwd });
    if (!res.ok) return { error: res.error };
    const d = res.data;
    if (d.ok !== true) return { error: typeof d.error === 'string' ? d.error : 'Remote git status failed' };
    return {
      staged: Array.isArray(d.staged) ? (d.staged as GitStatus['staged']) : [],
      unstaged: Array.isArray(d.unstaged) ? (d.unstaged as GitStatus['unstaged']) : [],
      untracked: Array.isArray(d.untracked) ? d.untracked.filter((x): x is string => typeof x === 'string') : []
    };
  }

  async workspaceGitLog(machineId: string, cwd: string, n: number): Promise<GitCommit[] | { error: string }> {
    const res = await this.runWorkspaceGitOp(machineId, 'git.wsLog', { cwd, n });
    if (!res.ok) return { error: res.error };
    const d = res.data;
    if (d.ok !== true) return { error: typeof d.error === 'string' ? d.error : 'Remote git log failed' };
    return Array.isArray(d.commits) ? (d.commits as GitCommit[]) : [];
  }

  async workspaceGitBranches(
    machineId: string,
    cwd: string
  ): Promise<{ local: string[]; remote: string[]; current: string | null } | { error: string }> {
    const res = await this.runWorkspaceGitOp(machineId, 'git.wsBranches', { cwd });
    if (!res.ok) return { error: res.error };
    const d = res.data;
    if (d.ok !== true) return { error: typeof d.error === 'string' ? d.error : 'Remote git branches failed' };
    return {
      local: Array.isArray(d.local) ? d.local.filter((x): x is string => typeof x === 'string') : [],
      remote: Array.isArray(d.remote) ? d.remote.filter((x): x is string => typeof x === 'string') : [],
      current: typeof d.current === 'string' ? d.current : null
    };
  }

  async workspaceGitAheadBehind(
    machineId: string,
    cwd: string
  ): Promise<{ ahead: number; behind: number; upstream: string | null } | { error: string }> {
    const res = await this.runWorkspaceGitOp(machineId, 'git.wsAheadBehind', { cwd });
    if (!res.ok) return { error: res.error };
    const d = res.data;
    if (d.ok !== true) return { error: typeof d.error === 'string' ? d.error : 'Remote git ahead/behind failed' };
    return {
      ahead: typeof d.ahead === 'number' ? d.ahead : 0,
      behind: typeof d.behind === 'number' ? d.behind : 0,
      upstream: typeof d.upstream === 'string' ? d.upstream : null
    };
  }

  /** Resolve how to open an interactive system terminal for a remote machine.
   *  SSH mode yields `ssh -t` argv; Agent Daemon mode fails closed cleanly. */
  getInteractiveSshOpenSpec(
    machineId: string,
    remoteCwd: string
  ): { ok: true; command: string; args: string[]; machineName: string } | { ok: false; error: string } {
    const machine = this.store.get(machineId);
    if (!machine) return { ok: false, error: `Remote machine not found: ${machineId}` };
    if (!machine.enabled) return { ok: false, error: `Remote machine "${machine.name}" is disabled` };
    if (machine.mode !== 'ssh') {
      return {
        ok: false,
        error: `Remote machine "${machine.name}" uses Agent Daemon (no SSH); use the embedded remote terminal tab instead.`
      };
    }
    if (!machine.sshHost || !machine.sshHost.trim()) {
      return { ok: false, error: `Remote SSH machine "${machine.name}" has no sshHost configured` };
    }
    return {
      ok: true,
      command: 'ssh',
      args: buildInteractiveSshTerminalArgs(machine, remoteCwd),
      machineName: machine.name
    };
  }

  /** Create a RemoteRsiSyncTransport adapter backed by connected `md-remote-worker` nodes. */
  createRsiSyncTransport(): import('../rsi/gitBundleSync').RemoteRsiSyncTransport {
    return {
      pushRsiBundle: async (nodeId, payload) => {
        const res = await this.gateway.rsiOp(nodeId, 'rsi.pushBundle', payload, 45_000);
        if (!res.ok) return { ok: false, error: res.error };
        const d = res.data;
        if (d.ok !== true) return { ok: false, error: typeof d.error === 'string' ? d.error : 'pushRsiBundle failed' };
        return { ok: true, cachedDir: typeof d.cachedDir === 'string' ? d.cachedDir : undefined };
      },
      pushGitBundle: async (nodeId, payload) => {
        const res = await this.gateway.rsiOp(nodeId, 'rsi.pushGitBundle', payload, 90_000);
        if (!res.ok) return { ok: false, error: res.error };
        const d = res.data;
        if (d.ok !== true) return { ok: false, error: typeof d.error === 'string' ? d.error : 'pushGitBundle failed' };
        return {
          ok: true,
          worktreePath: typeof d.worktreePath === 'string' ? d.worktreePath : undefined,
          headSha: typeof d.headSha === 'string' ? d.headSha : undefined
        };
      },
      pullGitBundle: async (nodeId, payload) => {
        const res = await this.gateway.rsiOp(nodeId, 'rsi.pullGitBundle', payload, 90_000);
        if (!res.ok) return { ok: false, error: res.error };
        const d = res.data;
        if (d.ok !== true) return { ok: false, error: typeof d.error === 'string' ? d.error : 'pullGitBundle failed' };
        return {
          ok: true,
          noNewCommits: d.noNewCommits === true,
          bundleBase64: typeof d.bundleBase64 === 'string' ? d.bundleBase64 : undefined,
          sha256: typeof d.sha256 === 'string' ? d.sha256 : undefined,
          headSha: typeof d.headSha === 'string' ? d.headSha : undefined
        };
      },
      renderRemoteWorkerWorkspace: async (nodeId, payload) => {
        const res = await this.gateway.rsiOp(nodeId, 'rsi.renderWorkerWorkspace', payload, 45_000);
        if (!res.ok) return { ok: false, error: res.error };
        const d = res.data;
        if (d.ok !== true) return { ok: false, error: typeof d.error === 'string' ? d.error : 'renderRemoteWorkerWorkspace failed' };
        return { ok: true, workspaceDir: typeof d.workspaceDir === 'string' ? d.workspaceDir : undefined };
      },
      pullRemoteWorkerTelemetry: async (nodeId, payload) => {
        const res = await this.gateway.rsiOp(nodeId, 'rsi.pullWorkerTelemetry', payload, 20_000);
        if (!res.ok) return { ok: false, error: res.error };
        const d = res.data;
        if (d.ok !== true) return { ok: false, error: typeof d.error === 'string' ? d.error : 'pullRemoteWorkerTelemetry failed' };
        const lines = Array.isArray(d.lines) ? d.lines.filter((x): x is string => typeof x === 'string') : [];
        return { ok: true, lines };
      }
    };
  }
}
