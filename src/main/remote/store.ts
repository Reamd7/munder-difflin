/**
 * RemoteMachineStore — SQLite-backed CRUD & token verification for Remote Machines
 * (Scheme A: SSH Direct + Scheme B: Outbound Agent Daemon).
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type {
  RemoteDeviceSummary,
  RemoteMachineInput,
  RemoteMachineMode,
  RemoteMachineRow,
  RemoteProbeResult,
  SshKeepaliveMode
} from '../../shared/remoteMachines';
import type { SqliteDatabase } from '../superagent/sqliteAdapter';
import {
  credentialKeyId,
  formatFingerprint,
  generateGatewayIdentity,
  generateSelfSignedTlsCert,
  hydrateGatewayIdentity,
  hydrateGatewayTlsCert,
  importX25519PublicKey,
  serializeGatewayIdentity,
  type GatewayIdentityRuntime,
  type GatewayTlsCertRecord
} from './crypto';

const TOKENS_KV_KEY = 'remote.machine.tokens';
const GATEWAY_IDENTITY_KV_KEY = 'remote.gateway.identity';
const GATEWAY_IDENTITY_FILE = 'remote-gateway-identity.json';
const GATEWAY_TLS_KV_KEY = 'remote.gateway.tlsCert';
const GATEWAY_TLS_FILE = 'remote-gateway-tls.json';
const BOOTSTRAP_TICKETS_KV_KEY = 'remote.machine.bootstrapTickets';
const DEVICES_KV_KEY = 'remote.machine.devices';

export const DEFAULT_BOOTSTRAP_TTL_MS = 10 * 60 * 1000;

export interface BootstrapTicketRecord {
  id: string;
  machineId: string;
  tokenHash: string;
  createdAt: number;
  expiresAt: number;
  usedAt: number | null;
}

export interface RemoteDeviceRecord {
  deviceId: string;
  machineId: string;
  secretHash: string;
  devicePubKey: string;
  deviceFingerprint: string;
  createdAt: number;
  lastUsedAt: number | null;
  revokedAt: number | null;
}

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function safeJsonArray(raw: unknown): string[] {
  if (typeof raw !== 'string' || !raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

function mapRow(r: Record<string, unknown>): RemoteMachineRow {
  const mode: RemoteMachineMode = r.mode === 'agent' ? 'agent' : 'ssh';
  const keepaliveMode: SshKeepaliveMode = r.keepalive_mode === 'tmux' ? 'tmux' : 'none';
  return {
    id: String(r.id),
    name: String(r.name),
    mode,
    enabled: Number(r.enabled ?? 1) !== 0,
    sshHost: typeof r.ssh_host === 'string' && r.ssh_host ? r.ssh_host : null,
    sshPort: Number(r.ssh_port ?? 22) || 22,
    sshIdentityFile: typeof r.ssh_identity_file === 'string' && r.ssh_identity_file ? r.ssh_identity_file : null,
    sshExtraArgs: typeof r.ssh_extra_args === 'string' && r.ssh_extra_args ? r.ssh_extra_args : null,
    keepaliveMode,
    tokenHash: typeof r.token_hash === 'string' && r.token_hash ? r.token_hash : null,
    defaultCwd: typeof r.default_cwd === 'string' && r.default_cwd ? r.default_cwd : '~',
    tags: safeJsonArray(r.tags_json),
    platform: typeof r.platform === 'string' && r.platform ? r.platform : null,
    arch: typeof r.arch === 'string' && r.arch ? r.arch : null,
    hostname: typeof r.hostname === 'string' && r.hostname ? r.hostname : null,
    detectedClis: safeJsonArray(r.detected_clis_json),
    lastSeenAt: typeof r.last_seen_at === 'number' ? r.last_seen_at : null,
    lastError: typeof r.last_error === 'string' && r.last_error ? r.last_error : null,
    createdAt: Number(r.created_at ?? 0),
    updatedAt: Number(r.updated_at ?? 0)
  };
}

export interface RemoteMachineStoreDeps {
  getDb: () => SqliteDatabase | null;
  getKv?: <T = unknown>(key: string) => T | undefined;
  setKv?: (key: string, value: unknown) => void;
  getDataDir?: () => string | null;
  now?: () => number;
}

export class RemoteMachineStore {
  private cachedGatewayIdentity: GatewayIdentityRuntime | null = null;
  private cachedGatewayTlsCert: GatewayTlsCertRecord | null = null;

  constructor(private readonly deps: RemoteMachineStoreDeps) {}

  private now(): number {
    return this.deps.now ? this.deps.now() : Date.now();
  }

  private readTokenMap(): Record<string, string> {
    const raw = this.deps.getKv?.<Record<string, string>>(TOKENS_KV_KEY);
    return raw && typeof raw === 'object' ? { ...raw } : {};
  }

  private saveToken(id: string, token: string): void {
    const map = this.readTokenMap();
    map[id] = token;
    this.deps.setKv?.(TOKENS_KV_KEY, map);
  }

  private deleteToken(id: string): void {
    const map = this.readTokenMap();
    if (id in map) {
      delete map[id];
      this.deps.setKv?.(TOKENS_KV_KEY, map);
    }
  }

  list(): RemoteMachineRow[] {
    const db = this.deps.getDb();
    if (!db) return [];
    const rows = db.prepare('SELECT * FROM remote_machines ORDER BY created_at ASC').all() as Record<string, unknown>[];
    return rows.map(mapRow);
  }

  get(id: string): RemoteMachineRow | null {
    const db = this.deps.getDb();
    if (!db || !id) return null;
    const row = db.prepare('SELECT * FROM remote_machines WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return row ? mapRow(row) : null;
  }

  save(input: RemoteMachineInput): { machine: RemoteMachineRow; token?: string } {
    const db = this.deps.getDb();
    if (!db) throw new Error('Database is not open');
    const name = String(input.name ?? '').trim();
    if (!name) throw new Error('Machine name is required');
    const mode: RemoteMachineMode = input.mode === 'agent' ? 'agent' : 'ssh';
    const sshHost = mode === 'ssh' ? String(input.sshHost ?? '').trim() : null;
    if (mode === 'ssh' && !sshHost) throw new Error('SSH host (e.g. user@host) is required');
    const sshPort = Number.isFinite(Number(input.sshPort)) && Number(input.sshPort) > 0 && Number(input.sshPort) <= 65535
      ? Math.round(Number(input.sshPort))
      : 22;
    const sshIdentityFile = mode === 'ssh' && input.sshIdentityFile?.trim() ? input.sshIdentityFile.trim() : null;
    const sshExtraArgs = mode === 'ssh' && input.sshExtraArgs?.trim() ? input.sshExtraArgs.trim() : null;
    const keepaliveMode: SshKeepaliveMode = mode === 'ssh' && input.keepaliveMode === 'tmux' ? 'tmux' : 'none';
    const defaultCwd = String(input.defaultCwd ?? '').trim() || '~';
    const enabled = input.enabled !== false ? 1 : 0;
    const tags = Array.isArray(input.tags) ? input.tags.map((t) => String(t).trim()).filter(Boolean) : [];
    const ts = this.now();

    const existing = input.id ? this.get(input.id) : null;
    if (existing) {
      let tokenHash = existing.tokenHash;
      let token: string | undefined;
      if (mode === 'agent' && !tokenHash) {
        token = `mdr_${randomBytes(24).toString('hex')}`;
        tokenHash = sha256Hex(token);
        this.saveToken(existing.id, token);
      }
      db.prepare(`
        UPDATE remote_machines
           SET name = ?, mode = ?, enabled = ?, ssh_host = ?, ssh_port = ?,
               ssh_identity_file = ?, ssh_extra_args = ?, keepalive_mode = ?,
               token_hash = ?, default_cwd = ?, tags_json = ?, updated_at = ?
         WHERE id = ?
      `).run(
        name, mode, enabled, sshHost, sshPort,
        sshIdentityFile, sshExtraArgs, keepaliveMode,
        tokenHash, defaultCwd, JSON.stringify(tags), ts, existing.id
      );
      return { machine: this.get(existing.id)!, token };
    }

    const id = input.id?.trim() || `rm_${randomBytes(6).toString('hex')}`;
    let token: string | undefined;
    let tokenHash: string | null = null;
    if (mode === 'agent') {
      token = `mdr_${randomBytes(24).toString('hex')}`;
      tokenHash = sha256Hex(token);
      this.saveToken(id, token);
    }
    db.prepare(`
      INSERT INTO remote_machines (
        id, name, mode, enabled, ssh_host, ssh_port, ssh_identity_file, ssh_extra_args,
        keepalive_mode, token_hash, default_cwd, tags_json, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id, name, mode, enabled, sshHost, sshPort, sshIdentityFile, sshExtraArgs,
      keepaliveMode, tokenHash, defaultCwd, JSON.stringify(tags), ts, ts
    );
    return { machine: this.get(id)!, token };
  }

  delete(id: string): boolean {
    const db = this.deps.getDb();
    if (!db) return false;
    const res = db.prepare('DELETE FROM remote_machines WHERE id = ?').run(id);
    this.deleteToken(id);
    this.revokeMachineDevices(id);
    this.invalidateBootstrapTicketsForMachine(id);
    return (res.changes ?? 0) > 0;
  }

  rotateToken(id: string): string {
    const db = this.deps.getDb();
    if (!db) throw new Error('Database is not open');
    const row = this.get(id);
    if (!row) throw new Error(`Remote machine not found: ${id}`);
    const token = `mdr_${randomBytes(24).toString('hex')}`;
    const hash = sha256Hex(token);
    db.prepare('UPDATE remote_machines SET token_hash = ?, updated_at = ? WHERE id = ?').run(hash, this.now(), id);
    this.saveToken(id, token);
    this.revokeMachineDevices(id);
    this.invalidateBootstrapTicketsForMachine(id);
    return token;
  }

  getToken(id: string): string {
    const map = this.readTokenMap();
    if (typeof map[id] === 'string' && map[id].length > 0) return map[id];
    return this.rotateToken(id);
  }

  private identityFilePath(): string | null {
    const dir = this.deps.getDataDir?.();
    if (!dir || typeof dir !== 'string' || !dir.trim()) return null;
    return join(dir, GATEWAY_IDENTITY_FILE);
  }

  private persistGatewayIdentity(identity: GatewayIdentityRuntime): void {
    const serialized = serializeGatewayIdentity(identity);
    this.deps.setKv?.(GATEWAY_IDENTITY_KV_KEY, serialized);
    const filePath = this.identityFilePath();
    if (filePath) {
      try {
        const dir = this.deps.getDataDir?.();
        if (dir && !existsSync(dir)) mkdirSync(dir, { recursive: true });
        writeFileSync(filePath, JSON.stringify(serialized, null, 2), { encoding: 'utf8', mode: 0o600 });
        if (process.platform !== 'win32') {
          try { chmodSync(filePath, 0o600); } catch { /* ignore */ }
        }
      } catch { /* fallback to KV */ }
    }
    this.cachedGatewayIdentity = identity;
  }

  getOrCreateGatewayIdentity(): GatewayIdentityRuntime {
    if (this.cachedGatewayIdentity) return this.cachedGatewayIdentity;
    const fromKv = hydrateGatewayIdentity(this.deps.getKv?.(GATEWAY_IDENTITY_KV_KEY));
    if (fromKv) {
      this.cachedGatewayIdentity = fromKv;
      return fromKv;
    }
    const filePath = this.identityFilePath();
    if (filePath && existsSync(filePath)) {
      try {
        const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
        const fromFile = hydrateGatewayIdentity(parsed);
        if (fromFile) {
          this.deps.setKv?.(GATEWAY_IDENTITY_KV_KEY, serializeGatewayIdentity(fromFile));
          this.cachedGatewayIdentity = fromFile;
          return fromFile;
        }
      } catch { /* regenerate below */ }
    }
    const created = generateGatewayIdentity(this.now());
    this.persistGatewayIdentity(created);
    return created;
  }

  resetGatewayIdentity(): GatewayIdentityRuntime {
    const created = generateGatewayIdentity(this.now());
    this.persistGatewayIdentity(created);
    return created;
  }

  private tlsCertFilePath(): string | null {
    const dir = this.deps.getDataDir?.();
    if (!dir || typeof dir !== 'string' || !dir.trim()) return null;
    return join(dir, GATEWAY_TLS_FILE);
  }

  private persistGatewayTlsCert(cert: GatewayTlsCertRecord): void {
    this.deps.setKv?.(GATEWAY_TLS_KV_KEY, cert);
    const filePath = this.tlsCertFilePath();
    if (filePath) {
      try {
        const dir = this.deps.getDataDir?.();
        if (dir && !existsSync(dir)) mkdirSync(dir, { recursive: true });
        writeFileSync(filePath, JSON.stringify(cert, null, 2), { encoding: 'utf8', mode: 0o600 });
        if (process.platform !== 'win32') {
          try { chmodSync(filePath, 0o600); } catch { /* ignore */ }
        }
      } catch { /* fallback to KV */ }
    }
    this.cachedGatewayTlsCert = cert;
  }

  getOrCreateGatewayTlsCert(hosts: string[] = []): GatewayTlsCertRecord {
    if (this.cachedGatewayTlsCert) return this.cachedGatewayTlsCert;
    const fromKv = hydrateGatewayTlsCert(this.deps.getKv?.(GATEWAY_TLS_KV_KEY));
    if (fromKv) {
      this.cachedGatewayTlsCert = fromKv;
      return fromKv;
    }
    const filePath = this.tlsCertFilePath();
    if (filePath && existsSync(filePath)) {
      try {
        const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
        const fromFile = hydrateGatewayTlsCert(parsed);
        if (fromFile) {
          this.deps.setKv?.(GATEWAY_TLS_KV_KEY, fromFile);
          this.cachedGatewayTlsCert = fromFile;
          return fromFile;
        }
      } catch { /* regenerate below */ }
    }
    const created = generateSelfSignedTlsCert(hosts, this.now());
    this.persistGatewayTlsCert(created);
    return created;
  }

  resetGatewayTlsCert(hosts: string[] = []): GatewayTlsCertRecord {
    const created = generateSelfSignedTlsCert(hosts, this.now());
    this.persistGatewayTlsCert(created);
    return created;
  }

  private readBootstrapTickets(): BootstrapTicketRecord[] {
    const raw = this.deps.getKv?.<BootstrapTicketRecord[]>(BOOTSTRAP_TICKETS_KV_KEY);
    return Array.isArray(raw) ? raw.filter((r) => r && typeof r.id === 'string' && typeof r.tokenHash === 'string') : [];
  }

  private writeBootstrapTickets(tickets: BootstrapTicketRecord[]): void {
    const ts = this.now();
    // Retain recently expired/used tickets up to 24h for explicit expired/replay rejection feedback, then prune
    const pruned = tickets.filter((t) => ts - Math.max(t.expiresAt, t.usedAt ?? 0) < 24 * 60 * 60 * 1000);
    this.deps.setKv?.(BOOTSTRAP_TICKETS_KV_KEY, pruned);
  }

  private invalidateBootstrapTicketsForMachine(machineId: string): void {
    const tickets = this.readBootstrapTickets();
    const ts = this.now();
    let changed = false;
    for (const t of tickets) {
      if (t.machineId === machineId && t.usedAt === null) {
        t.usedAt = ts;
        changed = true;
      }
    }
    if (changed) this.writeBootstrapTickets(tickets);
  }

  createBootstrapTicket(machineId: string, ttlMs = DEFAULT_BOOTSTRAP_TTL_MS): { ticketId: string; token: string; expiresAt: number } {
    const row = this.get(machineId);
    if (!row) throw new Error(`Remote machine not found: ${machineId}`);
    const ts = this.now();
    const safeTtl = Number.isFinite(ttlMs) && ttlMs > 0 ? Math.round(ttlMs) : DEFAULT_BOOTSTRAP_TTL_MS;
    const token = `mdb_${randomBytes(24).toString('hex')}`;
    const ticket: BootstrapTicketRecord = {
      id: `bt_${randomBytes(8).toString('hex')}`,
      machineId,
      tokenHash: sha256Hex(token),
      createdAt: ts,
      expiresAt: ts + safeTtl,
      usedAt: null
    };
    const tickets = this.readBootstrapTickets();
    tickets.push(ticket);
    this.writeBootstrapTickets(tickets);
    return { ticketId: ticket.id, token, expiresAt: ticket.expiresAt };
  }

  lookupBootstrapByKeyId(
    keyId: string,
    machineIdHint?: string
  ):
    | { status: 'ok'; machine: RemoteMachineRow; ticket: BootstrapTicketRecord }
    | { status: 'expired'; machineId: string; ticketId: string }
    | { status: 'used'; machineId: string; ticketId: string }
    | { status: 'not_found' } {
    if (!keyId || typeof keyId !== 'string') return { status: 'not_found' };
    const target = Buffer.from(keyId.trim(), 'utf8');
    const ts = this.now();
    for (const ticket of this.readBootstrapTickets()) {
      if (machineIdHint && ticket.machineId !== machineIdHint) continue;
      const derived = Buffer.from(credentialKeyId(ticket.tokenHash), 'utf8');
      if (derived.length !== target.length || !timingSafeEqual(derived, target)) continue;
      if (ticket.usedAt !== null) {
        return { status: 'used', machineId: ticket.machineId, ticketId: ticket.id };
      }
      if (ts > ticket.expiresAt) {
        return { status: 'expired', machineId: ticket.machineId, ticketId: ticket.id };
      }
      const machine = this.get(ticket.machineId);
      if (!machine || machine.mode !== 'agent' || !machine.enabled) {
        return { status: 'not_found' };
      }
      return { status: 'ok', machine, ticket };
    }
    return { status: 'not_found' };
  }

  private readDevices(): RemoteDeviceRecord[] {
    const raw = this.deps.getKv?.<RemoteDeviceRecord[]>(DEVICES_KV_KEY);
    return Array.isArray(raw) ? raw.filter((r) => r && typeof r.deviceId === 'string' && typeof r.secretHash === 'string') : [];
  }

  private writeDevices(devices: RemoteDeviceRecord[]): void {
    this.deps.setKv?.(DEVICES_KV_KEY, devices);
  }

  consumeBootstrapAndEnrollDevice(
    ticketId: string,
    machineId: string,
    devicePubKeyB64: string
  ): { ok: true; deviceId: string; deviceSecret: string; deviceFingerprint: string } | { ok: false; reason: string } {
    const ts = this.now();
    const tickets = this.readBootstrapTickets();
    const ticket = tickets.find((t) => t.id === ticketId && t.machineId === machineId);
    if (!ticket) return { ok: false, reason: 'ticket-not-found' };
    if (ticket.usedAt !== null) return { ok: false, reason: 'ticket-used' };
    if (ts > ticket.expiresAt) return { ok: false, reason: 'ticket-expired' };

    let pubDer: Buffer;
    try {
      pubDer = importX25519PublicKey(devicePubKeyB64).der;
    } catch {
      return { ok: false, reason: 'invalid-device-key' };
    }

    ticket.usedAt = ts;
    this.writeBootstrapTickets(tickets);

    const deviceId = `dev_${randomBytes(8).toString('hex')}`;
    const deviceSecret = `mdd_${randomBytes(24).toString('hex')}`;
    const deviceFingerprint = formatFingerprint(pubDer);
    const devices = this.readDevices();
    devices.push({
      deviceId,
      machineId,
      secretHash: sha256Hex(deviceSecret),
      devicePubKey: devicePubKeyB64,
      deviceFingerprint,
      createdAt: ts,
      lastUsedAt: ts,
      revokedAt: null
    });
    this.writeDevices(devices);
    return { ok: true, deviceId, deviceSecret, deviceFingerprint };
  }

  lookupDeviceByKeyId(
    keyId: string,
    deviceIdHint?: string,
    machineIdHint?: string
  ): { machine: RemoteMachineRow; device: RemoteDeviceRecord } | null {
    if (!keyId || typeof keyId !== 'string') return null;
    const target = Buffer.from(keyId.trim(), 'utf8');
    for (const device of this.readDevices()) {
      if (device.revokedAt !== null) continue;
      if (deviceIdHint && device.deviceId !== deviceIdHint) continue;
      if (machineIdHint && device.machineId !== machineIdHint) continue;
      const derived = Buffer.from(credentialKeyId(device.secretHash), 'utf8');
      if (derived.length !== target.length || !timingSafeEqual(derived, target)) continue;
      const machine = this.get(device.machineId);
      if (!machine || machine.mode !== 'agent' || !machine.enabled) continue;
      return { machine, device };
    }
    return null;
  }

  touchDevice(deviceId: string): void {
    const devices = this.readDevices();
    const item = devices.find((d) => d.deviceId === deviceId && d.revokedAt === null);
    if (!item) return;
    item.lastUsedAt = this.now();
    this.writeDevices(devices);
  }

  listDevices(machineId?: string): RemoteDeviceSummary[] {
    return this.readDevices()
      .filter((d) => d.revokedAt === null && (!machineId || d.machineId === machineId))
      .map((d) => ({
        deviceId: d.deviceId,
        machineId: d.machineId,
        deviceFingerprint: d.deviceFingerprint,
        createdAt: d.createdAt,
        lastUsedAt: d.lastUsedAt
      }));
  }

  revokeDevice(deviceId: string): boolean {
    const devices = this.readDevices();
    const item = devices.find((d) => d.deviceId === deviceId && d.revokedAt === null);
    if (!item) return false;
    item.revokedAt = this.now();
    this.writeDevices(devices);
    return true;
  }

  revokeMachineDevices(machineId: string): number {
    const devices = this.readDevices();
    const ts = this.now();
    let count = 0;
    for (const d of devices) {
      if (d.machineId === machineId && d.revokedAt === null) {
        d.revokedAt = ts;
        count += 1;
      }
    }
    if (count > 0) this.writeDevices(devices);
    return count;
  }

  findMachineByStaticKeyId(keyId: string, machineIdHint?: string): RemoteMachineRow | null {
    if (!keyId || typeof keyId !== 'string') return null;
    const target = Buffer.from(keyId.trim(), 'utf8');
    const candidates = machineIdHint
      ? [this.get(machineIdHint)].filter((m): m is RemoteMachineRow => Boolean(m))
      : this.list();
    for (const machine of candidates) {
      if (machine.mode !== 'agent' || !machine.enabled || !machine.tokenHash) continue;
      const derived = Buffer.from(credentialKeyId(machine.tokenHash), 'utf8');
      if (derived.length === target.length && timingSafeEqual(derived, target)) {
        return machine;
      }
    }
    return null;
  }

  verifyToken(rawToken: string): RemoteMachineRow | null {
    if (!rawToken || typeof rawToken !== 'string') return null;
    const candidateHash = Buffer.from(sha256Hex(rawToken.trim()), 'utf8');
    for (const machine of this.list()) {
      if (machine.mode !== 'agent' || !machine.enabled || !machine.tokenHash) continue;
      const expected = Buffer.from(machine.tokenHash, 'utf8');
      if (candidateHash.length === expected.length && timingSafeEqual(candidateHash, expected)) {
        return machine;
      }
    }
    return null;
  }

  recordProbe(id: string, probe: RemoteProbeResult): RemoteMachineRow | null {
    const db = this.deps.getDb();
    if (!db) return null;
    const existing = this.get(id);
    if (!existing) return null;
    const ts = this.now();
    if (probe.ok) {
      const nextCwd = (!existing.defaultCwd || existing.defaultCwd === '~') && probe.defaultCwd
        ? probe.defaultCwd
        : existing.defaultCwd;
      db.prepare(`
        UPDATE remote_machines
           SET platform = COALESCE(?, platform),
               arch = COALESCE(?, arch),
               hostname = COALESCE(?, hostname),
               detected_clis_json = ?,
               default_cwd = ?,
               last_seen_at = ?,
               last_error = NULL,
               updated_at = ?
         WHERE id = ?
      `).run(
        probe.platform ?? null,
        probe.arch ?? null,
        probe.hostname ?? null,
        JSON.stringify(probe.detectedClis ?? existing.detectedClis),
        nextCwd,
        ts,
        ts,
        id
      );
    } else {
      db.prepare(`
        UPDATE remote_machines
           SET last_error = ?, updated_at = ?
         WHERE id = ?
      `).run(probe.error ?? 'Probe failed', ts, id);
    }
    return this.get(id);
  }
}
