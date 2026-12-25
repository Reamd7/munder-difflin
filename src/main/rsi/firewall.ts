/**
 * Hard Canary Firewall for `department_rsi_canary`.
 *
 * Enforces the primary product invariant:
 *   - `standard` departments (default) NEVER execute any RSI code paths, hooks,
 *     workspace generators, trace collectors, or background replays.
 *   - `rsi_worker` / `dept_private` employees are completely invisible to `god`
 *     and global floor views.
 *   - `codexHold` exemption applies ONLY to host-generated `.codex/` directories
 *     directly inside `<hiveRoot>/rsi-canary/departments/<deptId>/...`.
 *
 * Zero Electron imports.
 */
import { lstatSync, readdirSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import type { HiveDepartment, OrgAgentLike } from '../../shared/orgHierarchy';
import type { RsiCanaryConfig } from '../../shared/rsiCanary';

export function isRsiCanaryDepartment(dept?: HiveDepartment | null): dept is HiveDepartment & {
  executionMode: 'rsi_canary';
  rsiCanary: RsiCanaryConfig;
} {
  return Boolean(dept && dept.executionMode === 'rsi_canary' && dept.rsiCanary);
}

export function isRsiWorker(agent?: OrgAgentLike | null): boolean {
  return Boolean(agent && (agent.tier === 'rsi_worker' || agent.visibility === 'dept_private'));
}

export function isDeptPrivateAgent(agent?: OrgAgentLike | null): boolean {
  return isRsiWorker(agent);
}

/** Strip all `dept_private` / `rsi_worker` agents from God / global floor views. */
export function filterVisibleForGod<T extends OrgAgentLike>(agents: readonly T[]): T[] {
  return agents.filter((a) => !isDeptPrivateAgent(a));
}

/** Fail-closed guard for every RSI Control Plane entry point. */
export function assertRsiCanaryDepartment(
  dept?: HiveDepartment | null
): { ok: true; dept: HiveDepartment & { executionMode: 'rsi_canary'; rsiCanary: RsiCanaryConfig } } | { ok: false; error: string } {
  if (!dept) {
    return { ok: false, error: 'Department not found' };
  }
  if (!isRsiCanaryDepartment(dept)) {
    return {
      ok: false,
      error: `Department "${dept.id}" is in "${dept.executionMode ?? 'standard'}" mode; RSI Canary control plane is disabled for standard departments`
    };
  }
  return { ok: true, dept };
}

/**
 * Returns true ONLY if `dotCodexFolder` is a REAL (non-symlink/junction) host-generated
 * `.codex` directory directly inside:
 *   `<hiveRoot>/rsi-canary/departments/<activeCanaryDeptId>/lead-workspace/.codex`
 * or:
 *   `<hiveRoot>/rsi-canary/departments/<activeCanaryDeptId>/workers/<workerId>/workspace/.codex`.
 *
 * Defends against:
 *  - Symlinks / NTFS junctions on `.codex` or any intermediate segment below `departments/`
 *  - Linked-worktree `.git` commondir spoofing (caller must pass `layer.own`, and `layer.main === null`)
 *  - Spoofed paths matching inactive/standard department IDs when `activeCanaryDeptIds` is supplied
 */
export function isCanaryManagedCodexFolder(
  hiveRoot: string | null | undefined,
  dotCodexFolder: string,
  activeCanaryDeptIds?: ReadonlySet<string>
): boolean {
  if (!hiveRoot || !dotCodexFolder) return false;
  const rawBase = resolve(hiveRoot, 'rsi-canary', 'departments');
  let base: string;
  try {
    base = realpathSync(rawBase);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') return false;
    base = rawBase;
  }

  const rawTarget = resolve(dotCodexFolder);
  let target: string;
  let targetExists = false;
  try {
    const st = lstatSync(rawTarget);
    if (st.isSymbolicLink() || !st.isDirectory()) return false;
    target = realpathSync(rawTarget);
    targetExists = true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') return false;
    target = rawTarget;
  }

  const normBase = process.platform === 'win32' ? base.toLowerCase() : base;
  const normTarget = process.platform === 'win32' ? target.toLowerCase() : target;
  const rel = relative(normBase, normTarget);
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) return false;
  const parts = rel.split(/[\\/]+/).filter(Boolean);

  const isLeadPattern = parts.length === 3 && parts[1] === 'lead-workspace' && parts[2] === '.codex';
  const isWorkerPattern = parts.length === 5 && parts[1] === 'workers' && parts[3] === 'workspace' && parts[4] === '.codex';
  if (!isLeadPattern && !isWorkerPattern) return false;

  // Verify no intermediate segment from `base` down to `.codex` is a symlink/junction (fail closed on non-ENOENT)
  let cur = base;
  for (const seg of parts) {
    cur = join(cur, seg);
    try {
      if (lstatSync(cur).isSymbolicLink()) return false;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') return false;
    }
  }

  // If `.codex` exists on disk, allow ONLY host-generated `config.toml` (reject hooks.json/hooks/agents/rules/symlinks)
  if (targetExists) {
    try {
      const entries = readdirSync(target, { withFileTypes: true });
      for (const e of entries) {
        if (e.name !== 'config.toml' || e.isSymbolicLink() || !e.isFile()) return false;
      }
    } catch {
      return false;
    }
  }

  if (activeCanaryDeptIds) {
    const deptSeg = parts[0];
    if (process.platform === 'win32') {
      const matched = [...activeCanaryDeptIds].some((id) => id.toLowerCase() === deptSeg.toLowerCase());
      if (!matched) return false;
    } else if (!activeCanaryDeptIds.has(deptSeg)) {
      return false;
    }
  }
  return true;
}
