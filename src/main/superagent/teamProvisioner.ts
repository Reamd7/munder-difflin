/**
 * Ephemeral Team Architect Launcher (`teamProvisioner.ts`).
 *
 * Spawns an independent, isolated temporary PTY terminal using the orchestrator's
 * (`god`) exact effective launch command/provider/model so deep exploration of
 * 1..N target local repositories and team construction NEVER pollutes `god`'s
 * context window or transcript.
 *
 * Security invariants:
 * - Temporary provisioning authority is granted ONLY for the single spawned
 *   `architectId` (`worker-architect-<hex>`) and revoked immediately if spawning
 *   fails or when the terminal tears down (`teardownPty`).
 * - Provisioners may list org, create/update departments, hire permanent agents,
 *   and assign members, but may NEVER delete existing departments.
 * - All 1..N target repo paths are validated fail-closed BEFORE granting or spawning.
 *
 * Zero Electron imports. Safe in main and `node:test`.
 */
import { randomBytes } from 'node:crypto';
import { isAbsolute } from 'node:path';
import {
  commandForExplicitProvider,
  inferAgentProvider,
  normalizeAgentProvider,
  providerPreset,
  type AgentProvider
} from '../../shared/agentProvider';
import { effectiveGodCommand } from '../../shared/godCommand';
import type { HiveDepartment, OrgAgentLike } from '../../shared/orgHierarchy';
import { spawnedCard, type SpawnedCard } from '../../shared/spawnedCard';
import {
  buildTeamProvisioningBrief,
  findTeamPreset,
  findTeamPresetTier,
  type RepoProfile,
  type TeamProvisionRequest,
  type TeamProvisionResult
} from '../../shared/teamPresets';
import type { AgentSpawnOptions, SpawnResult } from '../../core/spawnAgent';
import { isSafeCommandName } from '../shellEnv';
import { buildWorkerLaunch, type WorkerLaunch } from '../workerLaunch';
import { inspectLocalRepos } from './repoInspector';

export const MAX_PROVISION_REPOS = 12;

export interface GodLaunchConfigInput {
  godProvider?: AgentProvider | string;
  godModel?: string;
  godCommand?: string;
  /** Optional live floor card overrides for God (wins when matching provider). */
  liveGodCommand?: string;
  liveGodModel?: string;
  defaultCommand?: string;
  autoMode: boolean;
}

export interface ResolvedGodProvisionerLaunch extends WorkerLaunch {
  provider: AgentProvider;
  model?: string;
}

/**
 * Resolve the exact executable, argv, provider, and model used by `god` so the
 * Ephemeral Team Architect runs with God's full intelligence and flags in its
 * own isolated terminal.
 */
export function resolveGodProvisionerLaunch(cfg: GodLaunchConfigInput): ResolvedGodProvisionerLaunch {
  const godProvider: AgentProvider = normalizeAgentProvider(cfg.godProvider) ?? 'claude';
  const preset = providerPreset(godProvider);
  const derivedDefault =
    commandForExplicitProvider(godProvider, cfg.defaultCommand)
    || preset.defaultCommand
    || cfg.defaultCommand
    || 'claude';
  const rawOverride = (cfg.liveGodCommand && cfg.liveGodCommand.trim())
    ? cfg.liveGodCommand.trim()
    : (cfg.godCommand ?? '');
  const resolvedLine = effectiveGodCommand(rawOverride, derivedDefault, godProvider);
  const model = (cfg.liveGodModel && cfg.liveGodModel.trim())
    ? cfg.liveGodModel.trim()
    : ((cfg.godModel && cfg.godModel.trim())
      ? cfg.godModel.trim()
      : preset.recommendedOrchestratorModel);

  const launch = buildWorkerLaunch({
    requestCommand: resolvedLine,
    requestProvider: godProvider,
    requestModel: model,
    defaultCommand: derivedDefault,
    autoMode: cfg.autoMode
  });
  const provider = inferAgentProvider(launch.command, godProvider);
  return { ...launch, provider, ...(model ? { model } : {}) };
}

export interface TeamProvisionerDeps {
  isHiveEnabled: () => boolean;
  isOrchestratorHireAllowed: () => boolean;
  getGodLaunchConfig: () => GodLaunchConfigInput;
  getRegistry: () => {
    godId?: string | null;
    departments?: HiveDepartment[];
    agents: Record<string, OrgAgentLike & { id: string; name: string; archived?: boolean }>;
  };
  isCommandAvailable: (bin: string) => boolean;
  inspectRepos?: (paths: readonly string[]) => RepoProfile[];
  grantProvisioner: (architectId: string) => void;
  revokeProvisioner: (architectId: string) => void;
  spawnArchitect: (opts: AgentSpawnOptions) => Promise<SpawnResult>;
  registerLiveArchitect?: (args: {
    architectId: string;
    reqId: string;
    name: string;
    cwd: string;
    baseBranch: string;
    provider: AgentProvider;
    model?: string;
    brief: string;
    godId: string;
  }) => void;
  broadcastAgentSpawned?: (card: SpawnedCard) => void;
  deliverBrief: (args: {
    architectId: string;
    reqId: string;
    subject: string;
    brief: string;
    godId: string;
  }) => void;
  killFailedArchitect?: (architectId: string) => void;
  appendHiveLog?: (entry: Record<string, unknown>) => void;
}

/**
 * Validate a Team Preset provisioning request, inspect 1..N local repositories,
 * grant scoped temporary provisioning auth, spawn an isolated Team Architect PTY
 * using God's launch command, and deliver the compiled SDLC brief.
 */
export async function executeTeamPresetLaunch(
  req: TeamProvisionRequest,
  deps: TeamProvisionerDeps
): Promise<TeamProvisionResult> {
  if (!deps.isHiveEnabled()) {
    return { ok: false, error: 'Hive is not enabled' };
  }
  if (!deps.isOrchestratorHireAllowed()) {
    return { ok: false, error: 'Orchestrator agent spawning is disabled in Settings -> Autonomy & Budgets' };
  }

  const presetId = typeof req?.presetId === 'string' ? req.presetId.trim() : '';
  const preset = findTeamPreset(presetId);
  if (!preset) {
    return { ok: false, error: `Unknown team preset "${presetId || '(empty)'}"` };
  }

  const tierId = typeof req?.tier === 'string' ? req.tier.trim() : '';
  const tier = findTeamPresetTier(preset, tierId);
  if (!tier) {
    return { ok: false, error: `Invalid preset tier "${tierId || '(empty)'}" for preset "${preset.id}"` };
  }

  if (!Array.isArray(req.repoPaths) || req.repoPaths.length === 0) {
    return { ok: false, error: 'At least one local project path is required' };
  }
  const cleanedPaths = req.repoPaths
    .filter((p): p is string => typeof p === 'string' && p.trim().length > 0)
    .map((p) => p.trim());
  if (cleanedPaths.length === 0) {
    return { ok: false, error: 'At least one non-empty local project path is required' };
  }
  if (cleanedPaths.length > MAX_PROVISION_REPOS) {
    return { ok: false, error: `Too many target repositories (${cleanedPaths.length} > ${MAX_PROVISION_REPOS})` };
  }

  const inspector = deps.inspectRepos ?? inspectLocalRepos;
  const repoProfiles = inspector(cleanedPaths);
  if (repoProfiles.length === 0) {
    return { ok: false, error: 'No valid local project directories provided' };
  }
  const badRepo = repoProfiles.find((r) => !r.exists || !r.isDirectory);
  if (badRepo) {
    return {
      ok: false,
      repoProfiles,
      error: badRepo.error ?? `Invalid local repository directory: ${badRepo.path}`
    };
  }

  const launch = resolveGodProvisionerLaunch(deps.getGodLaunchConfig());
  if (!isSafeCommandName(launch.bin) && !isAbsolute(launch.bin)) {
    return { ok: false, error: `Refusing launch: God engine binary "${launch.bin}" is not a safe executable name` };
  }
  if (!deps.isCommandAvailable(launch.bin)) {
    return { ok: false, error: `God engine CLI "${launch.bin}" is not installed on this machine` };
  }

  const reg = deps.getRegistry();
  const godId = reg.godId?.trim() || 'god';
  const existingDepartments = (reg.departments ?? []).map((d) => ({ id: d.id, name: d.name }));
  const existingAgentIds = Object.keys(reg.agents ?? {});

  const shortHex = randomBytes(4).toString('hex');
  const reqId = `architect-${shortHex}`;
  const architectId = `worker-${reqId}`;
  const deptHint = typeof req.departmentName === 'string' ? req.departmentName.trim() : '';
  const architectName = deptHint
    ? `${preset.fallbackName} Architect · ${deptHint}`
    : `${preset.fallbackName} Architect (${repoProfiles[0].name})`;

  const includeRsiSteward = req.includeRsiSteward !== false;
  const memberProvider = typeof req.memberProvider === 'string' && req.memberProvider.trim()
    ? req.memberProvider.trim()
    : undefined;
  const memberModel = typeof req.memberModel === 'string' && req.memberModel.trim()
    ? req.memberModel.trim()
    : undefined;

  const brief = buildTeamProvisioningBrief({
    preset,
    tier,
    repoProfiles,
    departmentName: deptHint || undefined,
    goal: typeof req.goal === 'string' && req.goal.trim() ? req.goal.trim() : undefined,
    includeRsiSteward,
    memberProvider,
    memberModel,
    existingDepartments,
    existingAgentIds,
    godId
  });

  const primaryRepo = repoProfiles[0];
  const spawnOpts: AgentSpawnOptions = {
    id: architectId,
    cwd: primaryRepo.path,
    command: launch.bin,
    args: launch.args,
    cols: 120,
    rows: 32,
    provider: launch.provider,
    isolate: false,
    installNow: true,
    hive: {
      id: architectId,
      name: architectName,
      role: 'temp',
      cwd: primaryRepo.path,
      provider: launch.provider,
      capabilities: ['team-architect', 'org-provisioning', preset.id]
    }
  };

  // Grant scoped provisioner permission right before spawn; revoke fail-closed on any failure.
  deps.grantProvisioner(architectId);
  let spawned: SpawnResult;
  try {
    spawned = await deps.spawnArchitect(spawnOpts);
  } catch (e) {
    deps.revokeProvisioner(architectId);
    return {
      ok: false,
      repoProfiles,
      error: `Failed to spawn Team Architect: ${e instanceof Error ? e.message : String(e)}`
    };
  }
  if (!spawned.ok) {
    deps.revokeProvisioner(architectId);
    return {
      ok: false,
      repoProfiles,
      error: spawned.error ?? `Failed to spawn Team Architect (${launch.bin})`
    };
  }

  const card = spawnedCard({
    id: architectId,
    name: architectName,
    provider: spawnOpts.provider ?? launch.provider,
    cwd: spawned.cwd ?? primaryRepo.path,
    project: primaryRepo.name,
    command: launch.command,
    args: spawnOpts.args,
    role: 'temp'
  });

  deps.broadcastAgentSpawned?.(card);
  deps.registerLiveArchitect?.({
    architectId,
    reqId,
    name: architectName,
    cwd: spawned.cwd ?? primaryRepo.path,
    baseBranch: primaryRepo.defaultBranch ?? 'main',
    provider: spawnOpts.provider ?? launch.provider,
    model: launch.model,
    brief,
    godId
  });

  try {
    deps.deliverBrief({
      architectId,
      reqId,
      subject: architectName,
      brief,
      godId
    });
  } catch (e) {
    deps.revokeProvisioner(architectId);
    try { deps.killFailedArchitect?.(architectId); } catch { /* best-effort */ }
    return {
      ok: false,
      repoProfiles,
      error: `Team Architect spawned but brief delivery failed: ${e instanceof Error ? e.message : String(e)}`
    };
  }

  deps.appendHiveLog?.({
    kind: 'team-preset-architect-launched',
    architectId,
    presetId: preset.id,
    tier: tier.id,
    repoCount: repoProfiles.length,
    repos: repoProfiles.map((r) => r.path),
    provider: card.provider,
    ...(launch.model ? { model: launch.model } : {}),
    includeRsiSteward
  });

  return {
    ok: true,
    architectId,
    architectName,
    provider: card.provider,
    model: launch.model,
    command: launch.command,
    repoProfiles
  };
}
