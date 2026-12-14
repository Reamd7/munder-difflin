/**
 * Pure remote-spawn validation helpers — shared by spawn-request, temp cloning,
 * and inbound worker pipelines so remote POSIX/Windows paths and remote CLIs are
 * NEVER validated against the local control-plane filesystem or PATH.
 *
 * Zero Electron imports so it can be unit-tested directly in Node 22.
 */
import { remoteCliToProvider, type RemoteMachineRow } from '../../shared/remoteMachines';

export interface RemoteCliCheckResult {
  allowed: boolean;
  unprobed?: boolean;
  reason?: string;
}

/** Validate whether a CLI binary `bin` is available on a remote machine based on
 *  its probed `detectedClis`. When `detectedClis` is empty (machine not yet probed),
 *  allow optimistically so first-run spawns are not falsely blocked. */
export function isRemoteCliDetected(
  bin: string,
  detectedClis: readonly string[] | null | undefined
): RemoteCliCheckResult {
  const list = Array.isArray(detectedClis) ? detectedClis.filter((c) => typeof c === 'string' && c.trim().length > 0) : [];
  if (list.length === 0) {
    return { allowed: true, unprobed: true };
  }
  const normalizedBin = bin.trim().split(/[\\/]/).pop()?.replace(/\.(exe|cmd|bat|ps1)$/i, '').toLowerCase() ?? '';
  if (!normalizedBin) return { allowed: false, reason: 'empty command binary' };
  const binProvider = remoteCliToProvider(normalizedBin);
  for (const cli of list) {
    const normCli = cli.trim().split(/[\\/]/).pop()?.replace(/\.(exe|cmd|bat|ps1)$/i, '').toLowerCase() ?? '';
    if (normCli === normalizedBin) return { allowed: true };
    if (binProvider && remoteCliToProvider(normCli) === binProvider) return { allowed: true };
  }
  return {
    allowed: false,
    reason: `engine CLI "${bin}" is not installed on remote machine (detected: ${list.join(', ')})`
  };
}

export interface RemoteSpawnTargetInput {
  rawRemoteMachineId?: string;
  rawRemoteCwd?: string;
  rawCwd?: string;
  cloneRemoteMachineId?: string;
  cloneRemoteCwd?: string;
  cloneCwd?: string;
}

export type RemoteSpawnTargetResult =
  | { isRemote: false }
  | { isRemote: true; ok: true; machine: RemoteMachineRow; remoteCwd: string }
  | { isRemote: true; ok: false; error: string };

/** Resolve whether a spawn-request targets a remote machine (either explicitly via
 *  `rawRemoteMachineId` or inherited from a remote clone source) and return its
 *  verbatim remote CWD without running host `expandTilde` or `existsSync`. */
export function resolveRemoteSpawnTarget(
  input: RemoteSpawnTargetInput,
  findMachine: (idOrName: string) => RemoteMachineRow | null
): RemoteSpawnTargetResult {
  const requestedId = (input.rawRemoteMachineId ?? '').trim() || (input.cloneRemoteMachineId ?? '').trim();
  if (!requestedId) return { isRemote: false };
  const machine = findMachine(requestedId);
  if (!machine) {
    return { isRemote: true, ok: false, error: `remote machine not found: "${requestedId}"` };
  }
  if (!machine.enabled) {
    return { isRemote: true, ok: false, error: `remote machine "${machine.name}" is disabled` };
  }
  const remoteCwd = (
    (input.rawRemoteCwd ?? '').trim()
    || (input.rawCwd ?? '').trim()
    || (input.cloneRemoteCwd ?? '').trim()
    || (input.cloneCwd ?? '').trim()
    || (machine.defaultCwd ?? '').trim()
    || '~'
  );
  if (/[\x00-\x1f]/.test(remoteCwd)) {
    return { isRemote: true, ok: false, error: 'remote "cwd" contains invalid control characters' };
  }
  return { isRemote: true, ok: true, machine, remoteCwd };
}
