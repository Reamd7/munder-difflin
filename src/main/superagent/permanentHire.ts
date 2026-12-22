/**
 * Permanent Agent Hiring for Router / God Agent.
 *
 * Lets the orchestrator (`god`) create lasting (permanent) employees — either via
 * `HIVE_ROOT/hire-requests/<id>.json` (or `spawn-requests/<id>.json` with `"permanent": true`)
 * or synchronously via `md-work hire` -> `POST /work/hire`.
 *
 * Unlike ephemeral temps (`worker-<id>`, `role: 'temp'`), permanent hires:
 * - Receive a clean non-temp agent ID (never reaped by the temp idle/done reaper).
 * - Persist on the office floor & Hive registry across restarts.
 * - Can run locally OR on any configured Remote Machine (Scheme A SSH / Scheme B Agent).
 *
 * Zero Electron imports.
 */
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { basename, isAbsolute } from 'node:path';
import { inferAgentProvider, type AgentProvider } from '../../shared/agentProvider';
import { isTempAgentId } from '../../shared/tempAgent';
import { spawnedCard, type SpawnedCard } from '../../shared/spawnedCard';
import {
  resolveHireOrgAssignment,
  type AgentTier,
  type HiveDepartment,
  type HiveLeadConfig,
  type OrgAgentLike
} from '../../shared/orgHierarchy';
import { isSafeCommandName } from '../shellEnv';
import { defaultHiveProjectFolder, inHiveProjects, makeHiveProjectFolder } from '../../core/hiveProjects';
import type { AgentSpawnOptions, SpawnResult } from '../../core/spawnAgent';
import { buildWorkerLaunch } from '../workerLaunch';
import { expandTilde } from '../fs';

export interface PermanentHireRequest {
  id?: string;
  name?: string;
  role?: string;
  cwd?: string;
  /** Spawn in an isolated git worktree cut from cwd (same as Add Agent's Git isolation checkbox). */
  isolate?: boolean;
  provider?: AgentProvider | string;
  command?: string;
  model?: string;
  remoteMachineId?: string;
  character?: string;
  accent?: string;
  capabilities?: string[];
  standingGoal?: string;
  initialTask?: string;
  /** Optional org hierarchy assignment (`parentId`, `departmentId`, `tier`). */
  parentId?: string;
  departmentId?: string;
  tier?: AgentTier | string;
}

export interface PermanentHireResult {
  ok: boolean;
  agent?: {
    id: string;
    name: string;
    role: string;
    provider: AgentProvider;
    model?: string;
    cwd: string;
    command: string;
    worktreePath?: string;
    remoteMachineId?: string;
    remoteCwd?: string;
    parentId?: string;
    departmentId?: string;
    tier?: AgentTier;
  };
  card?: SpawnedCard;
  error?: string;
}

export interface RemoteMachineLookup {
  id: string;
  name: string;
  enabled: boolean;
  defaultCwd: string;
}

export interface PermanentHireDeps {
  isHiveEnabled: () => boolean;
  getHiveRoot: () => string | null;
  getExistingAgents: () => Record<string, OrgAgentLike & { id: string; name: string; archived?: boolean; role?: string }>;
  getDepartments?: () => readonly HiveDepartment[];
  getGodId?: () => string | null | undefined;
  callerId?: string;
  callerIsLead?: boolean;
  applyAgentOrg?: (agentId: string, patch: { parentId?: string | null; departmentId?: string | null; tier?: AgentTier; leadConfig?: HiveLeadConfig | null }) => { ok: boolean; error?: string };
  killFailedHire?: (agentId: string) => void | Promise<void>;
  isOrchestratorHireAllowed: () => boolean;
  getRegisteredRepos: () => string[];
  getDefaultCommand: () => string;
  getAutoMode: () => boolean;
  getSubAgentDefaultModel?: () => string | undefined;
  isCommandAvailable: (bin: string) => boolean;
  findRemoteMachine?: (idOrName: string) => RemoteMachineLookup | null;
  spawnPermanentAgent: (opts: AgentSpawnOptions) => Promise<SpawnResult>;
  setStandingGoal?: (agentId: string, goal: string) => void;
  broadcastAgentSpawned?: (card: SpawnedCard) => void;
  sendInitialTask?: (agentId: string, subject: string, body: string) => void;
  appendHiveLog?: (entry: Record<string, unknown>) => void;
}

const RESERVED_IDS = new Set(['god', 'router', 'watchdog', 'verifier', 'operator', 'human', 'system']);

export function sanitizePermanentAgentId(rawId: string | undefined, fallbackName: string): string {
  const baseSource = (rawId && rawId.trim()) ? rawId.trim() : fallbackName;
  let slug = baseSource
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);
  if (!slug || RESERVED_IDS.has(slug)) {
    slug = `agent-${randomBytes(3).toString('hex')}`;
  }
  if (isTempAgentId(slug)) {
    slug = `agent-${slug.replace(/^worker-/, '')}`;
  }
  if (!rawId?.trim()) {
    return `${slug}-${randomBytes(2).toString('hex')}`;
  }
  return slug;
}

/**
 * Validate and execute a permanent employee hire request initiated by the Router/God agent.
 */
export async function executePermanentHire(
  req: PermanentHireRequest,
  deps: PermanentHireDeps
): Promise<PermanentHireResult> {
  if (!deps.isHiveEnabled()) {
    return { ok: false, error: 'Hive is not enabled' };
  }
  if (!deps.isOrchestratorHireAllowed()) {
    return { ok: false, error: 'Orchestrator agent spawning is disabled in Settings -> Autonomy & Budgets' };
  }

  const rawName = typeof req.name === 'string' ? req.name.trim() : '';
  const rawRole = typeof req.role === 'string' ? req.role.trim() : '';
  const rawId = typeof req.id === 'string' ? req.id.trim() : '';
  if (!rawName && !rawId) {
    return { ok: false, error: 'Permanent hire requires "name" (e.g. "Backend Engineer")' };
  }
  const displayName = rawName || rawId;
  const role = rawRole && rawRole.toLowerCase() !== 'temp'
    ? rawRole
    : `Permanent team member (${displayName})`;

  if (req.isolate !== undefined && typeof req.isolate !== 'boolean') {
    return { ok: false, error: '"isolate" must be a boolean' };
  }

  const existing = deps.getExistingAgents();
  const departments = deps.getDepartments ? deps.getDepartments() : [];
  let agentId = sanitizePermanentAgentId(rawId || undefined, displayName);
  if (!rawId) {
    // Auto-generated ids must never collide with either live OR archived agents.
    while (existing[agentId]) {
      agentId = `${sanitizePermanentAgentId(undefined, displayName)}`;
    }
  } else if (existing[agentId] && !existing[agentId].archived) {
    return { ok: false, error: `Agent id "${agentId}" already exists on the floor. Pick a new id or dispatch to "${agentId}".` };
  }

  const isArchivedReuse = Boolean(existing[agentId]?.archived);
  if (isArchivedReuse) {
    // Never let a department Lead hijack/revive an archived agent id (could belong to another department,
    // carry live children, or still be referenced as a department's leadId).
    if (deps.callerIsLead) {
      return { ok: false, error: `Lead "${deps.callerId || 'unknown'}" cannot reuse archived agent id "${agentId}"; pick a new id.` };
    }
    const liveChildren = Object.entries(existing)
      .filter(([cid, a]) => cid !== agentId && !a.archived && a.parentId === agentId)
      .map(([cid]) => cid);
    if (liveChildren.length > 0) {
      return { ok: false, error: `Archived agent id "${agentId}" still has live subordinate(s) (${liveChildren.join(', ')}); pick a new id or reassign them first.` };
    }
  }

  // Validate & resolve optional org hierarchy (`parentId`, `departmentId`, `tier`) BEFORE spawning.
  const orgResolved = resolveHireOrgAssignment(
    { parentId: req.parentId, departmentId: req.departmentId, tier: req.tier },
    existing,
    departments,
    deps.getGodId ? deps.getGodId() : undefined,
    { callerId: deps.callerId, callerIsLead: deps.callerIsLead, targetAgentId: agentId }
  );
  if (!orgResolved.ok) {
    return { ok: false, error: orgResolved.error };
  }
  const orgAssignment = orgResolved.assignment;

  if (isArchivedReuse) {
    const ledDept = departments.find((d) => d.leadId === agentId);
    if (ledDept && (orgAssignment?.tier !== 'lead' || (orgAssignment?.departmentId && orgAssignment.departmentId !== ledDept.id))) {
      return { ok: false, error: `Archived agent id "${agentId}" is still assigned as lead of department "${ledDept.id}"; pick a new id or update departments first.` };
    }
  }

  // Optional remote machine resolution (accepts exact ID or case-insensitive name)
  let remoteMachine: RemoteMachineLookup | null = null;
  const rawRemote = typeof req.remoteMachineId === 'string' ? req.remoteMachineId.trim() : '';
  if (rawRemote) {
    remoteMachine = deps.findRemoteMachine ? deps.findRemoteMachine(rawRemote) : null;
    if (!remoteMachine) {
      return { ok: false, error: `Remote machine not found: "${rawRemote}"` };
    }
    if (!remoteMachine.enabled) {
      return { ok: false, error: `Remote machine "${remoteMachine.name}" is disabled` };
    }
  }

  // Resolve working directory
  let cwd = typeof req.cwd === 'string' && req.cwd.trim() ? req.cwd.trim() : '';
  if (remoteMachine) {
    cwd = cwd || remoteMachine.defaultCwd || '~';
  } else {
    if (cwd) cwd = expandTilde(cwd);
    const hiveRoot = deps.getHiveRoot();
    try {
      if (cwd && hiveRoot && inHiveProjects(hiveRoot, cwd)) {
        makeHiveProjectFolder(hiveRoot, cwd);
      } else if (!cwd && hiveRoot && deps.getRegisteredRepos().length === 0) {
        cwd = defaultHiveProjectFolder(hiveRoot, agentId);
      } else if (!cwd && deps.getRegisteredRepos().length > 0) {
        cwd = deps.getRegisteredRepos()[0];
      }
    } catch (e) {
      return { ok: false, error: `Project folder could not be created: ${e instanceof Error ? e.message : String(e)}` };
    }
    if (!cwd || !existsSync(cwd)) {
      return { ok: false, error: `"cwd" missing or directory not found (${cwd || 'unset'})` };
    }
  }

  // Resolve engine binary + argv safely
  const launch = buildWorkerLaunch({
    requestCommand: typeof req.command === 'string' ? req.command.trim() || undefined : undefined,
    requestProvider: typeof req.provider === 'string' ? req.provider.trim() || undefined : undefined,
    requestModel: typeof req.model === 'string' ? req.model.trim() || undefined : undefined,
    fallbackModel: deps.getSubAgentDefaultModel?.(),
    defaultCommand: deps.getDefaultCommand(),
    autoMode: deps.getAutoMode()
  });

  if (!isSafeCommandName(launch.bin) && !isAbsolute(launch.bin)) {
    return { ok: false, error: `Refusing hire: engine command "${launch.bin}" is not a safe executable name` };
  }
  if (!remoteMachine && !deps.isCommandAvailable(launch.bin)) {
    return { ok: false, error: `Engine CLI "${launch.bin}" is not installed on this machine` };
  }

  const capabilities = Array.isArray(req.capabilities)
    ? req.capabilities.filter((c): c is string => typeof c === 'string' && c.trim().length > 0).map((c) => c.trim())
    : undefined;
  const standingGoal = typeof req.standingGoal === 'string' && req.standingGoal.trim()
    ? req.standingGoal.trim()
    : undefined;

  const resolvedProvider = inferAgentProvider(launch.command, req.provider);
  const spawnOpts: AgentSpawnOptions = {
    id: agentId,
    cwd,
    command: launch.bin,
    args: launch.args,
    provider: resolvedProvider,
    ...(req.isolate === true && !remoteMachine ? { isolate: true } : {}),
    ...(remoteMachine ? { remoteMachineId: remoteMachine.id, remoteCwd: cwd } : {}),
    installNow: true,
    hive: {
      id: agentId,
      name: displayName,
      role,
      cwd,
      provider: resolvedProvider,
      ...(capabilities && capabilities.length > 0 ? { capabilities } : {}),
      ...(remoteMachine ? { remoteMachineId: remoteMachine.id, remoteCwd: cwd } : {}),
      ...(isArchivedReuse ? {
        parentId: orgAssignment?.parentId ?? null,
        departmentId: orgAssignment?.departmentId ?? null,
        tier: orgAssignment?.tier ?? 'member',
        leadConfig: null
      } : {
        ...(orgAssignment?.parentId ? { parentId: orgAssignment.parentId } : {}),
        ...(orgAssignment?.departmentId ? { departmentId: orgAssignment.departmentId } : {}),
        ...(orgAssignment?.tier ? { tier: orgAssignment.tier } : {})
      })
    }
  };

  const spawned = await deps.spawnPermanentAgent(spawnOpts);
  if (!spawned.ok) {
    return { ok: false, error: spawned.error ?? `Failed to spawn permanent agent "${displayName}"` };
  }
  const orgPatch: { parentId?: string | null; departmentId?: string | null; tier?: AgentTier; leadConfig?: HiveLeadConfig | null } | null = isArchivedReuse
    ? {
        parentId: orgAssignment?.parentId ?? null,
        departmentId: orgAssignment?.departmentId ?? null,
        tier: orgAssignment?.tier ?? 'member',
        leadConfig: null
      }
    : (orgAssignment ? { ...orgAssignment } : null);
  if (orgPatch && deps.applyAgentOrg) {
    let orgRes: { ok: boolean; error?: string };
    try {
      orgRes = deps.applyAgentOrg(agentId, orgPatch);
    } catch (e) {
      orgRes = { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
    if (!orgRes.ok) {
      deps.appendHiveLog?.({ kind: 'org-assign-failed', agentId, ...orgPatch, error: orgRes.error });
      try { await deps.killFailedHire?.(agentId); } catch { /* best-effort teardown */ }
      return { ok: false, error: `Failed to persist org assignment for "${agentId}": ${orgRes.error ?? 'unknown error'}` };
    }
  }
  if (standingGoal) {
    try { deps.setStandingGoal?.(agentId, standingGoal); } catch { /* best-effort */ }
  }

  const resolvedCwd = spawned.cwd ?? cwd;
  const worktreePath = spawned.worktreePath;
  const card = spawnedCard({
    id: agentId,
    name: displayName,
    provider: spawnOpts.provider ?? spawnOpts.hive?.provider,
    cwd: resolvedCwd,
    project: basename(cwd),
    command: launch.command,
    args: spawnOpts.args,
    role,
    worktreePath,
    character: typeof req.character === 'string' ? req.character.trim() || undefined : undefined,
    accent: typeof req.accent === 'string' ? req.accent.trim() || undefined : undefined,
    ...(standingGoal ? { standingGoal } : {}),
    ...(remoteMachine ? { remoteMachineId: remoteMachine.id, remoteCwd: resolvedCwd } : {}),
    ...(orgAssignment?.parentId ? { parentId: orgAssignment.parentId } : {}),
    ...(orgAssignment?.departmentId ? { departmentId: orgAssignment.departmentId } : {}),
    ...(orgAssignment?.tier ? { tier: orgAssignment.tier } : {})
  });

  deps.broadcastAgentSpawned?.(card);
  deps.appendHiveLog?.({
    kind: 'agent-hired',
    id: agentId,
    name: displayName,
    role,
    provider: card.provider,
    cwd: resolvedCwd,
    ...(worktreePath ? { worktreePath } : {}),
    ...(remoteMachine ? { remoteMachineId: remoteMachine.id } : {}),
    ...(orgAssignment?.parentId ? { parentId: orgAssignment.parentId } : {}),
    ...(orgAssignment?.departmentId ? { departmentId: orgAssignment.departmentId } : {}),
    ...(orgAssignment?.tier ? { tier: orgAssignment.tier } : {})
  });

  const initialTask = typeof req.initialTask === 'string' ? req.initialTask.trim() : '';
  if (initialTask) {
    deps.sendInitialTask?.(agentId, `[Welcome / First task] ${displayName}`, initialTask);
  }

  return {
    ok: true,
    agent: {
      id: agentId,
      name: displayName,
      role,
      provider: card.provider,
      model: card.model,
      cwd: resolvedCwd,
      command: launch.command,
      ...(worktreePath ? { worktreePath } : {}),
      ...(remoteMachine ? { remoteMachineId: remoteMachine.id, remoteCwd: resolvedCwd } : {}),
      ...(orgAssignment?.parentId ? { parentId: orgAssignment.parentId } : {}),
      ...(orgAssignment?.departmentId ? { departmentId: orgAssignment.departmentId } : {}),
      ...(orgAssignment?.tier ? { tier: orgAssignment.tier } : {})
    },
    card
  };
}
