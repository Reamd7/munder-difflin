/**
 * ShinkaEvolve Cost-Aware Contextual Bandit (UCB1) Router.
 *
 * Online-learns the optimal `(persistent RSI worker, provider, model, rsi_bundle_sha)`
 * combination for each `(archetypeId::techStack)` context from real episode outcomes.
 *
 * Zero Electron imports.
 */
import {
  computeFitnessUtility,
  scoreBanditArmUcb,
  selectBestBanditArm,
  type RsiBanditArmRecord,
  type RsiFitnessVector,
  type RsiWorkerRecord
} from '../../shared/rsiCanary';
import type { SqliteDatabase } from '../db';

interface RawArmRow {
  arm_key: string;
  context_key: string;
  worker_id: string;
  archetype_id: string;
  provider: string;
  model: string;
  bundle_sha: string;
  pulls: number;
  reward_sum: number;
  cost_sum: number;
  last_updated_at: number;
}

function rowToArm(r: RawArmRow): RsiBanditArmRecord {
  return {
    armKey: r.arm_key,
    contextKey: r.context_key,
    workerId: r.worker_id,
    archetypeId: r.archetype_id,
    provider: r.provider,
    model: r.model,
    bundleSha: r.bundle_sha,
    pulls: r.pulls,
    rewardSum: r.reward_sum,
    costSum: r.cost_sum,
    lastUpdatedAt: r.last_updated_at
  };
}

export function makeBanditContextKey(archetypeId: string, techStack = 'general'): string {
  return `${archetypeId.trim().toLowerCase()}::${techStack.trim().toLowerCase()}`;
}

export function makeBanditArmKey(
  contextKey: string,
  workerId: string,
  provider: string,
  model: string,
  bundleSha: string
): string {
  return `${contextKey}::${workerId}::${provider.toLowerCase()}::${model || 'default'}::${bundleSha}`;
}

export class RsiBanditRouter {
  constructor(private readonly db: SqliteDatabase) {}

  listArms(contextKey?: string): RsiBanditArmRecord[] {
    const rows = contextKey
      ? (this.db.prepare('SELECT * FROM rsi_bandit_arms WHERE context_key = ? ORDER BY pulls DESC').all(contextKey) as RawArmRow[])
      : (this.db.prepare('SELECT * FROM rsi_bandit_arms ORDER BY last_updated_at DESC LIMIT 200').all() as RawArmRow[]);
    return rows.map(rowToArm);
  }

  /** Record an observed episode reward and normalized token+latency cost into UCB arm stats. */
  recordOutcome(opts: {
    archetypeId: string;
    techStack?: string;
    workerId: string;
    provider: string;
    model?: string;
    bundleSha: string;
    fitness: RsiFitnessVector;
  }): RsiBanditArmRecord {
    const contextKey = makeBanditContextKey(opts.archetypeId, opts.techStack);
    const model = opts.model ?? '';
    const armKey = makeBanditArmKey(contextKey, opts.workerId, opts.provider, model, opts.bundleSha);
    const reward = computeFitnessUtility(opts.fitness);
    // Normalize cost: 100k tokens ~= 1.0 cost unit, 5 min latency ~= 0.5 cost unit
    const normalizedCost = Number(
      Math.min(3.0, (Math.max(0, opts.fitness.tokensUsed) / 100_000) + (Math.max(0, opts.fitness.latencyMs) / 600_000)).toFixed(4)
    );
    const now = Date.now();

    this.db.prepare(`
      INSERT INTO rsi_bandit_arms (
        arm_key, context_key, worker_id, archetype_id, provider, model, bundle_sha,
        pulls, reward_sum, cost_sum, last_updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)
      ON CONFLICT(arm_key) DO UPDATE SET
        pulls = pulls + 1,
        reward_sum = reward_sum + excluded.reward_sum,
        cost_sum = cost_sum + excluded.cost_sum,
        last_updated_at = excluded.last_updated_at
    `).run(
      armKey,
      contextKey,
      opts.workerId,
      opts.archetypeId,
      opts.provider.toLowerCase(),
      model,
      opts.bundleSha,
      reward,
      normalizedCost,
      now
    );

    const row = this.db.prepare('SELECT * FROM rsi_bandit_arms WHERE arm_key = ?').get(armKey) as RawArmRow;
    return rowToArm(row);
  }

  /**
   * Adjust an existing arm's reward_sum in-place by `(newReward - previousReward)`
   * without double-counting `pulls` or `cost_sum` (used for post-merge human disposition updates).
   */
  adjustOutcomeDelta(opts: {
    archetypeId: string;
    techStack?: string;
    workerId: string;
    provider: string;
    model?: string;
    bundleSha: string;
    previousFitness: RsiFitnessVector;
    nextFitness: RsiFitnessVector;
  }): RsiBanditArmRecord {
    const contextKey = makeBanditContextKey(opts.archetypeId, opts.techStack);
    const model = opts.model ?? '';
    const armKey = makeBanditArmKey(contextKey, opts.workerId, opts.provider, model, opts.bundleSha);
    const existing = this.db.prepare('SELECT * FROM rsi_bandit_arms WHERE arm_key = ?').get(armKey) as RawArmRow | undefined;
    if (!existing) {
      return this.recordOutcome({
        archetypeId: opts.archetypeId,
        techStack: opts.techStack,
        workerId: opts.workerId,
        provider: opts.provider,
        model,
        bundleSha: opts.bundleSha,
        fitness: opts.nextFitness
      });
    }
    const deltaReward = Number((computeFitnessUtility(opts.nextFitness) - computeFitnessUtility(opts.previousFitness)).toFixed(4));
    this.db.prepare(`
      UPDATE rsi_bandit_arms
      SET reward_sum = MAX(0, reward_sum + ?), last_updated_at = ?
      WHERE arm_key = ?
    `).run(deltaReward, Date.now(), armKey);
    const row = this.db.prepare('SELECT * FROM rsi_bandit_arms WHERE arm_key = ?').get(armKey) as RawArmRow;
    return rowToArm(row);
  }

  /**
   * Rank candidate workers for a context using Cost-Aware UCB1.
   * Inherits a soft prior from prior bundle SHAs for the same `(contextKey, workerId, provider, model)`
   * so bundle promotions do not cause total amnesia, and breaks untried ties via `preferredTieBreakerId`.
   */
  recommendWorker(opts: {
    archetypeId: string;
    techStack?: string;
    candidates: readonly RsiWorkerRecord[];
    activeBundleSha?: string;
    preferredTieBreakerId?: string;
  }): { worker: RsiWorkerRecord; ucbScore: number; arm: RsiBanditArmRecord; hasHistory: boolean } | null {
    if (opts.candidates.length === 0) return null;
    const contextKey = makeBanditContextKey(opts.archetypeId, opts.techStack);
    const contextArms = this.listArms(contextKey);
    const existing = new Map(contextArms.map((a) => [a.armKey, a]));

    const arms: RsiBanditArmRecord[] = opts.candidates.map((w) => {
      const sha = opts.activeBundleSha ?? w.rsiBundleSha;
      const key = makeBanditArmKey(contextKey, w.id, w.provider, w.model ?? '', sha);
      const exact = existing.get(key);
      if (exact) return exact;
      // Soft prior from prior bundles of the same worker/provider/model (prevents total amnesia on bundle promotion)
      const priorArms = contextArms.filter(
        (a) => a.workerId === w.id && a.provider === w.provider.toLowerCase() && a.model === (w.model ?? '') && a.pulls > 0
      );
      if (priorArms.length > 0) {
        const totalP = priorArms.reduce((s, a) => s + a.pulls, 0);
        const avgR = priorArms.reduce((s, a) => s + a.rewardSum, 0) / totalP;
        const avgC = priorArms.reduce((s, a) => s + a.costSum, 0) / totalP;
        return {
          armKey: key,
          contextKey,
          workerId: w.id,
          archetypeId: w.archetypeId,
          provider: w.provider,
          model: w.model ?? '',
          bundleSha: sha,
          pulls: 1,
          rewardSum: Number(avgR.toFixed(4)),
          costSum: Number(avgC.toFixed(4)),
          lastUpdatedAt: 0
        };
      }
      return {
        armKey: key,
        contextKey,
        workerId: w.id,
        archetypeId: w.archetypeId,
        provider: w.provider,
        model: w.model ?? '',
        bundleSha: sha,
        pulls: 0,
        rewardSum: 0,
        costSum: 0,
        lastUpdatedAt: 0
      };
    });

    const totalPulls = arms.reduce((acc, a) => acc + a.pulls, 0);
    // If every candidate is completely untried (totalPulls === 0), honor affinity tie-breaker cleanly
    if (totalPulls === 0 && opts.preferredTieBreakerId) {
      const tiedIdx = opts.candidates.findIndex((c) => c.id === opts.preferredTieBreakerId);
      if (tiedIdx >= 0) {
        return {
          worker: opts.candidates[tiedIdx],
          ucbScore: Number.POSITIVE_INFINITY,
          arm: arms[tiedIdx],
          hasHistory: false
        };
      }
    }

    const bestArm = selectBestBanditArm(arms);
    if (!bestArm) return null;
    const worker = opts.candidates.find((c) => c.id === bestArm.workerId) ?? opts.candidates[0];
    return {
      worker,
      ucbScore: scoreBanditArmUcb(bestArm, totalPulls),
      arm: bestArm,
      hasHistory: totalPulls > 0
    };
  }

  /** Render compact markdown summary for `lead-workspace/AGENTS.md`. */
  formatRoutingSummary(limit = 8): string {
    const arms = this.listArms().slice(0, limit);
    if (arms.length === 0) return '_No Bandit telemetry yet — exploration mode active._';
    return arms
      .map((a) => {
        const meanR = a.pulls > 0 ? (a.rewardSum / a.pulls).toFixed(2) : 'n/a';
        const meanC = a.pulls > 0 ? (a.costSum / a.pulls).toFixed(2) : 'n/a';
        return `- \`${a.contextKey}\` → worker \`${a.workerId}\` (${a.provider}${a.model ? `/${a.model}` : ''}, sha=\`${a.bundleSha.slice(0, 8)}\`): pulls=${a.pulls}, avgReward=${meanR}, avgCost=${meanC}`;
      })
      .join('\n');
  }
}
