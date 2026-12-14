/**
 * Shared types for Remote Machines (Scheme A: SSH Direct + Scheme B: Outbound Agent Daemon).
 * Zero Electron/Node imports; safe across main, preload, renderer, and node:test.
 */

export type RemoteMachineMode = 'ssh' | 'agent';

export type RemoteMachineStatus = 'online' | 'offline' | 'unknown' | 'error';

export type SshKeepaliveMode = 'none' | 'tmux';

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
}

export const DEFAULT_REMOTE_GATEWAY_CONFIG: RemoteGatewayConfig = {
  enabled: true,
  port: 17891,
  bindHost: '0.0.0.0',
  publicHost: ''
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
  lastError: string | null;
}

export interface RemoteBootstrapInfo {
  machineId: string;
  machineName: string;
  wsUrl: string;
  scriptUrl: string;
  token: string;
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
