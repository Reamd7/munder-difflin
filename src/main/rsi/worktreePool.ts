/**
 * Global Shared Worktree Pool (`1 Writer + N Readers`) + Cross-Platform Safe Mounting.
 *
 * Guarantees from Spec v3 Section 3.3:
 *  1. Fail-closed rejects non-Git baseline paths.
 *  2. Creates physical worktrees in `<hiveRoot>/rsi-canary/worktrees/<deptId>/<worktreeId>`.
 *  3. Enforces `1 Writer (rw) + N Readers (ro)` mutex lock per physical worktree so
 *     Builder (`rw`), Verifier (`ro`), and Lead (`ro`) can collaborate on the exact
 *     same worktree from completely separate `pwd`s without `.git/index.lock` races.
 *  4. Never uses directory hardlinks: Windows uses unprivileged NTFS Directory Junction
 *     (`symlinkSync(..., 'junction')`); macOS/Linux uses `symlinkSync(..., 'dir')`.
 *  5. Safe unmount inspects `lstatSync` first and ONLY removes the link/junction itself —
 *     NEVER runs recursive `rmSync` on `repo/`.
 *  6. Host external gates: baseline `git status --porcelain` cleanliness check & multi-mount
 *     `Verify-on-Stop` across all `rw` mounts.
 *
 * Zero Electron imports.
 */
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, rmdirSync, symlinkSync, unlinkSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import type { SqliteDatabase } from '../db';
import {
  detectShellMasking,
  detectVerifyCommands,
  runOneVerifyCommand
} from '../superagent/verifyDelivery';
import type {
  RsiGlobalWorktreeRecord,
  RsiLogicalRepo,
  RsiVerifyOutputRecord,
  RsiWorktreeMount,
  WorktreeMountAccess
} from '../../shared/rsiCanary';
import { RsiCanaryPaths, sanitizeSegment } from './paths';

const execFileAsync = promisify(execFile);

async function runGit(cwd: string, args: string[], timeoutMs = 30_000): Promise<{ ok: true; stdout: string } | { ok: false; error: string }> {
  try {
    const { stdout } = await execFileAsync('git', args, {
      cwd,
      timeout: timeoutMs,
      maxBuffer: 4 * 1024 * 1024,
      windowsHide: true
    });
    return { ok: true, stdout: stdout.trim() };
  } catch (err) {
    const e = err as { stderr?: string; message?: string };
    return { ok: false, error: (e.stderr || e.message || String(err)).trim() };
  }
}

export async function assertValidGitBaseline(baselinePath: string): Promise<
  { ok: true; headSha: string; currentBranch: string } | { ok: false; error: string }
> {
  const abs = resolve(baselinePath);
  if (!existsSync(abs)) {
    return { ok: false, error: `Baseline path does not exist: ${abs}` };
  }
  const check = await runGit(abs, ['rev-parse', '--is-inside-work-tree']);
  if (!check.ok || check.stdout !== 'true') {
    return { ok: false, error: `Baseline path is not a Git repository (strict worktree policy): ${abs}` };
  }
  const head = await runGit(abs, ['rev-parse', 'HEAD']);
  if (!head.ok || !head.stdout) {
    return { ok: false, error: `Baseline repository has no HEAD commit yet: ${abs}` };
  }
  const br = await runGit(abs, ['rev-parse', '--abbrev-ref', 'HEAD']);
  return {
    ok: true,
    headSha: head.stdout,
    currentBranch: br.ok && br.stdout ? br.stdout : 'HEAD'
  };
}

/** Verify that the user's read-only baseline checkout was never dirtied directly. */
export async function verifyBaselineClean(baselinePath: string): Promise<{
  clean: boolean;
  dirtyEntries: string[];
  error?: string;
}> {
  const res = await runGit(resolve(baselinePath), ['status', '--porcelain']);
  if (!res.ok) return { clean: false, dirtyEntries: [], error: res.error };
  const dirtyEntries = res.stdout
    ? res.stdout.split(/\r?\n/).map((l) => l.trimEnd()).filter(Boolean)
    : [];
  return { clean: dirtyEntries.length === 0, dirtyEntries };
}

/** Mount a physical global worktree into an agent workspace's `repo/<alias>` link path. */
export function mountWorktreeLink(
  physicalPath: string,
  linkPath: string,
  platform: NodeJS.Platform = process.platform
): { ok: true; linkPath: string } | { ok: false; error: string } {
  try {
    const absTarget = resolve(physicalPath);
    const absLink = resolve(linkPath);
    if (!existsSync(absTarget)) {
      return { ok: false, error: `Worktree physical path missing: ${absTarget}` };
    }
    const parentDir = dirname(absLink);
    try {
      if (lstatSync(parentDir).isSymbolicLink()) {
        return { ok: false, error: `Refusing to mount inside symlinked repo directory: ${parentDir}` };
      }
    } catch (e) {
      if ((e as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        return { ok: false, error: e instanceof Error ? e.message : String(e) };
      }
    }
    mkdirSync(parentDir, { recursive: true });
    // Remove pre-existing link safely if present
    const unmounted = unmountWorktreeLink(absLink);
    if (!unmounted.ok) return unmounted;

    const linkType = platform === 'win32' ? 'junction' : 'dir';
    symlinkSync(absTarget, absLink, linkType);
    return { ok: true, linkPath: absLink };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Safely unmount a link/junction inside `workspace/repo/<alias>`.
 * Refuses to delete a real non-link directory or operate inside a symlinked parent.
 */
export function unmountWorktreeLink(linkPath: string): { ok: true; removed: boolean } | { ok: false; error: string } {
  const absLink = resolve(linkPath);
  const parentDir = dirname(absLink);
  try {
    if (lstatSync(parentDir).isSymbolicLink()) {
      return { ok: false, error: `Refusing to unmount inside symlinked repo directory: ${parentDir}` };
    }
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code === 'ENOENT') return { ok: true, removed: false };
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
  try {
    const st = lstatSync(absLink);
    if (st.isSymbolicLink()) {
      try {
        unlinkSync(absLink);
      } catch {
        // On Windows, NTFS directory junctions can require rmdirSync rather than unlinkSync
        rmdirSync(absLink);
      }
      return { ok: true, removed: true };
    }
    return {
      ok: false,
      error: `Refusing to unmount non-symlink directory (safety guard): ${absLink}`
    };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') return { ok: true, removed: false };
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

interface RawWorktreeRow {
  id: string;
  department_id: string;
  repo_id: string;
  node_id: string;
  physical_path: string;
  branch: string;
  base_sha: string;
  writer_worker_id: string | null;
  reader_worker_ids: string;
  status: string;
  created_at: number;
  updated_at: number;
}

function rowToRecord(r: RawWorktreeRow): RsiGlobalWorktreeRecord {
  let readers: string[] = [];
  try {
    const parsed = JSON.parse(r.reader_worker_ids);
    if (Array.isArray(parsed)) readers = parsed.filter((x): x is string => typeof x === 'string');
  } catch { /* ignore */ }
  return {
    id: r.id,
    departmentId: r.department_id,
    repoId: r.repo_id,
    nodeId: r.node_id,
    physicalPath: r.physical_path,
    branch: r.branch,
    baseSha: r.base_sha,
    writerWorkerId: r.writer_worker_id ?? null,
    readerWorkerIds: readers,
    status: (r.status as RsiGlobalWorktreeRecord['status']) || 'active',
    createdAt: r.created_at,
    updatedAt: r.updated_at
  };
}

export class RsiWorktreePool {
  private readonly inflightWorktrees = new Map<
    string,
    Promise<{ ok: true; worktree: RsiGlobalWorktreeRecord } | { ok: false; error: string }>
  >();

  constructor(
    private readonly db: SqliteDatabase,
    private readonly paths: RsiCanaryPaths
  ) {}

  get(worktreeId: string): RsiGlobalWorktreeRecord | null {
    const row = this.db.prepare('SELECT * FROM rsi_worktrees WHERE id = ?').get(worktreeId) as RawWorktreeRow | undefined;
    return row ? rowToRecord(row) : null;
  }

  listByDepartment(departmentId: string): RsiGlobalWorktreeRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM rsi_worktrees WHERE department_id = ? ORDER BY updated_at DESC')
      .all(departmentId) as RawWorktreeRow[];
    return rows.map(rowToRecord);
  }

  /**
   * Ensure a physical git worktree exists in `<hiveRoot>/rsi-canary/worktrees/<deptId>/<worktreeId>`.
   * Strictly validates baseline is a real Git repo (fail-closed).
   */
  async ensureLocalWorktree(opts: {
    departmentId: string;
    taskId: string;
    repo: RsiLogicalRepo;
    nodeId?: string;
    slug?: string;
  }): Promise<{ ok: true; worktree: RsiGlobalWorktreeRecord } | { ok: false; error: string }> {
    const nodeId = opts.nodeId ?? 'local';
    const binding = opts.repo.nodeBindings.find((b) => b.nodeId === nodeId);
    if (!binding) {
      return { ok: false, error: `Repo "${opts.repo.repoId}" has no baseline binding for node "${nodeId}"` };
    }
    const baselineCheck = await assertValidGitBaseline(binding.baselinePath);
    if (!baselineCheck.ok) return baselineCheck;

    const hash10 = createHash('sha256')
      .update(`${opts.departmentId}\0${opts.taskId}\0${opts.repo.repoId}`)
      .digest('hex')
      .slice(0, 10);
    const repoTag = sanitizeSegment(opts.repo.repoId, 'repoId').slice(0, 12);
    const worktreeId = sanitizeSegment(`wt-${repoTag}-${hash10}`, 'worktreeId');

    const inflight = this.inflightWorktrees.get(worktreeId);
    if (inflight) return inflight;

    const runPromise = (async (): Promise<{ ok: true; worktree: RsiGlobalWorktreeRecord } | { ok: false; error: string }> => {
      const existing = this.get(worktreeId);
      if (existing) {
        if (existing.departmentId !== opts.departmentId) {
          return {
            ok: false,
            error: `Worktree ID collision denied across departments (${existing.departmentId} != ${opts.departmentId})`
          };
        }
        if (existsSync(existing.physicalPath)) {
          return { ok: true, worktree: existing };
        }
      }

      const deptHash = createHash('sha256').update(opts.departmentId).digest('hex').slice(0, 8);
      const baseBranch = binding.baseBranchOverride || opts.repo.baseBranch || baselineCheck.currentBranch;
      const baseRev = !baseBranch.startsWith('-')
        ? await runGit(resolve(binding.baselinePath), ['rev-parse', '--verify', '--end-of-options', baseBranch])
        : { ok: false as const, error: 'invalid baseBranch' };
      const baseSha = baseRev.ok && baseRev.stdout ? baseRev.stdout : baselineCheck.headSha;
      const branchSlug = sanitizeSegment(opts.slug || opts.repo.repoId, 'slug').slice(0, 20);
      const branchName = `rsi/${deptHash}/${sanitizeSegment(opts.taskId, 'taskId').slice(0, 20)}/${branchSlug}-${hash10.slice(0, 6)}`;
      const physicalPath = this.paths.worktreeDir(opts.departmentId, worktreeId);

      mkdirSync(dirname(physicalPath), { recursive: true });

      const longPathsArgs = process.platform === 'win32' ? ['-c', 'core.longpaths=true'] : [];
      // Create branch worktree from pinned baseSha (prune & retry with -B if branch/entry existed from a prior crash)
      let addRes = await runGit(resolve(binding.baselinePath), [
        ...longPathsArgs,
        'worktree',
        'add',
        '-b',
        branchName,
        physicalPath,
        baseSha
      ]);
      if (!addRes.ok) {
        await runGit(resolve(binding.baselinePath), ['worktree', 'prune']);
        addRes = await runGit(resolve(binding.baselinePath), [
          ...longPathsArgs,
          'worktree',
          'add',
          '-B',
          branchName,
          physicalPath,
          baseSha
        ]);
      }
      if (!addRes.ok) {
        return { ok: false, error: `git worktree add failed for "${opts.repo.repoId}": ${addRes.error}` };
      }

      const now = Date.now();
      this.db.prepare(`
        INSERT INTO rsi_worktrees (
          id, department_id, repo_id, node_id, physical_path, branch, base_sha,
          writer_worker_id, reader_worker_ids, status, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, '[]', 'active', ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          physical_path = excluded.physical_path,
          branch = excluded.branch,
          base_sha = excluded.base_sha,
          status = 'active',
          updated_at = excluded.updated_at
      `).run(worktreeId, opts.departmentId, opts.repo.repoId, nodeId, physicalPath, branchName, baseSha, now, now);

      return { ok: true, worktree: this.get(worktreeId)! };
    })();

    this.inflightWorktrees.set(worktreeId, runPromise);
    try {
      return await runPromise;
    } finally {
      this.inflightWorktrees.delete(worktreeId);
    }
  }

  /**
   * Register a remote worktree record (physical worktree lives on remote machine).
   */
  registerRemoteWorktree(rec: {
    id: string;
    departmentId: string;
    repoId: string;
    nodeId: string;
    physicalPath: string;
    branch: string;
    baseSha: string;
  }): RsiGlobalWorktreeRecord {
    const now = Date.now();
    this.db.prepare(`
      INSERT INTO rsi_worktrees (
        id, department_id, repo_id, node_id, physical_path, branch, base_sha,
        writer_worker_id, reader_worker_ids, status, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, '[]', 'active', ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        physical_path = excluded.physical_path,
        branch = excluded.branch,
        base_sha = excluded.base_sha,
        status = 'active',
        updated_at = excluded.updated_at
    `).run(rec.id, rec.departmentId, rec.repoId, rec.nodeId, rec.physicalPath, rec.branch, rec.baseSha, now, now);
    return this.get(rec.id)!;
  }

  /**
   * Acquire `rw` (exclusive single writer) or `ro` (shared 0..N readers) lease on a global worktree.
   * Enforces `1 Writer + N Readers` lock strictly.
   */
  acquireMount(opts: {
    worktreeId: string;
    workerId: string;
    access: WorktreeMountAccess;
    workspaceRepoDir: string;
    alias?: string;
    createLink?: boolean;
  }): { ok: true; mount: RsiWorktreeMount; worktree: RsiGlobalWorktreeRecord } | { ok: false; error: string } {
    const wt = this.get(opts.worktreeId);
    if (!wt) return { ok: false, error: `Unknown global worktree "${opts.worktreeId}"` };
    if (wt.status === 'archived') {
      return { ok: false, error: `Worktree "${opts.worktreeId}" is archived` };
    }

    let nextWriter = wt.writerWorkerId;
    const nextReaders = new Set<string>(wt.readerWorkerIds);

    if (opts.access === 'rw') {
      if (wt.writerWorkerId && wt.writerWorkerId !== opts.workerId) {
        return {
          ok: false,
          error: `Worktree "${wt.id}" already has an active rw writer ("${wt.writerWorkerId}"); 1 Writer + N Readers lock rejects concurrent rw by "${opts.workerId}"`
        };
      }
      nextWriter = opts.workerId;
      nextReaders.delete(opts.workerId);
    } else {
      if (nextWriter === opts.workerId) {
        // Downgrading self from rw to ro releases the writer lock
        nextWriter = null;
      }
      nextReaders.add(opts.workerId);
    }

    const alias = sanitizeSegment(opts.alias || wt.repoId, 'repoAlias');
    const linkPath = join(opts.workspaceRepoDir, alias);
    if (opts.createLink !== false && wt.nodeId === 'local') {
      const mounted = mountWorktreeLink(wt.physicalPath, linkPath);
      if (!mounted.ok) return mounted;
    }

    const now = Date.now();
    this.db.prepare(`
      UPDATE rsi_worktrees
      SET writer_worker_id = ?, reader_worker_ids = ?, status = 'active', updated_at = ?
      WHERE id = ?
    `).run(nextWriter, JSON.stringify([...nextReaders]), now, wt.id);

    const updated = this.get(wt.id)!;
    return {
      ok: true,
      worktree: updated,
      mount: {
        worktreeId: updated.id,
        repoId: updated.repoId,
        alias,
        access: opts.access,
        linkPath,
        physicalPath: updated.physicalPath,
        branch: updated.branch,
        baseSha: updated.baseSha
      }
    };
  }

  /** Release a worker's `rw` or `ro` lease and safely unmount its link. */
  releaseMount(opts: {
    worktreeId: string;
    workerId: string;
    linkPath?: string;
  }): { ok: true; worktree: RsiGlobalWorktreeRecord | null } | { ok: false; error: string } {
    if (opts.linkPath) {
      const um = unmountWorktreeLink(opts.linkPath);
      if (!um.ok) return um;
    }
    const wt = this.get(opts.worktreeId);
    if (!wt) return { ok: true, worktree: null };

    const nextWriter = wt.writerWorkerId === opts.workerId ? null : wt.writerWorkerId;
    const nextReaders = wt.readerWorkerIds.filter((id) => id !== opts.workerId);
    const nextStatus = !nextWriter && nextReaders.length === 0 ? 'idle_reusable' : 'active';
    this.db.prepare(`
      UPDATE rsi_worktrees
      SET writer_worker_id = ?, reader_worker_ids = ?, status = ?, updated_at = ?
      WHERE id = ?
    `).run(nextWriter, JSON.stringify(nextReaders), nextStatus, Date.now(), wt.id);
    return { ok: true, worktree: this.get(wt.id) };
  }

  /** Host external gate: run Verify-on-Stop across all `rw` mounts (supports multi-repo tasks). */
  async runMultiMountVerify(
    mounts: readonly RsiWorktreeMount[],
    customCommandsByRepo?: Record<string, string[]>,
    timeoutMs = 90_000
  ): Promise<{ passed: boolean; outputs: RsiVerifyOutputRecord[] }> {
    const rwMounts = mounts.filter((m) => m.access === 'rw');
    const outputs: RsiVerifyOutputRecord[] = [];
    let allPassed = true;

    for (const m of rwMounts) {
      const cmds = customCommandsByRepo?.[m.repoId]?.length
        ? customCommandsByRepo[m.repoId]
        : detectVerifyCommands(m.physicalPath);
      if (cmds.length === 0) continue;

      for (const cmd of cmds) {
        const maskedReason = detectShellMasking(cmd);
        if (maskedReason) {
          allPassed = false;
          outputs.push({
            repoId: m.repoId,
            command: cmd,
            passed: false,
            exitCode: null,
            durationMs: 0,
            stdoutTail: '',
            stderrTail: `Blocked by shell-masking guard: ${maskedReason}`,
            maskedReason
          });
          continue;
        }
        const res = await runOneVerifyCommand(m.physicalPath, cmd, timeoutMs);
        if (!res.ok) allPassed = false;
        outputs.push({
          repoId: m.repoId,
          command: res.command,
          passed: res.ok,
          exitCode: res.exitCode,
          durationMs: res.durationMs,
          stdoutTail: res.ok ? res.outputTail : '',
          stderrTail: res.ok ? '' : res.outputTail,
          maskedReason: res.maskedRejected ? res.outputTail : null
        });
      }
    }
    return { passed: allPassed, outputs };
  }
}
