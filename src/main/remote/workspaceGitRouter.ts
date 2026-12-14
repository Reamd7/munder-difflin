/**
 * Workspace Git read-only router — routes `git:*` read-only IPC calls to
 * `RemoteExecutionManager` whenever a `remoteMachineId` is provided, and NEVER
 * falls back to the local host filesystem/git for remote workspaces.
 *
 * Zero Electron imports so it can be unit-tested directly in Node 22.
 */
import type { GitCommit, GitStatus } from '../git';

export interface LocalWorkspaceGit {
  isRepo: (cwd: string) => Promise<boolean>;
  getBranch: (cwd: string) => Promise<{ current: string | null; detached: boolean } | { error: string }>;
  getStatus: (cwd: string) => Promise<GitStatus | { error: string }>;
  getLog: (cwd: string, n: number) => Promise<GitCommit[] | { error: string }>;
  getBranches: (cwd: string) => Promise<{ local: string[]; remote: string[]; current: string | null } | { error: string }>;
  getAheadBehind: (cwd: string) => Promise<{ ahead: number; behind: number; upstream: string | null } | { error: string }>;
}

export interface RemoteWorkspaceGit {
  workspaceGitIsRepo: (machineId: string, cwd: string) => Promise<boolean>;
  workspaceGitBranch: (machineId: string, cwd: string) => Promise<{ current: string | null; detached: boolean } | { error: string }>;
  workspaceGitStatus: (machineId: string, cwd: string) => Promise<GitStatus | { error: string }>;
  workspaceGitLog: (machineId: string, cwd: string, n: number) => Promise<GitCommit[] | { error: string }>;
  workspaceGitBranches: (machineId: string, cwd: string) => Promise<{ local: string[]; remote: string[]; current: string | null } | { error: string }>;
  workspaceGitAheadBehind: (machineId: string, cwd: string) => Promise<{ ahead: number; behind: number; upstream: string | null } | { error: string }>;
}

function normalizeRemoteId(remoteMachineId: unknown): string | null {
  if (typeof remoteMachineId !== 'string') return null;
  const trimmed = remoteMachineId.trim();
  return trimmed ? trimmed : null;
}

export function createWorkspaceGitRouter(local: LocalWorkspaceGit, remote: RemoteWorkspaceGit) {
  return {
    isRepo(cwd: string, remoteMachineId?: unknown) {
      const rid = normalizeRemoteId(remoteMachineId);
      if (rid) return remote.workspaceGitIsRepo(rid, cwd);
      return local.isRepo(cwd);
    },
    getBranch(cwd: string, remoteMachineId?: unknown) {
      const rid = normalizeRemoteId(remoteMachineId);
      if (rid) return remote.workspaceGitBranch(rid, cwd);
      return local.getBranch(cwd);
    },
    getStatus(cwd: string, remoteMachineId?: unknown) {
      const rid = normalizeRemoteId(remoteMachineId);
      if (rid) return remote.workspaceGitStatus(rid, cwd);
      return local.getStatus(cwd);
    },
    getLog(cwd: string, n: number, remoteMachineId?: unknown) {
      const rid = normalizeRemoteId(remoteMachineId);
      if (rid) return remote.workspaceGitLog(rid, cwd, n);
      return local.getLog(cwd, n);
    },
    getBranches(cwd: string, remoteMachineId?: unknown) {
      const rid = normalizeRemoteId(remoteMachineId);
      if (rid) return remote.workspaceGitBranches(rid, cwd);
      return local.getBranches(cwd);
    },
    getAheadBehind(cwd: string, remoteMachineId?: unknown) {
      const rid = normalizeRemoteId(remoteMachineId);
      if (rid) return remote.workspaceGitAheadBehind(rid, cwd);
      return local.getAheadBehind(cwd);
    }
  };
}
