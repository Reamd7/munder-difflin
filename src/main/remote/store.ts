/**
 * RemoteMachineStore — SQLite-backed CRUD & token verification for Remote Machines
 * (Scheme A: SSH Direct + Scheme B: Outbound Agent Daemon).
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type {
  RemoteMachineInput,
  RemoteMachineMode,
  RemoteMachineRow,
  RemoteProbeResult,
  SshKeepaliveMode
} from '../../shared/remoteMachines';
import type { SqliteDatabase } from '../superagent/sqliteAdapter';
import {
  credentialKeyId,
  generateGatewayIdentity,
  hydrateGatewayIdentity,
  serializeGatewayIdentity,
  type GatewayIdentityRuntime
} from './crypto';

const TOKENS_KV_KEY = 'remote.machine.tokens';
const GATEWAY_IDENTITY_KV_KEY = 'remote.gateway.identity';
const GATEWAY_IDENTITY_FILE = 'remote-gateway-identity.json';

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
