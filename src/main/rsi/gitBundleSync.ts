/**
 * Cross-Machine Git Sync (Scheme B: `git bundle`) + Remote `rsi_bundle_sha` Distribution.
 *
 * Implements Spec v3 Section 1 & Stage 3:
 *  - Zero GitHub/remote draft-branch pollution: baseline commits and worker commits travel
 *    as content-verified binary `git bundle` payloads over the existing `md-remote-worker` /
 *    SSH transport channel.
 *  - Verifies SHA-256 checksum & `git bundle verify` before fetching into an isolated local
 *    staging ref `refs/heads/rsi/remote/<nodeId>/<taskId>/<repoId>` (never mutates user's `main`).
 *  - Cleans up staged `.bundle` files automatically after successful fetch.
 *
 * Zero Electron imports.
 */
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import type { RsiBundleStore } from './bundleStore';
import { RsiCanaryPaths, remoteCanaryPaths, sanitizeSegment } from './paths';

const execFileAsync = promisify(execFile);

async function runGit(cwd: string, args: string[], timeoutMs = 45_000): Promise<{ ok: true; stdout: string } | { ok: false; error: string }> {
  try {
    const { stdout } = await execFileAsync('git', args, {
      cwd: resolve(cwd),
      timeout: timeoutMs,
      maxBuffer: 8 * 1024 * 1024,
      windowsHide: true
    });
    return { ok: true, stdout: stdout.trim() };
  } catch (err) {
    const e = err as { stderr?: string; message?: string };
    return { ok: false, error: (e.stderr || e.message || String(err)).trim() };
  }
}

export function sha256Buffer(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

export interface RemoteRsiSyncTransport {
  /** Push an immutable `rsi_bundle_sha` file map to remote `~/.munder-difflin/rsi-canary/cache/bundles/<sha>/`. */
  pushRsiBundle(
    nodeId: string,
    payload: { sha: string; files: Record<string, string>; targetDir: string }
  ): Promise<{ ok: boolean; cachedDir?: string; error?: string }>;

  /** Push a base64-encoded `git bundle` to remote, verify it, and create/update remote worktree at `targetWorktreePath`. */
  pushGitBundle(
    nodeId: string,
    payload: {
      bundleBase64: string;
      sha256: string;
      remoteBaselinePath: string;
      remoteWorktreePath: string;
      branch: string;
      baseSha: string;
    }
  ): Promise<{ ok: boolean; worktreePath?: string; headSha?: string; error?: string }>;

  /** Ask remote node to package commits (`baseSha..HEAD` or `HEAD`) from `remoteWorktreePath` into a `git bundle` and return base64. */
  pullGitBundle(
    nodeId: string,
    payload: {
      remoteWorktreePath: string;
      baseSha?: string;
      branch: string;
    }
  ): Promise<{ ok: boolean; noNewCommits?: boolean; bundleBase64?: string; sha256?: string; headSha?: string; error?: string }>;

  /** Materialize remote worker workspace files & repo symlinks before spawning remote PTY. */
  renderRemoteWorkerWorkspace?(
    nodeId: string,
    payload: {
      departmentId: string;
      workerId: string;
      files: Record<string, string>;
      mounts: Array<{ alias: string; physicalPath: string; access?: 'rw' | 'ro' }>;
      remoteBaselinePaths?: string[];
    }
  ): Promise<{ ok: boolean; workspaceDir?: string; error?: string }>;

  /** Pull and truncate remote host-protected Mid-Flight hook telemetry lines for a remote worker. */
  pullRemoteWorkerTelemetry?(
    nodeId: string,
    payload: { departmentId: string; workerId: string }
  ): Promise<{ ok: boolean; lines?: string[]; error?: string }>;
}

const SAFE_RSI_BRANCH_RE = /^rsi\/[a-zA-Z0-9._/-]{1,120}$/;
const SAFE_GIT_REF_RE = /^(?:HEAD|refs\/[a-zA-Z0-9._/-]{1,160})$/;
const SAFE_GIT_SHA_RE = /^[0-9a-f]{7,40}$/i;

function isSafeRsiBranch(b: string): boolean {
  return SAFE_RSI_BRANCH_RE.test(b) && !b.includes('..') && !b.includes('@{') && !b.includes(':');
}
function isSafeGitRef(r: string): boolean {
  return SAFE_GIT_REF_RE.test(r) && !r.includes('..') && !r.includes('@{') && !r.includes(':');
}

export class RsiGitBundleSync {
  constructor(
    private readonly paths: RsiCanaryPaths,
    private readonly bundleStore: RsiBundleStore,
    private readonly transport?: RemoteRsiSyncTransport
  ) {}

  /**
   * Create a local `git bundle` from `repoPath` for `revSpec` (e.g. `HEAD`, `<baseSha>..HEAD`, or a pinned bare SHA).
   */
  async createLocalGitBundle(opts: {
    repoPath: string;
    revSpec: string;
    fileName: string;
    direction?: 'outbound' | 'inbound';
  }): Promise<{ ok: true; bundlePath: string; sha256: string; bytes: number; base64: string } | { ok: false; error: string }> {
    const dir = opts.direction === 'inbound' ? this.paths.gitBundlesInboundDir() : this.paths.gitBundlesOutboundDir();
    mkdirSync(dir, { recursive: true });
    const bundlePath = join(dir, sanitizeSegment(opts.fileName, 'bundleFile'));
    if (existsSync(bundlePath)) {
      try { unlinkSync(bundlePath); } catch { /* ignore */ }
    }
    // `git bundle create` requires at least one symbolic ref; if `revSpec` is a bare SHA,
    // bind an ephemeral ref `refs/rsi-tmp/<ts>`, bundle it, and remove it immediately.
    const isBareSha = /^[0-9a-f]{7,40}$/i.test(opts.revSpec.trim());
    const tempRef = isBareSha ? `refs/rsi-tmp/b-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}` : null;
    try {
      if (tempRef) {
        const refRes = await runGit(opts.repoPath, ['update-ref', tempRef, opts.revSpec.trim()]);
        if (!refRes.ok) return { ok: false, error: `git update-ref failed for ${opts.revSpec}: ${refRes.error}` };
      }
      const created = await runGit(opts.repoPath, ['bundle', 'create', bundlePath, tempRef ?? opts.revSpec]);
      if (!created.ok) {
        return { ok: false, error: `git bundle create failed (${opts.revSpec}): ${created.error}` };
      }
      const buf = readFileSync(bundlePath);
      return {
        ok: true,
        bundlePath,
        sha256: sha256Buffer(buf),
        bytes: buf.byteLength,
        base64: buf.toString('base64')
      };
    } finally {
      if (tempRef) {
        await runGit(opts.repoPath, ['update-ref', '-d', tempRef]).catch(() => { /* ignore */ });
      }
    }
  }

  /**
   * Verify a received `git bundle` and fetch its head into an isolated branch in `targetRepoPath`
   * without touching the checked-out baseline branch (`main`).
   */
  async importGitBundleIntoBranch(opts: {
    targetRepoPath: string;
    bundlePath: string;
    expectedSha256?: string;
    sourceRef?: string;
    targetBranch: string;
    cleanupAfter?: boolean;
  }): Promise<{ ok: true; fetchedBranch: string; headSha: string } | { ok: false; error: string }> {
    if (!existsSync(opts.bundlePath)) {
      return { ok: false, error: `Bundle file does not exist: ${opts.bundlePath}` };
    }
    const buf = readFileSync(opts.bundlePath);
    const actualSha = sha256Buffer(buf);
    if (opts.expectedSha256 && actualSha !== opts.expectedSha256) {
      return {
        ok: false,
        error: `Git bundle SHA-256 mismatch (expected ${opts.expectedSha256}, got ${actualSha})`
      };
    }

    const verify = await runGit(opts.targetRepoPath, ['bundle', 'verify', opts.bundlePath]);
    if (!verify.ok) {
      return { ok: false, error: `git bundle verify failed: ${verify.error}` };
    }

    // Discover the bundled ref if not explicitly supplied
    let srcRef = opts.sourceRef;
    if (!srcRef) {
      const listHeads = await runGit(opts.targetRepoPath, ['bundle', 'list-heads', opts.bundlePath]);
      if (!listHeads.ok || !listHeads.stdout) {
        return { ok: false, error: `git bundle list-heads failed: ${listHeads.ok ? 'empty bundle' : listHeads.error}` };
      }
      const firstLine = listHeads.stdout.split(/\r?\n/).find(Boolean);
      const parts = firstLine?.trim().split(/\s+/);
      srcRef = parts?.[1] || 'HEAD';
    }
    if (!isSafeGitRef(srcRef)) {
      return { ok: false, error: `Refused unsafe source ref in git bundle: "${srcRef}"` };
    }
    if (!isSafeRsiBranch(opts.targetBranch)) {
      return { ok: false, error: `Refused unsafe target branch (must start with rsi/): "${opts.targetBranch}"` };
    }

    const fetchRes = await runGit(opts.targetRepoPath, [
      'fetch',
      '--force',
      '--',
      opts.bundlePath,
      `${srcRef}:refs/heads/${opts.targetBranch}`
    ]);
    if (!fetchRes.ok) {
      return { ok: false, error: `git fetch from bundle failed: ${fetchRes.error}` };
    }

    const rev = await runGit(opts.targetRepoPath, ['rev-parse', `refs/heads/${opts.targetBranch}`]);
    if (opts.cleanupAfter !== false) {
      try { unlinkSync(opts.bundlePath); } catch { /* best-effort cleanup */ }
    }
    return {
      ok: true,
      fetchedBranch: opts.targetBranch,
      headSha: rev.ok ? rev.stdout : ''
    };
  }

  /**
   * Push both the immutable `rsi_bundle_sha` snapshot and the pinned repo baseline `git bundle`
   * to a remote compute node (Win/Mac/Linux).
   */
  async syncOutboundToRemote(opts: {
    departmentId: string;
    nodeId: string;
    taskId: string;
    repoId: string;
    localBaselinePath: string;
    remoteBaselinePath: string;
    baseSha: string;
    branch: string;
    rsiBundleSha: string;
  }): Promise<{ ok: true; remoteWorktreePath: string; remoteBundleDir: string } | { ok: false; error: string }> {
    if (!this.transport) {
      return { ok: false, error: 'Remote RSI sync transport is not attached' };
    }
    if (!isSafeRsiBranch(opts.branch)) {
      return { ok: false, error: `Refused unsafe RSI branch (must start with rsi/): "${opts.branch}"` };
    }
    if (!SAFE_GIT_SHA_RE.test(opts.baseSha)) {
      return { ok: false, error: `Invalid baseSha: "${opts.baseSha}"` };
    }
    const rPaths = remoteCanaryPaths();
    const exported = this.bundleStore.exportBundlePayload(opts.rsiBundleSha);
    if (!exported.ok) return exported;

    const remoteBundleDir = rPaths.bundleCacheDir(opts.rsiBundleSha);
    const pushRsi = await this.transport.pushRsiBundle(opts.nodeId, {
      sha: opts.rsiBundleSha,
      files: exported.files,
      targetDir: remoteBundleDir
    });
    if (!pushRsi.ok) {
      return { ok: false, error: pushRsi.error ?? `Failed to sync rsi_bundle_sha ${opts.rsiBundleSha} to ${opts.nodeId}` };
    }

    const bundleFile = `${sanitizeSegment(opts.taskId, 'taskId')}-${sanitizeSegment(opts.repoId, 'repoId')}-${opts.baseSha.slice(0, 12)}.bundle`;
    const created = await this.createLocalGitBundle({
      repoPath: opts.localBaselinePath,
      revSpec: opts.baseSha,
      fileName: bundleFile,
      direction: 'outbound'
    });
    if (!created.ok) return created;

    const worktreeId = sanitizeSegment(`wt-${opts.taskId}-${opts.repoId}`, 'worktreeId');
    const remoteWorktreePath = rPaths.worktreeDir(opts.departmentId, worktreeId);
    const pushed = await this.transport.pushGitBundle(opts.nodeId, {
      bundleBase64: created.base64,
      sha256: created.sha256,
      remoteBaselinePath: opts.remoteBaselinePath,
      remoteWorktreePath,
      branch: opts.branch,
      baseSha: opts.baseSha
    });

    try { unlinkSync(created.bundlePath); } catch { /* cleanup outbound staging */ }

    if (!pushed.ok) {
      return { ok: false, error: pushed.error ?? `Failed to push git bundle to remote node "${opts.nodeId}"` };
    }
    return {
      ok: true,
      remoteWorktreePath: pushed.worktreePath ?? remoteWorktreePath,
      remoteBundleDir: pushRsi.cachedDir ?? remoteBundleDir
    };
  }

  /**
   * Pull commits from a remote node's worktree as a `git bundle` and import them into a local
   * isolated branch (`rsi/remote/<nodeId>/<taskId>/<repoId>`) for Lead integration/review.
   */
  async pullInboundFromRemote(opts: {
    nodeId: string;
    taskId: string;
    workerId: string;
    repoId: string;
    localRepoPath: string;
    remoteWorktreePath: string;
    remoteBranch: string;
    baseSha?: string;
  }): Promise<{ ok: true; localBranch: string; headSha: string } | { ok: false; error: string }> {
    if (!this.transport) {
      return { ok: false, error: 'Remote RSI sync transport is not attached' };
    }
    const pulled = await this.transport.pullGitBundle(opts.nodeId, {
      remoteWorktreePath: opts.remoteWorktreePath,
      baseSha: opts.baseSha,
      branch: opts.remoteBranch
    });
    if (!pulled.ok) {
      return { ok: false, error: pulled.error ?? `Remote pullGitBundle failed on "${opts.nodeId}"` };
    }
    const localBranch = `rsi/remote/${sanitizeSegment(opts.nodeId, 'nodeId')}/${sanitizeSegment(opts.taskId, 'taskId')}/${sanitizeSegment(opts.repoId, 'repoId')}`;
    if (pulled.noNewCommits) {
      return { ok: true, localBranch, headSha: pulled.headSha || opts.baseSha || '' };
    }
    if (!pulled.bundleBase64) {
      return { ok: false, error: `Remote pullGitBundle returned empty payload on "${opts.nodeId}"` };
    }

    const inboundDir = this.paths.gitBundlesInboundDir();
    mkdirSync(inboundDir, { recursive: true });
    const bundlePath = join(
      inboundDir,
      `${sanitizeSegment(opts.taskId, 'taskId')}-${sanitizeSegment(opts.workerId, 'workerId')}-${sanitizeSegment(opts.repoId, 'repoId')}.bundle`
    );
    mkdirSync(dirname(bundlePath), { recursive: true });
    writeFileSync(bundlePath, Buffer.from(pulled.bundleBase64, 'base64'));

    const imported = await this.importGitBundleIntoBranch({
      targetRepoPath: opts.localRepoPath,
      bundlePath,
      expectedSha256: pulled.sha256,
      targetBranch: localBranch,
      cleanupAfter: true
    });
    if (!imported.ok) return imported;

    return {
      ok: true,
      localBranch: imported.fetchedBranch,
      headSha: imported.headSha || pulled.headSha || ''
    };
  }

  /** Push rendered worker workspace files + mount links to a remote node before spawning its PTY. */
  async syncWorkerWorkspaceToRemote(opts: {
    nodeId: string;
    departmentId: string;
    workerId: string;
    files: Record<string, string>;
    mounts: Array<{ alias: string; physicalPath: string; access?: 'rw' | 'ro' }>;
    remoteBaselinePaths?: string[];
  }): Promise<{ ok: true; workspaceDir: string } | { ok: false; error: string }> {
    if (!this.transport?.renderRemoteWorkerWorkspace) {
      return { ok: false, error: 'Remote workspace rendering transport is not attached' };
    }
    const res = await this.transport.renderRemoteWorkerWorkspace(opts.nodeId, {
      departmentId: opts.departmentId,
      workerId: opts.workerId,
      files: opts.files,
      mounts: opts.mounts,
      ...(opts.remoteBaselinePaths ? { remoteBaselinePaths: opts.remoteBaselinePaths } : {})
    });
    if (!res.ok) return { ok: false, error: res.error ?? `Failed to materialize remote workspace on "${opts.nodeId}"` };
    return { ok: true, workspaceDir: res.workspaceDir ?? remoteCanaryPaths().workerWorkspaceDir(opts.departmentId, opts.workerId) };
  }

  /** Pull and clear host-protected Mid-Flight hook telemetry from a remote node after episode completion. */
  async pullWorkerTelemetryFromRemote(opts: {
    nodeId: string;
    departmentId: string;
    workerId: string;
  }): Promise<string[]> {
    if (!this.transport?.pullRemoteWorkerTelemetry) return [];
    try {
      const res = await this.transport.pullRemoteWorkerTelemetry(opts.nodeId, {
        departmentId: opts.departmentId,
        workerId: opts.workerId
      });
      return res.ok && Array.isArray(res.lines) ? res.lines : [];
    } catch {
      return [];
    }
  }
}
