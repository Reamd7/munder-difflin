/**
 * Multi-Company Floor Registry & Unified Hub Election (`sharedDataDir`).
 *
 * Per-PID record files under `<sharedDataDir>/web-floors/<pid>.json` eliminate
 * multi-process read-modify-write lost updates and Windows rename contention:
 * each running company process owns ONLY its own `<pid>.json` file, and dead
 * PID files are pruned automatically on read.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { WebCompanyInfo } from '../../shared/webAccess';
import { normaliseHome, pidAlive, samePath } from '../floorLock';

export const WEB_FLOORS_DIR = 'web-floors';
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
  secret: string;
  since: string;
}

export function webFloorsDir(sharedDir: string): string {
  return join(sharedDir, WEB_FLOORS_DIR);
}

export function webFloorRecordPath(sharedDir: string, pid: number): string {
  return join(webFloorsDir(sharedDir), `${pid}.json`);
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

function writeAtomicJson(filePath: string, data: unknown): void {
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(data, null, 2), { encoding: 'utf8', mode: 0o600 });
    renameSync(tmp, filePath);
  } catch (err) {
    try { unlinkSync(tmp); } catch { /* ignore */ }
    throw err;
  }
}

function parseFloorRecord(filePath: string): WebFloorRecord | null {
  try {
    const r = JSON.parse(readFileSync(filePath, 'utf8')) as Partial<WebFloorRecord>;
    if (
      typeof r?.id === 'string' &&
      typeof r?.pid === 'number' &&
      typeof r?.port === 'number' &&
      typeof r?.secret === 'string' &&
      typeof r?.harnessHome === 'string'
    ) {
      return {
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
    return null;
  } catch {
    return null;
  }
}

/** Return all live company floor records, pruning dead PID files automatically. */
export function listLiveWebFloors(
  sharedDir: string,
  alive: (pid: number) => boolean = pidAlive
): WebFloorRecord[] {
  const dir = webFloorsDir(sharedDir);
  if (!existsSync(dir)) return [];
  const liveById = new Map<string, WebFloorRecord>();
  let entries: string[];
  try { entries = readdirSync(dir); } catch { return []; }

  for (const name of entries) {
    if (!/^\d+\.json$/.test(name)) continue;
    const full = join(dir, name);
    const rec = parseFloorRecord(full);
    if (!rec) continue;
    if (!alive(rec.pid)) {
      try { unlinkSync(full); } catch { /* raced away */ }
      continue;
    }
    // Keep the newest record if two PIDs somehow raced for the same id
    const prev = liveById.get(rec.id);
    if (!prev || rec.startedAt >= prev.startedAt) {
      liveById.set(rec.id, rec);
    }
  }
  const live = [...liveById.values()];
  live.sort((a, b) => a.officeNumber - b.officeNumber || a.name.localeCompare(b.name));
  return live;
}

/** Register or update this floor process in `<sharedDir>/web-floors/<pid>.json`. */
export function registerWebFloor(
  sharedDir: string,
  record: WebFloorRecord,
  _alive: (pid: number) => boolean = pidAlive
): void {
  try {
    mkdirSync(webFloorsDir(sharedDir), { recursive: true });
    writeAtomicJson(webFloorRecordPath(sharedDir, record.pid), record);
  } catch { /* best effort */ }
}

/** Remove this floor process's record file on shutdown. */
export function unregisterWebFloor(sharedDir: string, pid: number): void {
  try {
    const file = webFloorRecordPath(sharedDir, pid);
    if (existsSync(file)) unlinkSync(file);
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
      secret: typeof raw.secret === 'string' ? raw.secret : '',
      since: typeof raw.since === 'string' ? raw.since : ''
    };
  } catch {
    return null;
  }
}

export function writeWebHubOwner(sharedDir: string, owner: WebHubOwner): void {
  try {
    mkdirSync(sharedDir, { recursive: true });
    writeAtomicJson(webHubLockPath(sharedDir), owner);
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
