/**
 * Unified `RsiCanaryService` Control Plane Facade (Spec v3 Stages 1 + 2 + 3).
 *
 * Composes all 12 RSI modules under one zero-Electron service boundary and guarantees
 * the Hard Canary Firewall (`assertRsiCanaryDepartment`) on every department operation.
 *
 * Zero Electron imports.
 */
import { randomBytes } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { HiveDepartment } from '../../shared/orgHierarchy';
import {
  evaluateAssetRent,
  type RsiBanditArmRecord,
  type RsiBundleRecord,
  type RsiEpisodeRecord,
  type RsiGlobalWorktreeRecord,
  type RsiOrgProposal,
  type RsiShortcutAsset,
  type RsiSimLedgerEntry,
  type RsiToolAsset,
  type RsiWorkerRecord,
  type RsiWorktreeMount,
  type WorktreeMountAccess
} from '../../shared/rsiCanary';
import type { SqliteDatabase } from '../db';
import { RsiEvolutionArchive } from './archive';
import { RsiBanditRouter } from './banditRouter';
import { RsiBundleStore } from './bundleStore';
import { assertRsiCanaryDepartment, isRsiCanaryDepartment } from './firewall';
import { RsiGitBundleSync, type RemoteRsiSyncTransport } from './gitBundleSync';
import type { OfflineReplayRunner } from './offlineReplay';
import { RsiOrgAdvisor } from './orgAdvisor';
import { RsiCanaryPaths } from './paths';
import { RsiRalphProposer, type CustomProposerRunner } from './proposer';
import type { RedTeamAdversaryRunner } from './redTeamAdversary';
import { RsiReplayAdversary, type ReplayVerificationReport } from './replayAdversary';
import { RsiTraceCollector, computeHumanEditDiffLines, type RecordEpisodeInput } from './traceCollector';
import { RsiWorkerManager } from './workerManager';
import { RsiWorkspaceRenderer, collectRealAssetTelemetry } from './workspaceRender';
import { RsiWorktreePool, assertValidGitBaseline, verifyBaselineClean } from './worktreePool';

export interface RsiDepartmentOverview {
  departmentId: string;
  departmentName: string;
  autonomyLevel: string;
  computePool: NonNullable<HiveDepartment['rsiCanary']>['computePool'];
  repoMatrix: NonNullable<HiveDepartment['rsiCanary']>['repoMatrix'];
  activeWorkingCount: number;
  worktrees: RsiGlobalWorktreeRecord[];
  workers: RsiWorkerRecord[];
  activeBundle: RsiBundleRecord;
  bundles: RsiBundleRecord[];
  paretoFrontier: RsiBundleRecord[];
  episodes: RsiEpisodeRecord[];
  simLedger: RsiSimLedgerEntry[];
  pendingHitl: RsiSimLedgerEntry[];
  shortcuts: RsiShortcutAsset[];
  tools: RsiToolAsset[];
  banditArms: RsiBanditArmRecord[];
  orgProposals: RsiOrgProposal[];
  leadWorkspaceDir: string;
}

export class RsiCanaryService {
  readonly paths: RsiCanaryPaths;
  readonly worktrees: RsiWorktreePool;
  readonly renderer: RsiWorkspaceRenderer;
  readonly workers: RsiWorkerManager;
  readonly traces: RsiTraceCollector;
  readonly bundleStore: RsiBundleStore;
  readonly archive: RsiEvolutionArchive;
  readonly proposer: RsiRalphProposer;
  readonly adversary: RsiReplayAdversary;
  readonly bandit: RsiBanditRouter;
  readonly gitSync: RsiGitBundleSync;
  readonly orgAdvisor: RsiOrgAdvisor;

  constructor(opts: {
    db: SqliteDatabase;
    hiveRoot: string;
    remoteTransport?: RemoteRsiSyncTransport;
    customProposerRunner?: CustomProposerRunner;
    offlineReplayRunner?: OfflineReplayRunner;
    redTeamRunner?: RedTeamAdversaryRunner;
    allowDeterministicProposerFallback?: boolean;
  }) {
    this.paths = new RsiCanaryPaths(opts.hiveRoot);
    this.paths.ensureBaseDirs();
    this.worktrees = new RsiWorktreePool(opts.db, this.paths);
    this.renderer = new RsiWorkspaceRenderer(this.paths);
    this.workers = new RsiWorkerManager(opts.db, this.paths);
    this.traces = new RsiTraceCollector(opts.db, this.paths);
    this.bundleStore = new RsiBundleStore(this.paths);
    this.archive = new RsiEvolutionArchive(opts.db, this.paths);
    this.proposer = new RsiRalphProposer(this.traces, this.archive, opts.customProposerRunner, {
      allowDeterministicFallback: opts.allowDeterministicProposerFallback
    });
    this.adversary = new RsiReplayAdversary(this.paths, this.bundleStore, this.archive, {
      offlineReplayRunner: opts.offlineReplayRunner,
      redTeamRunner: opts.redTeamRunner
    });
    this.bandit = new RsiBanditRouter(opts.db);
    this.gitSync = new RsiGitBundleSync(this.paths, this.bundleStore, opts.remoteTransport);
    this.orgAdvisor = new RsiOrgAdvisor(opts.db, this.workers, this.traces);
    this.archive.ensureGenesisBundle();
  }

  /** Ensure genesis bundle on disk & validate local Git baselines for a canary department. */
  async bootstrapDepartment(dept: HiveDepartment | null | undefined): Promise<
    { ok: true; leadWorkspaceDir: string; activeBundleSha: string } | { ok: false; error: string }
  > {
    const guard = assertRsiCanaryDepartment(dept);
    if (!guard.ok) return guard;
    const d = guard.dept;

    // Validate all local repo bindings are genuine Git repositories (fail-closed)
    for (const repo of d.rsiCanary.repoMatrix) {
      for (const binding of repo.nodeBindings) {
        if (binding.nodeId === 'local') {
          const check = await assertValidGitBaseline(binding.baselinePath);
          if (!check.ok) return check;
        }
      }
    }

    const activeBundle = this.getActiveBundle(d.id);
    // Ensure genesis bundle directory exists once on disk WITHOUT polluting it with active shortcuts
    if (activeBundle.sha === 'genesis') {
      this.bundleStore.assembleBundle({
        parentShas: [],
        departmentId: null,
        shortcuts: [],
        tools: [],
        fitness: activeBundle.fitness,
        noveltyScore: 1.0,
        diffFingerprint: 'genesis',
        status: 'active',
        summary: activeBundle.summary,
        forceSha: 'genesis'
      });
    }
    this.archive.setDepartmentActiveBundle(d.id, activeBundle.sha);

    const workers = this.workers.listByDepartment(d.id);
    const { leadWorkspaceDir } = this.renderer.renderLeadWorkspace({
      department: d,
      workers,
      activeBundle,
      banditSummary: this.bandit.formatRoutingSummary()
    });
    return { ok: true, leadWorkspaceDir, activeBundleSha: activeBundle.sha };
  }

  getActiveBundle(departmentId?: string): RsiBundleRecord {
    if (departmentId) {
      const pinned = this.archive.getDepartmentActiveBundle(departmentId);
      if (pinned) return pinned;
    }
    const frontier = this.archive.getParetoFrontier(departmentId);
    if (frontier.length > 0) return frontier[0];
    return this.archive.ensureGenesisBundle();
  }

  getDepartmentOverview(dept: HiveDepartment | null | undefined): { ok: true; overview: RsiDepartmentOverview } | { ok: false; error: string } {
    const guard = assertRsiCanaryDepartment(dept);
    if (!guard.ok) return guard;
    const d = guard.dept;
    const workers = this.workers.listByDepartment(d.id);
    const workerIds = new Set(workers.map((w) => w.id));
    const activeBundle = this.getActiveBundle(d.id);
    const bundles = this.archive.listBundles({ departmentId: d.id, limit: 50 });
    const deptBundleShas = new Set(bundles.filter((b) => b.departmentId === d.id).map((b) => b.sha));
    const episodes = this.traces.listEpisodesByDepartment(d.id, 40);
    const deptEpisodeIds = new Set(episodes.map((e) => e.id));

    // Scope SIM ledger, shortcuts, tools, and bandit arms to this department
    const allSim = this.archive.listSimLedger(100);
    const simLedger = allSim.filter((e) => {
      if (e.candidateBundleSha && deptBundleShas.has(e.candidateBundleSha)) return true;
      if (e.sourceEpisodeIds.some((id) => deptEpisodeIds.has(id))) return true;
      if (e.candidateBundleSha) {
        const b = this.archive.getBundle(e.candidateBundleSha);
        if (b && b.departmentId === d.id) return true;
      }
      return false;
    }).slice(0, 50);

    const includedScRefs = new Set<string>(bundles.flatMap((b) => b.includedShortcuts));
    const includedTlRefs = new Set<string>(bundles.flatMap((b) => b.includedTools));
    const shortcuts = this.bundleStore
      .listShortcuts()
      .filter((sc) => includedScRefs.has(`${sc.id}@v${sc.version}`) || sc.sourceEpisodeIds.some((id) => deptEpisodeIds.has(id)));
    const tools = this.bundleStore
      .listTools()
      .filter((tl) => includedTlRefs.has(`${tl.id}@v${tl.version}`) || tl.sourceEpisodeIds.some((id) => deptEpisodeIds.has(id)));
    const banditArms = this.bandit.listArms().filter((a) => workerIds.has(a.workerId));

    return {
      ok: true,
      overview: {
        departmentId: d.id,
        departmentName: d.name,
        autonomyLevel: d.rsiCanary.autonomyLevel,
        computePool: d.rsiCanary.computePool,
        repoMatrix: d.rsiCanary.repoMatrix,
        activeWorkingCount: workers.filter((w) => w.status === 'working').length,
        worktrees: this.worktrees.listByDepartment(d.id),
        workers,
        activeBundle,
        bundles,
        paretoFrontier: this.archive.getParetoFrontier(d.id),
        episodes,
        simLedger,
        pendingHitl: simLedger.filter((e) => e.verdict === 'pending_hitl'),
        shortcuts,
        tools,
        banditArms,
        orgProposals: this.orgAdvisor.listProposals(d.id),
        leadWorkspaceDir: this.paths.leadWorkspaceDir(d.id)
      }
    };
  }

  /** Create a department-private persistent RSI employee and render its flat workspace. */
  createPrivateWorker(
    dept: HiveDepartment | null | undefined,
    input: {
      archetypeId: string;
      displayName: string;
      nodeId?: string;
      provider?: string;
      model?: string;
    }
  ): { ok: true; worker: RsiWorkerRecord; workspaceDir: string } | { ok: false; error: string } {
    const guard = assertRsiCanaryDepartment(dept);
    if (!guard.ok) return guard;
    const activeBundle = this.getActiveBundle(guard.dept.id);
    const res = this.workers.createWorker(guard.dept, {
      ...input,
      rsiBundleSha: activeBundle.sha
    });
    if (!res.ok) return res;
    const rendered = this.renderWorker(guard.dept, res.worker);
    this.refreshLeadWorkspace(guard.dept);
    return { ok: true, worker: res.worker, workspaceDir: rendered.workspaceDir };
  }

  /** Spawn a parallel Replica of an existing persistent employee (can target Win or Mac). */
  spawnWorkerReplica(
    dept: HiveDepartment | null | undefined,
    primaryWorkerId: string,
    opts: { nodeId?: string; displayName?: string; provider?: string; model?: string } = {}
  ): { ok: true; worker: RsiWorkerRecord; workspaceDir: string } | { ok: false; error: string } {
    const guard = assertRsiCanaryDepartment(dept);
    if (!guard.ok) return guard;
    const res = this.workers.spawnReplica(guard.dept, primaryWorkerId, opts);
    if (!res.ok) return res;
    const rendered = this.renderWorker(guard.dept, res.worker);
    this.refreshLeadWorkspace(guard.dept);
    return { ok: true, worker: res.worker, workspaceDir: rendered.workspaceDir };
  }

  /**
   * Allocate (or reuse) a global shared worktree and mount it into a worker's `workspace/repo/<alias>`
   * enforcing `1 Writer (rw) + N Readers (ro)` and re-rendering workspace soft-control files.
   */
  async mountWorktreeForWorker(
    dept: HiveDepartment | null | undefined,
    opts: {
      taskId: string;
      repoId: string;
      workerId: string;
      access: WorktreeMountAccess;
      alias?: string;
      task?: {
        id: string;
        title: string;
        objective: string;
        acceptanceCriteria?: string[];
        detourWarnings?: string[];
      };
    }
  ): Promise<{ ok: true; mount: RsiWorktreeMount; worktree: RsiGlobalWorktreeRecord; workspaceDir: string } | { ok: false; error: string }> {
    const guard = assertRsiCanaryDepartment(dept);
    if (!guard.ok) return guard;
    const d = guard.dept;

    const worker = this.workers.get(opts.workerId);
    if (!worker || worker.departmentId !== d.id) {
      return { ok: false, error: `RSI worker "${opts.workerId}" not found in department "${d.id}"` };
    }
    const repo = d.rsiCanary.repoMatrix.find((r) => r.repoId === opts.repoId);
    if (!repo) {
      return { ok: false, error: `Logical repo "${opts.repoId}" is not declared in department "${d.id}" repoMatrix` };
    }

    const alias = opts.alias ?? repo.repoId;
    // Release any pre-existing mount on the SAME alias so we never leak an rw writer lock
    const prevSameAlias = worker.mounts.find((m) => m.alias === alias);
    if (prevSameAlias) {
      this.worktrees.releaseMount({
        worktreeId: prevSameAlias.worktreeId,
        workerId: worker.id,
        linkPath: worker.nodeId === 'local' ? prevSameAlias.linkPath : undefined
      });
    }

    let worktreeRecord: RsiGlobalWorktreeRecord;
    if (worker.nodeId !== 'local') {
      const localBinding = repo.nodeBindings.find((b) => b.nodeId === 'local');
      const remoteBinding = repo.nodeBindings.find((b) => b.nodeId === worker.nodeId);
      if (!localBinding || !remoteBinding) {
        return { ok: false, error: `Repo "${repo.repoId}" requires both local and "${worker.nodeId}" bindings for remote sync` };
      }
      const baselineInfo = await assertValidGitBaseline(localBinding.baselinePath);
      if (!baselineInfo.ok) return baselineInfo;
      const remoteBranch = `rsi/${opts.taskId.replace(/[^a-zA-Z0-9._-]/g, '-')}/${worker.nodeId.replace(/[^a-zA-Z0-9._-]/g, '-')}`;
      const synced = await this.gitSync.syncOutboundToRemote({
        departmentId: d.id,
        nodeId: worker.nodeId,
        taskId: opts.taskId,
        repoId: repo.repoId,
        localBaselinePath: localBinding.baselinePath,
        remoteBaselinePath: remoteBinding.baselinePath,
        baseSha: baselineInfo.headSha,
        branch: remoteBranch,
        rsiBundleSha: worker.rsiBundleSha
      });
      if (!synced.ok) return synced;
      const remoteWtId = `wt-${d.id.slice(0, 14)}-${opts.taskId}-${repo.repoId}-${worker.nodeId}`.replace(/[^a-zA-Z0-9._@-]+/g, '-').slice(0, 64);
      worktreeRecord = this.worktrees.registerRemoteWorktree({
        id: remoteWtId,
        departmentId: d.id,
        repoId: repo.repoId,
        nodeId: worker.nodeId,
        physicalPath: synced.remoteWorktreePath,
        branch: remoteBranch,
        baseSha: baselineInfo.headSha
      });
    } else {
      const ensured = await this.worktrees.ensureLocalWorktree({
        departmentId: d.id,
        taskId: opts.taskId,
        repo,
        nodeId: worker.nodeId
      });
      if (!ensured.ok) return ensured;
      worktreeRecord = ensured.worktree;
    }

    const acquired = this.worktrees.acquireMount({
      worktreeId: worktreeRecord.id,
      workerId: worker.id,
      access: opts.access,
      workspaceRepoDir: this.paths.workerRepoDir(d.id, worker.id),
      alias,
      createLink: worker.nodeId === 'local'
    });
    if (!acquired.ok) return acquired;

    const nextMounts = [
      ...worker.mounts.filter((m) => m.worktreeId !== acquired.mount.worktreeId && m.alias !== alias),
      acquired.mount
    ];
    const updatedWorker = this.workers.updateWorkerRuntime(worker.id, { mounts: nextMounts })!;
    const rendered = this.renderWorker(d, updatedWorker, opts.task);

    if (worker.nodeId !== 'local') {
      const wsFiles: Record<string, string> = {};
      for (const rel of [
        'AGENTS.md',
        'CLAUDE.md',
        'task.md',
        '.claude/settings.json',
        '.claude/hooks/pre-tool-guard.mjs',
        '.claude/hooks/post-tool-advisor.mjs',
        '.codex/config.toml'
      ]) {
        const abs = join(rendered.workspaceDir, rel);
        if (existsSync(abs)) wsFiles[rel] = readFileSync(abs, 'utf8');
      }
      // Include rendered workspace skills & tools so remote workers have identical RSI assets
      const collectDir = (subRel: string) => {
        const base = join(rendered.workspaceDir, subRel);
        if (!existsSync(base)) return;
        const walk = (cur: string, relPrefix: string) => {
          for (const entry of readdirSync(cur, { withFileTypes: true })) {
            if (entry.isSymbolicLink()) continue;
            const abs = join(cur, entry.name);
            const rel = `${relPrefix}/${entry.name}`;
            if (entry.isDirectory()) walk(abs, rel);
            else if (entry.isFile()) wsFiles[rel] = readFileSync(abs, 'utf8');
          }
        };
        walk(base, subRel);
      };
      collectDir('.claude/skills');
      collectDir('.agents/skills');
      collectDir('rsi');
      const remoteBaselinePaths = d.rsiCanary.repoMatrix.flatMap((r) =>
        r.nodeBindings.filter((b) => b.nodeId === worker.nodeId).map((b) => b.baselinePath)
      );
      const pushedWs = await this.gitSync.syncWorkerWorkspaceToRemote({
        nodeId: worker.nodeId,
        departmentId: d.id,
        workerId: worker.id,
        files: wsFiles,
        mounts: nextMounts.map((m) => ({ alias: m.alias, physicalPath: m.physicalPath, access: m.access })),
        remoteBaselinePaths
      });
      if (!pushedWs.ok) {
        // Roll back acquired mount lock & worker mounts so failed remote sync never leaks an rw lease
        this.worktrees.releaseMount({ worktreeId: acquired.mount.worktreeId, workerId: worker.id });
        this.workers.updateWorkerRuntime(worker.id, { mounts: worker.mounts });
        return pushedWs;
      }
    }

    return {
      ok: true,
      mount: acquired.mount,
      worktree: acquired.worktree,
      workspaceDir: rendered.workspaceDir
    };
  }

  /** Safely unmount a worktree from a worker and release its `rw`/`ro` lock. */
  unmountWorktreeForWorker(
    dept: HiveDepartment | null | undefined,
    opts: { worktreeId: string; workerId: string }
  ): { ok: true; worker: RsiWorkerRecord } | { ok: false; error: string } {
    const guard = assertRsiCanaryDepartment(dept);
    if (!guard.ok) return guard;
    const worker = this.workers.get(opts.workerId);
    if (!worker || worker.departmentId !== guard.dept.id) {
      return { ok: false, error: `RSI worker "${opts.workerId}" not found in department "${guard.dept.id}"` };
    }
    const mount = worker.mounts.find((m) => m.worktreeId === opts.worktreeId);
    const released = this.worktrees.releaseMount({
      worktreeId: opts.worktreeId,
      workerId: opts.workerId,
      linkPath: mount?.linkPath
    });
    if (!released.ok) return released;
    const nextMounts = worker.mounts.filter((m) => m.worktreeId !== opts.worktreeId);
    const updated = this.workers.updateWorkerRuntime(worker.id, { mounts: nextMounts })!;
    this.renderWorker(guard.dept, updated);
    return { ok: true, worker: updated };
  }

  /**
   * Complete an episode with full host external gates:
   *  1. Workspace harness SHA-256 tamper check
   *  2. User baseline `git status` cleanliness check
   *  3. Multi-mount `Verify-on-Stop` across `rw` mounts (unless `skipVerifyRun` is true)
   *  4. Persist full ASI trace (`traces/<episodeId>/*` + SQLite `rsi_episodes`)
   *  5. Update persistent worker affinity + Contextual Bandit arm
   *  6. If `autonomyLevel !== 'L0_observe'` and trigger condition met, run Ralph Proposer + Replay/Adversary gate.
   */
  async completeWorkerEpisode(
    dept: HiveDepartment | null | undefined,
    input: Omit<RecordEpisodeInput, 'department' | 'rsiBundleSha' | 'baseShaByRepo'> & {
      runExternalVerify?: boolean;
      customVerifyCommandsByRepo?: Record<string, string[]>;
      autoEvolve?: boolean;
      repoIdForHoldout?: string;
    }
  ): Promise<
    | {
        ok: true;
        episode: RsiEpisodeRecord;
        harnessIntegrity: { ok: boolean; tamperedFiles: string[]; missingFiles: string[] };
        baselineClean: boolean;
        evolutionReport?: ReplayVerificationReport | null;
      }
    | { ok: false; error: string }
  > {
    const guard = assertRsiCanaryDepartment(dept);
    if (!guard.ok) return guard;
    const d = guard.dept;

    const worker = this.workers.get(input.workerId);
    if (!worker || worker.departmentId !== d.id) {
      return { ok: false, error: `RSI worker "${input.workerId}" not found` };
    }

    const harnessIntegrity = this.renderer.verifyWorkerHarnessIntegrity(d.id, worker.id);

    // Verify all local baselines remain completely clean
    let baselineClean = true;
    for (const r of d.rsiCanary.repoMatrix) {
      const b = r.nodeBindings.find((nb) => nb.nodeId === 'local');
      if (b) {
        const cleanRes = await verifyBaselineClean(b.baselinePath);
        if (!cleanRes.clean) baselineClean = false;
      }
    }

    let verifyOutputs = input.verifyOutputs ?? [];
    if (input.runExternalVerify && worker.mounts.some((m) => m.access === 'rw')) {
      const vRes = await this.worktrees.runMultiMountVerify(worker.mounts, input.customVerifyCommandsByRepo);
      verifyOutputs = [...verifyOutputs, ...vRes.outputs];
    }

    const baseShaByRepo: Record<string, string> = {};
    for (const m of worker.mounts) baseShaByRepo[m.repoId] = m.baseSha;

    const hasTranscriptEvidence = Boolean(
      (input.rawJsonlInline && input.rawJsonlInline.trim()) ||
      (input.transcriptPath && existsSync(input.transcriptPath))
    );
    const defaultPassed = verifyOutputs.length > 0
      ? verifyOutputs.every((v) => v.passed)
      : hasTranscriptEvidence;
    const effectivePassed =
      harnessIntegrity.ok &&
      baselineClean &&
      (input.fitness.passed ?? defaultPassed);

    const epRes = this.traces.recordEpisode({
      ...input,
      department: d,
      rsiBundleSha: worker.rsiBundleSha,
      baseShaByRepo,
      verifyOutputs,
      fitness: {
        ...input.fitness,
        passed: effectivePassed,
        passRate: effectivePassed ? (input.fitness.passRate ?? 1) : 0
      }
    });
    if (!epRes.ok) return epRes;

    // Update worker affinity and Bandit arm
    this.workers.recordEpisodeAffinity(worker.id, epRes.episode.fitness, epRes.episode.problemTags);
    this.bandit.recordOutcome({
      archetypeId: worker.archetypeId,
      techStack: epRes.episode.problemTags[0] || 'general',
      workerId: worker.id,
      provider: worker.provider,
      model: worker.model,
      bundleSha: worker.rsiBundleSha,
      fitness: epRes.episode.fitness
    });

    // Record REAL ReasoningBank shortcut & Alita-G tool usage telemetry from Mid-Flight hooks (+ remote pull) + non-Claude structural JSONL
    const activeBundle = this.archive.getBundle(worker.rsiBundleSha) ?? this.getActiveBundle(d.id);
    const bundleAssets = this.bundleStore.resolveBundleAssets(activeBundle, worker.archetypeId);
    const epAsi = this.traces.readEpisodeAsi(epRes.episode.id);
    const remoteTelemetryLines = worker.nodeId !== 'local'
      ? await this.gitSync.pullWorkerTelemetryFromRemote({ nodeId: worker.nodeId, departmentId: d.id, workerId: worker.id })
      : undefined;
    const realTelemetry = collectRealAssetTelemetry({
      telemetryFile: this.paths.workerTelemetryFile(d.id, worker.id),
      remoteTelemetryLines,
      archiveDestFile: join(epRes.episode.traceDir, 'hook-telemetry.jsonl'),
      provider: worker.provider,
      rawJsonl: epAsi?.rawJsonl ?? input.rawJsonlInline ?? '',
      shortcuts: bundleAssets.shortcuts,
      tools: bundleAssets.tools
    });
    const baselineSteps = worker.affinity.avgToolCalls > 0 ? worker.affinity.avgToolCalls : 10;
    const savedStepsEst = epRes.episode.fitness.passed
      ? Math.max(0, Math.round(baselineSteps - epRes.episode.fitness.toolCalls))
      : 0;
    for (const sc of bundleAssets.shortcuts) {
      const key = `${sc.id}@v${sc.version}`;
      const triggeredCount = realTelemetry.shortcutTriggered.get(key) ?? 0;
      if (triggeredCount <= 0) continue;
      const followedCount = realTelemetry.shortcutFollowed.get(key) ?? 0;
      // Floor credit of 1 saved step when followed on a clean pass avoids the steady-state pruning trap
      const effectiveSaved = followedCount > 0 && epRes.episode.fitness.passed && epRes.episode.fitness.humanSteers === 0
        ? Math.max(1, savedStepsEst)
        : 0;
      this.bundleStore.recordShortcutUsage(sc.id, sc.version, {
        triggered: triggeredCount,
        followed: followedCount,
        stepsSaved: effectiveSaved,
        humanAccepted: epRes.episode.fitness.passed && epRes.episode.fitness.humanSteers === 0 ? 1 : 0,
        humanRejected: epRes.episode.fitness.humanSteers > 0 || !epRes.episode.fitness.passed ? 1 : 0
      });
    }
    for (const tl of bundleAssets.tools) {
      const key = `${tl.id}@v${tl.version}`;
      const inv = realTelemetry.toolInvoked.get(key);
      if (!inv || inv.count <= 0) continue;
      this.bundleStore.recordToolUsage(tl.id, tl.version, {
        triggered: inv.count,
        followed: inv.okCount,
        stepsSaved: inv.okCount > 0 ? Math.max(1, savedStepsEst) : 0,
        humanAccepted: epRes.episode.fitness.passed && epRes.episode.fitness.humanSteers === 0 ? 1 : 0,
        humanRejected: epRes.episode.fitness.humanSteers > 0 || !epRes.episode.fitness.passed ? 1 : 0
      });
    }

    let evolutionReport: ReplayVerificationReport | null = null;
    const shouldAuto = input.autoEvolve !== false && d.rsiCanary.autonomyLevel !== 'L0_observe';
    if (shouldAuto) {
      const trig = this.proposer.shouldTriggerEvolution(epRes.episode);
      if (trig.trigger) {
        const propRes = await this.proposer.proposeFromEpisodes({
          episodeIds: [epRes.episode.id],
          parentBundle: this.archive.sampleParentBundle(Math.random, 0.75, d.id)
        });
        if (propRes.ok) {
          const targetRepoId = input.repoIdForHoldout ?? worker.mounts[0]?.repoId ?? d.rsiCanary.repoMatrix[0]?.repoId;
          const matchingLocalMount = worker.nodeId === 'local' && targetRepoId
            ? worker.mounts.find((m) => m.repoId === targetRepoId)?.physicalPath
            : undefined;
          const replaySpec = await this.buildReplaySpecForEpisode(d, epRes.episode, targetRepoId);
          evolutionReport = await this.adversary.evaluateAndGateCandidate({
            departmentId: d.id,
            candidate: propRes.candidate,
            repoId: targetRepoId,
            replayCwd: matchingLocalMount,
            replaySpec,
            allowAutoPromote:
              d.rsiCanary.autonomyLevel === 'L2_preflight_and_tools' ||
              d.rsiCanary.autonomyLevel === 'L3_org_autoevolve'
          });
          if (evolutionReport.verdict === 'promoted' && evolutionReport.candidateBundle) {
            this.archive.setDepartmentActiveBundle(d.id, evolutionReport.candidateBundle.sha);
            this.rolloutBundleToDepartmentWorkers(d, evolutionReport.candidateBundle.sha);
          }
        }
      }
    }

    this.refreshLeadWorkspace(d);
    return {
      ok: true,
      episode: epRes.episode,
      harnessIntegrity,
      baselineClean,
      evolutionReport
    };
  }

  private async buildReplaySpecForEpisode(
    dept: HiveDepartment & { executionMode: 'rsi_canary'; rsiCanary: NonNullable<HiveDepartment['rsiCanary']> },
    episode: RsiEpisodeRecord | null,
    repoId?: string
  ): Promise<{ localBaselinePath: string; baseSha: string; objective: string; taskTitle: string } | undefined> {
    if (!episode || !repoId) return undefined;
    const repo = dept.rsiCanary.repoMatrix.find((r) => r.repoId === repoId);
    const localBinding = repo?.nodeBindings.find((b) => b.nodeId === 'local');
    if (!localBinding) return undefined;
    let baseSha = episode.baseShaByRepo[repoId];
    if (!baseSha) {
      const check = await assertValidGitBaseline(localBinding.baselinePath);
      if (check.ok) baseSha = check.headSha;
    }
    if (!baseSha) return undefined;
    return {
      localBaselinePath: localBinding.baselinePath,
      baseSha,
      taskTitle: episode.taskTitle,
      objective: `${episode.taskTitle} (tags: ${episode.problemTags.join(', ') || episode.archetypeId})`
    };
  }

  /** Trigger a manual or scheduled Ralph evolution cycle on selected episode IDs. */
  async runEvolutionCycle(
    dept: HiveDepartment | null | undefined,
    opts: {
      episodeIds: string[];
      repoId?: string;
      replayCwd?: string;
      customEval?: Parameters<RsiReplayAdversary['evaluateAndGateCandidate']>[0]['customEval'];
    }
  ): Promise<{ ok: true; report: ReplayVerificationReport } | { ok: false; error: string }> {
    const guard = assertRsiCanaryDepartment(dept);
    if (!guard.ok) return guard;
    const prop = await this.proposer.proposeFromEpisodes({
      episodeIds: opts.episodeIds,
      parentBundle: this.getActiveBundle(guard.dept.id)
    });
    if (!prop.ok) return prop;
    const primaryEp = opts.episodeIds[0] ? this.traces.getEpisode(opts.episodeIds[0]) : null;
    const targetRepoId = opts.repoId ?? guard.dept.rsiCanary.repoMatrix[0]?.repoId;
    const replaySpec = await this.buildReplaySpecForEpisode(guard.dept, primaryEp, targetRepoId);
    const report = await this.adversary.evaluateAndGateCandidate({
      departmentId: guard.dept.id,
      candidate: prop.candidate,
      repoId: targetRepoId,
      replayCwd: opts.replayCwd,
      replaySpec,
      allowAutoPromote:
        guard.dept.rsiCanary.autonomyLevel === 'L2_preflight_and_tools' ||
        guard.dept.rsiCanary.autonomyLevel === 'L3_org_autoevolve',
      customEval: opts.customEval
    });
    if (report.verdict === 'promoted' && report.candidateBundle) {
      this.archive.setDepartmentActiveBundle(guard.dept.id, report.candidateBundle.sha);
      this.rolloutBundleToDepartmentWorkers(guard.dept, report.candidateBundle.sha);
    }
    this.refreshLeadWorkspace(guard.dept);
    return { ok: true, report };
  }

  /**
   * Record human post-submission merge outcome (`merged_clean` | `merged_edited` | `abandoned` | `reverted`)
   * and optional real `headSha..mergeCommit` git diff line distance, feeding back into `rsi_episodes`,
   * `ticket_deliveries`, and Contextual Bandit arm rewards.
   */
  async recordEpisodeMergeOutcome(
    dept: HiveDepartment | null | undefined,
    opts: {
      episodeId: string;
      disposition: 'merged_clean' | 'merged_edited' | 'abandoned' | 'reverted';
      repoId?: string;
      headSha?: string;
      mergeCommit?: string;
      humanEditDiffLines?: number;
      ticketId?: string;
    }
  ): Promise<
    | { ok: true; episode: RsiEpisodeRecord; humanEditDiffLines: number; triggerEvolutionRecommended: boolean }
    | { ok: false; error: string }
  > {
    const guard = assertRsiCanaryDepartment(dept);
    if (!guard.ok) return guard;
    const d = guard.dept;

    const existing = this.traces.getEpisode(opts.episodeId);
    if (!existing || existing.departmentId !== d.id) {
      return { ok: false, error: `Episode "${opts.episodeId}" not found in department "${d.id}"` };
    }

    let diffLines = typeof opts.humanEditDiffLines === 'number' && Number.isFinite(opts.humanEditDiffLines)
      ? Math.max(0, Math.round(opts.humanEditDiffLines))
      : 0;

    if (opts.headSha && opts.mergeCommit && opts.humanEditDiffLines === undefined) {
      const targetRepoId = opts.repoId || Object.keys(existing.baseShaByRepo)[0] || d.rsiCanary.repoMatrix[0]?.repoId;
      const repo = d.rsiCanary.repoMatrix.find((r) => r.repoId === targetRepoId);
      const localBinding = repo?.nodeBindings.find((b) => b.nodeId === 'local');
      if (!localBinding) {
        return { ok: false, error: `No local baseline repo binding found for "${targetRepoId}" to compute merge diff` };
      }
      const diffRes = await computeHumanEditDiffLines(localBinding.baselinePath, opts.headSha, opts.mergeCommit);
      if (!diffRes.ok) return diffRes;
      diffLines = diffRes.diffLines;
    }

    const previousFitness = { ...existing.fitness };
    const updated = this.traces.recordMergeDisposition({
      episodeId: existing.id,
      ticketId: opts.ticketId,
      humanEditDiffLines: diffLines,
      disposition: opts.disposition
    });
    if (!updated) return { ok: false, error: `Failed to update merge disposition for "${existing.id}"` };

    // Adjust Bandit arm reward IN-PLACE (delta only; never double-counts pulls or cost_sum!)
    this.bandit.adjustOutcomeDelta({
      archetypeId: updated.archetypeId,
      techStack: updated.problemTags[0] || 'general',
      workerId: updated.workerId,
      provider: updated.provider,
      model: updated.model,
      bundleSha: updated.rsiBundleSha,
      previousFitness,
      nextFitness: updated.fitness
    });

    this.refreshLeadWorkspace(d);
    const triggerEvolutionRecommended =
      opts.disposition === 'abandoned' || opts.disposition === 'reverted' || diffLines >= 10;
    return { ok: true, episode: updated, humanEditDiffLines: diffLines, triggerEvolutionRecommended };
  }

  /**
   * Combine Cost-Aware Contextual Bandit (UCB1) with Role-Affinity routing to recommend
   * the optimal IDLE persistent RSI employee for an incoming task (flagging Replica need only if all are busy).
   */
  recommendWorkerForTask(
    dept: HiveDepartment | null | undefined,
    opts: { archetypeId?: string; problemTags?: readonly string[]; preferredNodeId?: string }
  ):
    | {
        ok: true;
        recommendation: {
          worker: RsiWorkerRecord | null;
          source: 'bandit_ucb' | 'affinity';
          ucbScore: number | null;
          recommendReplica: boolean;
          reason: string;
        };
      }
    | { ok: false; error: string } {
    const guard = assertRsiCanaryDepartment(dept);
    if (!guard.ok) return guard;
    const d = guard.dept;

    const activeWorkers = this.workers.listByDepartment(d.id);
    if (activeWorkers.length === 0) {
      return {
        ok: true,
        recommendation: {
          worker: null,
          source: 'affinity',
          ucbScore: null,
          recommendReplica: false,
          reason: 'No persistent RSI employees provisioned yet'
        }
      };
    }

    const affinityPick = this.workers.routeByAffinity(d.id, opts);
    const targetArch = opts.archetypeId?.trim() || affinityPick.selected?.archetypeId || activeWorkers[0].archetypeId;
    const techStack = opts.problemTags?.[0]?.trim() || 'general';
    const eligible = activeWorkers.filter((w) => !opts.preferredNodeId || w.nodeId === opts.preferredNodeId);
    const pool = eligible.length > 0 ? eligible : activeWorkers;
    const archMatched = pool.filter((w) => w.archetypeId === targetArch);
    const scopedPool = archMatched.length > 0 ? archMatched : pool;
    // Prefer IDLE workers so we never route work onto a busy worker when an idle replica/peer is available
    const idleScoped = scopedPool.filter((w) => w.status === 'idle');
    const banditCandidates = idleScoped.length > 0 ? idleScoped : scopedPool;
    const allBusy = idleScoped.length === 0;
    const activeBundleSha = this.getActiveBundle(d.id).sha;

    const banditPick = this.bandit.recommendWorker({
      archetypeId: targetArch,
      techStack,
      candidates: banditCandidates,
      activeBundleSha,
      preferredTieBreakerId: affinityPick.selected?.id
    });

    if (banditPick && banditPick.hasHistory) {
      const chosen = banditPick.worker;
      const ucbDisplay = Number.isFinite(banditPick.ucbScore) ? banditPick.ucbScore.toFixed(3) : 'explore(∞)';
      return {
        ok: true,
        recommendation: {
          worker: chosen,
          source: 'bandit_ucb',
          ucbScore: Number.isFinite(banditPick.ucbScore) ? banditPick.ucbScore : null,
          recommendReplica: allBusy,
          reason: `Bandit UCB1 [${targetArch}::${techStack}] selected "${chosen.displayName}" (${chosen.provider}, ucb=${ucbDisplay}, pulls=${banditPick.arm.pulls})${allBusy ? ' — all matching workers busy, recommend spawning a Replica' : ''}`
        }
      };
    }

    const chosen = banditPick?.worker ?? affinityPick.selected;
    return {
      ok: true,
      recommendation: {
        worker: chosen,
        source: 'affinity',
        ucbScore: null,
        recommendReplica: allBusy || affinityPick.recommendReplica,
        reason: affinityPick.reason
      }
    };
  }

  /**
   * Department-scoped ReasoningBank Rent-Paying Test:
   * Evaluates shortcuts in `dept`'s active bundle, marks low-value ones `pruned`,
   * assembles a new active child bundle omitting them, pins it, logs SIM entry,
   * and immediately re-renders all department worker workspaces.
   */
  pruneDepartmentLowValueShortcuts(
    dept: HiveDepartment | null | undefined,
    minTriggers = 5
  ): {
    ok: true;
    pruned: Array<{ id: string; version: number; reason: string }>;
    newBundle: RsiBundleRecord | null;
  } | { ok: false; error: string } {
    const guard = assertRsiCanaryDepartment(dept);
    if (!guard.ok) return guard;
    const d = guard.dept;

    const current = this.getActiveBundle(d.id);
    const { shortcuts, tools } = this.bundleStore.resolveBundleAssets(current, undefined, { includePruned: false });
    const pruned: Array<{ id: string; version: number; reason: string }> = [];
    const keptShortcuts: RsiShortcutAsset[] = [];

    for (const sc of shortcuts) {
      const check = evaluateAssetRent(sc.stats, sc.tokenCostEstimate, { minTriggers });
      if (!check.keep) {
        this.bundleStore.saveShortcut({
          ...sc,
          version: sc.version,
          stats: sc.stats,
          status: 'pruned'
        });
        pruned.push({ id: sc.id, version: sc.version, reason: check.reason });
      } else {
        keptShortcuts.push(sc);
      }
    }

    if (pruned.length === 0) {
      return { ok: true, pruned: [], newBundle: null };
    }

    const assembled = this.bundleStore.assembleBundle({
      parentShas: [current.sha],
      departmentId: d.id,
      shortcuts: keptShortcuts,
      tools,
      fitness: current.fitness,
      noveltyScore: 1.0,
      diffFingerprint: `prune-${Date.now().toString(36)}-${randomBytes(2).toString('hex')}`,
      status: 'active',
      summary: `Pruned ${pruned.length} low-value shortcut(s) via Rent-Paying Test: ${pruned.map((p) => p.id).join(', ')}`
    });
    const nextBundle = this.archive.upsertBundle(assembled.bundle);
    this.archive.setDepartmentActiveBundle(d.id, nextBundle.sha);
    this.archive.appendSimLedger({
      id: `sim-prune-${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`,
      ts: Date.now(),
      parentBundleSha: current.sha,
      candidateBundleSha: nextBundle.sha,
      hypothesis: assembled.bundle.summary,
      failureCluster: 'rent_paying_ablation',
      diffFingerprint: assembled.bundle.diffFingerprint,
      assetChanges: pruned.map((p) => `remove_shortcut:${p.id}`),
      devDelta: { passRateDelta: 0, toolCallsDelta: 0, humanSteersDelta: 0 },
      verdict: 'promoted',
      reason: pruned.map((p) => `${p.id}@v${p.version}: ${p.reason}`).join('; '),
      sourceEpisodeIds: []
    });
    this.rolloutBundleToDepartmentWorkers(d, nextBundle.sha);
    return { ok: true, pruned, newBundle: nextBundle };
  }

  /** Resolve a pending HITL proposal and immediately roll out the promoted bundle to Canary workers. */
  resolveHitlAndRollout(
    dept: HiveDepartment | null | undefined,
    simId: string,
    decision: 'approve' | 'reject',
    note?: string
  ): { ok: true; simEntry: RsiSimLedgerEntry; bundle: RsiBundleRecord | null } | { ok: false; error: string } {
    const guard = assertRsiCanaryDepartment(dept);
    if (!guard.ok) return guard;
    const res = this.adversary.resolveHitlProposal(simId, decision, note, guard.dept.id);
    if (!res.ok) return res;
    if (decision === 'approve' && res.bundle) {
      this.archive.setDepartmentActiveBundle(guard.dept.id, res.bundle.sha);
      this.rolloutBundleToDepartmentWorkers(guard.dept, res.bundle.sha);
    }
    return res;
  }

  /** Apply an OrgAdvisor proposal, releasing locks/PTYs of archived workers, and render new workspaces. */
  applyOrgProposalAndRender(
    dept: HiveDepartment | null | undefined,
    proposalId: string,
    opts?: { onBeforeArchiveWorker?: (workerId: string) => void }
  ): { ok: true; proposal: RsiOrgProposal; affectedWorkerIds: string[] } | { ok: false; error: string } {
    const guard = assertRsiCanaryDepartment(dept);
    if (!guard.ok) return guard;
    const res = this.orgAdvisor.applyProposal(guard.dept, proposalId, {
      beforeArchiveWorker: (wid) => {
        opts?.onBeforeArchiveWorker?.(wid);
        const w = this.workers.get(wid);
        if (w) {
          for (const m of w.mounts) {
            this.worktrees.releaseMount({
              worktreeId: m.worktreeId,
              workerId: w.id,
              linkPath: w.nodeId === 'local' ? m.linkPath : undefined
            });
          }
        }
      }
    });
    if (!res.ok) return res;
    for (const wid of res.affectedWorkerIds) {
      const w = this.workers.get(wid);
      if (w && w.status !== 'archived') this.renderWorker(guard.dept, w);
    }
    this.refreshLeadWorkspace(guard.dept);
    return res;
  }

  /** Roll out an active `rsi_bundle_sha` to all non-archived private workers in a Canary department. */
  rolloutBundleToDepartmentWorkers(
    dept: HiveDepartment & { executionMode: 'rsi_canary'; rsiCanary: NonNullable<HiveDepartment['rsiCanary']> },
    bundleSha: string
  ): number {
    const workers = this.workers.listByDepartment(dept.id);
    for (const w of workers) {
      const updated = this.workers.updateWorkerRuntime(w.id, { rsiBundleSha: bundleSha })!;
      this.renderWorker(dept, updated);
    }
    this.refreshLeadWorkspace(dept);
    return workers.length;
  }

  /** Atomically roll back a bundle, pin department active bundle to target, and re-render all Canary workspaces. */
  rollbackDepartmentBundle(
    dept: HiveDepartment | null | undefined,
    badSha: string,
    targetSha?: string
  ): { ok: true; activeBundle: RsiBundleRecord } | { ok: false; error: string } {
    const guard = assertRsiCanaryDepartment(dept);
    if (!guard.ok) return guard;
    const res = this.archive.rollbackBundle(badSha, targetSha, guard.dept.id);
    if (!res.ok) return res;
    this.rolloutBundleToDepartmentWorkers(guard.dept, res.activeBundle.sha);
    return res;
  }

  renderWorker(
    dept: HiveDepartment & { executionMode: 'rsi_canary'; rsiCanary: NonNullable<HiveDepartment['rsiCanary']> },
    worker: RsiWorkerRecord,
    task?: { id: string; title: string; objective: string; acceptanceCriteria?: string[]; detourWarnings?: string[] }
  ) {
    const bundle = this.archive.getBundle(worker.rsiBundleSha) ?? this.getActiveBundle(dept.id);
    // Resolve shortcuts & tools STRICTLY from this exact bundle's manifest (never global active list!)
    const { shortcuts, tools } = this.bundleStore.resolveBundleAssets(bundle, worker.archetypeId);
    return this.renderer.renderWorkerWorkspace({
      department: dept,
      worker,
      bundle,
      shortcuts,
      tools,
      task
    });
  }

  private refreshLeadWorkspace(
    dept: HiveDepartment & { executionMode: 'rsi_canary'; rsiCanary: NonNullable<HiveDepartment['rsiCanary']> }
  ): void {
    if (!isRsiCanaryDepartment(dept)) return;
    this.renderer.renderLeadWorkspace({
      department: dept,
      workers: this.workers.listByDepartment(dept.id),
      activeBundle: this.getActiveBundle(dept.id),
      banditSummary: this.bandit.formatRoutingSummary()
    });
  }
}
