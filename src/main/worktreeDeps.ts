import { existsSync, type Dirent, type Stats } from 'node:fs';
import {
  copyFile,
  link,
  lstat,
  mkdir,
  readdir,
  readFile,
  readlink,
  realpath,
  rename,
  rm,
  rmdir,
  stat,
  symlink,
  unlink,
  writeFile
} from 'node:fs/promises';
import { join, resolve } from 'node:path';

export const WORKTREE_DEPS_MARKER = '.munder-difflin-worktree-deps.json';

const MIRROR_CONCURRENCY = 64;
const STAGING_PREFIX = '.munder-difflin-worktree-deps-staging-';

export type DepLink =
  | { ok: true; skipped: boolean }
  | { ok: false; error: string };

export type DepUnlink =
  | { ok: true; removed: boolean }
  | { ok: false; error: string };

interface ManagedDepsMarker {
  version: 1;
  strategy: 'hardlink-mirror';
  baseDir: string;
  baseNodeModules: string;
}

export interface WorktreeDepsFs {
  existsSync: (p: string) => boolean;
  lstat: (p: string) => Promise<Pick<Stats, 'isSymbolicLink' | 'isDirectory' | 'isFile'>>;
  stat: (p: string) => Promise<Pick<Stats, 'isDirectory' | 'isFile'>>;
  readlink: (p: string) => Promise<string>;
  realpath: (p: string) => Promise<string>;
  symlink: (target: string, path: string, type?: string | null) => Promise<void>;
  unlink: (p: string) => Promise<void>;
  rmdir: (p: string) => Promise<void>;
  rm: (p: string, opts: { recursive: boolean; force: boolean }) => Promise<void>;
  readdir: {
    (p: string): Promise<string[]>;
    (p: string, opts: { withFileTypes: true }): Promise<Pick<Dirent, 'name' | 'isDirectory' | 'isFile' | 'isSymbolicLink'>[]>;
  };
  mkdir: (p: string, opts?: { recursive?: boolean }) => Promise<string | undefined | void>;
  link: (existingPath: string, newPath: string) => Promise<void>;
  copyFile: (src: string, dest: string) => Promise<void>;
  readFile: (p: string, encoding: BufferEncoding) => Promise<string>;
  writeFile: (p: string, data: string, encoding: BufferEncoding) => Promise<void>;
  rename: (oldPath: string, newPath: string) => Promise<void>;
}

export interface WorktreeDepsOptions {
  platform?: NodeJS.Platform;
  fs?: Partial<WorktreeDepsFs>;
}

const defaultFs: WorktreeDepsFs = {
  existsSync,
  lstat,
  stat,
  readlink,
  realpath,
  symlink: (target, p, type) => symlink(target, p, type as Parameters<typeof symlink>[2]),
  unlink,
  rmdir,
  rm,
  readdir: readdir as WorktreeDepsFs['readdir'],
  mkdir,
  link,
  copyFile,
  readFile: (p, enc) => readFile(p, enc),
  writeFile: (p, data, enc) => writeFile(p, data, enc),
  rename
};

function resolveOps(options?: WorktreeDepsOptions): { ops: WorktreeDepsFs; platform: NodeJS.Platform } {
  return {
    ops: options?.fs ? { ...defaultFs, ...options.fs } : defaultFs,
    platform: options?.platform ?? process.platform
  };
}

function errorCode(error: unknown): string | undefined {
  return error instanceof Error && 'code' in error && typeof (error as NodeJS.ErrnoException).code === 'string'
    ? (error as NodeJS.ErrnoException).code
    : undefined;
}

function normalizeForCompare(p: string, platform: NodeJS.Platform): string {
  const resolved = resolve(p);
  const trimmed = platform === 'win32'
    ? (resolved.replace(/([\\/])+$/, (_m, _g, offset) => (offset <= 2 && resolved[1] === ':' ? '\\' : '')) || resolved)
    : (resolved.replace(/\/+$/, '') || '/');
  return platform === 'win32' ? trimmed.toLowerCase() : trimmed;
}

async function canonicalPath(p: string, ops: WorktreeDepsFs, platform: NodeJS.Platform): Promise<string> {
  try {
    return normalizeForCompare(await ops.realpath(p), platform);
  } catch {
    return normalizeForCompare(p, platform);
  }
}

async function sameTargetPath(a: string, b: string, ops: WorktreeDepsFs, platform: NodeJS.Platform): Promise<boolean> {
  const [ca, cb] = await Promise.all([canonicalPath(a, ops, platform), canonicalPath(b, ops, platform)]);
  return ca === cb;
}

/**
 * Remove a symlink or Windows junction reparse point WITHOUT ever recursing into
 * or modifying its target directory.
 *
 * On Windows, `unlink` can fail with `EPERM` on directory symlinks/junctions;
 * non-recursive `rmdir` removes the reparse point alone, with `unlink` as
 * fallback for file symlinks.
 */
async function removeReparsePoint(targetPath: string, ops: WorktreeDepsFs, platform: NodeJS.Platform): Promise<void> {
  if (platform === 'win32') {
    try {
      await ops.rmdir(targetPath);
      return;
    } catch (err) {
      if (errorCode(err) === 'ENOENT') return;
      try {
        await ops.unlink(targetPath);
        return;
      } catch (unlinkErr) {
        if (errorCode(unlinkErr) === 'ENOENT') return;
        throw unlinkErr;
      }
    }
  }
  try {
    await ops.unlink(targetPath);
  } catch (err) {
    if (errorCode(err) === 'ENOENT') return;
    throw err;
  }
}

/**
 * Verify that a linked dependency directory is actually traversable by the
 * current process. Under Windows 11 Redirection Guard
 * (`ProcessRedirectionTrustPolicy`), `symlink(..., 'junction')` and
 * `symlink(..., 'dir')` both succeed on creation, but `readdir` fails with
 * Win32 `ERROR_UNTRUSTED_MOUNT_POINT` (surfaced by libuv as `UNKNOWN`,
 * errno `-4094`, or `EPERM`/`EACCES`).
 */
async function probeTraversable(dirPath: string, ops: WorktreeDepsFs): Promise<{ ok: true } | { ok: false; error: unknown }> {
  try {
    await ops.readdir(dirPath);
    return { ok: true };
  } catch (error) {
    return { ok: false, error };
  }
}

function isWindowsReparseFallbackError(error: unknown): boolean {
  const code = errorCode(error);
  if (code === 'UNKNOWN' || code === 'EPERM' || code === 'EACCES' || code === 'ENOTSUP' || code === 'ENOSYS' || code === 'EINVAL') {
    return true;
  }
  const msg = error instanceof Error ? error.message : String(error);
  return /ERROR_UNTRUSTED_MOUNT_POINT|untrusted mount point|不受信任的装入点/i.test(msg);
}

async function linkPointsToBase(
  worktreeDir: string,
  worktreeNodeModules: string,
  baseNodeModules: string,
  ops: WorktreeDepsFs,
  platform: NodeJS.Platform
): Promise<boolean> {
  try {
    const linkTarget = await ops.readlink(worktreeNodeModules);
    const resolvedLinkTarget = resolve(worktreeDir, linkTarget);
    return await sameTargetPath(baseNodeModules, resolvedLinkTarget, ops, platform);
  } catch {
    return false;
  }
}

async function readManagedMarker(dirPath: string, ops: WorktreeDepsFs): Promise<ManagedDepsMarker | null> {
  const markerPath = join(dirPath, WORKTREE_DEPS_MARKER);
  try {
    const st = await ops.lstat(markerPath);
    if (!st.isFile() || st.isSymbolicLink()) return null;
    const raw = await ops.readFile(markerPath, 'utf8');
    const parsed = JSON.parse(raw) as Partial<ManagedDepsMarker>;
    if (
      parsed &&
      parsed.version === 1 &&
      parsed.strategy === 'hardlink-mirror' &&
      typeof parsed.baseDir === 'string' &&
      typeof parsed.baseNodeModules === 'string'
    ) {
      return parsed as ManagedDepsMarker;
    }
    return null;
  } catch {
    return null;
  }
}

/** Check whether `dirPath` is a managed hardlink-mirror dependency directory created by worktreeDeps. */
export async function isManagedWorktreeDepsDir(
  dirPath: string,
  baseDir?: string,
  options?: WorktreeDepsOptions
): Promise<boolean> {
  const { ops, platform } = resolveOps(options);
  try {
    const st = await ops.lstat(dirPath);
    if (!st.isDirectory() || st.isSymbolicLink()) return false;
  } catch {
    return false;
  }
  const marker = await readManagedMarker(dirPath, ops);
  if (!marker) return false;
  if (!baseDir) return true;
  const baseNodeModules = join(baseDir, 'node_modules');
  return sameTargetPath(baseNodeModules, marker.baseNodeModules, ops, platform);
}

async function linkOrCopyFile(src: string, dst: string, ops: WorktreeDepsFs): Promise<void> {
  try {
    await ops.link(src, dst);
  } catch (err) {
    const code = errorCode(err);
    if (code === 'EXDEV' || code === 'EMLINK' || code === 'EPERM' || code === 'EACCES' || code === 'ENOTSUP') {
      await ops.copyFile(src, dst);
      return;
    }
    throw err;
  }
}

/**
 * Create a Redirection-Guard-safe managed directory mirror of `baseNodeModules`
 * using real directories + NTFS hardlinks (falling back to file copy on
 * cross-volume `EXDEV` / hardlink-limit `EMLINK`). Built in a sibling staging
 * folder and atomically renamed into place after writing the ownership marker,
 * so a partial/failed run never leaves broken state behind.
 */
async function createManagedHardlinkMirror(
  baseDir: string,
  baseNodeModules: string,
  worktreeDir: string,
  worktreeNodeModules: string,
  ops: WorktreeDepsFs,
  platform: NodeJS.Platform
): Promise<void> {
  const stagingDir = join(
    worktreeDir,
    `${STAGING_PREFIX}${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  );
  let renamed = false;
  try {
    await ops.mkdir(stagingDir, { recursive: true });
    const visitedDirs = new Set<string>();
    visitedDirs.add(await canonicalPath(baseNodeModules, ops, platform));

    const fileJobs: Array<[string, string]> = [];
    const dirQueue: Array<[string, string]> = [[baseNodeModules, stagingDir]];

    while (dirQueue.length > 0) {
      const batch = dirQueue.splice(0, MIRROR_CONCURRENCY);
      await Promise.all(
        batch.map(async ([srcDir, dstDir]) => {
          const entries = await ops.readdir(srcDir, { withFileTypes: true });
          const subDirs: Array<[string, string]> = [];
          for (const entry of entries) {
            // Never copy our own marker if somehow mirroring a managed tree.
            if (srcDir === baseNodeModules && entry.name === WORKTREE_DEPS_MARKER) continue;
            const srcPath = join(srcDir, entry.name);
            const dstPath = join(dstDir, entry.name);
            if (entry.isDirectory()) {
              subDirs.push([srcPath, dstPath]);
            } else if (entry.isFile()) {
              fileJobs.push([srcPath, dstPath]);
            } else if (entry.isSymbolicLink()) {
              // Resolve nested links best-effort into real files/dirs so the
              // mirrored tree stays free of untrusted reparse points.
              try {
                const targetStat = await ops.stat(srcPath);
                if (targetStat.isFile()) {
                  const realFile = await ops.realpath(srcPath);
                  fileJobs.push([realFile, dstPath]);
                } else if (targetStat.isDirectory()) {
                  const realDir = await canonicalPath(srcPath, ops, platform);
                  if (!visitedDirs.has(realDir)) {
                    visitedDirs.add(realDir);
                    subDirs.push([srcPath, dstPath]);
                  }
                }
              } catch {
                // Skip dangling or untrusted nested symlinks rather than failing the whole tree.
              }
            }
          }
          if (subDirs.length > 0) {
            await Promise.all(subDirs.map(([, d]) => ops.mkdir(d, { recursive: true })));
            for (const pair of subDirs) dirQueue.push(pair);
          }
        })
      );
    }

    let nextIdx = 0;
    const workerCount = Math.min(MIRROR_CONCURRENCY, Math.max(1, fileJobs.length));
    const runWorker = async (): Promise<void> => {
      while (nextIdx < fileJobs.length) {
        const idx = nextIdx++;
        const [src, dst] = fileJobs[idx];
        await linkOrCopyFile(src, dst, ops);
      }
    };
    await Promise.all(Array.from({ length: workerCount }, runWorker));

    const marker: ManagedDepsMarker = {
      version: 1,
      strategy: 'hardlink-mirror',
      baseDir: resolve(baseDir),
      baseNodeModules: await canonicalPath(baseNodeModules, ops, platform)
    };
    await ops.writeFile(join(stagingDir, WORKTREE_DEPS_MARKER), JSON.stringify(marker, null, 2) + '\n', 'utf8');
    await ops.rename(stagingDir, worktreeNodeModules);
    renamed = true;
  } finally {
    if (!renamed) {
      await ops.rm(stagingDir, { recursive: true, force: true }).catch(() => {});
    }
  }
}

async function tryWindowsSymlinkStrategy(
  baseNodeModules: string,
  worktreeNodeModules: string,
  linkType: 'junction' | 'dir',
  ops: WorktreeDepsFs,
  platform: NodeJS.Platform
): Promise<{ ok: true } | { ok: false; fallback: boolean; error: unknown }> {
  try {
    await ops.symlink(baseNodeModules, worktreeNodeModules, linkType);
  } catch (error) {
    return { ok: false, fallback: isWindowsReparseFallbackError(error), error };
  }

  const probe = await probeTraversable(worktreeNodeModules, ops);
  if (probe.ok) return { ok: true };

  // Created link is not traversable (e.g. Windows 11 Redirection Guard
  // ERROR_UNTRUSTED_MOUNT_POINT): clean up the broken reparse point before falling back.
  await removeReparsePoint(worktreeNodeModules, ops, platform).catch(() => {});
  return { ok: false, fallback: isWindowsReparseFallbackError(probe.error), error: probe.error };
}

/** Link the base checkout's dependencies into an isolated worktree. */
export async function linkWorktreeDeps(
  baseDir: string,
  worktreeDir: string,
  options?: WorktreeDepsOptions
): Promise<DepLink> {
  const { ops, platform } = resolveOps(options);
  const baseNodeModules = join(baseDir, 'node_modules');
  const worktreeNodeModules = join(worktreeDir, 'node_modules');
  if (!ops.existsSync(baseNodeModules)) return { ok: true, skipped: true };

  try {
    const wtStat = await ops.lstat(worktreeDir);
    if (!wtStat.isDirectory()) {
      return { ok: false, error: `Error: ENOTDIR: not a directory, '${worktreeDir}'` };
    }
  } catch (error) {
    return { ok: false, error: String(error) };
  }

  let healedBrokenLink = false;
  try {
    const existing = await ops.lstat(worktreeNodeModules);
    if (!existing.isSymbolicLink()) {
      return { ok: true, skipped: true };
    }
    const ours = await linkPointsToBase(worktreeDir, worktreeNodeModules, baseNodeModules, ops, platform);
    if (!ours) {
      // Foreign or dangling symlink owned by someone else: never touch it.
      return { ok: true, skipped: true };
    }
    if (platform !== 'win32') {
      return { ok: true, skipped: true };
    }
    const probe = await probeTraversable(worktreeNodeModules, ops);
    if (probe.ok) {
      return { ok: true, skipped: true };
    }
    // Self-heal an existing untraversable Windows junction/symlink pointing to baseNodeModules.
    await removeReparsePoint(worktreeNodeModules, ops, platform);
    healedBrokenLink = true;
  } catch (error) {
    if (errorCode(error) !== 'ENOENT') {
      return { ok: false, error: String(error) };
    }
    // node_modules does not exist in this worktree yet.
  }

  if (platform !== 'win32') {
    try {
      await ops.symlink(baseNodeModules, worktreeNodeModules, null);
      return { ok: true, skipped: false };
    } catch (error) {
      return { ok: false, error: String(error) };
    }
  }

  // Windows strategy ladder:
  // 1. NTFS junction (fast, zero-copy, no Dev Mode needed when Redirection Guard is off)
  // 2. Directory symlink ('dir') in case only mount points are blocked
  // 3. Managed hardlink-mirror real directory (zero-copy NTFS hardlinks, immune to
  //    Windows 11 Redirection Guard / ERROR_UNTRUSTED_MOUNT_POINT)
  if (!healedBrokenLink) {
    const junction = await tryWindowsSymlinkStrategy(baseNodeModules, worktreeNodeModules, 'junction', ops, platform);
    if (junction.ok) return { ok: true, skipped: false };
    if (!junction.fallback) return { ok: false, error: String(junction.error) };
  }

  const dirLink = await tryWindowsSymlinkStrategy(baseNodeModules, worktreeNodeModules, 'dir', ops, platform);
  if (dirLink.ok) return { ok: true, skipped: false };
  if (!dirLink.fallback) return { ok: false, error: String(dirLink.error) };

  try {
    await createManagedHardlinkMirror(baseDir, baseNodeModules, worktreeDir, worktreeNodeModules, ops, platform);
    const probe = await probeTraversable(worktreeNodeModules, ops);
    if (!probe.ok) {
      await ops.rm(worktreeNodeModules, { recursive: true, force: true }).catch(() => {});
      return { ok: false, error: String(probe.error) };
    }
    return { ok: true, skipped: false };
  } catch (error) {
    return { ok: false, error: String(error) };
  }
}

/** Remove the dependency link (or managed fallback directory) before testing whether a worktree is dirty. */
export async function unlinkWorktreeDeps(
  baseDir: string,
  worktreeDir: string,
  options?: WorktreeDepsOptions
): Promise<DepUnlink> {
  const { ops, platform } = resolveOps(options);
  const baseNodeModules = join(baseDir, 'node_modules');
  const worktreeNodeModules = join(worktreeDir, 'node_modules');

  try {
    const st = await ops.lstat(worktreeNodeModules);
    if (st.isSymbolicLink()) {
      const ours = await linkPointsToBase(worktreeDir, worktreeNodeModules, baseNodeModules, ops, platform);
      if (!ours) return { ok: true, removed: false };
      await removeReparsePoint(worktreeNodeModules, ops, platform);
      return { ok: true, removed: true };
    }

    if (st.isDirectory()) {
      const marker = await readManagedMarker(worktreeNodeModules, ops);
      if (!marker) return { ok: true, removed: false };
      const matchesBase = await sameTargetPath(baseNodeModules, marker.baseNodeModules, ops, platform);
      if (!matchesBase) return { ok: true, removed: false };
      // Defense in depth: never delete if worktreeNodeModules resolves to baseNodeModules itself.
      if (await sameTargetPath(baseNodeModules, worktreeNodeModules, ops, platform)) {
        return { ok: true, removed: false };
      }
      await ops.rm(worktreeNodeModules, { recursive: true, force: true });
      return { ok: true, removed: true };
    }

    return { ok: true, removed: false };
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return { ok: true, removed: false };
    return { ok: false, error: String(error) };
  }
}
