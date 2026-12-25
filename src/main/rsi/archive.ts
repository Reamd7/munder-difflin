/**
 * DGM Additive Lineage Archive + GEPA Pareto Frontier + SIM Causal Ledger + ShinkaEvolve Novelty Gate.
 *
 * Implements Spec v3 Section 0 (#1, #2, #5):
 *  - `rsi_bundles` stores an additive evolutionary tree (`parent_shas[]`), NEVER greedily
 *    deleting stepping-stone variants.
 *  - Recomputes GEPA multi-objective Pareto ranks (`passRate × toolCalls × humanSteers × humanEditDiffLines`)
 *    whenever a bundle is inserted or updated.
 *  - Samples parent bundles using DGM weighting `ParetoScore × Novelty / (1 + α·children)`.
 *  - Persists every hypothesis, diff fingerprint, dev/holdout delta, and verdict to both
 *    SQLite `rsi_sim_ledger` and append-only `knowledge/sim-ledger.jsonl`.
 *  - Enforces ShinkaEvolve structural diff novelty rejection before burning replay compute.
 *
 * Zero Electron imports.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  assignParetoRanks,
  evaluateNovelty,
  selectDgmParent,
  type RsiBundleRecord,
  type RsiFitnessVector,
  type RsiSimLedgerEntry
} from '../../shared/rsiCanary';
import type { SqliteDatabase } from '../db';
import { RsiCanaryPaths } from './paths';

interface RawBundleRow {
  sha: string;
  parent_shas_json: string;
  department_id: string | null;
  pareto_rank: number;
  children_count: number;
  novelty_score: number;
  fitness_json: string;
  shortcuts_json: string;
  tools_json: string;
  overlays_json: string;
  archetypes_json: string;
  diff_fingerprint: string;
  status: string;
  summary: string;
  created_at: number;
}

interface RawSimRow {
  id: string;
  ts: number;
  parent_bundle_sha: string;
  candidate_bundle_sha: string | null;
  hypothesis: string;
  failure_cluster: string;
  diff_fingerprint: string;
  asset_changes_json: string;
  dev_delta_json: string;
  holdout_delta_json: string | null;
  verdict: string;
  reason: string;
  source_episodes_json: string;
}

const ZERO_FITNESS: RsiFitnessVector = {
  passed: true,
  passRate: 0.5,
  toolCalls: 10,
  humanSteers: 0,
  humanEditDiffLines: 0,
  tokensUsed: 0,
  latencyMs: 0,
  verifyBounces: 0
};

function rowToBundle(r: RawBundleRow): RsiBundleRecord {
  const parseArr = (s: string): string[] => {
    try { const v = JSON.parse(s); return Array.isArray(v) ? v : []; } catch { return []; }
  };
  let fitness: RsiFitnessVector = { ...ZERO_FITNESS };
  try { fitness = { ...ZERO_FITNESS, ...JSON.parse(r.fitness_json) }; } catch { /* ignore */ }
  return {
    sha: r.sha,
    parentShas: parseArr(r.parent_shas_json),
    departmentId: r.department_id ?? null,
    paretoRank: r.pareto_rank,
    childrenCount: r.children_count,
    noveltyScore: r.novelty_score,
    fitness,
    includedShortcuts: parseArr(r.shortcuts_json),
    includedTools: parseArr(r.tools_json),
    includedOverlays: parseArr(r.overlays_json),
    includedArchetypes: parseArr(r.archetypes_json),
    diffFingerprint: r.diff_fingerprint,
    status: (r.status as RsiBundleRecord['status']) || 'active',
    summary: r.summary,
    createdAt: r.created_at
  };
}

function rowToSim(r: RawSimRow): RsiSimLedgerEntry {
  const parse = <T,>(s: string | null, fb: T): T => {
    if (!s) return fb;
    try { return JSON.parse(s) as T; } catch { return fb; }
  };
  return {
    id: r.id,
    ts: r.ts,
    parentBundleSha: r.parent_bundle_sha,
    candidateBundleSha: r.candidate_bundle_sha ?? null,
    hypothesis: r.hypothesis,
    failureCluster: r.failure_cluster,
    diffFingerprint: r.diff_fingerprint,
    assetChanges: parse<string[]>(r.asset_changes_json, []),
    devDelta: parse(r.dev_delta_json, { passRateDelta: 0, toolCallsDelta: 0, humanSteersDelta: 0 }),
    ...(r.holdout_delta_json ? { holdoutDelta: parse(r.holdout_delta_json, undefined) } : {}),
    verdict: r.verdict as RsiSimLedgerEntry['verdict'],
    reason: r.reason,
    sourceEpisodeIds: parse<string[]>(r.source_episodes_json, [])
  };
}

export class RsiEvolutionArchive {
  constructor(
    private readonly db: SqliteDatabase,
    private readonly paths: RsiCanaryPaths
  ) {}

  /** Ensure a `genesis` root bundle exists in the DGM lineage tree. */
  ensureGenesisBundle(): RsiBundleRecord {
    const existing = this.getBundle('genesis');
    if (existing) return existing;
    const genesis: RsiBundleRecord = {
      sha: 'genesis',
      parentShas: [],
      departmentId: null,
      paretoRank: 0,
      childrenCount: 0,
      noveltyScore: 1.0,
      fitness: { ...ZERO_FITNESS },
      includedShortcuts: [],
      includedTools: [],
      includedOverlays: [],
      includedArchetypes: [],
      diffFingerprint: 'genesis',
      status: 'active',
      summary: 'Genesis baseline RSI bundle (no mutations yet)',
      createdAt: Date.now()
    };
    this.upsertBundle(genesis);
    return this.getBundle('genesis')!;
  }

  getBundle(sha: string): RsiBundleRecord | null {
    const row = this.db.prepare('SELECT * FROM rsi_bundles WHERE sha = ?').get(sha) as RawBundleRow | undefined;
    return row ? rowToBundle(row) : null;
  }

  listBundles(filter?: { status?: RsiBundleRecord['status']; departmentId?: string; limit?: number }): RsiBundleRecord[] {
    const lim = filter?.limit ?? 100;
    let rows: RawBundleRow[];
    if (filter?.status && filter?.departmentId) {
      rows = this.db
        .prepare("SELECT * FROM rsi_bundles WHERE status = ? AND (department_id = ? OR department_id IS NULL) ORDER BY pareto_rank ASC, created_at DESC LIMIT ?")
        .all(filter.status, filter.departmentId, lim) as RawBundleRow[];
    } else if (filter?.status) {
      rows = this.db
        .prepare('SELECT * FROM rsi_bundles WHERE status = ? ORDER BY pareto_rank ASC, created_at DESC LIMIT ?')
        .all(filter.status, lim) as RawBundleRow[];
    } else if (filter?.departmentId) {
      rows = this.db
        .prepare('SELECT * FROM rsi_bundles WHERE department_id = ? OR department_id IS NULL ORDER BY pareto_rank ASC, created_at DESC LIMIT ?')
        .all(filter.departmentId, lim) as RawBundleRow[];
    } else {
      rows = this.db
        .prepare('SELECT * FROM rsi_bundles ORDER BY pareto_rank ASC, created_at DESC LIMIT ?')
        .all(lim) as RawBundleRow[];
    }
    return rows.map(rowToBundle);
  }

  /** Persist an explicit active bundle pointer per department so rollbacks stick deterministically. */
  setDepartmentActiveBundle(departmentId: string, sha: string): void {
    this.db.prepare(`
      INSERT INTO kv (key, value, updated_at) VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
    `).run(`rsi.activeBundle.${departmentId}`, JSON.stringify(sha), Date.now());
  }

  getDepartmentActiveBundle(departmentId: string): RsiBundleRecord | null {
    const row = this.db.prepare('SELECT value FROM kv WHERE key = ?').get(`rsi.activeBundle.${departmentId}`) as { value: string } | undefined;
    if (!row) return null;
    try {
      const sha = JSON.parse(row.value) as string;
      const b = this.getBundle(sha);
      return b && b.status === 'active' ? b : null;
    } catch {
      return null;
    }
  }

  /** Insert or update a bundle atomically in a transaction, increment parent counts, and recompute GEPA Pareto ranks. */
  upsertBundle(bundle: RsiBundleRecord): RsiBundleRecord {
    const runTx = this.db.transaction(() => {
      const existed = Boolean(this.getBundle(bundle.sha));
      this.db.prepare(`
        INSERT INTO rsi_bundles (
          sha, parent_shas_json, department_id, pareto_rank, children_count, novelty_score,
          fitness_json, shortcuts_json, tools_json, overlays_json, archetypes_json,
          diff_fingerprint, status, summary, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(sha) DO UPDATE SET
          pareto_rank = excluded.pareto_rank,
          novelty_score = excluded.novelty_score,
          fitness_json = excluded.fitness_json,
          status = excluded.status,
          summary = excluded.summary
      `).run(
        bundle.sha,
        JSON.stringify(bundle.parentShas),
        bundle.departmentId,
        bundle.paretoRank,
        bundle.childrenCount,
        bundle.noveltyScore,
        JSON.stringify(bundle.fitness),
        JSON.stringify(bundle.includedShortcuts),
        JSON.stringify(bundle.includedTools),
        JSON.stringify(bundle.includedOverlays),
        JSON.stringify(bundle.includedArchetypes),
        bundle.diffFingerprint,
        bundle.status,
        bundle.summary,
        bundle.createdAt
      );

      if (!existed && bundle.parentShas.length > 0) {
        const inc = this.db.prepare('UPDATE rsi_bundles SET children_count = children_count + 1 WHERE sha = ?');
        for (const pSha of bundle.parentShas) inc.run(pSha);
      }

      this.recomputeParetoRanks();
    });
    runTx();
    return this.getBundle(bundle.sha)!;
  }

  /** Recompute GEPA non-dominated Pareto ranks across all active/candidate bundles. */
  recomputeParetoRanks(): void {
    const active = this.listBundles({ limit: 500 }).filter((b) => b.status === 'active' || b.status === 'candidate');
    const ranks = assignParetoRanks(active);
    const stmt = this.db.prepare('UPDATE rsi_bundles SET pareto_rank = ? WHERE sha = ?');
    for (const [sha, rank] of ranks.entries()) {
      stmt.run(rank, sha);
    }
  }

  /** Get the current Pareto frontier (rank === 0, active). */
  getParetoFrontier(departmentId?: string): RsiBundleRecord[] {
    return this.listBundles({ status: 'active', departmentId, limit: 100 }).filter((b) => b.paretoRank === 0);
  }

  /** DGM weighted parent sampling: balances Pareto rank, fitness utility, novelty, and child penalty. */
  sampleParentBundle(rng: () => number = Math.random, alpha = 0.75, departmentId?: string): RsiBundleRecord {
    this.ensureGenesisBundle();
    const active = this.listBundles({ status: 'active', departmentId, limit: 200 });
    return selectDgmParent(active, rng, alpha) ?? this.getBundle('genesis')!;
  }

  /** Atomic rollback inside a transaction: mark `badSha` as `rolled_back` and pin department active bundle to `targetSha`. */
  rollbackBundle(
    badSha: string,
    targetSha?: string,
    departmentId?: string
  ): { ok: true; activeBundle: RsiBundleRecord } | { ok: false; error: string } {
    if (badSha === 'genesis') {
      return { ok: false, error: 'Cannot roll back genesis bundle' };
    }
    const bad = this.getBundle(badSha);
    if (!bad) return { ok: false, error: `Bundle "${badSha}" not found` };
    if (departmentId && bad.departmentId && bad.departmentId !== departmentId) {
      return { ok: false, error: `Bundle "${badSha}" does not belong to department "${departmentId}"` };
    }
    const fallbackSha = targetSha || bad.parentShas[0] || 'genesis';
    const target = this.getBundle(fallbackSha);
    if (!target) return { ok: false, error: `Rollback target "${fallbackSha}" not found` };
    if (departmentId && target.departmentId && target.departmentId !== departmentId) {
      return { ok: false, error: `Rollback target "${fallbackSha}" does not belong to department "${departmentId}"` };
    }

    const runTx = this.db.transaction(() => {
      this.db.prepare("UPDATE rsi_bundles SET status = 'rolled_back' WHERE sha = ?").run(badSha);
      this.db.prepare("UPDATE rsi_bundles SET status = 'active' WHERE sha = ?").run(target.sha);
      this.recomputeParetoRanks();
      if (departmentId) {
        this.setDepartmentActiveBundle(departmentId, target.sha);
      }
    });
    runTx();
    return { ok: true, activeBundle: this.getBundle(target.sha)! };
  }

  // ─── ShinkaEvolve Novelty Gate ───────────────────────────────────────────

  checkCandidateNovelty(candidateDiffText: string, threshold = 0.85): {
    novel: boolean;
    noveltyScore: number;
    fingerprint: string;
    maxSimilarity: number;
  } {
    const ledger = this.listSimLedger(200);
    const existingFingerprints = new Set<string>(ledger.map((e) => e.diffFingerprint).filter(Boolean));
    for (const b of this.listBundles({ limit: 200 })) {
      if (b.diffFingerprint) existingFingerprints.add(b.diffFingerprint);
    }
    // Prefer canonical `diffText` persisted in sim-ledger.jsonl for apples-to-apples Jaccard comparison
    const existingTexts: string[] = [];
    const ledgerPath = this.paths.simLedgerFile();
    if (existsSync(ledgerPath)) {
      const lines = readFileSync(ledgerPath, 'utf8').split(/\r?\n/).slice(-200);
      for (const l of lines) {
        if (!l.trim()) continue;
        try {
          const obj = JSON.parse(l) as { eventType?: string; diffText?: string; hypothesis?: string; assetChanges?: string[] };
          if (obj.eventType === 'verdict_update') continue;
          if (typeof obj.diffText === 'string' && obj.diffText.trim()) {
            existingTexts.push(obj.diffText);
          } else if (typeof obj.hypothesis === 'string') {
            existingTexts.push(`${obj.hypothesis}\n${(obj.assetChanges ?? []).join('\n')}`);
          }
        } catch { /* ignore */ }
      }
    }
    if (existingTexts.length === 0) {
      for (const e of ledger) existingTexts.push(`${e.hypothesis}\n${e.assetChanges.join('\n')}`);
    }
    return evaluateNovelty(candidateDiffText, existingTexts, existingFingerprints, threshold);
  }

  // ─── SIM Causal Evolution Ledger ─────────────────────────────────────────

  appendSimLedger(entry: RsiSimLedgerEntry, canonicalDiffText?: string): RsiSimLedgerEntry {
    this.db.prepare(`
      INSERT INTO rsi_sim_ledger (
        id, ts, parent_bundle_sha, candidate_bundle_sha, hypothesis, failure_cluster,
        diff_fingerprint, asset_changes_json, dev_delta_json, holdout_delta_json,
        verdict, reason, source_episodes_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      entry.id,
      entry.ts,
      entry.parentBundleSha,
      entry.candidateBundleSha,
      entry.hypothesis,
      entry.failureCluster,
      entry.diffFingerprint,
      JSON.stringify(entry.assetChanges),
      JSON.stringify(entry.devDelta),
      entry.holdoutDelta ? JSON.stringify(entry.holdoutDelta) : null,
      entry.verdict,
      entry.reason,
      JSON.stringify(entry.sourceEpisodeIds)
    );

    const ledgerPath = this.paths.simLedgerFile();
    mkdirSync(dirname(ledgerPath), { recursive: true });
    appendFileSync(
      ledgerPath,
      JSON.stringify(canonicalDiffText ? { ...entry, diffText: canonicalDiffText } : entry) + '\n',
      'utf8'
    );
    return entry;
  }

  getSimEntry(simId: string): RsiSimLedgerEntry | null {
    const row = this.db.prepare('SELECT * FROM rsi_sim_ledger WHERE id = ?').get(simId) as RawSimRow | undefined;
    return row ? rowToSim(row) : null;
  }

  listSimLedger(limit = 50): RsiSimLedgerEntry[] {
    const rows = this.db
      .prepare('SELECT * FROM rsi_sim_ledger ORDER BY ts DESC LIMIT ?')
      .all(limit) as RawSimRow[];
    return rows.map(rowToSim);
  }

  updateSimVerdict(
    simId: string,
    verdict: RsiSimLedgerEntry['verdict'],
    reason: string,
    candidateBundleSha?: string | null
  ): RsiSimLedgerEntry | null {
    const row = this.db.prepare('SELECT * FROM rsi_sim_ledger WHERE id = ?').get(simId) as RawSimRow | undefined;
    if (!row) return null;
    this.db.prepare(`
      UPDATE rsi_sim_ledger
      SET verdict = ?, reason = ?, candidate_bundle_sha = COALESCE(?, candidate_bundle_sha)
      WHERE id = ?
    `).run(verdict, reason, candidateBundleSha ?? null, simId);
    const updated = rowToSim(this.db.prepare('SELECT * FROM rsi_sim_ledger WHERE id = ?').get(simId) as RawSimRow);
    // Keep append-only sim-ledger.jsonl synchronized with SQLite verdict transition
    const ledgerPath = this.paths.simLedgerFile();
    mkdirSync(dirname(ledgerPath), { recursive: true });
    appendFileSync(ledgerPath, JSON.stringify({ ...updated, eventType: 'verdict_update', updatedAt: Date.now() }) + '\n', 'utf8');
    return updated;
  }
}
