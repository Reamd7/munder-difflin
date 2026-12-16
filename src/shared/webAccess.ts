/**
 * Shared types for Route 2 (Full Web Access) across main, preload, and renderer.
 */

export type WebBindMode = 'loopback' | 'lan';

export type WebHostKind = 'localhost' | 'tailscale' | 'easytier' | 'lan' | 'other';

export interface WebAccessHost {
  ip: string;
  iface: string;
  kind: WebHostKind;
  label: string;
  url: string;
  /** Ready-to-click URL with `#token=...` fragment (cleared immediately after login). */
  tokenUrl?: string;
}

export interface WebCompanyInfo {
  id: string;
  name: string;
  harnessHome: string;
  running: boolean;
  officeNumber?: number;
  pid?: number;
  isPrimary?: boolean;
}

export interface WebAccessConfig {
  enabled: boolean;
  bindMode: WebBindMode;
  port: number;
  /** High-entropy access token required for all HTTP API and WS connections. */
  token: string;
  /** Allow launching closed recent companies from the browser company switcher. */
  allowRemoteFloorLaunch: boolean;
}

export interface WebAccessConfigPatch {
  enabled?: boolean;
  bindMode?: WebBindMode;
  port?: number;
  allowRemoteFloorLaunch?: boolean;
}

export interface WebAccessStatus {
  enabled: boolean;
  running: boolean;
  isHubHost: boolean;
  hubPid: number | null;
  bindMode: WebBindMode;
  bindHost: string;
  port: number;
  token: string;
  allowRemoteFloorLaunch: boolean;
  hosts: WebAccessHost[];
  companies: WebCompanyInfo[];
  connectedClients: number;
  error?: string;
}

export interface WebBootstrapPayload {
  companyId: string;
  companyName: string;
  harnessHome: string | null;
  platform: string;
  appVersion: string;
  roster: unknown;
  companies: WebCompanyInfo[];
  allowRemoteFloorLaunch: boolean;
}

export type WebRpcClientMessage =
  | { type: 'invoke'; id: number; channel: string; args: unknown[] }
  | { type: 'send'; channel: string; args: unknown[] }
  | { type: 'ping'; ts?: number };

export type WebRpcServerMessage =
  | { type: 'result'; id: number; ok: true; value: unknown }
  | { type: 'result'; id: number; ok: false; error: string }
  | { type: 'event'; channel: string; args: unknown[] }
  | { type: 'pong'; ts?: number }
  | { type: 'kicked'; reason: string };
