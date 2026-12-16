/**
 * Shared Web Access configuration persisted in `<sharedDataDir>/web-access.json`
 * so all company/floor processes agree on port, bind mode, and access token.
 *
 * Uses exclusive creation (`wx`) on initial seed so two processes booting cold
 * at the same instant never generate two conflicting tokens.
 */
import { randomBytes } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import type { WebAccessConfig, WebAccessConfigPatch, WebBindMode } from '../../shared/webAccess';

export const WEB_ACCESS_CONFIG_FILE = 'web-access.json';
export const DEFAULT_WEB_ACCESS_PORT = 17899;

export function webAccessConfigPath(sharedDir: string): string {
  return join(sharedDir, WEB_ACCESS_CONFIG_FILE);
}

export function generateWebAccessToken(): string {
  return randomBytes(24).toString('base64url');
}

function clampPort(value: unknown, fallback: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value)) return fallback;
  if (value < 1024 || value > 65535) return fallback;
  return value;
}

function parseBindMode(value: unknown, fallback: WebBindMode): WebBindMode {
  return value === 'lan' || value === 'loopback' ? value : fallback;
}

function writeAtomic(filePath: string, data: WebAccessConfig): void {
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(data, null, 2), { encoding: 'utf8', mode: 0o600 });
    renameSync(tmp, filePath);
  } catch (err) {
    try { unlinkSync(tmp); } catch { /* ignore */ }
    throw err;
  }
}

function parseRawConfig(filePath: string): WebAccessConfig | null {
  try {
    const raw = JSON.parse(readFileSync(filePath, 'utf8')) as Partial<WebAccessConfig>;
    if (!raw || typeof raw !== 'object') return null;
    const token = typeof raw.token === 'string' && raw.token.trim().length >= 16
      ? raw.token.trim()
      : '';
    if (!token) return null;
    return {
      enabled: raw.enabled === true,
      bindMode: parseBindMode(raw.bindMode, 'loopback'),
      port: clampPort(raw.port, DEFAULT_WEB_ACCESS_PORT),
      token,
      allowRemoteFloorLaunch: raw.allowRemoteFloorLaunch !== false
    };
  } catch {
    return null;
  }
}

/** Read shared Web Access config, atomically seeding a fresh high-entropy token if missing. */
export function readWebAccessConfig(sharedDir: string): WebAccessConfig {
  const filePath = webAccessConfigPath(sharedDir);
  if (existsSync(filePath)) {
    const parsed = parseRawConfig(filePath);
    if (parsed) return parsed;
  }
  const initial: WebAccessConfig = {
    enabled: false,
    bindMode: 'loopback',
    port: DEFAULT_WEB_ACCESS_PORT,
    token: generateWebAccessToken(),
    allowRemoteFloorLaunch: true
  };
  try {
    mkdirSync(sharedDir, { recursive: true });
    // Exclusive create prevents two racing cold-start floors from overwriting
    // each other's newly generated token.
    const fd = openSync(filePath, 'wx', 0o600);
    try { writeSync(fd, JSON.stringify(initial, null, 2), undefined, 'utf8'); } finally { closeSync(fd); }
    return initial;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'EEXIST') {
      const winner = parseRawConfig(filePath);
      if (winner) return winner;
      // Corrupted existing file: overwrite atomically with initial
      try { writeAtomic(filePath, initial); } catch { /* best effort */ }
    }
    return initial;
  }
}

export function writeWebAccessConfig(sharedDir: string, patch: WebAccessConfigPatch): WebAccessConfig {
  const current = readWebAccessConfig(sharedDir);
  const next: WebAccessConfig = {
    enabled: typeof patch.enabled === 'boolean' ? patch.enabled : current.enabled,
    bindMode: patch.bindMode !== undefined ? parseBindMode(patch.bindMode, current.bindMode) : current.bindMode,
    port: patch.port !== undefined ? clampPort(patch.port, current.port) : current.port,
    token: current.token,
    allowRemoteFloorLaunch: typeof patch.allowRemoteFloorLaunch === 'boolean'
      ? patch.allowRemoteFloorLaunch
      : current.allowRemoteFloorLaunch
  };
  mkdirSync(sharedDir, { recursive: true });
  writeAtomic(webAccessConfigPath(sharedDir), next);
  return next;
}

export function rotateWebAccessToken(sharedDir: string): WebAccessConfig {
  const current = readWebAccessConfig(sharedDir);
  const next: WebAccessConfig = {
    ...current,
    token: generateWebAccessToken()
  };
  mkdirSync(sharedDir, { recursive: true });
  writeAtomic(webAccessConfigPath(sharedDir), next);
  return next;
}
