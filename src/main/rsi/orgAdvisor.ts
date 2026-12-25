/**
 * OrgAdvisor — Trajectory-Backed Organizational Self-Evolution (Spec v3 Section 0 #8 & Stage 3).
 *
 * Inspects real ASI episode history & persistent employee telemetry to propose concrete
 * org adjustments inside a `department_rsi_canary`:
 *  1. `role_split`: Employee handles multiple distinct tag clusters AND shows context
 *     thrashing (high humanSteerRate, high avgToolCalls, or repeated compactions).
 *  2. `spawn_replica`: Busy employee with high affinity + spare compute pool capacity
 *     (including cross-node Win/Mac replicas).
 *  3. `coalesce_workers`: Two idle persistent employees with overlapping domains and low load.
 *
 * Zero Electron imports.
 */
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { HiveDepartment } from '../../shared/orgHierarchy';
import type { RsiEpisodeRecord, RsiOrgProposal, RsiOrgProposalKind } from '../../shared/rsiCanary';
import type { SqliteDatabase } from '../db';
import { assertRsiCanaryDepartment } from './firewall';
import type { RsiTraceCollector } from './traceCollector';
import type { RsiWorkerManager } from './workerManager';

interface RawProposalRow {
  id: string;
  department_id: string;
  kind: string;
  target_worker_id: string;
  secondary_worker_id: string | null;
  proposed_archetypes: string;
  proposed_node_id: string | null;
  evidence_json: string;
  rationale: string;
  status: string;
  created_at: number;
  resolved_at: number | null;
}

function rowToProposal(r: RawProposalRow): RsiOrgProposal {
  const parse = <T,>(s: string, fb: T): T => {
    try { return JSON.parse(s) as T; } catch { return fb; }
  };
  return {
    id: r.id,
    departmentId: r.department_id,
    kind: r.kind as RsiOrgProposalKind,
    targetWorkerId: r.target_worker_id,
    secondaryWorkerId: r.secondary_worker_id ?? null,
    proposedArchetypes: parse<string[]>(r.proposed_archetypes, []),
    ...(r.proposed_node_id ? { proposedNodeId: r.proposed_node_id } : {}),
    evidence: parse(r.evidence_json, {
      episodeCount: 0,
      distinctTagClusters: 0,
      humanSteerRate: 0,
      avgToolCalls: 0,
      compactCount: 0
    }),
    rationale: r.rationale,
    status: (r.status as RsiOrgProposal['status']) || 'pending',
    createdAt: r.created_at,
    resolvedAt: r.resolved_at ?? null
  };
}

/** Cluster episode problem tags into coarse domain buckets (top-level disjoint tags). */
function extractTagClusters(episodes: readonly RsiEpisodeRecord[]): string[] {
  const counts = new Map<string, number>();
  for (const ep of episodes) {
    const primaryTag = ep.problemTags[0]?.trim().toLowerCase();
    if (primaryTag) counts.set(primaryTag, (counts.get(primaryTag) ?? 0) + 1);
  }
  return [...counts.entries()]
    .filter(([, c]) => c >= 2)
    .sort((a, b) => b[1] - a[1])
    .map(([tag]) => tag);
}

export class RsiOrgAdvisor {
  constructor(
    private readonly db: SqliteDatabase,
    private readonly workers: RsiWorkerManager,
    private readonly traces: RsiTraceCollector
  ) {}

  listProposals(departmentId: string, status?: RsiOrgProposal['status']): RsiOrgProposal[] {
    const rows = status
      ? (this.db
          .prepare('SELECT * FROM rsi_org_proposals WHERE department_id = ? AND status = ? ORDER BY created_at DESC')
          .all(departmentId, status) as RawProposalRow[])
      : (this.db
          .prepare('SELECT * FROM rsi_org_proposals WHERE department_id = ? ORDER BY created_at DESC LIMIT 50')
          .all(departmentId) as RawProposalRow[]);
    return rows.map(rowToProposal);
  }

  private createProposal(input: Omit<RsiOrgProposal, 'id' | 'status' | 'createdAt' | 'resolvedAt'>): RsiOrgProposal {
    // Deduplicate identical pending proposal for same worker & kind
    const existing = this.listProposals(input.departmentId, 'pending').find(
      (p) => p.kind === input.kind && p.targetWorkerId === input.targetWorkerId
    );
    if (existing) return existing;

    const id = `orgp-${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`;
    const now = Date.now();
    this.db.prepare(`
      INSERT INTO rsi_org_proposals (
        id, department_id, kind, target_worker_id, secondary_worker_id,
        proposed_archetypes, proposed_node_id, evidence_json, rationale, status, created_at, resolved_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, NULL)
    `).run(
      id,
      input.departmentId,
      input.kind,
      input.targetWorkerId,
      input.secondaryWorkerId ?? null,
      JSON.stringify(input.proposedArchetypes),
      input.proposedNodeId ?? null,
      JSON.stringify(input.evidence),
      input.rationale,
      now
    );
    const row = this.db.prepare('SELECT * FROM rsi_org_proposals WHERE id = ?').get(id) as RawProposalRow;
    return rowToProposal(row);
  }

  /**
   * Scan a canary department's persistent employees & ASI traces and emit evidence-backed
   * `role_split`, `spawn_replica`, or `coalesce_workers` proposals.
   */
  analyzeDepartment(
    dept: HiveDepartment | null | undefined,
    opts: { pendingQueueByWorker?: Record<string, number> } = {}
  ): { ok: true; proposals: RsiOrgProposal[] } | { ok: false; error: string } {
    const guard = assertRsiCanaryDepartment(dept);
    if (!guard.ok) return guard;
    const d = guard.dept;

    const deptWorkers = this.workers.listByDepartment(d.id);
    const episodes = this.traces.listEpisodesByDepartment(d.id, 200);
    const created: RsiOrgProposal[] = [];

    const workingCount = deptWorkers.filter((w) => w.status === 'working').length;
    const hasSpareCapacity = workingCount < d.rsiCanary.computePool.maxConcurrentWorkers;

    for (const w of deptWorkers) {
      if (w.replicaOf) continue; // Analyze primary employees for role split / replica
      const wEps = episodes.filter((e) => e.workerId === w.id);
      const clusters = extractTagClusters(wEps);

      let compactCount = 0;
      for (const ep of wEps.slice(0, 20)) {
        // Read pre-computed jsonlMetrics from tiny meta.json instead of parsing multi-MB raw JSONL synchronously
        const metaPath = join(ep.traceDir, 'meta.json');
        if (existsSync(metaPath)) {
          try {
            const meta = JSON.parse(readFileSync(metaPath, 'utf8')) as { jsonlMetrics?: { compactCount?: number } };
            compactCount += Number(meta.jsonlMetrics?.compactCount) || 0;
          } catch { /* ignore */ }
        }
      }

      const avgToolCalls = wEps.length > 0
        ? Number((wEps.reduce((s, e) => s + e.fitness.toolCalls, 0) / wEps.length).toFixed(2))
        : w.affinity.avgToolCalls;
      const steerRate = wEps.length > 0
        ? Number((wEps.filter((e) => e.fitness.humanSteers > 0).length / wEps.length).toFixed(4))
        : w.affinity.humanSteerRate;

      // 1. Role Split check: >= 4 episodes, >= 2 distinct tag clusters, and context thrashing signs
      if (wEps.length >= 4 && clusters.length >= 2 && (steerRate >= 0.35 || compactCount >= 2 || avgToolCalls >= 14)) {
        const splitArchetypes = clusters.slice(0, 2).map((tag) => `${w.archetypeId}-${tag}`);
        created.push(
          this.createProposal({
            departmentId: d.id,
            kind: 'role_split',
            targetWorkerId: w.id,
            proposedArchetypes: splitArchetypes,
            evidence: {
              episodeCount: wEps.length,
              distinctTagClusters: clusters.length,
              humanSteerRate: steerRate,
              avgToolCalls,
              compactCount
            },
            rationale: `Employee "${w.displayName}" shows domain thrashing across [${clusters.slice(0, 2).join(', ')}] (steerRate=${(steerRate * 100).toFixed(0)}%, compactions=${compactCount}, avgTools=${avgToolCalls}). Recommend splitting into dedicated persistent specialists.`
          })
        );
      }

      // 2. Spawn Replica check: busy primary with backlog and available compute pool capacity
      const qDepth = opts.pendingQueueByWorker?.[w.id] ?? 0;
      if (w.status === 'working' && qDepth >= 1 && hasSpareCapacity) {
        const altNode = d.rsiCanary.computePool.allowedNodeIds.find((n) => n !== w.nodeId) ?? w.nodeId;
        created.push(
          this.createProposal({
            departmentId: d.id,
            kind: 'spawn_replica',
            targetWorkerId: w.id,
            proposedArchetypes: [w.archetypeId],
            proposedNodeId: altNode,
            evidence: {
              episodeCount: wEps.length,
              distinctTagClusters: clusters.length,
              humanSteerRate: steerRate,
              avgToolCalls,
              compactCount,
              queueDepth: qDepth
            },
            rationale: `Employee "${w.displayName}" is busy with ${qDepth} queued task(s) and compute pool has capacity; spawn a parallel Replica on node "${altNode}" sharing bundle ${w.rsiBundleSha.slice(0, 8)}.`
          })
        );
      }
    }

    // 3. Coalesce check: two idle non-replica workers with identical archetype and low combined activity
    const idlePrimaries = deptWorkers.filter((w) => !w.replicaOf && w.status === 'idle');
    for (let i = 0; i < idlePrimaries.length; i++) {
      for (let j = i + 1; j < idlePrimaries.length; j++) {
        const a = idlePrimaries[i];
        const b = idlePrimaries[j];
        if (a.archetypeId === b.archetypeId && a.nodeId === b.nodeId && a.affinity.solvedCount + b.affinity.solvedCount <= 2) {
          created.push(
            this.createProposal({
              departmentId: d.id,
              kind: 'coalesce_workers',
              targetWorkerId: a.id,
              secondaryWorkerId: b.id,
              proposedArchetypes: [a.archetypeId],
              evidence: {
                episodeCount: a.affinity.solvedCount + b.affinity.solvedCount,
                distinctTagClusters: 1,
                humanSteerRate: 0,
                avgToolCalls: a.affinity.avgToolCalls,
                compactCount: 0
              },
              rationale: `Idle employees "${a.displayName}" and "${b.displayName}" duplicate archetype "${a.archetypeId}" on node "${a.nodeId}" with minimal load; coalesce into one persistent employee.`
            })
          );
        }
      }
    }

    return { ok: true, proposals: created };
  }

  /** Execute a pending org proposal (Role Split, Spawn Replica, or Coalesce). */
  applyProposal(
    dept: HiveDepartment | null | undefined,
    proposalId: string,
    hooks?: { beforeArchiveWorker?: (workerId: string) => void }
  ): { ok: true; proposal: RsiOrgProposal; affectedWorkerIds: string[] } | { ok: false; error: string } {
    const guard = assertRsiCanaryDepartment(dept);
    if (!guard.ok) return guard;
    const row = this.db.prepare('SELECT * FROM rsi_org_proposals WHERE id = ?').get(proposalId) as RawProposalRow | undefined;
    if (!row) return { ok: false, error: `Org proposal "${proposalId}" not found` };
    const prop = rowToProposal(row);
    if (prop.departmentId !== guard.dept.id) {
      return { ok: false, error: `Org proposal "${proposalId}" does not belong to department "${guard.dept.id}"` };
    }
    if (prop.status !== 'pending') {
      return { ok: false, error: `Org proposal "${proposalId}" is already "${prop.status}"` };
    }

    const affected: string[] = [];
    if (prop.kind === 'role_split') {
      const res = this.workers.splitWorker(guard.dept, prop.targetWorkerId, prop.proposedArchetypes);
      if (!res.ok) return res;
      // Stop live PTY & release worktree locks BEFORE retiring the split parent
      hooks?.beforeArchiveWorker?.(prop.targetWorkerId);
      this.workers.archiveWorker(guard.dept, prop.targetWorkerId);
      affected.push(...res.created.map((w) => w.id));
    } else if (prop.kind === 'spawn_replica') {
      const res = this.workers.spawnReplica(guard.dept, prop.targetWorkerId, { nodeId: prop.proposedNodeId });
      if (!res.ok) return res;
      affected.push(res.worker.id);
    } else if (prop.kind === 'coalesce_workers') {
      if (!prop.secondaryWorkerId) {
        return { ok: false, error: `Coalesce proposal "${proposalId}" is missing secondaryWorkerId` };
      }
      hooks?.beforeArchiveWorker?.(prop.secondaryWorkerId);
      const res = this.workers.archiveWorker(guard.dept, prop.secondaryWorkerId);
      if (!res.ok) return res;
      affected.push(prop.targetWorkerId, prop.secondaryWorkerId);
    }

    this.db.prepare("UPDATE rsi_org_proposals SET status = 'applied', resolved_at = ? WHERE id = ?").run(Date.now(), proposalId);
    const updated = rowToProposal(this.db.prepare('SELECT * FROM rsi_org_proposals WHERE id = ?').get(proposalId) as RawProposalRow);
    return { ok: true, proposal: updated, affectedWorkerIds: affected };
  }

  dismissProposal(
    proposalId: string,
    departmentId?: string
  ): { ok: true; proposal: RsiOrgProposal } | { ok: false; error: string } {
    const row = this.db.prepare('SELECT * FROM rsi_org_proposals WHERE id = ?').get(proposalId) as RawProposalRow | undefined;
    if (!row) return { ok: false, error: `Org proposal "${proposalId}" not found` };
    if (departmentId && row.department_id !== departmentId) {
      return { ok: false, error: `Org proposal "${proposalId}" does not belong to department "${departmentId}"` };
    }
    if (row.status !== 'pending') {
      return { ok: false, error: `Org proposal "${proposalId}" is already "${row.status}" and cannot be dismissed` };
    }
    this.db.prepare("UPDATE rsi_org_proposals SET status = 'dismissed', resolved_at = ? WHERE id = ?").run(Date.now(), proposalId);
    return {
      ok: true,
      proposal: rowToProposal(this.db.prepare('SELECT * FROM rsi_org_proposals WHERE id = ?').get(proposalId) as RawProposalRow)
    };
  }
}
