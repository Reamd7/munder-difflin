/**
 * Multi-level org hierarchy, departments, worktree grouping, role pooling,
 * task/sub-task trees, governance boundaries, and validation helpers.
 *
 * Orthogonal axes (explicitly decoupled):
 *   1. Repo / Worktree  — where code lives (`cwd`, `.worktrees/<name>`, `baseBranch`)
 *   2. Organization     — boss (`root`) -> direct reports + departments (`lead` + members/pools)
 *   3. Tasks / Subtasks — `HiveTask.parentId` roll-up without auto-closing parent cards
 *
 * Zero Electron / React imports. Safe in main, preload, renderer, and `node:test`.
 */

import {
  validateRsiCanaryConfig,
  type AgentVisibility,
  type DepartmentExecutionMode,
  type RsiCanaryConfig
} from './rsiCanary';

export type AgentTier = 'root' | 'lead' | 'member' | 'temp' | 'rsi_worker';
const VALID_TIERS: ReadonlySet<string> = new Set<AgentTier>(['root', 'lead', 'member', 'temp', 'rsi_worker']);

export interface HiveLeadConfig {
  defaultChildProvider?: string;
  defaultChildModel?: string;
  maxConcurrentChildren?: number;
  childTokenCap?: number;
}

export interface HiveDepartment {
  id: string;
  name: string;
  /** Optional organizational summary / charter (machine- and repo-agnostic). */
  description?: string;
  /** Agent ID of the department's Router / Lead. */
  leadId?: string;
  /** Optional single-repo advisory path (leave unset for cross-machine or multi-repo departments; each agent owns its own cwd). */
  repoPath?: string;
  /** Optional ordered list of local repository paths governed by this single department (multi-repo teams). */
  repoPaths?: string[];
  /** Optional preset template identifier that provisioned this department (e.g. 'agentic-sdlc'). */
  presetId?: string;
  /** Optional preset tier (e.g. 'lightweight' | 'standard'). */
  presetTier?: string;
  /** Optional advisory base branch for single-repo worktree conventions. */
  baseBranch?: string;
  /** Optional worktree directory prefix convention (e.g. 'cli-', 'web-', 'nsh-'). */
  worktreePrefix?: string;
  /** Advisory write-scope globs (e.g. ['rust-cli/**']). */
  writeScopes?: string[];
  /** Default engine/model/concurrency policy for children in this department. */
  childDefaults?: HiveLeadConfig;
  /** Execution mode firewall: 'standard' (default, 100% untouched by RSI) vs 'rsi_canary'. */
  executionMode?: DepartmentExecutionMode;
  /** Canary compute pool, logical repo matrix, strict worktree policy (only when executionMode === 'rsi_canary'). */
  rsiCanary?: RsiCanaryConfig;
}

export interface OrgAgentLike {
  id: string;
  name: string;
  cwd?: string;
  project?: string;
  role?: string;
  description?: string;
  isGod?: boolean;
  isAssistant?: boolean;
  status?: string;
  sleeping?: boolean;
  archived?: boolean;
  stopped?: boolean;
  onHold?: boolean;
  provider?: string;
  model?: string;
  contextTokens?: number;
  parentId?: string | null;
  tier?: AgentTier;
  /** Visibility boundary: 'floor' (default) vs 'dept_private' (hidden from God and global floor). */
  visibility?: AgentVisibility;
  departmentId?: string | null;
  leadConfig?: HiveLeadConfig | null;
}

export interface OrgGroupStats {
  total: number;
  working: number;
  waiting: number;
  blocked: number;
  idle: number;
  sleeping: number;
  tokens: number;
}

export type MemberEntry<T extends OrgAgentLike> =
  | { kind: 'agent'; agent: T }
  | { kind: 'pool'; poolKey: string; label: string; members: T[]; stats: OrgGroupStats };

export interface OrgDepartmentView<T extends OrgAgentLike> {
  id: string;
  name: string;
  /** True when inferred read-only for a legacy flat hive (no explicit parentId/departmentId). */
  inferred: boolean;
  /** True when `lead` holds explicit lead authority (`tier === 'lead'` or active `dept.leadId`). */
  isExplicitLead: boolean;
  lead: T | null;
  members: T[];
  memberEntries: MemberEntry<T>[];
  stats: OrgGroupStats;
  repoPath?: string;
  repoPaths?: string[];
  presetId?: string;
  presetTier?: string;
  baseBranch?: string;
  worktreePrefix?: string;
  writeScopes?: string[];
  childDefaults?: HiveLeadConfig;
  executionMode?: DepartmentExecutionMode;
  rsiCanary?: RsiCanaryConfig;
}

export interface OrgView<T extends OrgAgentLike> {
  boss: T | null;
  /** Agents reporting straight to the boss with no departmentId (never pooled). */
  directReports: T[];
  directReportEntries: Array<{ kind: 'agent'; agent: T }>;
  directReportStats: OrgGroupStats;
  /** Departments / lead subtrees. */
  departments: OrgDepartmentView<T>[];
  /** True if the view used read-only inference because no explicit org metadata existed. */
  usedInference: boolean;
}

export interface WorktreeGroup<T extends OrgAgentLike> {
  key: string;
  label: string;
  repoName: string;
  worktreeName: string | null;
  isWorktree: boolean;
  members: T[];
  stats: OrgGroupStats;
}

export interface TaskNodeLike {
  id: string;
  alias?: string;
  status: 'todo' | 'doing' | 'blocked' | 'done';
  parentId?: string | null;
}

export interface SubtaskProgress {
  total: number;
  done: number;
  doing: number;
  blocked: number;
  todo: number;
}

export interface TaskTree<T extends TaskNodeLike> {
  topLevel: T[];
  childrenByParent: Map<string, T[]>;
  byId: Map<string, T>;
  orphans: T[];
}

function normPath(raw?: string): string {
  return String(raw ?? '').replace(/\\/g, '/').replace(/\/+$/, '');
}

function lastSegment(p: string): string {
  const n = normPath(p);
  if (!n) return 'unknown';
  const idx = n.lastIndexOf('/');
  return idx >= 0 ? n.slice(idx + 1) : n;
}

/** Shallow equality check for optional `HiveLeadConfig`. */
export function leadConfigsEqual(a?: HiveLeadConfig | null, b?: HiveLeadConfig | null): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  return (
    (a.defaultChildProvider ?? undefined) === (b.defaultChildProvider ?? undefined) &&
    (a.defaultChildModel ?? undefined) === (b.defaultChildModel ?? undefined) &&
    (a.maxConcurrentChildren ?? undefined) === (b.maxConcurrentChildren ?? undefined) &&
    (a.childTokenCap ?? undefined) === (b.childTokenCap ?? undefined)
  );
}

/** Single merge helper so prompts and runtime enforcement always agree: `override` beats `base`. */
export function mergeChildDefaults(
  base?: HiveLeadConfig | null,
  override?: HiveLeadConfig | null
): HiveLeadConfig {
  return {
    ...(base?.defaultChildProvider ? { defaultChildProvider: base.defaultChildProvider } : {}),
    ...(base?.defaultChildModel ? { defaultChildModel: base.defaultChildModel } : {}),
    ...(base?.maxConcurrentChildren && base.maxConcurrentChildren > 0
      ? { maxConcurrentChildren: base.maxConcurrentChildren }
      : {}),
    ...(base?.childTokenCap && base.childTokenCap > 0
      ? { childTokenCap: base.childTokenCap }
      : {}),
    ...(override?.defaultChildProvider ? { defaultChildProvider: override.defaultChildProvider } : {}),
    ...(override?.defaultChildModel ? { defaultChildModel: override.defaultChildModel } : {}),
    ...(override?.maxConcurrentChildren && override.maxConcurrentChildren > 0
      ? { maxConcurrentChildren: override.maxConcurrentChildren }
      : {}),
    ...(override?.childTokenCap && override.childTokenCap > 0
      ? { childTokenCap: override.childTokenCap }
      : {})
  };
}

/** Extract `{ key, repoName, worktreeName, isWorktree }` from a local checkout or linked worktree path. */
export function parseWorktreePath(cwd?: string): {
  key: string;
  repoName: string;
  worktreeName: string | null;
  isWorktree: boolean;
} {
  const n = normPath(cwd);
  if (!n) {
    return { key: 'unknown', repoName: 'unknown', worktreeName: null, isWorktree: false };
  }
  const marker = '/.worktrees/';
  const idx = n.toLowerCase().indexOf(marker);
  if (idx >= 0) {
    const repoRoot = n.slice(0, idx);
    const rest = n.slice(idx + marker.length);
    const wtName = rest.split('/')[0] || rest;
    const repoName = lastSegment(repoRoot) || 'repo';
    return {
      key: `${repoRoot}/.worktrees/${wtName}`,
      repoName,
      worktreeName: wtName,
      isWorktree: true
    };
  }
  const repoName = lastSegment(n);
  return { key: n, repoName, worktreeName: null, isWorktree: false };
}

/** Group agents by exact checkout / worktree so `repo` and `.worktrees/<branch>` never collapse together. */
export function buildWorktreeGroups<T extends OrgAgentLike>(agents: readonly T[]): {
  bosses: T[];
  groups: WorktreeGroup<T>[];
} {
  const bosses: T[] = [];
  const byKey = new Map<string, WorktreeGroup<T>>();

  for (const a of agents) {
    if (a.visibility === 'dept_private' || a.tier === 'rsi_worker') continue;
    if (a.isGod) {
      bosses.push(a);
      continue;
    }
    const info = parseWorktreePath(a.cwd);
    const label = info.isWorktree && info.worktreeName
      ? `${info.repoName} · ${info.worktreeName}`
      : (a.project?.trim() || info.repoName);
    const existing = byKey.get(info.key);
    if (existing) {
      existing.members.push(a);
    } else {
      byKey.set(info.key, {
        key: info.key,
        label,
        repoName: info.repoName,
        worktreeName: info.worktreeName,
        isWorktree: info.isWorktree,
        members: [a],
        stats: computeAgentGroupStats([])
      });
    }
  }

  const groups = [...byKey.values()].map((g) => ({
    ...g,
    stats: computeAgentGroupStats(g.members)
  }));

  return { bosses, groups };
}

/** Short/generic prefixes that should NOT auto-pool unrelated numbered agents. */
const NO_POOL_PREFIXES = new Set([
  'gpt', 'pr', 'hf', 'p', 'v', 'phase', 'stage', 'wave', 'sprint', 'step', 'task', 'item', 'bug', 'agent', 'user', 'analyst'
]);

/**
 * Normalize repeated numbered worker names for pooling (e.g. `Andy-BugFix`, `Andy-BugFix2`, `Andy-BugFix-4` -> `Andy-BugFix`).
 * Returns `null` when a name should NOT be pooled (avoids `PR-101`, `GPT-4`, `Backend-API-v2`, `Phase-1`, `Analyst-1`).
 */
export function poolKeyForAgent(name: string): string | null {
  const trimmed = String(name ?? '').trim();
  if (!trimmed) return null;
  // Never strip version suffixes like `-v2`, `_v3`, ` v1`.
  if (/[-_\s]v\d{1,2}$/i.test(trimmed)) return null;
  // Match trailing 1–2 digit index only after a non-digit boundary so `PR-101` never splits into `PR-1` + `01`.
  const match = trimmed.match(/^(.*[^\d\-_\s#])(?:[-_\s#]?(\d{1,2}))$/);
  if (!match) return null;
  const base = match[1].trim();
  if (base.length < 4) return null;
  if (NO_POOL_PREFIXES.has(base.toLowerCase())) return null;
  return base;
}

export function isAgentActiveStatus(a: OrgAgentLike): boolean {
  const s = String(a.status ?? '').toLowerCase();
  return s === 'working' || s === 'thinking' || s === 'compacting' || s === 'looping' || s === 'typing';
}

export function computeAgentGroupStats<T extends OrgAgentLike>(agents: readonly T[]): OrgGroupStats {
  let working = 0;
  let waiting = 0;
  let blocked = 0;
  let idle = 0;
  let sleeping = 0;
  let tokens = 0;
  for (const a of agents) {
    const s = String(a.status ?? '').toLowerCase();
    if (a.sleeping || s === 'sleeping') sleeping += 1;
    else if (s === 'blocked') blocked += 1;
    else if (s === 'waiting') waiting += 1;
    else if (isAgentActiveStatus(a)) working += 1;
    else idle += 1;
    if (typeof a.contextTokens === 'number' && Number.isFinite(a.contextTokens)) {
      tokens += a.contextTokens;
    }
  }
  return { total: agents.length, working, waiting, blocked, idle, sleeping, tokens };
}

/** Collapse sibling leaf agents that share a genuine base role name (threshold >= 2) into expandable pools. */
export function groupMemberPools<T extends OrgAgentLike>(members: readonly T[], minPoolSize = 2): MemberEntry<T>[] {
  const buckets = new Map<string, { label: string; items: T[] }>();
  const order: string[] = [];

  for (const m of members) {
    const keyBase = poolKeyForAgent(m.name);
    const base = keyBase ?? m.name.trim();
    const key = `pool:${base.toLowerCase()}`;
    const existing = buckets.get(key);
    if (existing) {
      existing.items.push(m);
    } else {
      buckets.set(key, { label: base, items: [m] });
      order.push(key);
    }
  }

  const out: MemberEntry<T>[] = [];
  for (const key of order) {
    const b = buckets.get(key)!;
    const hasNumbered = b.items.some((item) => poolKeyForAgent(item.name) !== null);
    if (b.items.length >= minPoolSize && hasNumbered) {
      out.push({
        kind: 'pool',
        poolKey: key,
        label: b.label,
        members: b.items,
        stats: computeAgentGroupStats(b.items)
      });
    } else {
      for (const a of b.items) out.push({ kind: 'agent', agent: a });
    }
  }
  return out;
}

/** Check if an agent has explicit org metadata (`parentId`, `departmentId`, or `tier === 'lead'`). */
export function hasExplicitOrgMetadata(agents: readonly OrgAgentLike[], departments: readonly HiveDepartment[] = []): boolean {
  if (departments.length > 0) return true;
  return agents.some((a) => !a.isGod && Boolean(a.parentId || a.departmentId || a.tier === 'lead'));
}

/**
 * Generic, read-only inference for legacy flat hives with NO explicit org metadata.
 * Uses strictly structural signals (linked `.worktrees/<name>` checkouts) — zero hardcoded names.
 * NEVER mutates disk or agent records.
 */
function buildInferredOrgView<T extends OrgAgentLike>(agents: readonly T[], godId?: string | null): OrgView<T> {
  const boss = agents.find((a) => a.isGod) ?? (godId ? agents.find((a) => a.id === godId) : undefined) ?? null;
  const nonBoss = agents.filter((a) => a !== boss);

  const wtBuckets = new Map<string, { name: string; repoPath: string; items: T[] }>();
  const directReports: T[] = [];

  for (const a of nonBoss) {
    const wt = parseWorktreePath(a.cwd);
    if (wt.isWorktree && wt.worktreeName) {
      const b = wtBuckets.get(wt.worktreeName);
      if (b) b.items.push(a);
      else wtBuckets.set(wt.worktreeName, { name: wt.worktreeName, repoPath: a.cwd ?? '', items: [a] });
    } else {
      directReports.push(a);
    }
  }

  const departments: OrgDepartmentView<T>[] = [];
  for (const [wtKey, bucket] of wtBuckets) {
    departments.push({
      id: `inferred:wt:${wtKey}`,
      name: bucket.name,
      inferred: true,
      isExplicitLead: false,
      lead: null,
      members: bucket.items,
      memberEntries: groupMemberPools(bucket.items),
      stats: computeAgentGroupStats(bucket.items),
      repoPath: bucket.repoPath
    });
  }

  return {
    boss,
    directReports,
    directReportEntries: directReports.map((agent) => ({ kind: 'agent', agent })),
    directReportStats: computeAgentGroupStats(directReports),
    departments,
    usedInference: true
  };
}

/**
 * Build the orthogonal organization view:
 *   - `boss`: root god agent
 *   - `directReports`: agents reporting straight to the boss with NO departmentId (never pooled)
 *   - `departments`: explicit departments + implicit `departmentId` groups + `lead` subtrees
 *
 * Order-independent, cycle-safe, and orphan-safe: no agent is ever dropped.
 */
export function buildOrgView<T extends OrgAgentLike>(
  agents: readonly T[],
  departmentsInput: readonly HiveDepartment[] = [],
  godId?: string | null,
  opts: { inferWhenFlat?: boolean; includeDeptPrivate?: boolean } = {}
): OrgView<T> {
  const visibleAgents = opts.includeDeptPrivate === true
    ? agents
    : agents.filter((a) => a.visibility !== 'dept_private' && a.tier !== 'rsi_worker');
  if (!hasExplicitOrgMetadata(visibleAgents, departmentsInput) && opts.inferWhenFlat !== false) {
    return buildInferredOrgView(visibleAgents, godId);
  }

  const byId = new Map<string, T>();
  for (const a of visibleAgents) byId.set(a.id, a);

  const boss = visibleAgents.find((a) => a.isGod) ?? (godId ? byId.get(godId) : undefined) ?? null;
  const bossId = boss?.id ?? godId ?? null;

  const hasChildren = new Set<string>();
  for (const a of visibleAgents) {
    if (a.parentId && a.parentId !== a.id && byId.has(a.parentId) && a.parentId !== bossId) {
      hasChildren.add(a.parentId);
    }
  }

  const placed = new Set<string>();
  if (boss) placed.add(boss.id);

  const deptViews: OrgDepartmentView<T>[] = [];
  const deptLeadToIds = new Map<string, string[]>();
  for (const d of departmentsInput) {
    if (!d.leadId) continue;
    const arr = deptLeadToIds.get(d.leadId);
    if (arr) arr.push(d.id);
    else deptLeadToIds.set(d.leadId, [d.id]);
  }

  const buildDeptView = (meta: HiveDepartment, lead: T | null, members: T[], isExplicitLead: boolean): OrgDepartmentView<T> => {
    const uniqueMembers = members.filter((m) => !lead || m.id !== lead.id);
    const statItems = lead ? [lead, ...uniqueMembers] : uniqueMembers;
    return {
      id: meta.id,
      name: meta.name,
      inferred: false,
      isExplicitLead,
      lead,
      members: uniqueMembers,
      memberEntries: groupMemberPools(uniqueMembers),
      stats: computeAgentGroupStats(statItems),
      repoPath: meta.repoPath,
      repoPaths: meta.repoPaths,
      presetId: meta.presetId,
      presetTier: meta.presetTier,
      baseBranch: meta.baseBranch,
      worktreePrefix: meta.worktreePrefix,
      writeScopes: meta.writeScopes,
      childDefaults: meta.childDefaults,
      executionMode: meta.executionMode,
      rsiCanary: meta.rsiCanary
    };
  };

  // Propagate both explicit and implicit `departmentId` through `parentId`, prioritizing explicit `parentId` leads.
  const nearestDepartmentFor = (a: T): string | null => {
    const leadDepts = deptLeadToIds.get(a.id);
    if (leadDepts?.length) return leadDepts[0];
    if (a.parentId && a.parentId !== bossId) {
      const seen = new Set<string>([a.id]);
      let cur: string | null | undefined = a.parentId;
      while (cur && !seen.has(cur)) {
        seen.add(cur);
        if (cur === bossId) break;
        const p = byId.get(cur);
        if (!p) break;
        const pLeadDepts = deptLeadToIds.get(p.id);
        if (pLeadDepts?.length) {
          if (a.departmentId && pLeadDepts.includes(a.departmentId)) return a.departmentId;
          return pLeadDepts[0];
        }
        if (p.departmentId) return p.departmentId;
        cur = p.parentId;
      }
    }
    return a.departmentId ?? null;
  };

  // 1. Explicit departments
  const explicitDeptIds = new Set(departmentsInput.map((d) => d.id));
  for (const d of departmentsInput) {
    const lead = d.leadId ? (byId.get(d.leadId) ?? null) : null;
    if (lead && lead !== boss) placed.add(lead.id);
    const members: T[] = [];
    for (const a of visibleAgents) {
      if (a === boss || (lead && a.id === lead.id) || placed.has(a.id)) continue;
      if (nearestDepartmentFor(a) === d.id) {
        members.push(a);
        placed.add(a.id);
      }
    }
    const isExplicitLead = Boolean(lead && lead !== boss && lead.tier !== 'member' && lead.tier !== 'temp');
    deptViews.push(buildDeptView(d, lead === boss ? null : lead, members, isExplicitLead));
  }

  // 2. Implicit departments discovered from `agent.departmentId` (includes children inheriting via `parentId`)
  const implicitDeptIds = [...new Set(
    visibleAgents
      .filter((a) => !placed.has(a.id) && a.departmentId && !explicitDeptIds.has(a.departmentId))
      .map((a) => a.departmentId!)
  )];
  for (const depId of implicitDeptIds) {
    const group = visibleAgents.filter((a) => !placed.has(a.id) && nearestDepartmentFor(a) === depId);
    const lead = group.find((a) => a.tier === 'lead') ?? null;
    const members = group.filter((a) => a !== lead);
    for (const a of group) placed.add(a.id);
    deptViews.push(buildDeptView({ id: depId, name: depId }, lead, members, Boolean(lead)));
  }

  // 3. Lead subtrees without a `departmentId`: pick top-most roots FIRST (order-independent!).
  const candidateLeads = visibleAgents.filter((a) => !placed.has(a.id) && (a.tier === 'lead' || hasChildren.has(a.id)));
  const isAncestorInSet = (cand: T, set: Set<string>): boolean => {
    const seen = new Set<string>([cand.id]);
    let cur = cand.parentId;
    while (cur && !seen.has(cur)) {
      if (cur === bossId) return false;
      if (set.has(cur)) return true;
      seen.add(cur);
      cur = byId.get(cur)?.parentId;
    }
    return false;
  };
  const candidateIdSet = new Set(candidateLeads.map((a) => a.id));
  const rootLeads = candidateLeads.filter((a) => !isAncestorInSet(a, candidateIdSet));

  for (const a of rootLeads) {
    if (placed.has(a.id)) continue;
    const descendants: T[] = [];
    for (const cand of visibleAgents) {
      if (placed.has(cand.id) || cand.id === a.id) continue;
      const seen = new Set<string>([cand.id]);
      let cur = cand.parentId;
      while (cur && !seen.has(cur)) {
        seen.add(cur);
        if (cur === a.id) {
          descendants.push(cand);
          break;
        }
        if (cur === bossId) break;
        cur = byId.get(cur)?.parentId;
      }
    }
    placed.add(a.id);
    for (const d of descendants) placed.add(d.id);
    deptViews.push(buildDeptView(
      { id: `lead:${a.id}`, name: a.name, leadId: a.id, repoPath: a.cwd, childDefaults: a.leadConfig ?? undefined },
      a,
      descendants,
      a.tier === 'lead'
    ));
  }

  // 4. Direct reports (unplaced agents, including explicit `parentId === bossId && !departmentId` and orphans)
  const directReports = visibleAgents.filter((a) => !placed.has(a.id));

  return {
    boss,
    directReports,
    directReportEntries: directReports.map((agent) => ({ kind: 'agent', agent })),
    directReportStats: computeAgentGroupStats(directReports),
    departments: deptViews,
    usedInference: false
  };
}

/** Build a cycle-safe task tree preserving insertion order; tracks dangling `parentId` orphans. */
export function buildTaskTree<T extends TaskNodeLike>(tasks: readonly T[]): TaskTree<T> {
  const byId = new Map<string, T>();
  const byAlias = new Map<string, string>();
  for (const t of tasks) {
    byId.set(t.id, t);
    if (t.alias && !byAlias.has(t.alias)) byAlias.set(t.alias, t.id);
  }
  const resolvePid = (raw?: string | null): string | null => {
    if (!raw) return null;
    if (byId.has(raw)) return raw;
    return byAlias.get(raw) ?? null;
  };

  const createsCycle = (taskId: string, parentId: string): boolean => {
    const seen = new Set<string>([taskId]);
    let cur: string | null | undefined = parentId;
    while (cur) {
      if (seen.has(cur)) return true;
      seen.add(cur);
      cur = resolvePid(byId.get(cur)?.parentId);
    }
    return false;
  };

  const childrenByParent = new Map<string, T[]>();
  const topLevel: T[] = [];
  const orphans: T[] = [];

  for (const t of tasks) {
    const rawPid = t.parentId && t.parentId !== t.id ? t.parentId : null;
    const pid = resolvePid(rawPid);
    if (pid && pid !== t.id && byId.has(pid) && !createsCycle(t.id, pid)) {
      const list = childrenByParent.get(pid);
      if (list) list.push(t);
      else childrenByParent.set(pid, [t]);
    } else {
      topLevel.push(t);
      if (rawPid && !pid) orphans.push(t);
    }
  }

  return { topLevel, childrenByParent, byId, orphans };
}

/** Roll up direct & nested sub-task status counts for a parent task (read-only; never auto-closes parent). */
export function computeSubtaskProgress<T extends TaskNodeLike>(
  taskId: string,
  tree: TaskTree<T>
): SubtaskProgress {
  let total = 0;
  let done = 0;
  let doing = 0;
  let blocked = 0;
  let todo = 0;
  const seen = new Set<string>([taskId]);

  const walk = (id: string): void => {
    const kids = tree.childrenByParent.get(id);
    if (!kids) return;
    for (const k of kids) {
      if (seen.has(k.id)) continue;
      seen.add(k.id);
      total += 1;
      if (k.status === 'done') done += 1;
      else if (k.status === 'doing') doing += 1;
      else if (k.status === 'blocked') blocked += 1;
      else todo += 1;
      walk(k.id);
    }
  };

  walk(taskId);
  return { total, done, doing, blocked, todo };
}

/** List all strict descendant agent IDs of `ancestorId` (cycle-safe). */
export function descendantIdsOf(
  agents: Record<string, OrgAgentLike>,
  ancestorId: string
): Set<string> {
  const out = new Set<string>();
  for (const id of Object.keys(agents)) {
    if (id === ancestorId) continue;
    const seen = new Set<string>([id]);
    let cur: string | null | undefined = agents[id]?.parentId;
    while (cur && !seen.has(cur)) {
      if (cur === ancestorId) {
        out.add(id);
        break;
      }
      seen.add(cur);
      cur = agents[cur]?.parentId;
    }
  }
  return out;
}

/**
 * True iff `targetId` is strictly governed by `leadId`:
 *   - Any descendant reached via `parentId` (including grandchildren through a sub-lead!).
 *   - Any member of a department headed by `leadId`, UNLESS `targetId`'s explicit
 *     `parentId` chain connects directly to `god` or to another department's lead
 *     without passing through `leadId` (prevents stale `departmentId` leaks!).
 */
export function isWithinSubtree(
  agents: Record<string, OrgAgentLike>,
  leadId: string,
  targetId: string,
  departments: readonly HiveDepartment[] = [],
  godId?: string | null
): boolean {
  if (!leadId || !targetId || leadId === targetId) return false;
  const target = agents[targetId];
  const lead = agents[leadId];
  if (!target || !lead || target.isGod || (godId && targetId === godId)) return false;

  const myDeptIds = new Set(departments.filter((d) => d.leadId === leadId).map((d) => d.id));
  const otherLeadIds = new Set(
    departments.filter((d) => d.leadId && d.leadId !== leadId).map((d) => d.leadId!)
  );

  // Walk the full explicit `parentId` chain upward (supports nested `topLead -> subLead -> worker`).
  let explicitOtherOwner = false;
  const seen = new Set<string>([targetId]);
  let cur: string | null | undefined = target.parentId;
  while (cur && !seen.has(cur)) {
    if (cur === leadId) return true;
    seen.add(cur);
    const p = agents[cur];
    if (!p) break;
    if (p.isGod || (godId && cur === godId)) {
      explicitOtherOwner = true;
      break;
    }
    if (otherLeadIds.has(cur)) {
      // Remember that an explicit other lead owns this chain, but keep walking in case `leadId` is higher up!
      explicitOtherOwner = true;
    }
    cur = p.parentId;
  }

  // Never let a stale `departmentId` override an explicit `parentId` pointing to god or another lead.
  if (explicitOtherOwner) return false;
  return Boolean(target.departmentId && myDeptIds.has(target.departmentId));
}

/**
 * Resolve where an undeliverable/bounced message should return:
 * walks up `fromId`'s `parentId` chain (or falls back to its department's `leadId`)
 * to the nearest live, awake, non-held, non-assistant, inbox-capable, session-ready ancestor,
 * falling back to `godId`.
 */
export function resolveBounceTarget(
  agents: Record<string, OrgAgentLike>,
  fromId: string,
  godId: string,
  departments: readonly HiveDepartment[] = [],
  canReceiveInboxFn?: (provider?: string) => boolean,
  hasNoSessionFn?: (id: string) => boolean
): string {
  const isUsable = (id: string, candidate: OrgAgentLike | undefined): boolean => {
    if (!candidate) return false;
    if (candidate.archived || candidate.stopped || candidate.sleeping || candidate.onHold || candidate.isAssistant) {
      return false;
    }
    if (canReceiveInboxFn && !canReceiveInboxFn(candidate.provider)) return false;
    if (hasNoSessionFn && hasNoSessionFn(id)) return false;
    return true;
  };

  const deptLeadFor = (agent: OrgAgentLike | undefined): string | undefined => {
    if (!agent?.departmentId) return undefined;
    const dept = departments.find((d) => d.id === agent.departmentId);
    return dept?.leadId && dept.leadId !== agent.id ? dept.leadId : undefined;
  };

  const seen = new Set<string>([fromId]);
  const start = agents[fromId];
  let cur: string | null | undefined = start?.parentId ?? deptLeadFor(start);

  while (cur && !seen.has(cur)) {
    seen.add(cur);
    if (cur === godId) return godId;
    const candidate: OrgAgentLike | undefined = agents[cur];
    if (isUsable(cur, candidate)) return cur;
    cur = candidate?.parentId ?? deptLeadFor(candidate);
  }
  return godId;
}

/**
 * Resolve effective default settings for a child spawned/hired by `requesterId`.
 * Merges field-by-field upward (most specific overrides win; unset fields inherit
 * from department defaults and ancestor leads!).
 */
export function resolveLeadChildDefaults(
  agents: Record<string, OrgAgentLike>,
  requesterId: string,
  departments: readonly HiveDepartment[] = []
): HiveLeadConfig | null {
  let acc: HiveLeadConfig = {};
  const seen = new Set<string>();
  let cur: string | null | undefined = requesterId;
  while (cur && !seen.has(cur)) {
    seen.add(cur);
    const agent: OrgAgentLike | undefined = agents[cur];
    if (!agent || agent.isGod) break;
    // Prefer the department matching `agent.departmentId` when a lead heads multiple departments.
    const dept = (agent.departmentId
      ? departments.find((d) => d.id === agent.departmentId && d.leadId === cur)
      : undefined)
      ?? departments.find((d) => d.leadId === cur)
      ?? (agent.departmentId ? departments.find((d) => d.id === agent.departmentId) : undefined);
    // Current level overrides ancestor level; agent.leadConfig overrides dept.childDefaults at the same level.
    const layer = mergeChildDefaults(dept?.childDefaults, agent.leadConfig);
    acc = mergeChildDefaults(layer, acc);
    cur = agent.parentId;
  }
  return Object.keys(acc).length > 0 ? acc : null;
}

/**
 * Safely apply lead child defaults to a spawn or hire request WITHOUT leaking
 * `defaultChildModel` onto a different explicit `provider` or `command`.
 */
export function applyLeadChildDefaults<T extends { command?: string; provider?: string; model?: string }>(
  raw: T,
  leadDefs: HiveLeadConfig | null,
  hasClone = false
): T {
  if (!leadDefs || hasClone) return raw;
  const hasExplicitCommand = Boolean(typeof raw.command === 'string' && raw.command.trim());
  const hasExplicitProvider = Boolean(typeof raw.provider === 'string' && raw.provider.trim());
  const hasExplicitModel = Boolean(typeof raw.model === 'string' && raw.model.trim());

  const providerPatch = !hasExplicitCommand && !hasExplicitProvider && leadDefs.defaultChildProvider
    ? { provider: leadDefs.defaultChildProvider }
    : {};
  const effectiveProvider = hasExplicitProvider
    ? raw.provider?.trim()
    : leadDefs.defaultChildProvider;
  // Only attach defaultChildModel when provider matches defaultChildProvider (or when neither provider nor command was specified).
  const modelMatchesProvider = !hasExplicitCommand && (
    leadDefs.defaultChildProvider
      ? effectiveProvider === leadDefs.defaultChildProvider
      : !hasExplicitProvider
  );
  const modelPatch = !hasExplicitModel && leadDefs.defaultChildModel && modelMatchesProvider
    ? { model: leadDefs.defaultChildModel }
    : {};

  return { ...raw, ...providerPatch, ...modelPatch };
}

/**
 * Scoped prompt block appended to a `tier: 'lead'` agent's identity/protocol.
 * Uses the exact same `mergeChildDefaults` logic as runtime enforcement.
 */
export function buildLeadPromptLines(args: {
  agent: OrgAgentLike;
  department?: HiveDepartment | null;
  departments?: readonly HiveDepartment[];
  directMembers?: readonly OrgAgentLike[];
  godId?: string;
}): string[] {
  const { agent, department, departments = [], directMembers = [], godId = 'god' } = args;
  if (agent.isGod || agent.tier !== 'lead') return [];
  const leadDepts = departments.length > 0
    ? departments.filter((d) => d.leadId === agent.id || (!d.leadId && agent.departmentId && d.id === agent.departmentId))
    : (department ? [department] : []);
  const primaryDept = (agent.departmentId ? leadDepts.find((d) => d.id === agent.departmentId) : undefined) ?? leadDepts[0] ?? null;
  const cfg = mergeChildDefaults(primaryDept?.childDefaults, agent.leadConfig);
  const parentRef = agent.parentId && agent.parentId !== agent.id ? agent.parentId : godId;
  const lines: string[] = [
    `- Role tier: **Department / Squad Lead (Router)** — coordinate and delegate within your own subtree; escalate cross-department conflicts, quota limits, and sign-offs to \`${parentRef}\`.`,
    `- Governance boundary: manage ONLY your own direct reports / department members. Never direct sibling departments, other leads' members, or rewrite global \`board.md\`.`
  ];
  for (const d of leadDepts) {
    const scopeParts: string[] = [`department=${d.id} (${d.name})`];
    if (d.description) scopeParts.push(`charter=${d.description}`);
    if (d.repoPaths?.length) scopeParts.push(`repos=${d.repoPaths.join(', ')}`);
    else if (d.repoPath) scopeParts.push(`repo=${d.repoPath}`);
    if (d.baseBranch) scopeParts.push(`baseBranch=${d.baseBranch}`);
    if (d.worktreePrefix) scopeParts.push(`worktreePrefix=${d.worktreePrefix}*`);
    if (d.writeScopes?.length) scopeParts.push(`writeScopes=${d.writeScopes.join(',')}`);
    lines.push(`- Department scope: ${scopeParts.join(' · ')}.`);
  }
  const defParts: string[] = [];
  if (cfg.defaultChildProvider) defParts.push(`provider=${cfg.defaultChildProvider}`);
  if (cfg.defaultChildModel) defParts.push(`model=${cfg.defaultChildModel}`);
  if (cfg.maxConcurrentChildren) defParts.push(`maxConcurrent=${cfg.maxConcurrentChildren}`);
  if (cfg.childTokenCap) defParts.push(`tokenCap=${cfg.childTokenCap}`);
  if (defParts.length) {
    lines.push(`- Default policy for child workers: ${defParts.join(', ')}.`);
  }
  lines.push(`- Lead queues (cooperative, scoped to your subtree): \`agents/${agent.id}/hire-requests/\`, \`spawn-requests/\`, \`compact-requests/\`, \`clear-requests/\`.`);
  if (directMembers.length > 0) {
    const names = directMembers.map((m) => `${m.name} (${m.id})`).join(', ');
    lines.push(`- Current live direct members (${directMembers.length}): ${names}.`);
  }
  return lines;
}

/**
 * Hard governance gate for scoped queue requests (`compact-requests`, `clear-requests`).
 */
export function checkLeadRequestGovernance(args: {
  agents: Record<string, OrgAgentLike>;
  requesterId: string;
  targetId: string;
  godId?: string | null;
  departments?: readonly HiveDepartment[];
}): { allowed: boolean; reason?: string } {
  const { agents, requesterId, targetId, godId, departments = [] } = args;
  const effGod = godId ?? 'god';
  if (requesterId === 'god' || requesterId === effGod || agents[requesterId]?.isGod) {
    return { allowed: true };
  }
  if (requesterId === targetId) {
    return { allowed: true };
  }
  if (targetId === effGod || agents[targetId]?.isGod) {
    return { allowed: false, reason: `target "${targetId}" is the root god agent and cannot be targeted by "${requesterId}"` };
  }
  const requester = agents[requesterId];
  if (!requester) {
    return { allowed: false, reason: `unknown requester "${requesterId}"` };
  }
  if (requester.tier !== 'lead') {
    return { allowed: false, reason: `agent "${requesterId}" is not a lead and may only target itself` };
  }
  if (!isWithinSubtree(agents, requesterId, targetId, departments, effGod)) {
    return { allowed: false, reason: `target "${targetId}" is outside "${requesterId}"'s governed subtree/department` };
  }
  return { allowed: true };
}

/** Validate a `leadConfig` object strictly; rejects booleans/strings where numbers are required. */
function validateLeadConfig(raw: unknown): { ok: true; value: HiveLeadConfig | undefined } | { ok: false; error: string } {
  if (raw === undefined || raw === null) return { ok: true, value: undefined };
  if (typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, error: 'leadConfig must be an object' };
  const obj = raw as Record<string, unknown>;
  const out: HiveLeadConfig = {};
  if (obj.defaultChildProvider !== undefined && obj.defaultChildProvider !== '') {
    if (typeof obj.defaultChildProvider !== 'string') return { ok: false, error: 'defaultChildProvider must be a string' };
    out.defaultChildProvider = obj.defaultChildProvider.trim();
  }
  if (obj.defaultChildModel !== undefined && obj.defaultChildModel !== '') {
    if (typeof obj.defaultChildModel !== 'string') return { ok: false, error: 'defaultChildModel must be a string' };
    out.defaultChildModel = obj.defaultChildModel.trim();
  }
  if (obj.maxConcurrentChildren !== undefined && obj.maxConcurrentChildren !== null && obj.maxConcurrentChildren !== '') {
    if (typeof obj.maxConcurrentChildren !== 'number' || !Number.isFinite(obj.maxConcurrentChildren) || !Number.isInteger(obj.maxConcurrentChildren) || obj.maxConcurrentChildren < 1 || obj.maxConcurrentChildren > 10) {
      return { ok: false, error: 'maxConcurrentChildren must be an integer between 1 and 10' };
    }
    out.maxConcurrentChildren = obj.maxConcurrentChildren;
  }
  if (obj.childTokenCap !== undefined && obj.childTokenCap !== null && obj.childTokenCap !== '') {
    if (typeof obj.childTokenCap !== 'number' || !Number.isFinite(obj.childTokenCap) || !Number.isInteger(obj.childTokenCap) || obj.childTokenCap < 0) {
      return { ok: false, error: 'childTokenCap must be a non-negative integer' };
    }
    if (obj.childTokenCap > 0) out.childTokenCap = obj.childTokenCap;
  }
  return { ok: true, value: Object.keys(out).length ? out : undefined };
}

/** Validate an org patch before persisting to `registry.json`. Explicit `undefined` leaves field untouched; `null` clears it. */
export function validateAgentOrgPatch(
  agents: Record<string, OrgAgentLike>,
  id: string,
  patch: { parentId?: string | null; tier?: unknown; departmentId?: string | null; leadConfig?: unknown },
  godId?: string | null
): { ok: true; clean: { parentId?: string | null; tier?: AgentTier; departmentId?: string | null; leadConfig?: HiveLeadConfig | null } } | { ok: false; error: string } {
  const target = agents[id];
  if (!target) return { ok: false, error: 'unknown agent' };
  const isRootGod = Boolean(target.isGod || (godId && id === godId));
  const clean: { parentId?: string | null; tier?: AgentTier; departmentId?: string | null; leadConfig?: HiveLeadConfig | null } = {};

  if ('tier' in patch && patch.tier !== undefined) {
    if (typeof patch.tier !== 'string' || !VALID_TIERS.has(patch.tier)) {
      return { ok: false, error: `invalid tier "${String(patch.tier)}"` };
    }
    if (patch.tier === 'root' && !isRootGod) {
      return { ok: false, error: 'only the root god agent may hold tier "root"' };
    }
    if (isRootGod && patch.tier !== 'root') {
      return { ok: false, error: 'the root god agent must keep tier "root"' };
    }
    if (patch.tier === 'rsi_worker') {
      return { ok: false, error: 'tier "rsi_worker" is reserved for department-private RSI Canary employees and cannot be set in the global registry' };
    }
    clean.tier = patch.tier as AgentTier;
  }

  if ('parentId' in patch && patch.parentId !== undefined) {
    const pid = patch.parentId === null || patch.parentId === ''
      ? null
      : String(patch.parentId).trim();
    if (isRootGod && pid !== null) {
      return { ok: false, error: 'the root god agent cannot have a parentId' };
    }
    if (pid !== null) {
      if (pid === id) return { ok: false, error: 'an agent cannot be its own parent' };
      const parent = agents[pid];
      if (!parent) return { ok: false, error: `unknown parentId "${pid}"` };
      if (parent.archived) return { ok: false, error: `archived agent "${pid}" cannot be a parent` };
      if (parent.isAssistant) return { ok: false, error: `assistant "${pid}" cannot be a parent` };
      if (parent.tier === 'temp') return { ok: false, error: `temp worker "${pid}" cannot be a parent` };
      const seen = new Set<string>([id]);
      let cur: string | null | undefined = pid;
      while (cur) {
        if (seen.has(cur)) return { ok: false, error: `parentId "${pid}" creates a cycle` };
        seen.add(cur);
        cur = agents[cur]?.parentId;
      }
    }
    clean.parentId = pid;
  }

  if ('departmentId' in patch && patch.departmentId !== undefined) {
    clean.departmentId = patch.departmentId === null || patch.departmentId === ''
      ? null
      : String(patch.departmentId).trim();
  }

  if ('leadConfig' in patch && patch.leadConfig !== undefined) {
    const vc = validateLeadConfig(patch.leadConfig);
    if (!vc.ok) return vc;
    clean.leadConfig = vc.value ?? null;
  }

  return { ok: true, clean };
}

export interface HireOrgAssignment {
  parentId?: string;
  departmentId?: string;
  tier?: AgentTier;
}

/**
 * Validate and normalize optional org assignment (`parentId`, `departmentId`, `tier`)
 * for a permanent employee hire BEFORE spawning any PTY.
 *
 * - For a `tier: 'lead'` caller (`callerIsLead: true`): enforces strict subtree scoping
 *   (`parentId` defaults to `callerId` and cannot escape the lead's subtree; `departmentId`
 *   defaults to the lead's department and cannot target an unrelated department; `tier` is
 *   locked to `'member'`).
 * - For `god` / human callers: validates referenced `parentId` / `departmentId` fail-closed
 *   and auto-infers the complementary field (`departmentId` -> `dept.leadId`, `parentId` ->
 *   parent's `departmentId`) when omitted.
 */
export function resolveHireOrgAssignment(
  requested: { parentId?: unknown; departmentId?: unknown; tier?: unknown },
  agents: Record<string, OrgAgentLike>,
  departments: readonly HiveDepartment[] = [],
  godId?: string | null,
  opts: { callerId?: string; callerIsLead?: boolean; targetAgentId?: string } = {}
): { ok: true; assignment: HireOrgAssignment | null } | { ok: false; error: string } {
  if (requested.parentId !== undefined && requested.parentId !== null && typeof requested.parentId !== 'string') {
    return { ok: false, error: '"parentId" must be a string' };
  }
  if (requested.departmentId !== undefined && requested.departmentId !== null && typeof requested.departmentId !== 'string') {
    return { ok: false, error: '"departmentId" must be a string' };
  }
  if (requested.tier !== undefined && requested.tier !== null && typeof requested.tier !== 'string') {
    return { ok: false, error: '"tier" must be a string' };
  }

  const rawParent = typeof requested.parentId === 'string' ? requested.parentId.trim() : '';
  const rawDept = typeof requested.departmentId === 'string' ? requested.departmentId.trim() : '';
  const rawTier = typeof requested.tier === 'string' ? requested.tier.trim() : '';
  const targetId = typeof opts.targetAgentId === 'string' ? opts.targetAgentId.trim() : '';

  const findDept = (q: string): HiveDepartment | undefined => {
    const low = q.toLowerCase();
    return departments.find((d) => d.id === q || d.id.toLowerCase() === low || d.name.trim().toLowerCase() === low);
  };
  const isRootAgent = (agentId: string): boolean => {
    const a = agents[agentId];
    return Boolean(a?.isGod || (godId && agentId === godId));
  };
  const primaryDeptOf = (agentId: string): string | undefined => {
    // Explicit department leadership always takes precedence over stale agent.departmentId.
    const led = departments.find((d) => d.leadId === agentId);
    if (led) return led.id;
    const a = agents[agentId];
    if (!a?.departmentId) return undefined;
    if (departments.length === 0) return a.departmentId;
    const matched = findDept(a.departmentId);
    return matched ? matched.id : undefined;
  };
  const validParent = (pid: string): { ok: true; agent: OrgAgentLike } | { ok: false; error: string } => {
    if (targetId && pid === targetId) {
      return { ok: false, error: `Agent "${targetId}" cannot be its own parent` };
    }
    const p = agents[pid];
    if (!p) return { ok: false, error: `Unknown parentId "${pid}"` };
    if (p.archived) return { ok: false, error: `Parent agent "${pid}" is archived` };
    if (p.isAssistant) return { ok: false, error: `Assistant "${pid}" cannot be a parent` };
    if (p.tier === 'temp') return { ok: false, error: `Temp worker "${pid}" cannot be a parent` };
    if (p.tier === 'rsi_worker' || p.visibility === 'dept_private') {
      return { ok: false, error: `Department-private RSI worker "${pid}" cannot be a global parent` };
    }
    if (targetId) {
      const seen = new Set<string>([targetId]);
      let cur: string | null | undefined = pid;
      while (cur) {
        if (seen.has(cur)) {
          return { ok: false, error: `parentId "${pid}" creates a hierarchy cycle with "${targetId}"` };
        }
        seen.add(cur);
        cur = agents[cur]?.parentId;
      }
    }
    return { ok: true, agent: p };
  };
  const isDeptGovernedByLead = (leadId: string, deptId: string): boolean => {
    if (departments.length === 0) {
      const lead = agents[leadId];
      return Boolean(lead?.departmentId && lead.departmentId === deptId);
    }
    const d = departments.find((x) => x.id === deptId);
    if (!d) return false;
    if (d.leadId === leadId) return true;
    if (d.leadId) {
      // Allow sub-departments explicitly led by a subordinate inside `leadId`'s subtree,
      // but NEVER admit a department owned by an unrelated sibling lead.
      return isWithinSubtree(agents, leadId, d.leadId, departments, godId);
    }
    // Unowned explicit department: only allowed when it matches the lead's own department.
    return agents[leadId]?.departmentId === d.id;
  };
  const checkParentDeptConsistency = (pid: string, deptId: string): { ok: true } | { ok: false; error: string } => {
    if (isRootAgent(pid)) return { ok: true };
    const deptRec = departments.find((d) => d.id === deptId);
    if (deptRec?.leadId === pid) return { ok: true };
    const parentDept = primaryDeptOf(pid);
    if (parentDept === deptId) return { ok: true };
    if (parentDept && parentDept !== deptId) {
      return {
        ok: false,
        error: `Contradictory org assignment: parentId "${pid}" belongs to department "${parentDept}" and cannot be combined with departmentId "${deptId}"`
      };
    }
    if (deptRec?.leadId) {
      if (isWithinSubtree(agents, deptRec.leadId, pid, departments, godId)) return { ok: true };
      if (isWithinSubtree(agents, pid, deptRec.leadId, departments, godId)) return { ok: true };
      return {
        ok: false,
        error: `Contradictory org assignment: parentId "${pid}" is outside department "${deptId}" (led by "${deptRec.leadId}")`
      };
    }
    return { ok: true };
  };

  if (opts.callerIsLead) {
    const leadId = typeof opts.callerId === 'string' ? opts.callerId.trim() : '';
    if (!leadId) {
      return { ok: false, error: 'Lead hire requires a non-empty callerId' };
    }
    const lead = agents[leadId];
    if (!lead || lead.tier !== 'lead' || lead.archived || lead.stopped || lead.isAssistant || isRootAgent(leadId)) {
      return { ok: false, error: `Agent "${leadId}" is not an active lead` };
    }
    if (rawTier && rawTier !== 'member') {
      return { ok: false, error: `Lead "${leadId}" can only hire tier "member" (requested "${rawTier}")` };
    }
    let parentId = leadId;
    if (rawParent && rawParent !== leadId) {
      const vp = validParent(rawParent);
      if (!vp.ok) return vp;
      if (!isWithinSubtree(agents, leadId, rawParent, departments, godId)) {
        return { ok: false, error: `Lead "${leadId}" cannot assign parentId "${rawParent}" outside its subtree` };
      }
      parentId = rawParent;
    } else {
      const vp = validParent(leadId);
      if (!vp.ok) return vp;
    }

    const allowedDeptIds = new Set<string>();
    for (const d of departments) {
      if (isDeptGovernedByLead(leadId, d.id)) allowedDeptIds.add(d.id);
    }
    if (departments.length === 0 && lead.departmentId) {
      allowedDeptIds.add(lead.departmentId);
    }

    const rawParentDept = primaryDeptOf(parentId);
    const safeParentDept = rawParentDept && allowedDeptIds.has(rawParentDept) ? rawParentDept : undefined;
    const rawLeadDept = primaryDeptOf(leadId);
    const safeLeadDept = rawLeadDept && allowedDeptIds.has(rawLeadDept) ? rawLeadDept : undefined;

    let departmentId = safeParentDept ?? safeLeadDept;
    if (rawDept) {
      const matched = findDept(rawDept);
      const canonical = matched?.id ?? rawDept;
      if (!allowedDeptIds.has(canonical)) {
        return { ok: false, error: `Lead "${leadId}" cannot hire into department "${rawDept}"` };
      }
      if (rawParent) {
        const consistent = checkParentDeptConsistency(parentId, canonical);
        if (!consistent.ok) return consistent;
      }
      departmentId = canonical;
    }
    return {
      ok: true,
      assignment: {
        parentId,
        ...(departmentId ? { departmentId } : {}),
        tier: 'member'
      }
    };
  }

  // Orchestrator (`god`) or human caller
  if (!rawParent && !rawDept && !rawTier) {
    return { ok: true, assignment: null };
  }

  let tier: AgentTier | undefined;
  if (rawTier) {
    if (rawTier !== 'member' && rawTier !== 'lead') {
      return { ok: false, error: `Invalid permanent hire tier "${rawTier}" (must be "member" or "lead")` };
    }
    tier = rawTier;
  }

  let parentId: string | undefined;
  if (rawParent) {
    const vp = validParent(rawParent);
    if (!vp.ok) return vp;
    parentId = rawParent;
  }

  let departmentId: string | undefined;
  let matchedDept: HiveDepartment | undefined;
  if (rawDept) {
    matchedDept = findDept(rawDept);
    if (departments.length > 0 && !matchedDept) {
      return { ok: false, error: `Unknown department "${rawDept}"` };
    }
    departmentId = matchedDept ? matchedDept.id : rawDept;
  }

  // Reject contradictory explicit parentId + departmentId pairs (e.g. Lead A + Dept B).
  if (parentId && departmentId) {
    const consistent = checkParentDeptConsistency(parentId, departmentId);
    if (!consistent.ok) return consistent;
  }

  // Auto-infer the complementary org field so naming either `departmentId` or `parentId` suffices.
  if (parentId && !departmentId) {
    const inferredDept = primaryDeptOf(parentId);
    if (inferredDept) departmentId = inferredDept;
  } else if (departmentId && !parentId && matchedDept?.leadId) {
    const leadCheck = validParent(matchedDept.leadId);
    if (leadCheck.ok) parentId = matchedDept.leadId;
  }

  if (!tier && (parentId || departmentId)) {
    tier = 'member';
  }

  return {
    ok: true,
    assignment: {
      ...(parentId ? { parentId } : {}),
      ...(departmentId ? { departmentId } : {}),
      ...(tier ? { tier } : {})
    }
  };
}

/** Validate a departments array before persisting to `registry.json`. */
export function validateDepartments(
  raw: unknown,
  agents?: Record<string, OrgAgentLike>
): { ok: true; departments: HiveDepartment[] } | { ok: false; error: string } {
  if (!Array.isArray(raw)) return { ok: false, error: 'departments must be an array' };
  const seenIds = new Set<string>();
  const out: HiveDepartment[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      return { ok: false, error: 'each department must be an object' };
    }
    const d = item as Record<string, unknown>;
    const id = typeof d.id === 'string' ? d.id.trim() : '';
    const name = typeof d.name === 'string' ? d.name.trim() : '';
    if (!id) return { ok: false, error: 'department id is required' };
    if (!name) return { ok: false, error: `department "${id}" name is required` };
    if (seenIds.has(id)) return { ok: false, error: `duplicate department id "${id}"` };
    seenIds.add(id);

    let leadId: string | undefined;
    if (d.leadId !== undefined && d.leadId !== null && d.leadId !== '') {
      if (typeof d.leadId !== 'string') return { ok: false, error: `department "${id}": leadId must be a string` };
      leadId = d.leadId.trim();
      if (agents && leadId) {
        const lead = agents[leadId];
        if (!lead) return { ok: false, error: `department "${id}": unknown leadId "${leadId}"` };
        if (lead.isGod || lead.isAssistant || lead.tier === 'temp' || lead.tier === 'rsi_worker' || lead.visibility === 'dept_private') {
          return { ok: false, error: `department "${id}": "${leadId}" cannot be a department lead` };
        }
      }
    }

    const vc = validateLeadConfig(d.childDefaults);
    if (!vc.ok) return { ok: false, error: `department "${id}": ${vc.error}` };

    if (d.writeScopes !== undefined && !Array.isArray(d.writeScopes)) {
      return { ok: false, error: `department "${id}": writeScopes must be an array of strings` };
    }
    const writeScopes = Array.isArray(d.writeScopes)
      ? d.writeScopes.filter((s): s is string => typeof s === 'string' && !!s.trim()).map((s) => s.trim())
      : undefined;

    if (d.repoPaths !== undefined && !Array.isArray(d.repoPaths)) {
      return { ok: false, error: `department "${id}": repoPaths must be an array of strings` };
    }
    const repoPaths = Array.isArray(d.repoPaths)
      ? Array.from(new Set(d.repoPaths.filter((s): s is string => typeof s === 'string' && !!s.trim()).map((s) => s.trim())))
      : undefined;

    const presetId = typeof d.presetId === 'string' && d.presetId.trim() ? d.presetId.trim() : undefined;
    const presetTier = typeof d.presetTier === 'string' && d.presetTier.trim() ? d.presetTier.trim() : undefined;

    let executionMode: DepartmentExecutionMode | undefined;
    let rsiCanary: RsiCanaryConfig | undefined;
    if (d.executionMode !== undefined && d.executionMode !== null && d.executionMode !== '') {
      if (d.executionMode !== 'standard' && d.executionMode !== 'rsi_canary') {
        return { ok: false, error: `department "${id}": executionMode must be "standard" or "rsi_canary"` };
      }
      executionMode = d.executionMode;
    }
    if (executionMode === 'rsi_canary') {
      const vr = validateRsiCanaryConfig(d.rsiCanary, `department "${id}"`);
      if (!vr.ok) return vr;
      rsiCanary = vr.value;
    } else if (d.rsiCanary !== undefined && d.rsiCanary !== null) {
      return { ok: false, error: `department "${id}": rsiCanary config is only allowed when executionMode is "rsi_canary"` };
    }

    const dept: HiveDepartment = {
      id,
      name,
      ...(typeof d.description === 'string' && d.description.trim() ? { description: d.description.trim() } : {}),
      ...(leadId ? { leadId } : {}),
      ...(typeof d.repoPath === 'string' && d.repoPath.trim() ? { repoPath: d.repoPath.trim() } : {}),
      ...(repoPaths && repoPaths.length ? { repoPaths } : {}),
      ...(presetId ? { presetId } : {}),
      ...(presetTier ? { presetTier } : {}),
      ...(typeof d.baseBranch === 'string' && d.baseBranch.trim() ? { baseBranch: d.baseBranch.trim() } : {}),
      ...(typeof d.worktreePrefix === 'string' && d.worktreePrefix.trim() ? { worktreePrefix: d.worktreePrefix.trim() } : {}),
      ...(writeScopes && writeScopes.length ? { writeScopes } : {}),
      ...(vc.value ? { childDefaults: vc.value } : {}),
      ...(executionMode ? { executionMode } : {}),
      ...(rsiCanary ? { rsiCanary } : {})
    };
    out.push(dept);
  }
  return { ok: true, departments: out };
}

// ─── Scoped Task Filtering & Private Sub-task Ledger Import ──────────────────

export interface ScopedTaskLike extends TaskNodeLike {
  assignee?: string;
  departmentId?: string | null;
  alias?: string;
  title?: string;
  externalKey?: string;
}

export interface TaskScopeFilter {
  /** Match tasks tagged with any of these departmentIds. */
  departmentIds?: readonly string[];
  /** Match tasks assigned to any of these agent IDs. */
  memberIds?: ReadonlySet<string> | readonly string[];
  /** When true, return only tasks belonging to NO department (direct boss / unassigned). */
  unassignedDepartmentOnly?: boolean;
  /** Used with `unassignedDepartmentOnly` to also exclude tasks assigned to department members. */
  knownDepartmentMemberIds?: ReadonlySet<string> | readonly string[];
}

/** Return `leadId` plus every agent strictly governed within `leadId`'s subtree/departments. */
export function computeLeadSubtreeIds(
  agents: Record<string, OrgAgentLike>,
  leadId: string,
  departments: readonly HiveDepartment[] = [],
  godId?: string | null
): Set<string> {
  const out = new Set<string>();
  if (!leadId) return out;
  out.add(leadId);
  for (const id of Object.keys(agents)) {
    if (id !== leadId && isWithinSubtree(agents, leadId, id, departments, godId)) {
      out.add(id);
    }
  }
  return out;
}

/** Return the departments headed by `leadId` (falling back to an unowned department matching `agent.departmentId`). */
export function departmentsForLead(
  leadId: string,
  agents: Record<string, OrgAgentLike>,
  departments: readonly HiveDepartment[] = []
): HiveDepartment[] {
  const owned = departments.filter((d) => d.leadId === leadId);
  if (owned.length > 0) return owned;
  const deptId = agents[leadId]?.departmentId;
  if (!deptId) return [];
  const fallback = departments.find((d) => d.id === deptId && !d.leadId);
  return fallback ? [fallback] : [];
}

/**
 * Filter a task ledger to a department/lead scope (or boss-only unassigned scope).
 * Descendants of an in-scope parent task remain included even if assigned to an archived temp worker.
 */
export function filterTasksForScope<T extends ScopedTaskLike>(
  tasks: readonly T[],
  scope: TaskScopeFilter
): T[] {
  const byId = new Map<string, T>();
  for (const t of tasks) byId.set(t.id, t);

  if (scope.unassignedDepartmentOnly) {
    const knownMembers = new Set<string>();
    if (scope.knownDepartmentMemberIds) {
      for (const m of scope.knownDepartmentMemberIds) knownMembers.add(m.toLowerCase());
    }
    const belongsToAnyDept = (t: T): boolean => {
      if (t.departmentId) return true;
      if (t.assignee && knownMembers.has(t.assignee.toLowerCase())) return true;
      const seen = new Set<string>([t.id]);
      let cur = t.parentId;
      while (cur && !seen.has(cur)) {
        seen.add(cur);
        const p = byId.get(cur);
        if (!p) break;
        if (p.departmentId || (p.assignee && knownMembers.has(p.assignee.toLowerCase()))) return true;
        cur = p.parentId;
      }
      return false;
    };
    return tasks.filter((t) => !belongsToAnyDept(t));
  }

  const deptSet = new Set((scope.departmentIds ?? []).filter(Boolean));
  const memberSet = new Set<string>();
  if (scope.memberIds) {
    for (const m of scope.memberIds) if (m) memberSet.add(m.toLowerCase());
  }
  if (deptSet.size === 0 && memberSet.size === 0) return [];

  const directMatch = (t: T): boolean => {
    if (t.departmentId && deptSet.has(t.departmentId)) return true;
    if (t.assignee && memberSet.has(t.assignee.toLowerCase())) return true;
    return false;
  };

  return tasks.filter((t) => {
    if (directMatch(t)) return true;
    const seen = new Set<string>([t.id]);
    let cur = t.parentId;
    while (cur && !seen.has(cur)) {
      seen.add(cur);
      const p = byId.get(cur);
      if (!p) break;
      if (directMatch(p)) return true;
      cur = p.parentId;
    }
    return false;
  });
}

export interface PrivateTaskPreviewItem {
  id: string;
  title: string;
  status: 'todo' | 'doing' | 'blocked' | 'done';
  assignee?: string;
  priority: number;
  externalKey?: string;
  suggestedParentId?: string | null;
  alreadyImported: boolean;
  /** Normalized task payload ready to merge into global hive/tasks.json. */
  card: Record<string, unknown>;
}

export interface PrivateTaskImportPreview {
  exists: boolean;
  agentId: string;
  total: number;
  importableCount: number;
  skippedCount: number;
  items: PrivateTaskPreviewItem[];
}

function normalizePrivateStatus(raw: unknown): 'todo' | 'doing' | 'blocked' | 'done' {
  const s = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (s === 'done' || s === 'completed' || s === 'closed' || s === 'resolved') return 'done';
  if (s === 'doing' || s === 'in_progress' || s === 'in-progress' || s === 'active' || s === 'running') return 'doing';
  if (s === 'blocked' || s === 'waiting' || s === 'paused') return 'blocked';
  return 'todo';
}

function normalizePrivatePriority(raw: unknown): number {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return Math.max(1, Math.min(5, Math.round(raw)));
  }
  if (typeof raw === 'string') {
    const s = raw.trim().toLowerCase();
    if (s === 'p0' || s === 'urgent' || s === 'critical') return 5;
    if (s === 'p1' || s === 'high') return 4;
    if (s === 'p2' || s === 'medium' || s === 'normal') return 3;
    if (s === 'p3' || s === 'low') return 2;
    if (s === 'p4') return 1;
  }
  return 3;
}

/**
 * Pure preview of a lead's private `agents/<leadId>/tasks.json` against the global ledger.
 * Handles real HarnessAgents private fields (`hifoxTaskId`, `globalCardId`, `auditSource`, `branch`, `worktree`, `result`, `deps`).
 */
export function previewPrivateTaskImport(
  agentId: string,
  privateRaw: unknown,
  globalTasks: ReadonlyArray<{ id?: unknown; alias?: unknown }>,
  opts: { exists?: boolean } = {}
): PrivateTaskImportPreview {
  if (opts.exists === false) {
    return { exists: false, agentId, total: 0, importableCount: 0, skippedCount: 0, items: [] };
  }
  const rawList = Array.isArray(privateRaw)
    ? privateRaw
    : (privateRaw && typeof privateRaw === 'object' && Array.isArray((privateRaw as { tasks?: unknown }).tasks))
      ? (privateRaw as { tasks: unknown[] }).tasks
      : [];

  const globalIdMap = new Map<string, string>();
  for (const g of globalTasks) {
    if (typeof g?.id === 'string' && g.id.trim()) {
      globalIdMap.set(g.id.trim(), g.id.trim());
      if (typeof g.alias === 'string' && g.alias.trim()) {
        globalIdMap.set(g.alias.trim(), g.id.trim());
      }
    }
  }

  const validRecords: Array<Record<string, unknown>> = [];
  const privateIds = new Set<string>();
  for (const entry of rawList) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const r = entry as Record<string, unknown>;
    const id = typeof r.id === 'string' ? r.id.trim() : '';
    if (!id || privateIds.has(id)) continue;
    privateIds.add(id);
    validRecords.push(r);
  }

  const items: PrivateTaskPreviewItem[] = validRecords.map((r) => {
    const id = String(r.id).trim();
    const title = typeof r.title === 'string' && r.title.trim() ? r.title.trim() : '(untitled)';
    const status = normalizePrivateStatus(r.status);
    const priority = normalizePrivatePriority(r.priority);
    const assignee = typeof r.assignee === 'string' && r.assignee.trim() ? r.assignee.trim() : undefined;
    const externalKeyRaw = typeof r.externalKey === 'string' && r.externalKey.trim()
      ? r.externalKey.trim()
      : (typeof r.hifoxTaskId === 'string' && r.hifoxTaskId.trim()
        ? r.hifoxTaskId.trim()
        : (typeof r.ticketKey === 'string' && r.ticketKey.trim() ? r.ticketKey.trim() : undefined));

    // Resolve suggested parentId in order: explicit parentId -> globalCardId -> auditSource
    let suggestedParentId: string | null = null;
    const candidates = [r.parentId, r.globalCardId, r.auditSource];
    for (const cand of candidates) {
      if (typeof cand !== 'string' || !cand.trim()) continue;
      const key = cand.trim();
      if (key === id) continue;
      if (globalIdMap.has(key)) {
        suggestedParentId = globalIdMap.get(key)!;
        break;
      }
      if (privateIds.has(key)) {
        suggestedParentId = key;
        break;
      }
    }

    const dependsRaw = Array.isArray(r.dependsOn) ? r.dependsOn : (Array.isArray(r.deps) ? r.deps : []);
    const dependsOn = dependsRaw.filter((d): d is string => typeof d === 'string' && !!d.trim()).map((d) => d.trim());

    let description = typeof r.description === 'string' && r.description.trim() ? r.description.trim() : undefined;
    if (!description) {
      const metaLines: string[] = [];
      if (typeof r.hifoxUrl === 'string' && r.hifoxUrl.trim()) metaLines.push(`Link: ${r.hifoxUrl.trim()}`);
      if (typeof r.branch === 'string' && r.branch.trim()) metaLines.push(`Branch: ${r.branch.trim()}`);
      if (typeof r.worktree === 'string' && r.worktree.trim()) metaLines.push(`Worktree: ${r.worktree.trim()}`);
      if (typeof r.stage === 'string' && r.stage.trim()) metaLines.push(`Stage: ${r.stage.trim()}`);
      if (typeof r.notes === 'string' && r.notes.trim()) metaLines.push(r.notes.trim());
      if (metaLines.length > 0) description = metaLines.join('\n');
    }

    const createdAt = typeof r.createdAt === 'string' && r.createdAt.trim()
      ? r.createdAt.trim()
      : new Date().toISOString();
    const updatedAt = typeof r.updatedAt === 'string' && r.updatedAt.trim() ? r.updatedAt.trim() : undefined;
    const doneAt = status === 'done'
      ? (typeof r.doneAt === 'string' && r.doneAt.trim() ? r.doneAt.trim() : updatedAt)
      : undefined;
    const result = typeof r.result === 'string' && r.result.trim() ? r.result.trim() : undefined;

    const card: Record<string, unknown> = {
      id,
      title,
      status,
      priority,
      dependsOn,
      createdAt,
      ...(description ? { description } : {}),
      ...(assignee ? { assignee } : {}),
      ...(externalKeyRaw ? { externalKey: externalKeyRaw } : {}),
      ...(suggestedParentId ? { parentId: suggestedParentId } : {}),
      ...(updatedAt ? { updatedAt } : {}),
      ...(doneAt ? { doneAt } : {}),
      ...(result ? { result } : {}),
      importedFrom: agentId
    };

    return {
      id,
      title,
      status,
      assignee,
      priority,
      externalKey: externalKeyRaw,
      suggestedParentId,
      alreadyImported: globalIdMap.has(id),
      card
    };
  });

  const importableCount = items.filter((i) => !i.alreadyImported).length;
  return {
    exists: true,
    agentId,
    total: items.length,
    importableCount,
    skippedCount: items.length - importableCount,
    items
  };
}

/**
 * Resolve final cards to append into global `tasks.json`, preventing dangling `parentId`s and cycles.
 */
export function buildImportedSubtasks(
  preview: PrivateTaskImportPreview,
  globalTasks: ReadonlyArray<{ id?: unknown; alias?: unknown; parentId?: unknown }>,
  opts: {
    selectedIds?: readonly string[];
    defaultParentId?: string | null;
    overrideParent?: boolean;
    departmentId?: string | null;
  } = {}
): { cards: Record<string, unknown>[]; skipped: number } {
  const globalIdMap = new Map<string, string>();
  const parentOf = new Map<string, string | null>();
  for (const g of globalTasks) {
    if (typeof g?.id === 'string' && g.id.trim()) {
      const gid = g.id.trim();
      globalIdMap.set(gid, gid);
      if (typeof g.alias === 'string' && g.alias.trim()) globalIdMap.set(g.alias.trim(), gid);
      parentOf.set(gid, typeof g.parentId === 'string' && g.parentId.trim() ? g.parentId.trim() : null);
    }
  }

  const selectedSet = opts.selectedIds ? new Set(opts.selectedIds) : null;
  let skipped = 0;
  const chosen: PrivateTaskPreviewItem[] = [];
  for (const item of preview.items) {
    if (selectedSet && !selectedSet.has(item.id)) continue;
    if (item.alreadyImported || globalIdMap.has(item.id)) {
      skipped += 1;
      continue;
    }
    chosen.push(item);
  }

  const batchIds = new Set(chosen.map((c) => c.id));
  const rawDefaultParent = typeof opts.defaultParentId === 'string' && opts.defaultParentId.trim()
    ? opts.defaultParentId.trim()
    : null;
  const resolvedDefaultParent = rawDefaultParent
    ? (globalIdMap.get(rawDefaultParent) ?? (batchIds.has(rawDefaultParent) ? rawDefaultParent : null))
    : null;
  const deptId = typeof opts.departmentId === 'string' && opts.departmentId.trim() ? opts.departmentId.trim() : undefined;

  // Assign tentative parentIds first, ensuring every parent actually exists in globalTasks or this batch.
  const tentativeParent = new Map<string, string | null>();
  for (const item of chosen) {
    let pid: string | null = null;
    if (opts.overrideParent && resolvedDefaultParent && resolvedDefaultParent !== item.id) {
      pid = resolvedDefaultParent;
    } else if (item.suggestedParentId && item.suggestedParentId !== item.id) {
      const mapped = globalIdMap.get(item.suggestedParentId) ?? (batchIds.has(item.suggestedParentId) ? item.suggestedParentId : null);
      pid = mapped ?? (resolvedDefaultParent && resolvedDefaultParent !== item.id ? resolvedDefaultParent : null);
    } else if (resolvedDefaultParent && resolvedDefaultParent !== item.id) {
      pid = resolvedDefaultParent;
    }
    tentativeParent.set(item.id, pid);
    parentOf.set(item.id, pid);
  }

  // Break any cycle before returning cards.
  const createsCycle = (id: string, pid: string): boolean => {
    const seen = new Set<string>([id]);
    let cur: string | null | undefined = pid;
    while (cur) {
      if (seen.has(cur)) return true;
      seen.add(cur);
      cur = parentOf.get(cur) ?? null;
    }
    return false;
  };

  const cards = chosen.map((item) => {
    let pid = tentativeParent.get(item.id) ?? null;
    if (pid && createsCycle(item.id, pid)) {
      pid = null;
      parentOf.set(item.id, null);
    }
    const next: Record<string, unknown> = { ...item.card };
    if (pid) next.parentId = pid;
    else delete next.parentId;
    if (deptId) next.departmentId = deptId;
    return next;
  });

  return { cards, skipped };
}
