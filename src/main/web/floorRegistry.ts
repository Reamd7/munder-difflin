/**
 * Multi-Company Floor Registry & Unified Hub Election (`sharedDataDir`).
 *
 * Mirrors `floorNumber.ts`: every running company process registers its local
 * loopback internal bridge port + secret in `<sharedDataDir>/web-floors.json`.
 * Stale entries whose PID is no longer alive are pruned automatically on read.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { WebCompanyInfo } from '../../shared/webAccess';
import { normaliseHome, pidAlive, samePath } from '../floorLock';

export const WEB_FLOORS_FILE = 'web-floors.json';
export const WEB_HUB_LOCK_FILE = 'web-hub.lock';

export interface WebFloorRecord {
  id: string;
  pid: number;
  officeNumber: number;
  name: string;
  harnessHome: string;
  port: number;
  secret: string;
  isPrimary: boolean;
  startedAt: string;
}

export interface WebHubOwner {
  pid: number;
  port: number;
  bindHost: string;
  since: string;
}

export function webFloorsPath(sharedDir: string): string {
  return join(sharedDir, WEB_FLOORS_FILE);
}

export function webHubLockPath(sharedDir: string): string {
  return join(sharedDir, WEB_HUB_LOCK_FILE);
}

/** Stable deterministic company ID derived from the normalized harnessHome path. */
export function companyIdForHome(harnessHome: string): string {
  const norm = normaliseHome(harnessHome);
  const key = process.platform === 'win32' ? norm.toLowerCase() : norm;
  return createHash('sha1').update(key).digest('hex').slice(0, 12);
}

export function companyDisplayName(harnessHome: string): string {
  const norm = normaliseHome(harnessHome);
  return basename(norm) || norm;
}

function readRawFloors(sharedDir: string): Record<string, WebFloorRecord> {
  const file = webFloorsPath(sharedDir);
  if (!existsSync(file)) return {};
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8')) as unknown;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
    const out: Record<string, WebFloorRecord> = {};
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      const r = v as Partial<WebFloorRecord>;
      if (
        typeof r?.id === 'string' &&
        typeof r?.pid === 'number' &&
        typeof r?.port === 'number' &&
        typeof r?.secret === 'string' &&
        typeof r?.harnessHome === 'string'
      ) {
        out[k] = {
          id: r.id,
          pid: r.pid,
          officeNumber: typeof r.officeNumber === 'number' ? r.officeNumber : 1,
          name: typeof r.name === 'string' && r.name ? r.name : companyDisplayName(r.harnessHome),
          harnessHome: r.harnessHome,
          port: r.port,
          secret: r.secret,
          isPrimary: r.isPrimary === true,
          startedAt: typeof r.startedAt === 'string' ? r.startedAt : ''
        };
      }
    }
    return out;
  } catch {
    return {};
  }
}

function writeRawFloors(sharedDir: string, data: Record<string, WebFloorRecord>): void {
  mkdirSync(sharedDir, { recursive: true });
  const file = webFloorsPath(sharedDir);
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, JSON.stringify(data, null, 2), { encoding: 'utf8', mode: 0o600 });
  renameSync(tmp, file);
}

/** Return all live company floor records, pruning dead PIDs. */
export function listLiveWebFloors(
  sharedDir: string,
  alive: (pid: number) => boolean = pidAlive
): WebFloorRecord[] {
  const raw = readRawFloors(sharedDir);
  const live: WebFloorRecord[] = [];
  for (const r of Object.values(raw)) {
    if (alive(r.pid)) live.push(r);
  }
  live.sort((a, b) => a.officeNumber - b.officeNumber || a.name.localeCompare(b.name));
  return live;
}

/** Register or update this floor process in `web-floors.json`. */
export function registerWebFloor(
  sharedDir: string,
  record: WebFloorRecord,
  alive: (pid: number) => boolean = pidAlive
): void {
  const raw = readRawFloors(sharedDir);
  const next: Record<string, WebFloorRecord> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (v.pid !== record.pid && alive(v.pid)) {
      next[k] = v;
    }
  }
  next[record.id] = record;
  try { writeRawFloors(sharedDir, next); } catch { /* best effort */ }
}

/** Remove this floor process from `web-floors.json` on shutdown. */
export function unregisterWebFloor(sharedDir: string, pid: number): void {
  try {
    const raw = readRawFloors(sharedDir);
    let changed = false;
    for (const [k, v] of Object.entries(raw)) {
      if (v.pid === pid) {
        delete raw[k];
        changed = true;
      }
    }
    if (changed) writeRawFloors(sharedDir, raw);
  } catch { /* best effort */ }
}

/** Merge live floors with remembered closed hives for the browser Company Switcher. */
export function listAllWebCompanies(
  sharedDir: string,
  recentHives: string[],
  alive: (pid: number) => boolean = pidAlive
): WebCompanyInfo[] {
  const live = listLiveWebFloors(sharedDir, alive);
  const result: WebCompanyInfo[] = live.map((r) => ({
    id: r.id,
    name: r.name,
    harnessHome: r.harnessHome,
    running: true,
    officeNumber: r.officeNumber,
    pid: r.pid,
    isPrimary: r.isPrimary
  }));

  for (const home of recentHives) {
    if (!home || !home.trim()) continue;
    const norm = normaliseHome(home);
    if (!existsSync(norm)) continue;
    if (result.some((c) => samePath(c.harnessHome, norm))) continue;
    result.push({
      id: companyIdForHome(norm),
      name: companyDisplayName(norm),
      harnessHome: norm,
      running: false
    });
  }
  return result;
}

export function readWebHubOwner(
  sharedDir: string,
  alive: (pid: number) => boolean = pidAlive
): WebHubOwner | null {
  const file = webHubLockPath(sharedDir);
  if (!existsSync(file)) return null;
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8')) as Partial<WebHubOwner>;
    if (typeof raw?.pid !== 'number' || typeof raw?.port !== 'number') return null;
    if (!alive(raw.pid)) return null;
    return {
      pid: raw.pid,
      port: raw.port,
      bindHost: typeof raw.bindHost === 'string' ? raw.bindHost : '127.0.0.1',
      since: typeof raw.since === 'string' ? raw.since : ''
    };
  } catch {
    return null;
  }
}

export function writeWebHubOwner(sharedDir: string, owner: WebHubOwner): void {
  try {
    mkdirSync(sharedDir, { recursive: true });
    const file = webHubLockPath(sharedDir);
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(owner, null, 2), { encoding: 'utf8', mode: 0o600 });
    renameSync(tmp, file);
  } catch { /* best effort */ }
}

export function releaseWebHubOwner(sharedDir: string, pid: number): void {
  try {
    const file = webHubLockPath(sharedDir);
    if (!existsSync(file)) return;
    const raw = JSON.parse(readFileSync(file, 'utf8')) as Partial<WebHubOwner>;
    if (raw?.pid === pid) unlinkSync(file);
  } catch { /* best effort */ }
}
