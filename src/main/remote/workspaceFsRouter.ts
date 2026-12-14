/**
 * Workspace filesystem router — routes `fs:*` IPC calls to `RemoteExecutionManager`
 * whenever a `remoteMachineId` is provided, and NEVER falls back to the local host
 * filesystem for remote workspaces (preventing Windows `C:\` leakage when remote root is `/`).
 *
 * Zero Electron imports so it can be unit-tested directly in Node 22.
 */
import type { DirEntry, FsOpResult, SearchOptions, SearchOutcome } from '../fs';

export interface LocalWorkspaceFs {
  listDir: (root: string, rel: string) => Promise<{ ok: true; entries: DirEntry[]; path: string } | { ok: false; error: string }>;
  readFile: (root: string, rel: string) => Promise<{ ok: true; content: string; path: string; size: number } | { ok: false; error: string }>;
  readBinary: (root: string, rel: string) => Promise<{ ok: true; bytes: Uint8Array<ArrayBuffer>; mime: string; path: string; size: number } | { ok: false; error: string }>;
  writeFile: (root: string, rel: string, content: string) => Promise<{ ok: true; path: string } | { ok: false; error: string }>;
  statAbs: (p: string) => Promise<{ exists: boolean; isFile: boolean; path: string }>;
  search: (root: string, query: string, opts: SearchOptions) => Promise<SearchOutcome>;
  mkdir: (root: string, rel: string) => Promise<FsOpResult>;
  createFile: (root: string, rel: string) => Promise<FsOpResult>;
  rename: (root: string, from: string, to: string) => Promise<FsOpResult>;
  trash: (root: string, rel: string) => Promise<{ ok: true; path: string } | { ok: false; error: string }>;
}

export interface RemoteWorkspaceFs {
  workspaceFsListDir: (machineId: string, root: string, rel: string) => Promise<{ ok: true; entries: DirEntry[]; path: string } | { ok: false; error: string }>;
  workspaceFsReadFile: (machineId: string, root: string, rel: string) => Promise<{ ok: true; content: string; path: string; size: number } | { ok: false; error: string }>;
  workspaceFsReadBinary: (machineId: string, root: string, rel: string) => Promise<{ ok: true; bytes: Uint8Array<ArrayBuffer>; mime: string; path: string; size: number } | { ok: false; error: string }>;
  workspaceFsWriteFile: (machineId: string, root: string, rel: string, content: string) => Promise<{ ok: true; path: string } | { ok: false; error: string }>;
  workspaceFsStatAbs: (machineId: string, p: string) => Promise<{ exists: boolean; isFile: boolean; path: string }>;
  workspaceFsSearch: (machineId: string, root: string, query: string, opts: SearchOptions) => Promise<SearchOutcome>;
  workspaceFsMkdir: (machineId: string, root: string, rel: string) => Promise<FsOpResult>;
  workspaceFsCreateFile: (machineId: string, root: string, rel: string) => Promise<FsOpResult>;
  workspaceFsRename: (machineId: string, root: string, from: string, to: string) => Promise<FsOpResult>;
  workspaceFsDelete: (machineId: string, root: string, rel: string) => Promise<{ ok: true; path: string } | { ok: false; error: string }>;
}

function normalizeRemoteId(remoteMachineId: unknown): string | null {
  if (typeof remoteMachineId !== 'string') return null;
  const trimmed = remoteMachineId.trim();
  return trimmed ? trimmed : null;
}

export function createWorkspaceFsRouter(local: LocalWorkspaceFs, remote: RemoteWorkspaceFs) {
  return {
    listDir(root: string, rel: string, remoteMachineId?: unknown) {
      const rid = normalizeRemoteId(remoteMachineId);
      if (rid) return remote.workspaceFsListDir(rid, root, rel);
      return local.listDir(root, rel);
    },
    readFile(root: string, rel: string, remoteMachineId?: unknown) {
      const rid = normalizeRemoteId(remoteMachineId);
      if (rid) return remote.workspaceFsReadFile(rid, root, rel);
      return local.readFile(root, rel);
    },
    readBinary(root: string, rel: string, remoteMachineId?: unknown) {
      const rid = normalizeRemoteId(remoteMachineId);
      if (rid) return remote.workspaceFsReadBinary(rid, root, rel);
      return local.readBinary(root, rel);
    },
    writeFile(root: string, rel: string, content: string, remoteMachineId?: unknown) {
      const rid = normalizeRemoteId(remoteMachineId);
      if (rid) return remote.workspaceFsWriteFile(rid, root, rel, content);
      return local.writeFile(root, rel, content);
    },
    statAbs(p: string, remoteMachineId?: unknown) {
      const rid = normalizeRemoteId(remoteMachineId);
      if (rid) return remote.workspaceFsStatAbs(rid, p);
      return local.statAbs(p);
    },
    search(root: string, query: string, opts: SearchOptions, remoteMachineId?: unknown) {
      const rid = normalizeRemoteId(remoteMachineId);
      if (rid) return remote.workspaceFsSearch(rid, root, query, opts);
      return local.search(root, query, opts);
    },
    mkdir(root: string, rel: string, remoteMachineId?: unknown) {
      const rid = normalizeRemoteId(remoteMachineId);
      if (rid) return remote.workspaceFsMkdir(rid, root, rel);
      return local.mkdir(root, rel);
    },
    createFile(root: string, rel: string, remoteMachineId?: unknown) {
      const rid = normalizeRemoteId(remoteMachineId);
      if (rid) return remote.workspaceFsCreateFile(rid, root, rel);
      return local.createFile(root, rel);
    },
    rename(root: string, from: string, to: string, remoteMachineId?: unknown) {
      const rid = normalizeRemoteId(remoteMachineId);
      if (rid) return remote.workspaceFsRename(rid, root, from, to);
      return local.rename(root, from, to);
    },
    trash(root: string, rel: string, remoteMachineId?: unknown) {
      const rid = normalizeRemoteId(remoteMachineId);
      if (rid) return remote.workspaceFsDelete(rid, root, rel);
      return local.trash(root, rel);
    }
  };
}
