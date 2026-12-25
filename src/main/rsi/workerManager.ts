/**
 * Department-Private Persistent RSI Employee Manager.
 *
 * Key invariants (Spec v3 Section 1 & 2.2):
 *  - Employees have `visibility: 'dept_private'` and are stored exclusively in `rsi_workers`
 *    and `<hiveRoot>/rsi-canary/departments/<deptId>/workers/<id>/` — NEVER exposed to `god`
 *    or global floor rosters.
 *  - Employees are PERSISTENT (not single-task ephemeral temps): Lead routes similar issues
 *    to the same employee by affinity (`solvedCount`, `firstPassRate`, `topProblemTags`).
 *  - Concurrency scaling spawns a **Replica** (`replicaOf = primaryId`, optionally on another
 *    node such as Win + Mac) sharing the same `archetypeId` and `rsiBundleSha`.
 *  - Role thrashing triggers **Role Split** (`splitWorker`), creating dedicated persistent
 *    employees with narrower archetypes.
 *  - Hard compute-pool quota enforcement (`allowedNodeIds`, `maxConcurrentWorkers`,
 *    `maxWorkersPerNode`, Tier-1 `allowedProviders`).
 *
 * Zero Electron imports.
 */
import { randomBytes } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import type { HiveDepartment } from '../../shared/orgHierarchy';
import {
  isTier1RsiProvider,
  type RsiCanaryConfig,
  type RsiFitnessVector,
  type RsiWorkerAffinity,
  type RsiWorkerRecord,
  type RsiWorkerStatus,
  type RsiWorktreeMount
} from '../../shared/rsiCanary';
import type { SqliteDatabase } from '../db';
import { assertRsiCanaryDepartment } from './firewall';
import { RsiCanaryPaths, sanitizeSegment } from './paths';

interface RawWorkerRow {
  id: string;
  department_id: string;
  visibility: string;
  archetype_id: string;
  display_name: string;
  replica_of: string | null;
  node_id: string;
  provider: string;
  model: string | null;
  mounts_json: string;
  rsi_bundle_sha: string;
  affinity_json: string;
  status: string;
  created_at: number;
  updated_at: number;
}

const DEFAULT_AFFINITY: RsiWorkerAffinity = {
  solvedCount: 0,
  firstPassRate: 0,
  humanSteerRate: 0,
  avgToolCalls: 0,
  topProblemTags: [],
  lastActiveAt: 0
};

function rowToWorker(r: RawWorkerRow): RsiWorkerRecord {
  let mounts: RsiWorktreeMount[] = [];
  let affinity: RsiWorkerAffinity = { ...DEFAULT_AFFINITY };
  try {
    const m = JSON.parse(r.mounts_json);
    if (Array.isArray(m)) mounts = m;
  } catch { /* ignore */ }
  try {
    const a = JSON.parse(r.affinity_json);
    if (a && typeof a === 'object') {
      affinity = {
        solvedCount: Number(a.solvedCount) || 0,
        firstPassRate: Number(a.firstPassRate) || 0,
        humanSteerRate: Number(a.humanSteerRate) || 0,
        avgToolCalls: Number(a.avgToolCalls) || 0,
        topProblemTags: Array.isArray(a.topProblemTags) ? a.topProblemTags.filter((x: unknown): x is string => typeof x === 'string') : [],
        lastActiveAt: Number(a.lastActiveAt) || 0
      };
    }
  } catch { /* ignore */ }

  return {
    id: r.id,
    departmentId: r.department_id,
    visibility: 'dept_private',
    archetypeId: r.archetype_id,
    displayName: r.display_name,
    replicaOf: r.replica_of ?? null,
    nodeId: r.node_id,
    provider: r.provider,
    ...(r.model ? { model: r.model } : {}),
    mounts,
    rsiBundleSha: r.rsi_bundle_sha,
    affinity,
    status: (r.status as RsiWorkerStatus) || 'idle',
    createdAt: r.created_at,
    updatedAt: r.updated_at
  };
}

export class RsiWorkerManager {
  constructor(
    private readonly db: SqliteDatabase,
    private readonly paths: RsiCanaryPaths
  ) {}

  get(workerId: string): RsiWorkerRecord | null {
    const row = this.db.prepare('SELECT * FROM rsi_workers WHERE id = ?').get(workerId) as RawWorkerRow | undefined;
    return row ? rowToWorker(row) : null;
  }

  listByDepartment(departmentId: string, includeArchived = false): RsiWorkerRecord[] {
    const sql = includeArchived
      ? 'SELECT * FROM rsi_workers WHERE department_id = ? ORDER BY created_at ASC'
      : "SELECT * FROM rsi_workers WHERE department_id = ? AND status != 'archived' ORDER BY created_at ASC";
    const rows = this.db.prepare(sql).all(departmentId) as RawWorkerRow[];
    return rows.map(rowToWorker);
  }

  private checkComputeQuotas(
    dept: HiveDepartment & { executionMode: 'rsi_canary'; rsiCanary: RsiCanaryConfig },
    opts: { nodeId: string; provider: string; countAsWorking?: boolean }
  ): { ok: true } | { ok: false; error: string } {
    const pool = dept.rsiCanary.computePool;
    if (!pool.allowedNodeIds.includes(opts.nodeId)) {
      return {
        ok: false,
        error: `Node "${opts.nodeId}" is not in department "${dept.id}" computePool.allowedNodeIds (${pool.allowedNodeIds.join(', ')})`
      };
    }
    const allowedProviders = pool.allowedProviders ?? ['claude', 'codex', 'antigravity'];
    const pLow = opts.provider.trim().toLowerCase();
    if (!isTier1RsiProvider(pLow) || !allowedProviders.includes(pLow)) {
      return {
        ok: false,
        error: `Provider "${opts.provider}" is not allowed in department "${dept.id}" (allowed Tier-1: ${allowedProviders.join(', ')})`
      };
    }
    if (opts.countAsWorking) {
      const active = this.listByDepartment(dept.id).filter((w) => w.status === 'working');
      if (active.length >= pool.maxConcurrentWorkers) {
        return {
          ok: false,
          error: `Department "${dept.id}" reached maxConcurrentWorkers (${pool.maxConcurrentWorkers})`
        };
      }
      const nodeCap = pool.maxWorkersPerNode?.[opts.nodeId];
      if (nodeCap && active.filter((w) => w.nodeId === opts.nodeId).length >= nodeCap) {
        return {
          ok: false,
          error: `Node "${opts.nodeId}" in department "${dept.id}" reached maxWorkersPerNode (${nodeCap})`
        };
      }
    }
    return { ok: true };
  }

  private persistWorkerMetaFile(worker: RsiWorkerRecord): void {
    const dir = this.paths.workerRootDir(worker.departmentId, worker.id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(this.paths.workerMetaFile(worker.departmentId, worker.id), JSON.stringify(worker, null, 2) + '\n', 'utf8');
  }

  /** Create a new persistent department-private RSI employee. */
  createWorker(
    dept: HiveDepartment | null | undefined,
    input: {
      archetypeId: string;
      displayName: string;
      nodeId?: string;
      provider?: string;
      model?: string;
      rsiBundleSha?: string;
      replicaOf?: string | null;
      status?: RsiWorkerStatus;
    }
  ): { ok: true; worker: RsiWorkerRecord } | { ok: false; error: string } {
    const guard = assertRsiCanaryDepartment(dept);
    if (!guard.ok) return guard;
    const d = guard.dept;

    const nodeId = (input.nodeId?.trim() || d.rsiCanary.computePool.allowedNodeIds[0] || 'local');
    const provider = (input.provider?.trim().toLowerCase() || d.rsiCanary.computePool.allowedProviders?.[0] || 'claude');
    const quota = this.checkComputeQuotas(d, { nodeId, provider, countAsWorking: input.status === 'working' });
    if (!quota.ok) return quota;

    const archSlug = sanitizeSegment(input.archetypeId, 'archetypeId');
    const suffix = randomBytes(3).toString('hex');
    const id = sanitizeSegment(`rsi-emp-${d.id}-${archSlug}-${suffix}`, 'workerId');
    const now = Date.now();
    const status: RsiWorkerStatus = input.status ?? 'idle';

    this.db.prepare(`
      INSERT INTO rsi_workers (
        id, department_id, visibility, archetype_id, display_name, replica_of,
        node_id, provider, model, mounts_json, rsi_bundle_sha, affinity_json,
        status, created_at, updated_at
      ) VALUES (?, ?, 'dept_private', ?, ?, ?, ?, ?, ?, '[]', ?, ?, ?, ?, ?)
    `).run(
      id,
      d.id,
      archSlug,
      input.displayName.trim() || archSlug,
      input.replicaOf ?? null,
      nodeId,
      provider,
      input.model?.trim() || null,
      input.rsiBundleSha?.trim() || 'genesis',
      JSON.stringify(DEFAULT_AFFINITY),
      status,
      now,
      now
    );

    const worker = this.get(id)!;
    this.persistWorkerMetaFile(worker);
    return { ok: true, worker };
  }

  /** Spawn a parallel Replica of an existing persistent employee (same archetype + bundle, optional different node). */
  spawnReplica(
    dept: HiveDepartment | null | undefined,
    primaryWorkerId: string,
    opts: { nodeId?: string; displayName?: string; provider?: string; model?: string; status?: RsiWorkerStatus } = {}
  ): { ok: true; worker: RsiWorkerRecord } | { ok: false; error: string } {
    const primary = this.get(primaryWorkerId);
    if (!primary) return { ok: false, error: `Primary RSI worker "${primaryWorkerId}" not found` };
    if (primary.status === 'archived') {
      return { ok: false, error: `Cannot spawn replica from archived RSI worker "${primaryWorkerId}"` };
    }
    if (dept && primary.departmentId !== dept.id) {
      return { ok: false, error: `Worker "${primaryWorkerId}" does not belong to department "${dept.id}"` };
    }
    const rootPrimaryId = primary.replicaOf ?? primary.id;
    const existingReplicas = this.listByDepartment(primary.departmentId).filter((w) => w.replicaOf === rootPrimaryId);
    const replicaIndex = existingReplicas.length + 2;
    const targetNode = opts.nodeId ?? primary.nodeId;
    return this.createWorker(dept, {
      archetypeId: primary.archetypeId,
      displayName: opts.displayName ?? `${primary.displayName} #${replicaIndex} (${targetNode})`,
      nodeId: targetNode,
      provider: opts.provider ?? primary.provider,
      model: opts.model ?? primary.model,
      rsiBundleSha: primary.rsiBundleSha,
      replicaOf: rootPrimaryId,
      status: opts.status ?? 'idle'
    });
  }

  /** Update worker status while enforcing concurrency quotas when transitioning to `working`. */
  setWorkerStatus(
    dept: HiveDepartment | null | undefined,
    workerId: string,
    status: RsiWorkerStatus
  ): { ok: true; worker: RsiWorkerRecord } | { ok: false; error: string } {
    const guard = assertRsiCanaryDepartment(dept);
    if (!guard.ok) return guard;
    const w = this.get(workerId);
    if (!w || w.departmentId !== guard.dept.id) {
      return { ok: false, error: `RSI worker "${workerId}" not found in department "${guard.dept.id}"` };
    }
    if (w.status === 'archived' && status !== 'archived') {
      return { ok: false, error: `RSI worker "${workerId}" is archived and cannot be reactivated` };
    }
    if (status === 'working' && w.status !== 'working') {
      const quota = this.checkComputeQuotas(guard.dept, { nodeId: w.nodeId, provider: w.provider, countAsWorking: true });
      if (!quota.ok) return quota;
    }
    this.db.prepare('UPDATE rsi_workers SET status = ?, updated_at = ? WHERE id = ?').run(status, Date.now(), workerId);
    const updated = this.get(workerId)!;
    this.persistWorkerMetaFile(updated);
    return { ok: true, worker: updated };
  }

  /** Safely archive a worker, clearing its mounts_json and syncing worker.json. */
  archiveWorker(
    dept: HiveDepartment | null | undefined,
    workerId: string
  ): { ok: true; worker: RsiWorkerRecord } | { ok: false; error: string } {
    const guard = assertRsiCanaryDepartment(dept);
    if (!guard.ok) return guard;
    const w = this.get(workerId);
    if (!w || w.departmentId !== guard.dept.id) {
      return { ok: false, error: `RSI worker "${workerId}" not found in department "${guard.dept.id}"` };
    }
    this.db.prepare("UPDATE rsi_workers SET status = 'archived', mounts_json = '[]', updated_at = ? WHERE id = ?").run(
      Date.now(),
      workerId
    );
    const updated = this.get(workerId)!;
    this.persistWorkerMetaFile(updated);
    return { ok: true, worker: updated };
  }

  /** Mark a non-archived worker idle (used when its live PTY exits cleanly or is stopped). */
  forceMarkIdle(workerId: string): RsiWorkerRecord | null {
    const w = this.get(workerId);
    if (!w || w.status === 'archived') return w;
    this.db.prepare("UPDATE rsi_workers SET status = 'idle', updated_at = ? WHERE id = ?").run(Date.now(), workerId);
    const updated = this.get(workerId)!;
    this.persistWorkerMetaFile(updated);
    return updated;
  }

  /** Reconcile stale `working` rows after host restart into `idle`, updating both SQLite and worker.json. */
  reconcileStaleWorking(departmentId?: string, isLive?: (workerId: string) => boolean): number {
    const rows = departmentId
      ? (this.db.prepare("SELECT * FROM rsi_workers WHERE department_id = ? AND status = 'working'").all(departmentId) as RawWorkerRow[])
      : (this.db.prepare("SELECT * FROM rsi_workers WHERE status = 'working'").all() as RawWorkerRow[]);
    const now = Date.now();
    let cleared = 0;
    for (const r of rows) {
      if (isLive?.(r.id)) continue;
      this.db.prepare("UPDATE rsi_workers SET status = 'idle', updated_at = ? WHERE id = ?").run(now, r.id);
      const updated = this.get(r.id);
      if (updated) this.persistWorkerMetaFile(updated);
      cleared += 1;
    }
    return cleared;
  }

  /** Persist updated worktree mounts and/or active rsiBundleSha for a worker. */
  updateWorkerRuntime(
    workerId: string,
    patch: { mounts?: RsiWorktreeMount[]; rsiBundleSha?: string }
  ): RsiWorkerRecord | null {
    const cur = this.get(workerId);
    if (!cur) return null;
    const nextMounts = patch.mounts ?? cur.mounts;
    const nextSha = patch.rsiBundleSha ?? cur.rsiBundleSha;
    this.db.prepare('UPDATE rsi_workers SET mounts_json = ?, rsi_bundle_sha = ?, updated_at = ? WHERE id = ?').run(
      JSON.stringify(nextMounts),
      nextSha,
      Date.now(),
      workerId
    );
    const updated = this.get(workerId)!;
    this.persistWorkerMetaFile(updated);
    return updated;
  }

  /** Update rolling affinity stats on a persistent employee (and propagate to its primary if replica). */
  recordEpisodeAffinity(workerId: string, fitness: RsiFitnessVector, problemTags: readonly string[]): RsiWorkerRecord | null {
    const applyTo = (id: string): RsiWorkerRecord | null => {
      const w = this.get(id);
      if (!w) return null;
      const n = w.affinity.solvedCount;
      const nextN = n + 1;
      const firstPass = fitness.passed && fitness.verifyBounces === 0 ? 1 : 0;
      const hadSteer = fitness.humanSteers > 0 ? 1 : 0;
      const tagCounts = new Map<string, number>();
      for (const t of w.affinity.topProblemTags) tagCounts.set(t, (tagCounts.get(t) ?? 0) + 1);
      for (const t of problemTags) {
        const clean = t.trim().toLowerCase();
        if (clean) tagCounts.set(clean, (tagCounts.get(clean) ?? 0) + 2);
      }
      const topTags = [...tagCounts.entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, 8)
        .map(([k]) => k);

      const nextAffinity: RsiWorkerAffinity = {
        solvedCount: nextN,
        firstPassRate: Number(((w.affinity.firstPassRate * n + firstPass) / nextN).toFixed(4)),
        humanSteerRate: Number(((w.affinity.humanSteerRate * n + hadSteer) / nextN).toFixed(4)),
        avgToolCalls: Number(((w.affinity.avgToolCalls * n + fitness.toolCalls) / nextN).toFixed(2)),
        topProblemTags: topTags,
        lastActiveAt: Date.now()
      };
      this.db.prepare('UPDATE rsi_workers SET affinity_json = ?, updated_at = ? WHERE id = ?').run(
        JSON.stringify(nextAffinity),
        Date.now(),
        id
      );
      const updated = this.get(id)!;
      this.persistWorkerMetaFile(updated);
      return updated;
    };

    const updated = applyTo(workerId);
    if (updated?.replicaOf) {
      applyTo(updated.replicaOf);
    }
    return updated;
  }

  /**
   * Role-affinity routing: find the best persistent employee for an incoming problem.
   * Indicates `recommendReplica: true` when the best-matched employee is currently busy (`working`).
   */
  routeByAffinity(
    departmentId: string,
    opts: { archetypeId?: string; problemTags?: readonly string[]; preferredNodeId?: string }
  ): {
    selected: RsiWorkerRecord | null;
    recommendReplica: boolean;
    reason: string;
  } {
    const workers = this.listByDepartment(departmentId).filter((w) => w.status !== 'archived');
    if (workers.length === 0) {
      return { selected: null, recommendReplica: false, reason: 'No persistent RSI employees in department' };
    }
    const wantTags = new Set((opts.problemTags ?? []).map((t) => t.trim().toLowerCase()).filter(Boolean));
    const score = (w: RsiWorkerRecord): number => {
      let s = 0;
      if (opts.archetypeId && w.archetypeId === opts.archetypeId) s += 4.0;
      if (opts.preferredNodeId && w.nodeId === opts.preferredNodeId) s += 1.5;
      let tagOverlap = 0;
      for (const t of w.affinity.topProblemTags) {
        if (wantTags.has(t.toLowerCase())) tagOverlap += 1;
      }
      s += tagOverlap * 1.25;
      s += w.affinity.firstPassRate * 1.5;
      s -= w.affinity.humanSteerRate * 1.0;
      if (w.status === 'idle') s += 0.5;
      return s;
    };

    const ranked = [...workers].sort((a, b) => score(b) - score(a));
    const best = ranked[0];
    if (best.status === 'working') {
      const idleSibling = ranked.find((w) => w.status === 'idle' && w.archetypeId === best.archetypeId);
      if (idleSibling) {
        return {
          selected: idleSibling,
          recommendReplica: false,
          reason: `Routed to idle sibling/replica "${idleSibling.displayName}" (primary "${best.displayName}" is busy)`
        };
      }
      return {
        selected: best,
        recommendReplica: true,
        reason: `Best affinity match "${best.displayName}" is busy — recommend spawning a parallel Replica`
      };
    }
    return {
      selected: best,
      recommendReplica: false,
      reason: `Affinity match: "${best.displayName}" (archetype=${best.archetypeId}, firstPass=${(best.affinity.firstPassRate * 100).toFixed(0)}%)`
    };
  }

  /** Role Split: create new specialized persistent employees from an overloaded parent employee. */
  splitWorker(
    dept: HiveDepartment | null | undefined,
    targetWorkerId: string,
    newArchetypes: readonly string[]
  ): { ok: true; created: RsiWorkerRecord[] } | { ok: false; error: string } {
    const target = this.get(targetWorkerId);
    if (!target) return { ok: false, error: `Worker "${targetWorkerId}" not found` };
    if (newArchetypes.length < 2) {
      return { ok: false, error: 'Role split requires at least 2 distinct archetypes' };
    }
    const created: RsiWorkerRecord[] = [];
    for (const arch of newArchetypes) {
      const res = this.createWorker(dept, {
        archetypeId: arch,
        displayName: `${arch} Specialist`,
        nodeId: target.nodeId,
        provider: target.provider,
        model: target.model,
        rsiBundleSha: target.rsiBundleSha,
        replicaOf: null,
        status: 'idle'
      });
      if (!res.ok) return res;
      created.push(res.worker);
    }
    return { ok: true, created };
  }
}
