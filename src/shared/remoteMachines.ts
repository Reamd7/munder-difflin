/**
 * Shared types for Remote Machines (Scheme A: SSH Direct + Scheme B: Outbound Agent Daemon).
 * Zero Electron/Node imports; safe across main, preload, renderer, and node:test.
 */
import type { AgentProvider } from './agentProvider';

export type RemoteMachineMode = 'ssh' | 'agent';

export type RemoteMachineStatus = 'online' | 'offline' | 'unknown' | 'error';

export type SshKeepaliveMode = 'none' | 'tmux';

export type RemoteEncryptionMode = 'auto' | 'require' | 'off';

export type RemoteSecurityMode =
  | 'none'
  | 'plaintext'
  | 'psk-static'
  | 'device-enrolled'
  | 'device-bound'
  | 'ssh';

export type RemoteSecurityAuditKind =
  | 'handshake.ok'
  | 'handshake.failed'
  | 'handshake.plaintext'
  | 'handshake.rejected_plaintext'
  | 'handshake.rate_limited'
  | 'handshake.ticket_expired'
  | 'device.enrolled'
  | 'device.revoked'
  | 'frame.crypto_error'
  | 'identity.reset';

export interface RemoteSecurityAuditEvent {
  id: string;
  ts: number;
  kind: RemoteSecurityAuditKind;
  machineId?: string | null;
  remoteIp?: string | null;
  detail: string;
}

export interface RemoteDeviceSummary {
  deviceId: string;
  machineId: string;
  deviceFingerprint: string;
  createdAt: number;
  lastUsedAt: number | null;
}

export const KNOWN_REMOTE_CLIS = [
  'claude',
  'codex',
  'agy',
  'omp',
  'devin',
  'opencode',
  'pi',
  'gemini',
  'grok',
  'kimi',
  'qwen',
  'copilot',
  'cursor-agent'
] as const;

export interface RemoteMachineRow {
  id: string;
  name: string;
  mode: RemoteMachineMode;
  enabled: boolean;
  sshHost: string | null;
  sshPort: number;
  sshIdentityFile: string | null;
  sshExtraArgs: string | null;
  keepaliveMode: SshKeepaliveMode;
  tokenHash: string | null;
  defaultCwd: string;
  tags: string[];
  platform: string | null;
  arch: string | null;
  hostname: string | null;
  detectedClis: string[];
  lastSeenAt: number | null;
  lastError: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface RemoteMachineInput {
  id?: string;
  name: string;
  mode: RemoteMachineMode;
  enabled?: boolean;
  sshHost?: string | null;
  sshPort?: number;
  sshIdentityFile?: string | null;
  sshExtraArgs?: string | null;
  keepaliveMode?: SshKeepaliveMode;
  defaultCwd?: string;
  tags?: string[];
}

export interface RemoteMachineView {
  id: string;
  name: string;
  mode: RemoteMachineMode;
  enabled: boolean;
  sshHost: string | null;
  sshPort: number;
  sshIdentityFile: string | null;
  sshExtraArgs: string | null;
  keepaliveMode: SshKeepaliveMode;
  defaultCwd: string;
  tags: string[];
  status: RemoteMachineStatus;
  platform: string | null;
  arch: string | null;
  hostname: string | null;
  detectedClis: string[];
  activeSessionCount: number;
  latencyMs: number | null;
  encrypted: boolean;
  securityMode: RemoteSecurityMode;
  sasCode: string | null;
  deviceId: string | null;
  deviceFingerprint: string | null;
  enrolledDeviceCount: number;
  lastSeenAt: number | null;
  lastError: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface RemoteGatewayConfig {
  enabled: boolean;
  port: number;
  bindHost: string;
  publicHost?: string;
  encryption?: RemoteEncryptionMode;
  tlsEnabled?: boolean;
}

export const DEFAULT_REMOTE_GATEWAY_CONFIG: RemoteGatewayConfig = {
  enabled: true,
  port: 17891,
  bindHost: '0.0.0.0',
  publicHost: '',
  encryption: 'auto',
  tlsEnabled: false
};

export interface RemoteGatewayStatus {
  enabled: boolean;
  running: boolean;
  port: number;
  bindHost: string;
  publicHost: string;
  candidateHosts: string[];
  wsUrl: string;
  scriptUrl: string;
  connectedMachines: number;
  encryption: RemoteEncryptionMode;
  fingerprint: string;
  fingerprintHex: string;
  workerSha256: string;
  tlsEnabled: boolean;
  tlsFingerprint: string | null;
  failedHandshakeCount: number;
  rateLimitedCount: number;
  recentAuditEvents: RemoteSecurityAuditEvent[];
  lastError: string | null;
}

export interface RemoteBootstrapInfo {
  machineId: string;
  machineName: string;
  wsUrl: string;
  scriptUrl: string;
  token: string;
  bootstrapToken: string;
  bootstrapExpiresAt: number;
  pin: string;
  tlsPin: string | null;
  workerSha256: string;
  powershellCommand: string;
  bashCommand: string;
  localNodeCommand: string;
}

export interface RemoteProbeResult {
  ok: boolean;
  latencyMs?: number;
  platform?: string | null;
  arch?: string | null;
  hostname?: string | null;
  detectedClis?: string[];
  defaultCwd?: string;
  error?: string;
}

export interface RemoteDirEntry {
  name: string;
  path: string;
  isDir: boolean;
  isGitRepo: boolean;
}

export interface RemoteListDirResult {
  ok: boolean;
  cwd?: string;
  parent?: string | null;
  home?: string;
  platform?: string;
  entries?: RemoteDirEntry[];
  error?: string;
}

export interface RemoteMkdirResult {
  ok: boolean;
  path?: string;
  error?: string;
}

export interface RemoteBreadcrumbSegment {
  label: string;
  path: string;
}

const REMOTE_CLI_TO_PROVIDER: Record<string, AgentProvider> = {
  claude: 'claude',
  codex: 'codex',
  agy: 'antigravity',
  antigravity: 'antigravity',
  omp: 'omp',
  'oh-my-pi': 'omp',
  devin: 'devin',
  opencode: 'opencode',
  pi: 'pi',
  gemini: 'gemini',
  grok: 'grok',
  kimi: 'kimi',
  qwen: 'qwen',
  copilot: 'copilot',
  'cursor-agent': 'cursor',
  cursor: 'cursor',
  crush: 'crush'
};

/** Map a detected remote CLI binary name (e.g. `agy`, `cursor-agent`, `pi`, `omp`) to its AgentProvider id. */
export function remoteCliToProvider(cli: string | null | undefined): AgentProvider | null {
  if (typeof cli !== 'string') return null;
  const trimmed = cli.trim();
  if (!trimmed) return null;
  const leaf = trimmed.split(/[\\/]/).pop() ?? trimmed;
  const normalized = leaf.replace(/\.(exe|cmd|bat|ps1)$/i, '').toLowerCase();
  return REMOTE_CLI_TO_PROVIDER[normalized] ?? null;
}

/** Deduplicated list of AgentProviders detected on a remote machine, preserving detection order. */
export function remoteDetectedProviders(detectedClis: readonly string[] | null | undefined): AgentProvider[] {
  if (!Array.isArray(detectedClis) || detectedClis.length === 0) return [];
  const out: AgentProvider[] = [];
  const seen = new Set<AgentProvider>();
  for (const cli of detectedClis) {
    const prov = remoteCliToProvider(cli);
    if (prov && !seen.has(prov)) {
      seen.add(prov);
      out.push(prov);
    }
  }
  return out;
}

/** Choose the effective provider when targeting a remote machine: keep `current` if installed on remote,
 *  otherwise switch to the first detected remote provider when at least one CLI was detected. */
export function pickRemoteDefaultProvider(
  current: AgentProvider,
  detectedClis: readonly string[] | null | undefined
): { provider: AgentProvider; changed: boolean } {
  const detected = remoteDetectedProviders(detectedClis);
  if (detected.length === 0 || detected.includes(current)) {
    return { provider: current, changed: false };
  }
  return { provider: detected[0], changed: true };
}

/** Partition and order provider presets for a remote machine: installed remote providers first
 *  (in detection order), then uninstalled presets in original order, with `custom` last. */
export function sortProvidersForRemote<T extends { id: AgentProvider }>(
  presets: readonly T[],
  detectedClis: readonly string[] | null | undefined
): { ordered: T[]; available: Set<AgentProvider> } {
  const detected = remoteDetectedProviders(detectedClis);
  const available = new Set<AgentProvider>(detected);
  if (detected.length === 0) {
    return { ordered: [...presets], available };
  }
  const byId = new Map<AgentProvider, T>();
  for (const p of presets) byId.set(p.id, p);
  const head: T[] = [];
  for (const id of detected) {
    const item = byId.get(id);
    if (item) head.push(item);
  }
  const tail = presets.filter((p) => !available.has(p.id) && p.id !== 'custom');
  const custom = presets.filter((p) => p.id === 'custom');
  return { ordered: [...head, ...tail, ...custom], available };
}

export function isWindowsRemotePath(remotePath: string, platform?: string | null): boolean {
  if (platform === 'win32') return true;
  return /^[A-Za-z]:[\\/]/.test(remotePath) || remotePath.includes('\\');
}

/** Split an absolute POSIX or Windows remote path into clickable breadcrumb segments. */
export function parseRemoteBreadcrumbs(remotePath: string, platform?: string | null): RemoteBreadcrumbSegment[] {
  const raw = (remotePath ?? '').trim();
  if (!raw) return [];
  if (isWindowsRemotePath(raw, platform)) {
    const normalized = raw.replace(/\//g, '\\').replace(/\\+$/, '');
    const driveMatch = /^([A-Za-z]:)(?:\\(.*))?$/.exec(normalized);
    if (driveMatch) {
      const root = `${driveMatch[1]}\\`;
      const rest = (driveMatch[2] ?? '').split('\\').filter(Boolean);
      const segs: RemoteBreadcrumbSegment[] = [{ label: root, path: root }];
      let acc = driveMatch[1];
      for (const part of rest) {
        acc = `${acc}\\${part}`;
        segs.push({ label: part, path: acc });
      }
      return segs;
    }
    const parts = normalized.split('\\').filter(Boolean);
    return parts.map((part, idx) => ({
      label: part,
      path: parts.slice(0, idx + 1).join('\\')
    }));
  }

  const normalized = raw.replace(/\/+$/, '') || '/';
  if (normalized === '/') return [{ label: '/', path: '/' }];
  const leadingSlash = normalized.startsWith('/');
  const parts = normalized.split('/').filter(Boolean);
  const segs: RemoteBreadcrumbSegment[] = leadingSlash ? [{ label: '/', path: '/' }] : [];
  let acc = '';
  for (const part of parts) {
    acc = leadingSlash ? `${acc}/${part}` : (acc ? `${acc}/${part}` : part);
    segs.push({ label: part, path: acc });
  }
  return segs;
}

/** Join a remote directory base path and a child folder name using the remote platform separator. */
export function joinRemotePath(base: string, childName: string, platform?: string | null): string {
  const b = (base ?? '').trim();
  const c = (childName ?? '').trim().replace(/^[\\/]+|[\\/]+$/g, '');
  if (!b) return c;
  if (!c) return b;
  const win = isWindowsRemotePath(b, platform);
  const sep = win ? '\\' : '/';
  if (win) {
    const cleanBase = b.replace(/\//g, '\\');
    if (/^[A-Za-z]:\\?$/.test(cleanBase)) return `${cleanBase.slice(0, 2)}\\${c}`;
    return `${cleanBase.replace(/\\+$/, '')}\\${c}`;
  }
  if (b === '/') return `/${c}`;
  return `${b.replace(/\/+$/, '')}${sep}${c}`;
}
