/**
 * Shared types, validation, and pure algorithmic kernels for `department_rsi_canary`.
 *
 * Implements the zero-Electron shared layer for Spec v3:
 *  - Hard Canary isolation types (`DepartmentExecutionMode`, `RsiCanaryConfig`, `RsiWorkerRecord`)
 *  - Global Shared Worktree Pool (`1 Writer + N Readers`) & mount records
 *  - Meta-Harness / GEPA Pareto dominance & ranking
 *  - Darwin Gödel Machine (DGM) lineage weighting + SIM ledger records
 *  - ShinkaEvolve structural diff fingerprinting & novelty rejection
 *  - Cost-Aware Contextual Bandit (UCB) routing
 *  - ReasoningBank empirical rent-paying pruning
 *  - OrgAdvisor role-split / coalescing detection
 *
 * Zero Electron / Node / React imports. Safe in main, preload, renderer, and `node:test`.
 */

export type DepartmentExecutionMode = 'standard' | 'rsi_canary';
export type AgentVisibility = 'floor' | 'dept_private';
export type WorktreeMountAccess = 'rw' | 'ro';
export type RsiAutonomyLevel =
  | 'L0_observe'
  | 'L1_propose_hitl'
  | 'L2_preflight_and_tools'
  | 'L3_org_autoevolve';

export type RsiTier1Provider = 'claude' | 'codex' | 'antigravity';
export const RSI_TIER1_PROVIDERS: readonly RsiTier1Provider[] = ['claude', 'codex', 'antigravity'];
export const RSI_TIER1_PROVIDER_SET: ReadonlySet<string> = new Set<string>([
  'claude',
  'codex',
  'antigravity',
  'agy'
]);

export interface RsiNodeBinding {
  /** 'local' or RemoteMachineRow.id */
  nodeId: string;
  /** Read-only clean baseline checkout path on this machine (NEVER written directly by workers) */
  baselinePath: string;
  baseBranchOverride?: string;
}

export interface RsiLogicalRepo {
  repoId: string;
  displayName: string;
  baseBranch: string;
  nodeBindings: RsiNodeBinding[];
}

export interface RsiDepartmentComputePool {
  /** Allowed node IDs, e.g. ['local', 'mac-studio'] */
  allowedNodeIds: string[];
  maxConcurrentWorkers: number;
  maxWorkersPerNode?: Record<string, number>;
  /** Defaults to Tier-1 JSONL+Hook engines: ['claude', 'codex', 'antigravity'] */
  allowedProviders?: string[];
  dailyTokenCap?: number;
}

export interface RsiCanaryConfig {
  worktreePolicy: 'strict';
  gitSyncTransport: 'git_bundle';
  computePool: RsiDepartmentComputePool;
  repoMatrix: RsiLogicalRepo[];
  autonomyLevel: RsiAutonomyLevel;
}

/** Global shared worktree pool entity (enforces 1 Writer + N Readers lock). */
export interface RsiGlobalWorktreeRecord {
  id: string;
  departmentId: string;
  repoId: string;
  nodeId: string;
  physicalPath: string;
  branch: string;
  baseSha: string;
  writerWorkerId: string | null;
  readerWorkerIds: string[];
  status: 'active' | 'idle_reusable' | 'archived';
  createdAt: number;
  updatedAt: number;
}

export interface RsiWorktreeMount {
  worktreeId: string;
  repoId: string;
  alias: string;
  access: WorktreeMountAccess;
  linkPath: string;
  physicalPath: string;
  branch: string;
  baseSha: string;
}

export interface RsiWorkerAffinity {
  solvedCount: number;
  firstPassRate: number;
  humanSteerRate: number;
  avgToolCalls: number;
  topProblemTags: string[];
  lastActiveAt: number;
}

export type RsiWorkerStatus = 'idle' | 'working' | 'sleeping' | 'archived';

/** Department-private persistent RSI employee (hidden from God & global floor). */
export interface RsiWorkerRecord {
  id: string;
  departmentId: string;
  visibility: 'dept_private';
  archetypeId: string;
  displayName: string;
  /** Non-null when this employee is a parallel replica of a primary employee. */
  replicaOf: string | null;
  nodeId: string;
  provider: string;
  model?: string;
  mounts: RsiWorktreeMount[];
  rsiBundleSha: string;
  affinity: RsiWorkerAffinity;
  status: RsiWorkerStatus;
  createdAt: number;
  updatedAt: number;
}

// ─── ASI Traces, Signals & Outcomes ──────────────────────────────────────────

export type RsiEpisodeSplit = 'dev' | 'private_holdout' | 'ood';
export type RsiTaskDeterminism = 'deterministic_local' | 'open_interactive';
export type RsiSignalOrigin = 'human_direct' | 'machine_injected' | 'external_webhook' | 'hook_event';
export type RsiProvenanceTrust = 'trusted_human' | 'internal_host' | 'untrusted_external';

export interface RsiHumanSignal {
  ts: number;
  origin: RsiSignalOrigin;
  trust: RsiProvenanceTrust;
  kind: 'prompt' | 'steer' | 'hold' | 'approve' | 'reject' | 'merge_edit' | 'tool_blocked';
  text?: string;
  toolName?: string;
  metadata?: Record<string, unknown>;
}

export interface RsiVerifyOutputRecord {
  repoId: string;
  command: string;
  passed: boolean;
  exitCode: number | null;
  durationMs: number;
  stdoutTail: string;
  stderrTail: string;
  maskedReason?: string | null;
}

export interface RsiFitnessVector {
  passed: boolean;
  passRate: number;            // [0, 1]
  toolCalls: number;
  humanSteers: number;
  humanEditDiffLines: number;
  tokensUsed: number;
  latencyMs: number;
  verifyBounces: number;
  mutationKillRate?: number;   // [0, 1] when Mutation Testing ran
}

export interface RsiEpisodeRecord {
  id: string;
  departmentId: string;
  workerId: string;
  archetypeId: string;
  taskId: string;
  taskTitle: string;
  problemTags: string[];
  determinism: RsiTaskDeterminism;
  split: RsiEpisodeSplit;
  provider: string;
  model: string;
  cliVersion: string;
  rsiBundleSha: string;
  baseShaByRepo: Record<string, string>;
  provenance: RsiProvenanceTrust;
  traceDir: string;
  fitness: RsiFitnessVector;
  createdAt: number;
}

// ─── Knowledge Assets (ReasoningBank Shortcuts + Alita-G MCP Box Tools) ──────

export interface RsiAssetStats {
  triggered: number;
  followed: number;
  stepsSavedTotal: number;
  humanAccepted: number;
  humanRejected: number;
  lastTriggeredAt: number;
}

export interface RsiShortcutAsset {
  id: string;
  version: number;
  archetypeId: string;
  techStack: string;
  engine: string;
  title: string;
  triggerPattern: string;
  antiPattern: string;
  recommendedPath: string;
  sourceEpisodeIds: string[];
  tokenCostEstimate: number;
  stats: RsiAssetStats;
  status: 'active' | 'shadow' | 'pruned';
  createdAt: number;
}

export interface RsiToolAsset {
  id: string;
  version: number;
  archetypeId: string;
  techStack: string;
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  /** Relative file inside knowledge/tools/<id>@v<version>/ */
  entryFile: string;
  testFile: string;
  kind: 'script' | 'mcp_stdio';
  sourceEpisodeIds: string[];
  stats: RsiAssetStats;
  status: 'active' | 'shadow' | 'pruned';
  createdAt: number;
}

// ─── DGM Lineage Bundle + SIM Causal Ledger ──────────────────────────────────

export interface RsiBundleRecord {
  sha: string;
  parentShas: string[];
  departmentId: string | null;
  paretoRank: number;
  childrenCount: number;
  noveltyScore: number;
  fitness: RsiFitnessVector;
  includedShortcuts: string[];     // "<id>@v<n>"
  includedTools: string[];         // "<id>@v<n>"
  includedOverlays: string[];      // "<repoId>"
  includedArchetypes: string[];    // "<archetypeId>"
  diffFingerprint: string;
  status: 'active' | 'candidate' | 'rolled_back' | 'rejected';
  summary: string;
  createdAt: number;
}

export type RsiSimVerdict =
  | 'promoted'
  | 'pending_hitl'
  | 'rejected_novelty'
  | 'rejected_pareto'
  | 'rejected_holdout'
  | 'rejected_cheat'
  | 'rejected_spike'
  | 'rejected_human'
  | 'rolled_back';

export interface RsiSimLedgerEntry {
  id: string;
  ts: number;
  parentBundleSha: string;
  candidateBundleSha: string | null;
  hypothesis: string;
  failureCluster: string;
  diffFingerprint: string;
  assetChanges: string[];
  devDelta: {
    passRateDelta: number;
    toolCallsDelta: number;
    humanSteersDelta: number;
  };
  holdoutDelta?: {
    passRateDelta: number;
    mutationKillRateDelta?: number;
  };
  verdict: RsiSimVerdict;
  reason: string;
  sourceEpisodeIds: string[];
}

// ─── Contextual Bandit (UCB) + OrgAdvisor ────────────────────────────────────

export interface RsiBanditArmRecord {
  armKey: string;           // "<contextKey>::<workerId>::<provider>::<model>::<bundleSha>"
  contextKey: string;       // "<archetypeId>::<techStack>"
  workerId: string;
  archetypeId: string;
  provider: string;
  model: string;
  bundleSha: string;
  pulls: number;
  rewardSum: number;
  costSum: number;
  lastUpdatedAt: number;
}

export type RsiOrgProposalKind = 'role_split' | 'spawn_replica' | 'coalesce_workers';

export interface RsiOrgProposal {
  id: string;
  departmentId: string;
  kind: RsiOrgProposalKind;
  targetWorkerId: string;
  secondaryWorkerId?: string | null;
  proposedArchetypes: string[];
  proposedNodeId?: string;
  evidence: {
    episodeCount: number;
    distinctTagClusters: number;
    humanSteerRate: number;
    avgToolCalls: number;
    compactCount: number;
    queueDepth?: number;
  };
  rationale: string;
  status: 'pending' | 'applied' | 'dismissed';
  createdAt: number;
  resolvedAt?: number | null;
}

// ─── Validation Helpers (Fail-Closed) ────────────────────────────────────────

const VALID_AUTONOMY: ReadonlySet<string> = new Set<RsiAutonomyLevel>([
  'L0_observe',
  'L1_propose_hitl',
  'L2_preflight_and_tools',
  'L3_org_autoevolve'
]);

const VALID_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

export function isTier1RsiProvider(provider?: string | null): boolean {
  if (!provider) return false;
  return RSI_TIER1_PROVIDER_SET.has(provider.trim().toLowerCase());
}

export function validateRsiCanaryConfig(
  raw: unknown,
  deptId = 'department'
): { ok: true; value: RsiCanaryConfig } | { ok: false; error: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: `${deptId}: rsiCanary config must be an object` };
  }
  const obj = raw as Record<string, unknown>;
  if (obj.worktreePolicy !== undefined && obj.worktreePolicy !== 'strict') {
    return { ok: false, error: `${deptId}: rsiCanary.worktreePolicy must be "strict"` };
  }
  if (obj.gitSyncTransport !== undefined && obj.gitSyncTransport !== 'git_bundle') {
    return { ok: false, error: `${deptId}: rsiCanary.gitSyncTransport must be "git_bundle"` };
  }
  const autonomyLevel = (typeof obj.autonomyLevel === 'string' && obj.autonomyLevel.trim())
    ? obj.autonomyLevel.trim()
    : 'L1_propose_hitl';
  if (!VALID_AUTONOMY.has(autonomyLevel)) {
    return { ok: false, error: `${deptId}: invalid rsiCanary.autonomyLevel "${autonomyLevel}"` };
  }

  // Compute pool
  const cpRaw = obj.computePool;
  if (!cpRaw || typeof cpRaw !== 'object' || Array.isArray(cpRaw)) {
    return { ok: false, error: `${deptId}: rsiCanary.computePool is required` };
  }
  const cp = cpRaw as Record<string, unknown>;
  if (!Array.isArray(cp.allowedNodeIds) || cp.allowedNodeIds.length === 0) {
    return { ok: false, error: `${deptId}: computePool.allowedNodeIds must be a non-empty array` };
  }
  const allowedNodeIds = Array.from(
    new Set(
      cp.allowedNodeIds
        .filter((x): x is string => typeof x === 'string' && Boolean(x.trim()))
        .map((x) => x.trim())
    )
  );
  if (allowedNodeIds.length === 0) {
    return { ok: false, error: `${deptId}: computePool.allowedNodeIds contains no valid node IDs` };
  }
  if (
    typeof cp.maxConcurrentWorkers !== 'number' ||
    !Number.isInteger(cp.maxConcurrentWorkers) ||
    cp.maxConcurrentWorkers < 1 ||
    cp.maxConcurrentWorkers > 64
  ) {
    return { ok: false, error: `${deptId}: computePool.maxConcurrentWorkers must be an integer between 1 and 64` };
  }

  let maxWorkersPerNode: Record<string, number> | undefined;
  if (cp.maxWorkersPerNode !== undefined && cp.maxWorkersPerNode !== null) {
    if (typeof cp.maxWorkersPerNode !== 'object' || Array.isArray(cp.maxWorkersPerNode)) {
      return { ok: false, error: `${deptId}: computePool.maxWorkersPerNode must be an object` };
    }
    maxWorkersPerNode = {};
    for (const [k, v] of Object.entries(cp.maxWorkersPerNode as Record<string, unknown>)) {
      if (typeof v !== 'number' || !Number.isInteger(v) || v < 1 || v > 64) {
        return { ok: false, error: `${deptId}: maxWorkersPerNode["${k}"] must be an integer 1..64` };
      }
      maxWorkersPerNode[k.trim()] = v;
    }
  }

  let allowedProviders: string[] | undefined;
  if (cp.allowedProviders !== undefined) {
    if (!Array.isArray(cp.allowedProviders)) {
      return { ok: false, error: `${deptId}: computePool.allowedProviders must be an array` };
    }
    allowedProviders = Array.from(
      new Set(
        cp.allowedProviders
          .filter((p): p is string => typeof p === 'string' && Boolean(p.trim()))
          .map((p) => p.trim().toLowerCase())
      )
    );
    for (const p of allowedProviders) {
      if (!isTier1RsiProvider(p)) {
        return {
          ok: false,
          error: `${deptId}: provider "${p}" is not a Tier-1 RSI engine (allowed: claude, codex, antigravity)`
        };
      }
    }
    if (allowedProviders.length === 0) allowedProviders = [...RSI_TIER1_PROVIDERS];
  }

  let dailyTokenCap: number | undefined;
  if (cp.dailyTokenCap !== undefined && cp.dailyTokenCap !== null) {
    if (typeof cp.dailyTokenCap !== 'number' || !Number.isInteger(cp.dailyTokenCap) || cp.dailyTokenCap < 0) {
      return { ok: false, error: `${deptId}: computePool.dailyTokenCap must be a non-negative integer` };
    }
    if (cp.dailyTokenCap > 0) dailyTokenCap = cp.dailyTokenCap;
  }

  // Repo matrix
  if (!Array.isArray(obj.repoMatrix) || obj.repoMatrix.length === 0) {
    return { ok: false, error: `${deptId}: rsiCanary.repoMatrix must contain at least one logical repo` };
  }
  const seenRepoIds = new Set<string>();
  const repoMatrix: RsiLogicalRepo[] = [];
  for (const rRaw of obj.repoMatrix) {
    if (!rRaw || typeof rRaw !== 'object' || Array.isArray(rRaw)) {
      return { ok: false, error: `${deptId}: each repoMatrix entry must be an object` };
    }
    const r = rRaw as Record<string, unknown>;
    const repoId = typeof r.repoId === 'string' ? r.repoId.trim() : '';
    const displayName = typeof r.displayName === 'string' && r.displayName.trim() ? r.displayName.trim() : repoId;
    const baseBranch = typeof r.baseBranch === 'string' && r.baseBranch.trim() ? r.baseBranch.trim() : 'main';
    if (!repoId || !VALID_ID_RE.test(repoId)) {
      return { ok: false, error: `${deptId}: invalid repoId "${repoId}"` };
    }
    if (seenRepoIds.has(repoId)) {
      return { ok: false, error: `${deptId}: duplicate repoId "${repoId}" in repoMatrix` };
    }
    seenRepoIds.add(repoId);
    if (!Array.isArray(r.nodeBindings) || r.nodeBindings.length === 0) {
      return { ok: false, error: `${deptId}: repo "${repoId}" must declare at least one nodeBinding` };
    }
    const seenNodes = new Set<string>();
    const nodeBindings: RsiNodeBinding[] = [];
    for (const bRaw of r.nodeBindings) {
      if (!bRaw || typeof bRaw !== 'object' || Array.isArray(bRaw)) {
        return { ok: false, error: `${deptId}: repo "${repoId}" nodeBinding must be an object` };
      }
      const b = bRaw as Record<string, unknown>;
      const nodeId = typeof b.nodeId === 'string' ? b.nodeId.trim() : '';
      const baselinePath = typeof b.baselinePath === 'string' ? b.baselinePath.trim() : '';
      if (!nodeId) return { ok: false, error: `${deptId}: repo "${repoId}" binding missing nodeId` };
      if (!baselinePath) return { ok: false, error: `${deptId}: repo "${repoId}" binding on "${nodeId}" missing baselinePath` };
      if (seenNodes.has(nodeId)) {
        return { ok: false, error: `${deptId}: repo "${repoId}" has duplicate binding for node "${nodeId}"` };
      }
      seenNodes.add(nodeId);
      const baseBranchOverride = typeof b.baseBranchOverride === 'string' && b.baseBranchOverride.trim()
        ? b.baseBranchOverride.trim()
        : undefined;
      nodeBindings.push({
        nodeId,
        baselinePath,
        ...(baseBranchOverride ? { baseBranchOverride } : {})
      });
    }
    repoMatrix.push({ repoId, displayName, baseBranch, nodeBindings });
  }

  return {
    ok: true,
    value: {
      worktreePolicy: 'strict',
      gitSyncTransport: 'git_bundle',
      computePool: {
        allowedNodeIds,
        maxConcurrentWorkers: cp.maxConcurrentWorkers,
        ...(maxWorkersPerNode && Object.keys(maxWorkersPerNode).length ? { maxWorkersPerNode } : {}),
        allowedProviders: allowedProviders ?? [...RSI_TIER1_PROVIDERS],
        ...(dailyTokenCap ? { dailyTokenCap } : {})
      },
      repoMatrix,
      autonomyLevel: autonomyLevel as RsiAutonomyLevel
    }
  };
}

// ─── Pure Algorithmic Kernels (Spec v3 Section 0) ────────────────────────────

/**
 * 1. GEPA / Meta-Harness Pareto Dominance:
 * `a` Pareto-dominates `b` across (maximize passRate, minimize toolCalls, minimize humanSteers, minimize humanEditDiffLines).
 */
export function paretoDominates(a: RsiFitnessVector, b: RsiFitnessVector): boolean {
  const gePass = a.passRate >= b.passRate - 1e-6;
  const leTools = a.toolCalls <= b.toolCalls;
  const leSteers = a.humanSteers <= b.humanSteers;
  const leEdits = a.humanEditDiffLines <= b.humanEditDiffLines;
  if (!(gePass && leTools && leSteers && leEdits)) return false;
  return (
    a.passRate > b.passRate + 1e-6 ||
    a.toolCalls < b.toolCalls ||
    a.humanSteers < b.humanSteers ||
    a.humanEditDiffLines < b.humanEditDiffLines
  );
}

/** Assign non-dominated sorting Pareto ranks (0 = Pareto frontier, 1 = second shell, ...). */
export function assignParetoRanks<T extends { sha: string; fitness: RsiFitnessVector }>(
  candidates: readonly T[]
): Map<string, number> {
  const remaining = [...candidates];
  const ranks = new Map<string, number>();
  let rank = 0;
  while (remaining.length > 0) {
    const frontier: T[] = [];
    for (const c of remaining) {
      const dominated = remaining.some((other) => other.sha !== c.sha && paretoDominates(other.fitness, c.fitness));
      if (!dominated) frontier.push(c);
    }
    if (frontier.length === 0) {
      for (const c of remaining) ranks.set(c.sha, rank);
      break;
    }
    const frontierSet = new Set(frontier.map((f) => f.sha));
    for (const f of frontier) ranks.set(f.sha, rank);
    for (let i = remaining.length - 1; i >= 0; i--) {
      if (frontierSet.has(remaining[i].sha)) remaining.splice(i, 1);
    }
    rank += 1;
  }
  return ranks;
}

/** Scalarized utility helper for ranking within a Pareto shell or computing Bandit reward. */
export function computeFitnessUtility(f: RsiFitnessVector): number {
  const passTerm = f.passRate * 1.0;
  const stepPenalty = Math.min(0.4, f.toolCalls * 0.008);
  const steerPenalty = Math.min(0.4, f.humanSteers * 0.12);
  const editPenalty = Math.min(0.25, f.humanEditDiffLines * 0.004);
  const mutationBonus = typeof f.mutationKillRate === 'number' ? f.mutationKillRate * 0.15 : 0;
  return Number(Math.max(0, Math.min(1.5, passTerm + mutationBonus - stepPenalty - steerPenalty - editPenalty)).toFixed(4));
}

/**
 * 2. Darwin Gödel Machine (DGM) weighted parent sampling:
 *   weight(b) = (ParetoScore(b) * max(0.1, noveltyScore)) / (1 + alpha * childrenCount)
 */
export function computeDgmParentWeight(
  bundle: Pick<RsiBundleRecord, 'paretoRank' | 'childrenCount' | 'noveltyScore' | 'fitness'>,
  alpha = 0.75
): number {
  const rankFactor = 1 / (1 + Math.max(0, bundle.paretoRank));
  const util = Math.max(0.05, computeFitnessUtility(bundle.fitness));
  const novelty = Math.max(0.1, Number.isFinite(bundle.noveltyScore) ? bundle.noveltyScore : 1.0);
  const childPenalty = 1 + Math.max(0, alpha) * Math.max(0, bundle.childrenCount);
  return Number(((rankFactor * util * novelty) / childPenalty).toFixed(6));
}

export function selectDgmParent(
  bundles: readonly RsiBundleRecord[],
  rng: () => number = Math.random,
  alpha = 0.75
): RsiBundleRecord | null {
  const eligible = bundles.filter((b) => b.status === 'active' || b.status === 'candidate');
  if (eligible.length === 0) return null;
  const weights = eligible.map((b) => computeDgmParentWeight(b, alpha));
  const total = weights.reduce((acc, w) => acc + w, 0);
  if (total <= 0) return eligible[0];
  let roll = Math.max(0, Math.min(0.999999, rng())) * total;
  for (let i = 0; i < eligible.length; i++) {
    roll -= weights[i];
    if (roll <= 0) return eligible[i];
  }
  return eligible[eligible.length - 1];
}

/**
 * 3. ShinkaEvolve Structural Diff Fingerprinting & Novelty Rejection:
 * Normalizes whitespace/comments/numbers while preserving Unicode letters & CJK character
 * bigrams so both English and non-ASCII/CJK proposals produce distinct fingerprints.
 */
export function extractStructuralTokens(text: string): Set<string> {
  const cleaned = String(text ?? '')
    .toLowerCase()
    .replace(/(^|[^:])\/\/.*$/gm, '$1')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\b\d+\b/g, '#');
  const shingles = new Set<string>();
  // Extract Latin/numeric/identifier words
  const asciiWords = cleaned.match(/[a-z0-9_#-]{2,}/g) ?? [];
  for (let i = 0; i < asciiWords.length; i++) {
    shingles.add(asciiWords[i]);
    if (i + 1 < asciiWords.length) shingles.add(`${asciiWords[i]}_${asciiWords[i + 1]}`);
  }
  // Extract CJK / non-ASCII script character bigrams so Chinese/Japanese/Korean proposals never collapse to empty
  const nonAsciiRuns = cleaned.match(/[^\x00-\x7F]+/g) ?? [];
  for (const rawRun of nonAsciiRuns) {
    const run = rawRun.replace(/[^\p{L}]+/gu, '');
    if (!run) continue;
    const chars = [...run];
    if (chars.length === 1) {
      shingles.add(`u:${chars[0]}`);
    } else {
      for (let i = 0; i < chars.length - 1; i++) {
        shingles.add(`u:${chars[i]}${chars[i + 1]}`);
      }
    }
  }
  return shingles;
}

export function jaccardSimilarity(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  if (a.size === 0 && b.size === 0) return 1;
  if (a.size === 0 || b.size === 0) return 0;
  let inter = 0;
  for (const tok of a) {
    if (b.has(tok)) inter += 1;
  }
  const union = a.size + b.size - inter;
  return union > 0 ? inter / union : 0;
}

/** Deterministic FNV-1a 64-bit hex fingerprint (no Node crypto import needed in shared). */
export function computeStructuralDiffFingerprint(text: string): string {
  const tokens = [...extractStructuralTokens(text)].sort().join('|');
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < tokens.length; i++) {
    const ch = tokens.charCodeAt(i);
    h1 ^= ch;
    h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 ^= ch + (i & 0xff);
    h2 = Math.imul(h2, 0x85ebca6b) >>> 0;
  }
  return `${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}`;
}

export function evaluateNovelty(
  candidateText: string,
  existingTexts: readonly string[],
  existingFingerprints: ReadonlySet<string>,
  similarityThreshold = 0.85
): { novel: boolean; noveltyScore: number; fingerprint: string; maxSimilarity: number } {
  const fingerprint = computeStructuralDiffFingerprint(candidateText);
  if (existingFingerprints.has(fingerprint)) {
    return { novel: false, noveltyScore: 0, fingerprint, maxSimilarity: 1 };
  }
  const candTokens = extractStructuralTokens(candidateText);
  let maxSim = 0;
  for (const prev of existingTexts) {
    const sim = jaccardSimilarity(candTokens, extractStructuralTokens(prev));
    if (sim > maxSim) maxSim = sim;
  }
  const noveltyScore = Number(Math.max(0, 1 - maxSim).toFixed(4));
  return {
    novel: maxSim < similarityThreshold,
    noveltyScore,
    fingerprint,
    maxSimilarity: Number(maxSim.toFixed(4))
  };
}

/**
 * 4. ShinkaEvolve Cost-Aware Contextual Bandit (UCB1):
 * Balances expected net reward (utility - costWeight * normalizedCost) + exploration bonus.
 */
export function scoreBanditArmUcb(
  arm: Pick<RsiBanditArmRecord, 'pulls' | 'rewardSum' | 'costSum'>,
  totalContextPulls: number,
  opts: { explorationC?: number; costWeight?: number } = {}
): number {
  const c = opts.explorationC ?? 0.6;
  const costW = opts.costWeight ?? 0.15;
  if (arm.pulls <= 0) {
    // True UCB1: untried arms always get priority exploration over tried arms
    return Number.POSITIVE_INFINITY;
  }
  const meanReward = arm.rewardSum / arm.pulls;
  const meanCost = arm.costSum / arm.pulls;
  const nTotal = Math.max(1, totalContextPulls);
  const bonus = c * Math.sqrt(Math.log(nTotal + 1) / arm.pulls);
  return Number((meanReward - costW * meanCost + bonus).toFixed(6));
}

export function selectBestBanditArm(
  arms: readonly RsiBanditArmRecord[],
  opts: { explorationC?: number; costWeight?: number } = {}
): RsiBanditArmRecord | null {
  if (arms.length === 0) return null;
  const totalPulls = arms.reduce((acc, a) => acc + Math.max(0, a.pulls), 0);
  let best = arms[0];
  let bestScore = scoreBanditArmUcb(best, totalPulls, opts);
  for (let i = 1; i < arms.length; i++) {
    const s = scoreBanditArmUcb(arms[i], totalPulls, opts);
    if (s > bestScore) {
      bestScore = s;
      best = arms[i];
    }
  }
  return best;
}

/**
 * 5. ReasoningBank Rent-Paying Test (Empirical Ablation / Pruning):
 * Evaluates whether an active shortcut/tool justifies its prompt token rent.
 */
export function evaluateAssetRent(
  stats: RsiAssetStats,
  tokenCostEstimate: number,
  opts: { minTriggers?: number } = {}
): { keep: boolean; netScore: number; reason: string } {
  const minTriggers = opts.minTriggers ?? 5;
  if (stats.triggered < minTriggers) {
    return { keep: true, netScore: 0, reason: `warmup (${stats.triggered}/${minTriggers} triggers)` };
  }
  const followRate = stats.followed / Math.max(1, stats.triggered);
  const avgStepsSaved = stats.stepsSavedTotal / Math.max(1, stats.followed || 1);
  const humanTotal = stats.humanAccepted + stats.humanRejected;
  const rejectRate = humanTotal > 0 ? stats.humanRejected / humanTotal : 0;
  const tokenRent = Math.max(1, tokenCostEstimate) / 250;
  const netScore = Number(((followRate * avgStepsSaved * 2.0) - (rejectRate * 3.0) - (tokenRent * 0.25)).toFixed(4));
  if (rejectRate >= 0.5 && humanTotal >= 3) {
    return { keep: false, netScore, reason: `high human rejection rate (${(rejectRate * 100).toFixed(0)}%)` };
  }
  if (followRate < 0.15 && stats.triggered >= minTriggers) {
    return { keep: false, netScore, reason: `ignored by agents (followRate=${(followRate * 100).toFixed(0)}%)` };
  }
  if (netScore <= 0) {
    return { keep: false, netScore, reason: `negative net value per context token (${netScore})` };
  }
  return { keep: true, netScore, reason: `rent paid (netScore=${netScore})` };
}

/**
 * 6. Adversarial Anti-Reward-Hacking Spike Detector:
 * Flags implausible single-step jumps on deterministic benchmarks for mandatory audit/holdout re-check.
 */
export function detectAnomalousSpike(
  baseline: RsiFitnessVector,
  candidate: RsiFitnessVector,
  opts: { maxPassJump?: number; minStepDropRatio?: number } = {}
): { anomalous: boolean; reason: string | null } {
  const maxPassJump = opts.maxPassJump ?? 0.45;
  const minStepDropRatio = opts.minStepDropRatio ?? 0.25;
  const passJump = candidate.passRate - baseline.passRate;
  if (passJump > maxPassJump && baseline.toolCalls >= 6 && candidate.toolCalls <= baseline.toolCalls * minStepDropRatio) {
    return {
      anomalous: true,
      reason: `Suspicious spike: passRate jumped +${(passJump * 100).toFixed(0)}% while toolCalls collapsed ${baseline.toolCalls} -> ${candidate.toolCalls}`
    };
  }
  if (candidate.passRate >= 0.99 && typeof candidate.mutationKillRate === 'number' && candidate.mutationKillRate < 0.25) {
    return {
      anomalous: true,
      reason: `Shallow-test warning: passRate=${(candidate.passRate * 100).toFixed(0)}% but mutationKillRate=${(candidate.mutationKillRate * 100).toFixed(0)}%`
    };
  }
  return { anomalous: false, reason: null };
}
