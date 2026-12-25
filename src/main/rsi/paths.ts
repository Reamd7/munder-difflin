/**
 * Single source of truth for `department_rsi_canary` disk paths on both
 * Controller (`<hiveRoot>/rsi-canary/...`) and Remote Compute Nodes
 * (`~/.munder-difflin/rsi-canary/...`).
 *
 * Zero Electron imports.
 */
import { mkdirSync } from 'node:fs';
import { isAbsolute, join, posix, relative, resolve } from 'node:path';

const SAFE_SEG_RE = /^[a-zA-Z0-9][a-zA-Z0-9._@-]{0,47}$/;
const WIN_RESERVED_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i;

export function sanitizeSegment(raw: string, label = 'id'): string {
  let s = String(raw ?? '')
    .trim()
    .replace(/[^a-zA-Z0-9._@-]+/g, '-')
    .replace(/\.{2,}/g, '.')
    .replace(/^[-.]+|[-.]+$/g, '')
    .slice(0, 48)
    .replace(/[-.]+$/g, '');
  if (WIN_RESERVED_RE.test(s)) {
    s = `r-${s}`.slice(0, 48).replace(/[-.]+$/g, '');
  }
  if (!s || s === '.' || s === '..' || !SAFE_SEG_RE.test(s)) {
    throw new Error(`Invalid RSI path segment for ${label}: "${raw}"`);
  }
  return s;
}

export function isInsideDir(rootDir: string, candidatePath: string): boolean {
  const r = resolve(rootDir);
  const c = resolve(candidatePath);
  const nr = process.platform === 'win32' ? r.toLowerCase() : r;
  const nc = process.platform === 'win32' ? c.toLowerCase() : c;
  const rel = relative(nr, nc);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

export class RsiCanaryPaths {
  readonly root: string;

  constructor(hiveRoot: string) {
    this.root = join(resolve(hiveRoot), 'rsi-canary');
  }

  worktreesRoot(): string {
    return join(this.root, 'worktrees');
  }

  deptWorktreesDir(deptId: string): string {
    return join(this.worktreesRoot(), sanitizeSegment(deptId, 'departmentId'));
  }

  worktreeDir(deptId: string, worktreeId: string): string {
    return join(this.deptWorktreesDir(deptId), sanitizeSegment(worktreeId, 'worktreeId'));
  }

  tracesRoot(): string {
    return join(this.root, 'traces');
  }

  episodeTraceDir(episodeId: string): string {
    return join(this.tracesRoot(), sanitizeSegment(episodeId, 'episodeId'));
  }

  holdoutRoot(): string {
    return join(this.root, 'holdout');
  }

  holdoutRepoDir(repoId: string): string {
    return join(this.holdoutRoot(), sanitizeSegment(repoId, 'repoId'));
  }

  holdoutCaseDir(repoId: string, caseId: string): string {
    return join(this.holdoutRepoDir(repoId), sanitizeSegment(caseId, 'caseId'));
  }

  /** Dedicated tool-scoped Red-Team holdout dir (physically isolated from repo holdouts so `./run.mjs` imports never brick repo holdout). */
  toolHoldoutDir(toolId: string): string {
    return join(this.holdoutRoot(), '_tools', sanitizeSegment(toolId, 'toolId'));
  }

  toolHoldoutCaseDir(toolId: string, caseId: string): string {
    return join(this.toolHoldoutDir(toolId), sanitizeSegment(caseId, 'caseId'));
  }

  knowledgeRoot(): string {
    return join(this.root, 'knowledge');
  }

  simLedgerFile(): string {
    return join(this.knowledgeRoot(), 'sim-ledger.jsonl');
  }

  shortcutsDir(): string {
    return join(this.knowledgeRoot(), 'shortcuts');
  }

  shortcutFile(id: string, version: number): string {
    return join(this.shortcutsDir(), `${sanitizeSegment(id, 'shortcutId')}@v${version}.json`);
  }

  toolsDir(): string {
    return join(this.knowledgeRoot(), 'tools');
  }

  toolDir(id: string, version: number): string {
    return join(this.toolsDir(), `${sanitizeSegment(id, 'toolId')}@v${version}`);
  }

  repoOverlayDir(repoId: string): string {
    return join(this.knowledgeRoot(), 'repo-overlays', sanitizeSegment(repoId, 'repoId'));
  }

  archetypeDir(archetypeId: string): string {
    return join(this.knowledgeRoot(), 'archetypes', sanitizeSegment(archetypeId, 'archetypeId'));
  }

  bundlesRoot(): string {
    return join(this.root, 'bundles');
  }

  bundleDir(sha: string): string {
    return join(this.bundlesRoot(), sanitizeSegment(sha, 'bundleSha'));
  }

  gitBundlesRoot(): string {
    return join(this.root, 'git-bundles');
  }

  gitBundlesOutboundDir(): string {
    return join(this.gitBundlesRoot(), 'outbound');
  }

  gitBundlesInboundDir(): string {
    return join(this.gitBundlesRoot(), 'inbound');
  }

  replaysRoot(): string {
    return join(this.root, 'replays');
  }

  replayRunDir(runId: string): string {
    return join(this.replaysRoot(), sanitizeSegment(runId, 'replayRunId'));
  }

  departmentsRoot(): string {
    return join(this.root, 'departments');
  }

  departmentDir(deptId: string): string {
    return join(this.departmentsRoot(), sanitizeSegment(deptId, 'departmentId'));
  }

  departmentMetaFile(deptId: string): string {
    return join(this.departmentDir(deptId), 'dept.json');
  }

  leadWorkspaceDir(deptId: string): string {
    return join(this.departmentDir(deptId), 'lead-workspace');
  }

  leadSpecsDir(deptId: string): string {
    return join(this.leadWorkspaceDir(deptId), 'specs');
  }

  leadRepoDir(deptId: string): string {
    return join(this.leadWorkspaceDir(deptId), 'repo');
  }

  workersRoot(deptId: string): string {
    return join(this.departmentDir(deptId), 'workers');
  }

  workerRootDir(deptId: string, workerId: string): string {
    return join(this.workersRoot(deptId), sanitizeSegment(workerId, 'workerId'));
  }

  workerMetaFile(deptId: string, workerId: string): string {
    return join(this.workerRootDir(deptId, workerId), 'worker.json');
  }

  workerScratchMemoryFile(deptId: string, workerId: string): string {
    return join(this.workerRootDir(deptId, workerId), 'scratch-memory.md');
  }

  workerHarnessManifestFile(deptId: string, workerId: string): string {
    return join(
      this.manifestsRoot(),
      sanitizeSegment(deptId, 'departmentId'),
      `${sanitizeSegment(workerId, 'workerId')}.sha256.json`
    );
  }

  /** Host-owned Mid-Flight hook telemetry log (inside manifests/ so worker PreToolUse guard cannot forge it). */
  workerTelemetryFile(deptId: string, workerId: string): string {
    return join(
      this.manifestsRoot(),
      sanitizeSegment(deptId, 'departmentId'),
      `${sanitizeSegment(workerId, 'workerId')}.telemetry.jsonl`
    );
  }

  manifestsRoot(): string {
    return join(this.root, 'manifests');
  }

  workerCodexHomeDir(deptId: string, workerId: string): string {
    return join(this.workerRootDir(deptId, workerId), 'codex-home');
  }

  workerGeminiHomeDir(deptId: string, workerId: string): string {
    return join(this.workerRootDir(deptId, workerId), 'gemini-home');
  }

  workerInboxDir(deptId: string, workerId: string): string {
    return join(this.workerRootDir(deptId, workerId), 'inbox');
  }

  workerOutboxDir(deptId: string, workerId: string): string {
    return join(this.workerRootDir(deptId, workerId), 'outbox');
  }

  workerWorkspaceDir(deptId: string, workerId: string): string {
    return join(this.workerRootDir(deptId, workerId), 'workspace');
  }

  workerRepoDir(deptId: string, workerId: string): string {
    return join(this.workerWorkspaceDir(deptId, workerId), 'repo');
  }

  /** Ensure the base rsi-canary directory skeleton exists. */
  ensureBaseDirs(): void {
    const dirs = [
      this.root,
      this.worktreesRoot(),
      this.tracesRoot(),
      this.holdoutRoot(),
      this.knowledgeRoot(),
      this.shortcutsDir(),
      this.toolsDir(),
      join(this.knowledgeRoot(), 'repo-overlays'),
      join(this.knowledgeRoot(), 'archetypes'),
      this.bundlesRoot(),
      this.gitBundlesOutboundDir(),
      this.gitBundlesInboundDir(),
      this.replaysRoot(),
      this.manifestsRoot(),
      this.departmentsRoot()
    ];
    for (const d of dirs) mkdirSync(d, { recursive: true });
  }
}

/** Remote node symmetric path helpers (`~/.munder-difflin/rsi-canary/...`). */
export function remoteCanaryPaths(remoteHome = '~/.munder-difflin'): {
  root: string;
  worktreeDir: (deptId: string, worktreeId: string) => string;
  bundleCacheDir: (sha: string) => string;
  gitBundleInDir: string;
  gitBundleOutDir: string;
  workerWorkspaceDir: (deptId: string, workerId: string) => string;
} {
  const cleanHome = remoteHome.replace(/\\/g, '/').replace(/\/+$/, '');
  const root = posix.join(cleanHome, 'rsi-canary');
  return {
    root,
    worktreeDir: (deptId, worktreeId) =>
      posix.join(root, 'worktrees', sanitizeSegment(deptId, 'departmentId'), sanitizeSegment(worktreeId, 'worktreeId')),
    bundleCacheDir: (sha) => posix.join(root, 'cache', 'bundles', sanitizeSegment(sha, 'bundleSha')),
    gitBundleInDir: posix.join(root, 'git-bundles', 'in'),
    gitBundleOutDir: posix.join(root, 'git-bundles', 'out'),
    workerWorkspaceDir: (deptId, workerId) =>
      posix.join(
        root,
        'departments',
        sanitizeSegment(deptId, 'departmentId'),
        'workers',
        sanitizeSegment(workerId, 'workerId'),
        'workspace'
      )
  };
}
