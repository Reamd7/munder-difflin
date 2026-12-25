/**
 * Private RSI Employee PTY Runtime & Live Episode Harness.
 *
 * Bridges department-private persistent RSI employees (`rsi_workers`) to REAL
 * interactive Tier-1 CLI PTY sessions (`claude`, `codex`, `antigravity`) while
 * strictly preserving the God / global Floor invisibility & isolation boundary:
 *  - Dedicated PTY IDs (`rsi-pty:<workerId>`) NEVER written into global `roster`
 *    or `hive/registry.json` — invisible to God and global AgentStrip.
 *  - NEVER injects global `MD_WORK_ENDPOINT` / `MD_WORK_TOKEN` into `dept_private`
 *    workers (prevents reading/writing global memory or messaging God).
 *  - Seeds isolated local `CODEX_HOME` with user's `auth.json`, `packages`, and
 *    trusted project entry, and isolates per-worker `GEMINI_HOME` for Antigravity
 *    (`agy`) so transcript discovery NEVER leaks across agents.
 *  - Materializes remote worker workspaces via `gitSync.syncWorkerWorkspaceToRemote`
 *    before `spawnRemotePty` and never leaks host Windows paths to remote nodes.
 *  - Handles natural PTY exits (`onPtyExit`), startup stale-`'working'` reconciliation,
 *    department deletion cleanup (`stopDepartmentWorkers`), and full `stopAll()`.
 *  - Submits dispatched task prompts via `submitToPty` (with boot-readiness settle on
 *    fresh spawns) and preserves `workspace/task.md` across `startWorker()`.
 *
 * Zero Electron imports.
 */
import { closeSync, copyFileSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import type { HiveDepartment } from '../../shared/orgHierarchy';
import {
  argsWithAutoModeFlag,
  nonInteractiveEnvForProvider,
  normalizeAgentProvider,
  providerPreset,
  type AgentProvider
} from '../../shared/agentProvider';
import { codexTrustEntry } from '../../shared/codexTrust';
import { codexWindowsSandboxToml } from '../../shared/codexWindowsSandbox';
import type {
  RsiEpisodeRecord,
  RsiHumanSignal,
  RsiProvenanceTrust,
  RsiSignalOrigin,
  RsiTaskDeterminism,
  RsiWorkerRecord,
  WorktreeMountAccess
} from '../../shared/rsiCanary';
import { findCodexRollout } from '../historyService';
import type { PtyOwner, SpawnOptions, VirtualPtyProcess } from '../pty';
import { projectDir } from '../transcript';
import { assertRsiCanaryDepartment } from './firewall';
import { remoteCanaryPaths } from './paths';
import type { ReplayVerificationReport } from './replayAdversary';
import type { RsiCanaryService } from './service';

export function rsiWorkerPtyId(workerId: string): string {
  return `rsi-pty:${workerId}`;
}

export function isRsiWorkerPtyId(ptyId: string): boolean {
  return typeof ptyId === 'string' && ptyId.startsWith('rsi-pty:');
}

export function workerIdFromRsiPtyId(ptyId: string): string | null {
  return isRsiWorkerPtyId(ptyId) ? ptyId.slice('rsi-pty:'.length) : null;
}

export interface RsiPtyManagerLike {
  spawn(opts: SpawnOptions, owner?: PtyOwner | null): { ok: boolean; error?: string };
  spawnVirtual(
    opts: { id: string; cwd: string; command: string; args: string[]; cols?: number; rows?: number; proc: VirtualPtyProcess },
    owner?: PtyOwner | null
  ): { ok: boolean; error?: string };
  write(id: string, data: string): { ok: boolean; error?: string };
  kill(id: string): { ok: boolean; error?: string };
  info(id: string): { cwd: string; command: string; hasOutput?: boolean } | null;
  isCommandAvailable?(command: string): boolean;
}

export interface RsiRemotePtySpawnerLike {
  spawnRemotePty(
    machineId: string,
    opts: {
      ptyId: string;
      agentId: string;
      cwd: string;
      command: string;
      args: string[];
      cols?: number;
      rows?: number;
      env?: Record<string, string>;
    }
  ): Promise<{ ok: boolean; proc?: VirtualPtyProcess; resolvedCwd?: string; error?: string }>;
}

export interface RsiActiveTaskSession {
  taskId: string;
  title: string;
  objective: string;
  determinism: RsiTaskDeterminism;
  provenance: RsiProvenanceTrust;
  problemTags: string[];
  repoId?: string;
  startedAt: number;
  transcriptPathAtStart: string | null;
  transcriptStartOffset: number;
  signals: RsiHumanSignal[];
}

export interface RsiWorkerRuntimeStatus {
  workerId: string;
  departmentId: string;
  ptyId: string;
  running: boolean;
  nodeId: string;
  workspaceDir: string;
  startedAt: number | null;
  activeTask: {
    taskId: string;
    title: string;
    determinism: RsiTaskDeterminism;
    startedAt: number;
    signalCount: number;
    humanSteerCount: number;
  } | null;
}

/**
 * Seed an isolated `CODEX_HOME` for a local private RSI worker so Codex launches
 * authenticated (linking/copying `~/.codex/auth.json` + `packages`), trusts canonical
 * `realpathSync(workspaceDir)` via valid TOML (`codexTrustEntry`), and enables
 * `[windows] sandbox = "unelevated"` on Windows (`codexWindowsSandboxToml`) so
 * `-s workspace-write` is writable rather than read-only.
 */
export function seedIsolatedCodexHome(
  codexHome: string,
  workspaceDir: string,
  platform: NodeJS.Platform = process.platform
): void {
  mkdirSync(codexHome, { recursive: true });
  const userCodexHome = join(homedir(), '.codex');
  const authSrc = join(userCodexHome, 'auth.json');
  const authDest = join(codexHome, 'auth.json');
  if (existsSync(authSrc) && !existsSync(authDest)) {
    try {
      symlinkSync(authSrc, authDest);
    } catch {
      try { copyFileSync(authSrc, authDest); } catch { /* best-effort */ }
    }
  }
  const pkgSrc = join(userCodexHome, 'packages');
  const pkgDest = join(codexHome, 'packages');
  if (existsSync(pkgSrc) && !existsSync(pkgDest)) {
    try {
      symlinkSync(pkgSrc, pkgDest, platform === 'win32' ? 'junction' : 'dir');
    } catch { /* best-effort */ }
  }

  let canonicalWs = resolve(workspaceDir);
  try { canonicalWs = realpathSync(canonicalWs); } catch { /* workspace may not exist yet in unit tests */ }

  let baseCfg = '';
  const userCfg = join(userCodexHome, 'config.toml');
  if (existsSync(userCfg)) {
    try { baseCfg = readFileSync(userCfg, 'utf8'); } catch { /* ignore */ }
  }
  let merged = baseCfg;
  const trustFrag = codexTrustEntry(canonicalWs, merged);
  if (trustFrag) {
    merged = `${merged.trimEnd()}${trustFrag}`;
  }
  if (platform === 'win32') {
    const winRes = codexWindowsSandboxToml(merged);
    if (winRes.toml !== null) merged = winRes.toml;
  }
  writeFileSync(join(codexHome, 'config.toml'), merged.endsWith('\n') ? merged : `${merged}\n`, 'utf8');
}

function fileHeadContainsWorkspace(filePath: string, canonicalWs: string): boolean {
  try {
    const fd = openSync(filePath, 'r');
    try {
      const buf = Buffer.allocUnsafe(65_536);
      const n = readSync(fd, buf, 0, buf.byteLength, 0);
      const head = buf.subarray(0, n).toString('utf8');
      const wsSlash = canonicalWs.replace(/\\/g, '/');
      const wsBack = canonicalWs.replace(/\//g, '\\');
      if (process.platform === 'win32') {
        const low = head.toLowerCase();
        return low.includes(wsSlash.toLowerCase()) || low.includes(wsBack.toLowerCase()) || low.includes(JSON.stringify(wsBack).slice(1, -1).toLowerCase());
      }
      return head.includes(wsSlash) || head.includes(wsBack);
    } finally {
      closeSync(fd);
    }
  } catch {
    return false;
  }
}

/**
 * Find the newest Tier-1 JSONL transcript path + current byte size strictly belonging
 * to THIS private RSI worker (zero cross-agent / God contamination).
 */
export function discoverTier1Transcript(opts: {
  provider: string;
  workspaceDir: string;
  codexHome: string;
  geminiHome: string;
  minMtimeMs?: number;
}): { path: string | null; size: number } {
  const prov = opts.provider.trim().toLowerCase();
  const minMtime = opts.minMtimeMs ?? 0;
  try {
    if (prov === 'claude') {
      const dir = projectDir(opts.workspaceDir);
      if (!existsSync(dir)) return { path: null, size: 0 };
      let newest: { file: string; mtime: number; size: number } | null = null;
      for (const name of readdirSync(dir)) {
        if (!name.endsWith('.jsonl')) continue;
        const abs = join(dir, name);
        try {
          const st = statSync(abs);
          if (!st.isFile() || st.mtimeMs < minMtime) continue;
          if (!newest || st.mtimeMs > newest.mtime) {
            newest = { file: abs, mtime: st.mtimeMs, size: st.size };
          }
        } catch { /* ignore */ }
      }
      return newest ? { path: newest.file, size: newest.size } : { path: null, size: 0 };
    }

    if (prov === 'codex') {
      const rollout = findCodexRollout(opts.codexHome);
      if (rollout && existsSync(rollout)) {
        const st = statSync(rollout);
        if (st.mtimeMs >= minMtime) return { path: rollout, size: st.size };
      }
      return { path: null, size: 0 };
    }

    if (prov === 'antigravity' || prov === 'agy') {
      let canonicalWs = resolve(opts.workspaceDir);
      try { canonicalWs = realpathSync(canonicalWs); } catch { /* ignore */ }

      const scanBrain = (brainDir: string, requireWorkspaceMatch: boolean): { file: string; mtime: number; size: number } | null => {
        if (!existsSync(brainDir)) return null;
        let newest: { file: string; mtime: number; size: number } | null = null;
        for (const conv of readdirSync(brainDir)) {
          const cand = join(brainDir, conv, '.system_generated', 'logs', 'transcript.jsonl');
          if (!existsSync(cand)) continue;
          try {
            const st = statSync(cand);
            if (!st.isFile() || st.mtimeMs < minMtime) continue;
            if (requireWorkspaceMatch && !fileHeadContainsWorkspace(cand, canonicalWs)) continue;
            if (!newest || st.mtimeMs > newest.mtime) {
              newest = { file: cand, mtime: st.mtimeMs, size: st.size };
            }
          } catch { /* ignore */ }
        }
        return newest;
      };

      // 1. Check isolated worker geminiHome first (used in tests or future agy versions)
      const localMatch = scanBrain(join(opts.geminiHome, 'antigravity-cli', 'brain'), false);
      if (localMatch) return { path: localMatch.file, size: localMatch.size };

      // 2. Real `agy` writes under ~/.gemini/antigravity-cli/brain — strictly require canonical workspaceDir match
      //    so God or concurrent agents NEVER cross-contaminate this private worker's ASI!
      const globalMatch = scanBrain(join(homedir(), '.gemini', 'antigravity-cli', 'brain'), true);
      return globalMatch ? { path: globalMatch.file, size: globalMatch.size } : { path: null, size: 0 };
    }
  } catch { /* best-effort */ }
  return { path: null, size: 0 };
}

export function buildWorkerCliLaunch(worker: RsiWorkerRecord, autoMode = true): {
  command: string;
  args: string[];
  provider: AgentProvider;
} {
  const provider: AgentProvider = normalizeAgentProvider(worker.provider) ?? 'claude';
  const preset = providerPreset(provider);
  const command = preset.defaultCommand || 'claude';
  let args: string[] = [];
  if (worker.model?.trim()) {
    if (provider === 'claude' || provider === 'antigravity') {
      args.push('--model', worker.model.trim());
    } else if (provider === 'codex') {
      args.push('-m', worker.model.trim());
    }
  }
  args = argsWithAutoModeFlag(args, autoMode, provider);
  return { command, args, provider };
}

export interface RsiWorkerRuntimeDeps {
  service: RsiCanaryService;
  ptyManager: RsiPtyManagerLike;
  remoteSpawner?: RsiRemotePtySpawnerLike;
  getOwner: () => PtyOwner | null;
  getAutoMode?: () => boolean;
  /** Optional reliable submitter (e.g. host PtySubmitter) that handles TUI boot settle & ConPTY submit keys. */
  submitToPty?: (opts: { ptyId: string; text: string; provider: AgentProvider; freshSpawn: boolean }) => Promise<void>;
  /** Emits `pty:relaunch:<ptyId>` to renderer so `terminalPool` resets `entry.exited` cleanly on restart. */
  onPtyRelaunch?: (ptyId: string, owner: PtyOwner | null) => void;
  /** Called immediately after a private RSI PTY starts so UI mounts the terminal without polling delay. */
  onPtyStarted?: (ptyId: string, workerId: string, departmentId: string) => void;
  /** Called whenever a private RSI PTY stops or exits so `ptyCoordinator.forgetPty` + UI refresh fire. */
  onPtyStopped?: (ptyId: string, workerId: string, departmentId: string) => void;
  /** Default delay (ms) before writing prompt on a fresh spawn when `submitToPty` is not supplied. */
  freshSpawnSubmitDelayMs?: number;
}

interface LiveWorkerSession {
  workerId: string;
  departmentId: string;
  ptyId: string;
  nodeId: string;
  workspaceDir: string;
  codexHome: string;
  geminiHome: string;
  startedAt: number;
  activeTask: RsiActiveTaskSession | null;
  pendingSignals: RsiHumanSignal[];
}

export class RsiWorkerRuntimeManager {
  private readonly sessions = new Map<string, LiveWorkerSession>();

  constructor(private readonly deps: RsiWorkerRuntimeDeps) {
    this.reconcileStaleWorkingStatuses();
  }

  /**
   * Reconcile stale `status = 'working'` rows in SQLite & worker.json that have no live PTY in `ptyManager`
   * (prevents permanent concurrency quota leaks after crashes or app restarts).
   */
  reconcileStaleWorkingStatuses(): number {
    return this.deps.service.workers.reconcileStaleWorking(undefined, (workerId) =>
      Boolean(this.deps.ptyManager.info(rsiWorkerPtyId(workerId)))
    );
  }

  getStatus(departmentId: string, workerId: string): RsiWorkerRuntimeStatus {
    const ptyId = rsiWorkerPtyId(workerId);
    const live = this.sessions.get(workerId);
    const running = Boolean(live && this.deps.ptyManager.info(ptyId));
    const workspaceDir = live?.workspaceDir ?? this.deps.service.paths.workerWorkspaceDir(departmentId, workerId);
    const worker = this.deps.service.workers.get(workerId);
    return {
      workerId,
      departmentId,
      ptyId,
      running,
      nodeId: live?.nodeId ?? worker?.nodeId ?? 'local',
      workspaceDir,
      startedAt: running && live ? live.startedAt : null,
      activeTask: live?.activeTask
        ? {
            taskId: live.activeTask.taskId,
            title: live.activeTask.title,
            determinism: live.activeTask.determinism,
            startedAt: live.activeTask.startedAt,
            signalCount: live.activeTask.signals.length,
            humanSteerCount: live.activeTask.signals.filter((s) => s.origin === 'human_direct' && s.kind === 'steer').length
          }
        : null
    };
  }

  listDepartmentStatuses(departmentId: string): RsiWorkerRuntimeStatus[] {
    const workers = this.deps.service.workers.listByDepartment(departmentId);
    return workers.map((w) => this.getStatus(departmentId, w.id));
  }

  /**
   * Called from `ptyManager.setExitHandler` and `pty:kill` whenever an `rsi-pty:*` exits naturally.
   * Clears live session and transitions `rsi_workers.status` back to `'idle'` so quota slots never leak.
   */
  onPtyExit(ptyId: string): boolean {
    const workerId = workerIdFromRsiPtyId(ptyId);
    if (!workerId) return false;
    const live = this.sessions.get(workerId);
    const worker = this.deps.service.workers.get(workerId);
    const deptId = live?.departmentId ?? worker?.departmentId ?? '';
    this.sessions.delete(workerId);
    if (worker && worker.status === 'working') {
      this.deps.service.workers.forceMarkIdle(workerId);
    }
    this.deps.onPtyStopped?.(ptyId, workerId, deptId);
    return true;
  }

  /**
   * Launch a real interactive Tier-1 CLI PTY inside the private RSI employee's `workspace/`
   * (or remote node workspace). Completely invisible to God and global Floor.
   */
  async startWorker(
    dept: HiveDepartment | null | undefined,
    workerId: string,
    opts: {
      cols?: number;
      rows?: number;
      owner?: PtyOwner | null;
      task?: { id: string; title: string; objective: string; acceptanceCriteria?: string[]; detourWarnings?: string[] };
      /** Internal test-only overrides (stripped at IPC boundary). */
      commandOverride?: string;
      argsOverride?: string[];
    } = {}
  ): Promise<{ ok: true; status: RsiWorkerRuntimeStatus; freshSpawn: boolean } | { ok: false; error: string }> {
    const guard = assertRsiCanaryDepartment(dept);
    if (!guard.ok) return guard;
    const d = guard.dept;

    const worker = this.deps.service.workers.get(workerId);
    if (!worker || worker.departmentId !== d.id) {
      return { ok: false, error: `RSI worker "${workerId}" not found in department "${d.id}"` };
    }
    if (worker.status === 'archived') {
      return { ok: false, error: `RSI worker "${workerId}" is archived and cannot be started` };
    }

    const ptyId = rsiWorkerPtyId(worker.id);
    if (this.deps.ptyManager.info(ptyId)) {
      return { ok: true, status: this.getStatus(d.id, worker.id), freshSpawn: false };
    }

    const launch = buildWorkerCliLaunch(worker, this.deps.getAutoMode?.() ?? true);
    const command = opts.commandOverride?.trim() || launch.command;
    const args = opts.argsOverride ?? launch.args;

    if (worker.nodeId === 'local' && !opts.commandOverride && this.deps.ptyManager.isCommandAvailable && !this.deps.ptyManager.isCommandAvailable(command)) {
      return { ok: false, error: `Tier-1 CLI "${command}" is not installed or not on PATH` };
    }

    // Enforce department compute pool quotas before launching PTY
    const quota = this.deps.service.workers.setWorkerStatus(d, worker.id, 'working');
    if (!quota.ok) return quota;

    // Render workspace using exact bundle assets (preserves existing task.md when opts.task is undefined)
    const rendered = this.deps.service.renderWorker(d, quota.worker, opts.task);
    const codexHome = this.deps.service.paths.workerCodexHomeDir(d.id, worker.id);
    const geminiHome = this.deps.service.paths.workerGeminiHomeDir(d.id, worker.id);

    const owner = opts.owner ?? this.deps.getOwner();
    this.deps.onPtyRelaunch?.(ptyId, owner);

    const nonInteractiveEnv = nonInteractiveEnvForProvider(launch.provider);

    if (worker.nodeId !== 'local') {
      if (!this.deps.remoteSpawner) {
        this.deps.service.workers.setWorkerStatus(d, worker.id, 'idle');
        return { ok: false, error: `Remote PTY spawner not configured for node "${worker.nodeId}"` };
      }
      // Materialize remote workspace files (including PreToolUse guard, skills & RSI tools) before spawning remote PTY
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
      const syncedWs = await this.deps.service.gitSync.syncWorkerWorkspaceToRemote({
        nodeId: worker.nodeId,
        departmentId: d.id,
        workerId: worker.id,
        files: wsFiles,
        mounts: quota.worker.mounts.map((m) => ({ alias: m.alias, physicalPath: m.physicalPath, access: m.access })),
        remoteBaselinePaths
      });
      if (!syncedWs.ok) {
        this.deps.service.workers.setWorkerStatus(d, worker.id, 'idle');
        return syncedWs;
      }

      const remoteCwd = syncedWs.workspaceDir || remoteCanaryPaths().workerWorkspaceDir(d.id, worker.id);
      // NEVER leak host Windows CODEX_HOME or host loopback MD_WORK_ENDPOINT to remote node!
      const remoteEnv: Record<string, string> = {
        ...nonInteractiveEnv,
        MD_RSI_WORKER: '1',
        MD_RSI_DEPT_ID: d.id,
        MD_RSI_WORKER_ID: worker.id,
        MD_RSI_BUNDLE_SHA: quota.worker.rsiBundleSha
      };
      const remoteRes = await this.deps.remoteSpawner.spawnRemotePty(worker.nodeId, {
        ptyId,
        agentId: worker.id,
        cwd: remoteCwd,
        command,
        args,
        cols: opts.cols ?? 120,
        rows: opts.rows ?? 32,
        env: remoteEnv
      });
      if (!remoteRes.ok || !remoteRes.proc) {
        this.deps.service.workers.setWorkerStatus(d, worker.id, 'idle');
        return { ok: false, error: remoteRes.error ?? `Failed to spawn remote RSI worker on "${worker.nodeId}"` };
      }
      const attached = this.deps.ptyManager.spawnVirtual(
        {
          id: ptyId,
          cwd: remoteRes.resolvedCwd ?? remoteCwd,
          command,
          args,
          cols: opts.cols ?? 120,
          rows: opts.rows ?? 32,
          proc: remoteRes.proc
        },
        owner
      );
      if (!attached.ok) {
        remoteRes.proc.kill();
        this.deps.service.workers.setWorkerStatus(d, worker.id, 'idle');
        return { ok: false, error: attached.error ?? 'Failed to attach remote RSI worker PTY' };
      }
    } else {
      // Local Tier-1 isolation: authenticated Codex home + per-worker Gemini home, ZERO global MD_WORK_TOKEN!
      if (launch.provider === 'codex') {
        seedIsolatedCodexHome(codexHome, rendered.workspaceDir);
      } else {
        mkdirSync(codexHome, { recursive: true });
      }
      mkdirSync(geminiHome, { recursive: true });

      const localEnv: Record<string, string> = {
        ...nonInteractiveEnv,
        MD_RSI_WORKER: '1',
        MD_RSI_DEPT_ID: d.id,
        MD_RSI_WORKER_ID: worker.id,
        MD_RSI_BUNDLE_SHA: quota.worker.rsiBundleSha,
        ...(launch.provider === 'codex' ? { CODEX_HOME: codexHome } : {}),
        ...(launch.provider === 'antigravity' ? { GEMINI_HOME: geminiHome } : {})
      };

      const spawned = this.deps.ptyManager.spawn(
        {
          id: ptyId,
          cwd: rendered.workspaceDir,
          command,
          args,
          cols: opts.cols ?? 120,
          rows: opts.rows ?? 32,
          env: localEnv
        },
        owner
      );
      if (!spawned.ok) {
        this.deps.service.workers.setWorkerStatus(d, worker.id, 'idle');
        return { ok: false, error: spawned.error ?? `Failed to spawn "${command}" for RSI worker` };
      }
    }

    this.sessions.set(worker.id, {
      workerId: worker.id,
      departmentId: d.id,
      ptyId,
      nodeId: worker.nodeId,
      workspaceDir: rendered.workspaceDir,
      codexHome,
      geminiHome,
      startedAt: Date.now(),
      activeTask: null,
      pendingSignals: []
    });

    this.deps.onPtyStarted?.(ptyId, worker.id, d.id);
    return { ok: true, status: this.getStatus(d.id, worker.id), freshSpawn: true };
  }

  /**
   * Dispatch a real task to a private RSI worker:
   *  1. Mounts requested worktree (`rw` or `ro`) if specified.
   *  2. Writes `task.md` and preserves it through `startWorker()`.
   *  3. Records current isolated Tier-1 JSONL byte offset before dispatch.
   *  4. Starts hidden PTY if needed, logs `machine_injected` prompt, and submits via `submitToPty`.
   */
  async dispatchTask(
    dept: HiveDepartment | null | undefined,
    workerId: string,
    task: {
      taskId: string;
      title: string;
      objective: string;
      repoId?: string;
      access?: WorktreeMountAccess;
      acceptanceCriteria?: string[];
      problemTags?: string[];
      determinism?: RsiTaskDeterminism;
      provenance?: RsiProvenanceTrust;
      signalOrigin?: RsiSignalOrigin;
      owner?: PtyOwner | null;
      commandOverride?: string;
      argsOverride?: string[];
    }
  ): Promise<{ ok: true; status: RsiWorkerRuntimeStatus } | { ok: false; error: string }> {
    const guard = assertRsiCanaryDepartment(dept);
    if (!guard.ok) return guard;
    const d = guard.dept;

    const taskSpec = {
      id: task.taskId,
      title: task.title,
      objective: task.objective,
      acceptanceCriteria: task.acceptanceCriteria
    };

    if (task.repoId) {
      const mounted = await this.deps.service.mountWorktreeForWorker(d, {
        taskId: task.taskId,
        repoId: task.repoId,
        workerId,
        access: task.access ?? 'rw',
        task: taskSpec
      });
      if (!mounted.ok) return mounted;
    }

    const started = await this.startWorker(d, workerId, {
      owner: task.owner,
      task: taskSpec,
      commandOverride: task.commandOverride,
      argsOverride: task.argsOverride
    });
    if (!started.ok) return started;

    const live = this.sessions.get(workerId)!;
    const worker = this.deps.service.workers.get(workerId)!;

    // Ensure task.md is up to date even when worker was already running
    if (!started.freshSpawn) {
      this.deps.service.renderWorker(d, worker, taskSpec);
    }

    const snap = worker.nodeId === 'local'
      ? discoverTier1Transcript({
          provider: worker.provider,
          workspaceDir: live.workspaceDir,
          codexHome: live.codexHome,
          geminiHome: live.geminiHome
        })
      : { path: null, size: 0 };

    live.pendingSignals = [];
    const dispatchProvenance: RsiProvenanceTrust = task.provenance ?? 'trusted_human';
    const dispatchOrigin: RsiSignalOrigin = task.signalOrigin ?? (
      dispatchProvenance === 'untrusted_external' ? 'external_webhook' : 'machine_injected'
    );
    const dispatchPrompt = `[Task ${task.taskId}] ${task.title}: ${task.objective} — Read ./task.md and ./AGENTS.md first, work ONLY inside ./repo/ mounted worktrees, and run full verification before reporting done.`;
    live.activeTask = {
      taskId: task.taskId,
      title: task.title,
      objective: task.objective,
      determinism: task.determinism ?? 'deterministic_local',
      provenance: dispatchProvenance,
      problemTags: task.problemTags ?? [],
      repoId: task.repoId,
      startedAt: Date.now(),
      transcriptPathAtStart: snap.path,
      transcriptStartOffset: snap.size,
      signals: [
        {
          ts: Date.now(),
          origin: dispatchOrigin,
          trust: dispatchProvenance === 'untrusted_external' ? 'untrusted_external' : 'internal_host',
          kind: 'prompt',
          text: dispatchPrompt
        }
      ]
    };

    const launch = buildWorkerCliLaunch(worker, this.deps.getAutoMode?.() ?? true);
    if (this.deps.submitToPty) {
      await this.deps.submitToPty({
        ptyId: live.ptyId,
        text: dispatchPrompt,
        provider: launch.provider,
        freshSpawn: started.freshSpawn
      });
    } else {
      const delayMs = started.freshSpawn ? (this.deps.freshSpawnSubmitDelayMs ?? 0) : 0;
      if (delayMs > 0) {
        await new Promise((r) => setTimeout(r, delayMs));
      }
      if (this.deps.ptyManager.info(live.ptyId)) {
        this.deps.ptyManager.write(live.ptyId, `${dispatchPrompt}\r`);
      }
    }

    return { ok: true, status: this.getStatus(d.id, workerId) };
  }

  /** Record a direct human steer/hold/prompt signal from the embedded terminal or Lead UI. */
  recordHumanSteer(
    workerId: string,
    text: string,
    kind: RsiHumanSignal['kind'] = 'steer',
    alsoWriteToPty = false
  ): { ok: boolean; error?: string } {
    const live = this.sessions.get(workerId);
    const trimmed = text.trim();
    if (!trimmed) return { ok: false, error: 'Empty signal text' };
    const sig: RsiHumanSignal = {
      ts: Date.now(),
      origin: 'human_direct',
      trust: 'trusted_human',
      kind,
      text: trimmed
    };
    if (live?.activeTask) {
      live.activeTask.signals.push(sig);
    } else if (live) {
      live.pendingSignals.push(sig);
    }
    if (alsoWriteToPty && live && this.deps.ptyManager.info(live.ptyId)) {
      this.deps.ptyManager.write(live.ptyId, `${trimmed}\r`);
    }
    return { ok: true };
  }

  /**
   * Harvest the active task episode:
   *  - Finds the real isolated Tier-1 JSONL transcript & slices `[startOffset, endOffset]`
   *  - Runs external multi-mount `Verify-on-Stop`, baseline cleanliness check, harness SHA-256 tamper check
   *  - Dumps full ASI to `traces/<episodeId>/*`, updates affinity & Bandit, and fires the
   *    real Headless CLI Ralph Proposer + Replay/Adversary/HITL gate!
   */
  async completeActiveTask(
    dept: HiveDepartment | null | undefined,
    workerId: string,
    opts: {
      runExternalVerify?: boolean;
      autoEvolve?: boolean;
      passedOverride?: boolean;
      customVerifyCommandsByRepo?: Record<string, string[]>;
    } = {}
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

    const worker = this.deps.service.workers.get(workerId);
    if (!worker || worker.departmentId !== d.id) {
      return { ok: false, error: `RSI worker "${workerId}" not found` };
    }
    const live = this.sessions.get(workerId);
    const active = live?.activeTask;
    const workspaceDir = live?.workspaceDir ?? this.deps.service.paths.workerWorkspaceDir(d.id, workerId);
    const codexHome = live?.codexHome ?? this.deps.service.paths.workerCodexHomeDir(d.id, workerId);
    const geminiHome = live?.geminiHome ?? this.deps.service.paths.workerGeminiHomeDir(d.id, workerId);

    const snapAfter = worker.nodeId === 'local'
      ? discoverTier1Transcript({
          provider: worker.provider,
          workspaceDir,
          codexHome,
          geminiHome,
          minMtimeMs: active?.startedAt ?? live?.startedAt ?? 0
        })
      : { path: null, size: 0 };

    const transcriptPath = snapAfter.path ?? active?.transcriptPathAtStart ?? undefined;
    const sameFile = transcriptPath && active?.transcriptPathAtStart === transcriptPath;
    const startOffset = sameFile ? active.transcriptStartOffset : 0;
    const endOffset = snapAfter.size;

    const collectedSignals = active ? active.signals : (live?.pendingSignals ?? []);
    const res = await this.deps.service.completeWorkerEpisode(d, {
      workerId: worker.id,
      archetypeId: worker.archetypeId,
      taskId: active?.taskId ?? `adhoc-${Date.now().toString(36)}`,
      taskTitle: active?.title ?? 'Interactive RSI Session',
      problemTags: active?.problemTags ?? [],
      determinism: active?.determinism ?? 'deterministic_local',
      provenance: active?.provenance,
      provider: worker.provider,
      model: worker.model ?? '',
      transcriptPath,
      transcriptStartOffset: startOffset,
      transcriptEndOffset: endOffset,
      humanSignals: collectedSignals,
      runExternalVerify: worker.nodeId === 'local' && opts.runExternalVerify !== false,
      customVerifyCommandsByRepo: opts.customVerifyCommandsByRepo,
      autoEvolve: opts.autoEvolve !== false,
      repoIdForHoldout: active?.repoId ?? worker.mounts[0]?.repoId,
      fitness: {
        ...(opts.passedOverride !== undefined ? { passed: opts.passedOverride } : {}),
        latencyMs: active ? Math.max(0, Date.now() - active.startedAt) : 0
      }
    });

    if (res.ok && live) {
      live.activeTask = null;
      live.pendingSignals = [];
    }
    return res;
  }

  /** Stop a private RSI employee's PTY process and transition non-archived status back to `idle`. */
  stopWorker(
    dept: HiveDepartment | null | undefined,
    workerId: string
  ): { ok: true; status: RsiWorkerRuntimeStatus } | { ok: false; error: string } {
    const guard = assertRsiCanaryDepartment(dept);
    if (!guard.ok) return guard;
    const ptyId = rsiWorkerPtyId(workerId);
    if (this.deps.ptyManager.info(ptyId)) {
      this.deps.ptyManager.kill(ptyId);
    }
    this.sessions.delete(workerId);
    this.deps.service.workers.forceMarkIdle(workerId);
    this.deps.onPtyStopped?.(ptyId, workerId, guard.dept.id);
    return { ok: true, status: this.getStatus(guard.dept.id, workerId) };
  }

  /** Stop & clean up ALL private RSI worker PTYs (including archived ones) belonging to a deleted/downgraded department. */
  stopDepartmentWorkers(departmentId: string): number {
    let stopped = 0;
    const workers = this.deps.service.workers.listByDepartment(departmentId, true);
    for (const w of workers) {
      const ptyId = rsiWorkerPtyId(w.id);
      if (this.deps.ptyManager.info(ptyId)) {
        this.deps.ptyManager.kill(ptyId);
        stopped += 1;
      }
      this.sessions.delete(w.id);
      for (const m of w.mounts) {
        this.deps.service.worktrees.releaseMount({
          worktreeId: m.worktreeId,
          workerId: w.id,
          linkPath: w.nodeId === 'local' ? m.linkPath : undefined
        });
      }
      this.deps.service.workers.updateWorkerRuntime(w.id, { mounts: [] });
      this.deps.service.workers.forceMarkIdle(w.id);
      this.deps.onPtyStopped?.(ptyId, w.id, departmentId);
    }
    return stopped;
  }

  /** Stop ALL running private RSI worker PTYs across all departments (called on app quit/reset). */
  stopAll(): number {
    let count = 0;
    for (const [workerId, live] of [...this.sessions.entries()]) {
      if (this.deps.ptyManager.info(live.ptyId)) {
        this.deps.ptyManager.kill(live.ptyId);
        count += 1;
      }
      this.sessions.delete(workerId);
      this.deps.service.workers.forceMarkIdle(workerId);
      this.deps.onPtyStopped?.(live.ptyId, workerId, live.departmentId);
    }
    return count;
  }
}
