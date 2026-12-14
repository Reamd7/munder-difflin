/**
 * VerifyDeliveryService — Delivery Credibility & One-Click Acceptance.
 *
 * Implements:
 * 1) Verify-on-Stop Gate: intercepts Worker `ready` reports, rejects shell-masking
 *    (`|| true`, `; true`, `|| exit 0`, piping through `head`/`tail`), runs auto-detected
 *    or configured verification commands locally or on a Remote Machine (Scheme A SSH /
 *    Scheme B Agent Daemon), bounces failures back to the Worker up to `maxBounces`, and
 *    escalates exhausted tickets to `blocked` (surfacing in AskMe / Attention).
 * 2) Delivery Snapshot & Diff Capture: captures branch, baseBranch, headSha, worktree info,
 *    changed files (`added`/`modified`/`deleted`/`renamed`), +/- line stats, and bounded
 *    unified diffs (including untracked files) in SQLite (`ticket_deliveries`).
 * 3) One-Click Acceptance Actions: Re-run Verify, Refresh Diff, Clean Merge Worktree
 *    (auto-aborts with exact conflict file list on conflict), Push & Create PR (`gh` CLI
 *    or GitHub REST API fallback), and Reject & Request Rework.
 *
 * Zero Electron imports.
 */
import { randomUUID } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { join, normalize, resolve } from 'node:path';
import type {
  AssignmentRow,
  DiffFileStat,
  TicketDeliverySnapshot,
  TicketRow,
  TicketVerificationRow,
  VerificationCommandResult,
  VerifyConfig,
  VerifyDeliveryActionResult
} from '../../shared/superagent';
import { readWorktreeBase } from '../../core/worktreeBase';
import type { SqliteDatabase } from './sqliteAdapter';
import type { ThreadBatchRouter, WorkerReportInput } from './router';

const MAX_OUTPUT_TAIL_CHARS = 12_000;
const MAX_PER_FILE_DIFF_CHARS = 32_000;
const MAX_TOTAL_DIFF_CHARS = 180_000;
const MAX_UNTRACKED_FILE_BYTES = 24_000;
const DEFAULT_VERIFY_TIMEOUT_MS = 90_000;
const DEFAULT_MAX_BOUNCES = 2;

const SAFE_BRANCH_RE = /^[A-Za-z0-9._/-]+$/;

interface RawVerificationRow {
  id: string;
  ticket_id: string;
  assignment_id: string | null;
  worker_id: string | null;
  workspace_cwd: string | null;
  remote_machine_id: string | null;
  passed: number;
  summary: string;
  results_json: string;
  bounce_count: number;
  created_at: number;
}

interface RawDeliveryRow {
  ticket_id: string;
  assignment_id: string | null;
  workspace_cwd: string | null;
  remote_machine_id: string | null;
  branch: string | null;
  base_branch: string | null;
  head_sha: string | null;
  is_worktree: number;
  main_repo_root: string | null;
  dirty: number;
  ahead_count: number;
  files_json: string;
  total_additions: number;
  total_deletions: number;
  truncated: number;
  pr_url: string | null;
  merged_at: number | null;
  merge_commit: string | null;
  updated_at: number;
}

export interface WorkerWorkspaceInfo {
  cwd: string | null;
  remoteMachineId: string | null;
}

export interface RemoteVerifyProvider {
  verifyRemoteRepo: (
    machineId: string,
    cwd: string,
    commands: string[],
    timeoutMs: number
  ) => Promise<{ ok: boolean; results?: VerificationCommandResult[]; error?: string }>;
  collectRemoteDiff: (
    machineId: string,
    cwd: string
  ) => Promise<{
    ok: boolean;
    snapshot?: Omit<TicketDeliverySnapshot, 'ticketId' | 'assignmentId' | 'prUrl' | 'mergedAt' | 'mergeCommit' | 'updatedAt'>;
    error?: string;
  }>;
}

export interface VerifyDeliveryDeps {
  getDb: () => SqliteDatabase | null;
  router: ThreadBatchRouter;
  getVerifyConfig?: () => VerifyConfig;
  resolveWorkerWorkspace?: (workerId: string, assignment: AssignmentRow | null) => WorkerWorkspaceInfo;
  getRemoteProvider?: () => RemoteVerifyProvider | null;
  getGitHubToken?: () => string | undefined;
  fetchImpl?: typeof fetch;
  onBounceToWorker?: (args: {
    workerId: string;
    ticket: TicketRow;
    assignment: AssignmentRow;
    verification: TicketVerificationRow;
    bounceCount: number;
    maxBounces: number;
    digest: string;
  }) => Promise<void> | void;
  onRejectReworkToWorker?: (args: {
    workerId: string;
    ticket: TicketRow;
    assignment: AssignmentRow;
    feedback: string;
  }) => Promise<boolean> | boolean;
  onChanged?: () => void;
  now?: () => number;
}

// ─── Shell Masking Guard ─────────────────────────────────────────────────────

const MASKING_PATTERNS: Array<{ re: RegExp; reason: string }> = [
  { re: /\|\|\s*true\b/i, reason: 'command masks failure with `|| true`' },
  { re: /\|\|\s*:(?:\s|$|[;&)])/i, reason: 'command masks failure with `|| :`' },
  { re: /;\s*true\b/i, reason: 'command masks failure with `; true`' },
  { re: /;\s*:(?:\s|$|[;&)])/i, reason: 'command masks failure with `; :`' },
  { re: /\|\|\s*exit\s+0\b/i, reason: 'command masks failure with `|| exit 0`' },
  { re: /;\s*exit\s+0\b/i, reason: 'command masks failure with `; exit 0`' },
  { re: /&\s*exit\s+0\b/i, reason: 'command masks failure with `& exit 0`' },
  { re: /(?<!\|)\|\s*(?:head|tail|cat|tee|grep|sed|awk|more|less)\b/i, reason: 'piping verification output masks non-zero exit codes' }
];

/** Returns a rejection reason if `command` attempts to swallow/mask a failing exit code. */
export function detectShellMasking(command: string): string | null {
  const trimmed = String(command ?? '').trim();
  if (!trimmed) return 'empty verification command';
  for (const rule of MASKING_PATTERNS) {
    if (rule.re.test(trimmed)) return rule.reason;
  }
  return null;
}

// ─── Project Verification Auto-Detection ─────────────────────────────────────

function normalizeLookupPath(p: string): string {
  const n = normalize(resolve(p));
  return process.platform === 'win32' ? n.toLowerCase() : n;
}

/** Auto-detect safe, non-watch verification commands for a workspace directory. */
export function detectVerifyCommands(cwd: string): string[] {
  if (!cwd || !existsSync(cwd)) return [];
  const cmds: string[] = [];

  const pkgPath = join(cwd, 'package.json');
  if (existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as { scripts?: Record<string, string> };
      const scripts = pkg.scripts ?? {};
      const pm = existsSync(join(cwd, 'pnpm-lock.yaml'))
        ? 'pnpm'
        : existsSync(join(cwd, 'yarn.lock'))
          ? 'yarn'
          : 'npm';

      const tc = scripts.typecheck ?? scripts['type-check'];
      const tcName = scripts.typecheck ? 'typecheck' : (scripts['type-check'] ? 'type-check' : null);
      if (tcName && typeof tc === 'string' && !/\bwatch\b/i.test(tc)) {
        cmds.push(pm === 'npm' ? `npm run ${tcName}` : `${pm} run ${tcName}`);
      }

      const tst = scripts.test;
      if (
        typeof tst === 'string'
        && tst.trim().length > 0
        && !/no test specified/i.test(tst)
        && !/\bwatch\b/i.test(tst)
        && !/^\s*vitest\s*$/i.test(tst)
      ) {
        cmds.push(`${pm} test`);
      }
      if (cmds.length > 0) return cmds;
    } catch { /* fall through */ }
  }

  if (existsSync(join(cwd, 'Cargo.toml'))) return ['cargo check'];
  if (existsSync(join(cwd, 'go.mod'))) return ['go test ./...'];
  if (existsSync(join(cwd, 'pyproject.toml')) || existsSync(join(cwd, 'pytest.ini'))) return ['pytest'];

  return [];
}

export function resolveVerifyCommands(
  cwd: string | null,
  cfg: VerifyConfig = {},
  explicitOverride?: string[]
): { active: boolean; commands: string[]; mode: 'auto' | 'custom' | 'off' } {
  if (explicitOverride && explicitOverride.length > 0) {
    return {
      active: true,
      commands: explicitOverride.map((s) => s.trim()).filter(Boolean),
      mode: 'custom'
    };
  }
  const mode = cfg.enabled === false || cfg.mode === 'off'
    ? 'off'
    : (cfg.mode ?? 'auto');
  if (mode === 'off') return { active: false, commands: [], mode: 'off' };

  if (cwd && cfg.perProjectCommands) {
    const key = normalizeLookupPath(cwd);
    for (const [dir, list] of Object.entries(cfg.perProjectCommands)) {
      if (normalizeLookupPath(dir) === key && Array.isArray(list) && list.length > 0) {
        return { active: true, commands: list.map((s) => s.trim()).filter(Boolean), mode: 'custom' };
      }
    }
  }

  const configured = (cfg.commands ?? []).map((s) => s.trim()).filter(Boolean);
  if (mode === 'custom') {
    return { active: configured.length > 0, commands: configured, mode: 'custom' };
  }
  if (configured.length > 0) {
    return { active: true, commands: configured, mode: 'custom' };
  }
  const auto = cwd ? detectVerifyCommands(cwd) : [];
  return { active: auto.length > 0, commands: auto, mode: 'auto' };
}

// ─── Local Subprocess Execution Helpers ──────────────────────────────────────

function killTree(pid: number | undefined): void {
  if (!pid || pid <= 0) return;
  if (process.platform === 'win32') {
    try {
      spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, timeout: 5000 });
    } catch { /* already gone */ }
  } else {
    try { process.kill(-pid, 'SIGKILL'); } catch {
      try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ }
    }
  }
}

function appendTail(prev: string, chunk: string, maxChars = MAX_OUTPUT_TAIL_CHARS): string {
  const combined = prev + chunk;
  return combined.length > maxChars ? combined.slice(combined.length - maxChars) : combined;
}

export async function runOneVerifyCommand(
  cwd: string,
  command: string,
  timeoutMs = DEFAULT_VERIFY_TIMEOUT_MS
): Promise<VerificationCommandResult> {
  const maskedReason = detectShellMasking(command);
  if (maskedReason) {
    return {
      command,
      exitCode: 126,
      ok: false,
      durationMs: 0,
      outputTail: `Verify-on-Stop rejected command: ${maskedReason}`,
      maskedRejected: true
    };
  }

  const started = Date.now();
  return new Promise<VerificationCommandResult>((resolveRes) => {
    const isWin = process.platform === 'win32';
    const shellBin = isWin ? (process.env.ComSpec || 'cmd.exe') : '/bin/sh';
    const shellArgs = isWin ? ['/d', '/s', '/c', `"${command}"`] : ['-c', command];
    let outputTail = '';
    let timedOut = false;
    let settled = false;

    const finish = (res: VerificationCommandResult): void => {
      if (settled) return;
      settled = true;
      resolveRes(res);
    };

    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(shellBin, shellArgs, {
        cwd,
        env: { ...process.env, CI: '1' },
        windowsHide: true,
        ...(isWin ? { windowsVerbatimArguments: true } : {}),
        detached: !isWin,
        stdio: ['ignore', 'pipe', 'pipe']
      });
    } catch (e) {
      finish({
        command,
        exitCode: 127,
        ok: false,
        durationMs: Date.now() - started,
        outputTail: e instanceof Error ? e.message : String(e)
      });
      return;
    }

    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child.pid);
    }, Math.max(1000, timeoutMs));
    if (typeof timer.unref === 'function') timer.unref();

    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (d: string) => { outputTail = appendTail(outputTail, d); });
    child.stderr?.on('data', (d: string) => { outputTail = appendTail(outputTail, d); });

    child.on('error', (err) => {
      clearTimeout(timer);
      finish({
        command,
        exitCode: 127,
        ok: false,
        durationMs: Date.now() - started,
        outputTail: appendTail(outputTail, `\n${err.message}`)
      });
    });

    child.on('close', (code) => {
      clearTimeout(timer);
      finish({
        command,
        exitCode: timedOut ? null : (typeof code === 'number' ? code : 1),
        ok: !timedOut && code === 0,
        durationMs: Date.now() - started,
        outputTail: timedOut
          ? appendTail(outputTail, `\n[Verify-on-Stop] Timed out after ${timeoutMs}ms`)
          : outputTail.trim(),
        ...(timedOut ? { timedOut: true } : {})
      });
    });
  });
}

export async function runLocalVerification(
  cwd: string,
  commands: string[],
  timeoutMs = DEFAULT_VERIFY_TIMEOUT_MS
): Promise<VerificationCommandResult[]> {
  const results: VerificationCommandResult[] = [];
  for (const cmd of commands) {
    const r = await runOneVerifyCommand(cwd, cmd, timeoutMs);
    results.push(r);
  }
  return results;
}

// ─── Local Git Helpers (Diff Snapshot, Merge Worktree, Push & PR) ────────────

function runExec(
  program: string,
  args: string[],
  cwd: string,
  timeoutMs = 20_000
): Promise<{ ok: boolean; exitCode: number | null; stdout: string; stderr: string }> {
  return new Promise((resolveRes) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (v: { ok: boolean; exitCode: number | null; stdout: string; stderr: string }): void => {
      if (settled) return;
      settled = true;
      resolveRes(v);
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(program, args, {
        cwd,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe']
      });
    } catch (e) {
      finish({ ok: false, exitCode: 127, stdout: '', stderr: e instanceof Error ? e.message : String(e) });
      return;
    }
    const timer = setTimeout(() => {
      killTree(child.pid);
      finish({ ok: false, exitCode: null, stdout, stderr: `${stderr}\nCommand timed out after ${timeoutMs}ms`.trim() });
    }, timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (c: string) => {
      if (stdout.length < 2 * 1024 * 1024) stdout += c;
    });
    child.stderr?.on('data', (c: string) => {
      if (stderr.length < 512 * 1024) stderr += c;
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      finish({ ok: false, exitCode: 127, stdout, stderr: err.message });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      finish({ ok: code === 0, exitCode: code, stdout, stderr });
    });
  });
}

function splitUnifiedDiffByFile(rawDiff: string): Map<string, string> {
  const map = new Map<string, string>();
  if (!rawDiff.trim()) return map;
  const parts = rawDiff.split(/^diff --git /m);
  for (const part of parts) {
    if (!part.trim()) continue;
    const full = `diff --git ${part}`;
    const firstLine = full.split(/\r?\n/, 1)[0] ?? '';
    // Match `diff --git a/path b/path` (including quoted paths)
    const m = /^diff --git (?:"a\/(.+?)"|a\/(.+?)) (?:"b\/(.+?)"|b\/(.+?))$/.exec(firstLine);
    const key = m ? (m[3] || m[4] || m[1] || m[2]) : null;
    if (key) map.set(key, full);
  }
  return map;
}

function parseStatusLetter(code: string): DiffFileStat['status'] {
  const c = (code || '').trim()[0]?.toUpperCase();
  if (c === 'A') return 'added';
  if (c === 'D') return 'deleted';
  if (c === 'R' || c === 'C') return 'renamed';
  return 'modified';
}

function buildUntrackedDiff(cwd: string, relPath: string): { additions: number; diff: string; binary: boolean; truncated: boolean } {
  const abs = join(cwd, relPath);
  try {
    const st = statSync(abs);
    if (!st.isFile()) return { additions: 0, diff: '', binary: false, truncated: false };
    const buf = readFileSync(abs);
    const sample = buf.subarray(0, Math.min(buf.length, 4096));
    if (sample.includes(0)) {
      return {
        additions: 0,
        diff: `diff --git a/${relPath} b/${relPath}\nnew file\nBinary file (${st.size} bytes)`,
        binary: true,
        truncated: false
      };
    }
    const truncated = buf.length > MAX_UNTRACKED_FILE_BYTES;
    const text = (truncated ? buf.subarray(0, MAX_UNTRACKED_FILE_BYTES) : buf).toString('utf8');
    const lines = text.split(/\r?\n/);
    const body = lines.map((l) => `+${l}`).join('\n');
    const header = `diff --git a/${relPath} b/${relPath}\nnew file\n--- /dev/null\n+++ b/${relPath}\n@@ -0,0 +1,${lines.length} @@\n`;
    const diff = `${header}${body}${truncated ? '\n... (file truncated)' : ''}`;
    return { additions: lines.length, diff, binary: false, truncated };
  } catch {
    return { additions: 0, diff: '', binary: false, truncated: false };
  }
}

export async function collectLocalDeliverySnapshot(
  cwd: string,
  ticketId: string,
  assignmentId: string | null,
  now = Date.now()
): Promise<TicketDeliverySnapshot> {
  const empty: TicketDeliverySnapshot = {
    ticketId,
    assignmentId,
    workspaceCwd: cwd,
    remoteMachineId: null,
    branch: null,
    baseBranch: null,
    headSha: null,
    isWorktree: false,
    mainRepoRoot: null,
    dirty: false,
    aheadCount: 0,
    files: [],
    totalAdditions: 0,
    totalDeletions: 0,
    truncated: false,
    prUrl: null,
    mergedAt: null,
    mergeCommit: null,
    updatedAt: now
  };

  if (!cwd || !existsSync(cwd)) return empty;
  const inside = await runExec('git', ['rev-parse', '--is-inside-work-tree'], cwd, 8000);
  if (!inside.ok || inside.stdout.trim() !== 'true') return empty;

  const [brRes, shaRes, topRes, commonRes, statusRes] = await Promise.all([
    runExec('git', ['rev-parse', '--abbrev-ref', 'HEAD'], cwd, 8000),
    runExec('git', ['rev-parse', 'HEAD'], cwd, 8000),
    runExec('git', ['rev-parse', '--show-toplevel'], cwd, 8000),
    runExec('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], cwd, 8000),
    runExec('git', ['status', '--porcelain=v1'], cwd, 8000)
  ]);

  const branchRaw = brRes.ok ? brRes.stdout.trim() : null;
  const branch = branchRaw && branchRaw !== 'HEAD' ? branchRaw : null;
  const headSha = shaRes.ok ? shaRes.stdout.trim() : null;
  const topLevel = topRes.ok ? topRes.stdout.trim() : cwd;
  const commonDir = commonRes.ok ? commonRes.stdout.trim() : '';
  const mainRoot = commonDir ? (commonDir.replace(/[\\/]\.git[\\/]?$/, '') || commonDir) : topLevel;

  let isWorktree = false;
  try {
    isWorktree = normalizeLookupPath(realpathSync(topLevel)) !== normalizeLookupPath(realpathSync(mainRoot));
  } catch {
    isWorktree = normalizeLookupPath(topLevel) !== normalizeLookupPath(mainRoot);
  }

  let baseBranch = readWorktreeBase(cwd);
  if (!baseBranch && isWorktree && mainRoot) {
    const mainBr = await runExec('git', ['rev-parse', '--abbrev-ref', 'HEAD'], mainRoot, 8000);
    if (mainBr.ok && mainBr.stdout.trim() && mainBr.stdout.trim() !== 'HEAD') {
      baseBranch = mainBr.stdout.trim();
    }
  }
  if (!baseBranch) {
    for (const candidate of ['main', 'master']) {
      if (candidate === branch) continue;
      const chk = await runExec('git', ['rev-parse', '--verify', '--quiet', `refs/heads/${candidate}`], cwd, 5000);
      if (chk.ok) { baseBranch = candidate; break; }
    }
  }

  const dirty = statusRes.ok && statusRes.stdout.trim().length > 0;
  let aheadCount = 0;
  if (baseBranch && headSha && SAFE_BRANCH_RE.test(baseBranch)) {
    const rl = await runExec('git', ['rev-list', '--count', `${baseBranch}..HEAD`], cwd, 8000);
    if (rl.ok) {
      const n = parseInt(rl.stdout.trim(), 10);
      if (Number.isFinite(n)) aheadCount = n;
    }
  }

  // Decide diff base: in a worktree with commits ahead of baseBranch, diff against baseBranch
  // so the operator sees the FULL ticket diff (committed + uncommitted)! Otherwise diff against HEAD.
  const diffTarget = (isWorktree && baseBranch && aheadCount > 0 && SAFE_BRANCH_RE.test(baseBranch))
    ? baseBranch
    : (headSha ? 'HEAD' : '--cached');

  const [numstatRes, nameStatusRes, diffRes, untrackedRes] = await Promise.all([
    runExec('git', ['diff', '--numstat', diffTarget], cwd, 15_000),
    runExec('git', ['diff', '--name-status', diffTarget], cwd, 15_000),
    runExec('git', ['diff', '--no-color', diffTarget], cwd, 15_000),
    runExec('git', ['ls-files', '--others', '--exclude-standard'], cwd, 8000)
  ]);

  const statusMap = new Map<string, { status: DiffFileStat['status']; oldPath?: string }>();
  if (nameStatusRes.ok) {
    for (const line of nameStatusRes.stdout.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const cols = line.split('\t');
      const code = cols[0] ?? 'M';
      if ((code.startsWith('R') || code.startsWith('C')) && cols.length >= 3) {
        statusMap.set(cols[2], { status: 'renamed', oldPath: cols[1] });
      } else if (cols.length >= 2) {
        statusMap.set(cols[1], { status: parseStatusLetter(code) });
      }
    }
  }

  const diffByFile = splitUnifiedDiffByFile(diffRes.ok ? diffRes.stdout : '');
  const files: DiffFileStat[] = [];
  let totalAdditions = 0;
  let totalDeletions = 0;
  let totalDiffChars = 0;
  let globalTruncated = false;

  if (numstatRes.ok) {
    for (const line of numstatRes.stdout.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const parts = line.split('\t');
      if (parts.length < 3) continue;
      const isBinary = parts[0] === '-' || parts[1] === '-';
      const additions = isBinary ? 0 : (parseInt(parts[0], 10) || 0);
      const deletions = isBinary ? 0 : (parseInt(parts[1], 10) || 0);
      const filePath = parts.slice(2).join('\t').replace(/^.*=>\s*/, '').replace(/[{}]/g, '');
      const stInfo = statusMap.get(filePath);
      let fileDiff = diffByFile.get(filePath) ?? '';
      let fileTruncated = false;
      if (fileDiff.length > MAX_PER_FILE_DIFF_CHARS) {
        fileDiff = `${fileDiff.slice(0, MAX_PER_FILE_DIFF_CHARS)}\n... (diff truncated)`;
        fileTruncated = true;
      }
      if (totalDiffChars + fileDiff.length > MAX_TOTAL_DIFF_CHARS) {
        const remaining = Math.max(0, MAX_TOTAL_DIFF_CHARS - totalDiffChars);
        fileDiff = remaining > 0 ? `${fileDiff.slice(0, remaining)}\n... (snapshot truncated)` : '(snapshot truncated)';
        fileTruncated = true;
        globalTruncated = true;
      }
      totalDiffChars += fileDiff.length;
      totalAdditions += additions;
      totalDeletions += deletions;
      files.push({
        path: filePath,
        ...(stInfo?.oldPath ? { oldPath: stInfo.oldPath } : {}),
        status: stInfo?.status ?? 'modified',
        additions,
        deletions,
        diff: fileDiff,
        ...(isBinary ? { binary: true } : {}),
        ...(fileTruncated ? { truncated: true } : {})
      });
    }
  }

  // Include untracked files as 'added' entries
  if (untrackedRes.ok) {
    const existing = new Set(files.map((f) => f.path));
    for (const rel of untrackedRes.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)) {
      if (existing.has(rel)) continue;
      const built = buildUntrackedDiff(cwd, rel);
      let fileDiff = built.diff;
      let fileTruncated = built.truncated;
      if (totalDiffChars + fileDiff.length > MAX_TOTAL_DIFF_CHARS) {
        fileDiff = '(snapshot truncated)';
        fileTruncated = true;
        globalTruncated = true;
      }
      totalDiffChars += fileDiff.length;
      totalAdditions += built.additions;
      files.push({
        path: rel,
        status: 'added',
        additions: built.additions,
        deletions: 0,
        diff: fileDiff,
        ...(built.binary ? { binary: true } : {}),
        ...(fileTruncated ? { truncated: true } : {})
      });
    }
  }

  return {
    ticketId,
    assignmentId,
    workspaceCwd: cwd,
    remoteMachineId: null,
    branch,
    baseBranch,
    headSha,
    isWorktree,
    mainRepoRoot: mainRoot,
    dirty,
    aheadCount,
    files,
    totalAdditions,
    totalDeletions,
    truncated: globalTruncated,
    prUrl: null,
    mergedAt: null,
    mergeCommit: null,
    updatedAt: now
  };
}

async function ensureGitCommitIfDirty(cwd: string, message: string): Promise<{ ok: boolean; committed: boolean; error?: string }> {
  const st = await runExec('git', ['status', '--porcelain=v1'], cwd, 10_000);
  if (!st.ok) return { ok: false, committed: false, error: st.stderr || 'git status failed' };
  if (!st.stdout.trim()) return { ok: true, committed: false };
  const add = await runExec('git', ['add', '-A'], cwd, 30_000);
  if (!add.ok) return { ok: false, committed: false, error: add.stderr || 'git add failed' };
  const ident = await runExec('git', ['var', 'GIT_COMMITTER_IDENT'], cwd, 5000);
  const who = ident.ok ? [] : ['-c', 'user.name=Munder Difflin', '-c', 'user.email=agent@munderdifflin.local'];
  const cmt = await runExec('git', [...who, '-c', 'commit.gpgsign=false', 'commit', '--no-verify', '-m', message], cwd, 30_000);
  if (!cmt.ok) return { ok: false, committed: false, error: cmt.stderr || cmt.stdout || 'git commit failed' };
  return { ok: true, committed: true };
}

export async function mergeLocalWorktree(
  snapshot: TicketDeliverySnapshot,
  commitMessage: string
): Promise<{ ok: boolean; mergeCommit?: string; conflicts?: string[]; error?: string }> {
  if (!snapshot.isWorktree || !snapshot.workspaceCwd || !snapshot.mainRepoRoot) {
    return { ok: false, error: 'Ticket is not running inside an isolated git worktree' };
  }
  if (!snapshot.branch || !SAFE_BRANCH_RE.test(snapshot.branch)) {
    return { ok: false, error: 'Worktree branch name is missing or invalid' };
  }

  // 1) Commit any uncommitted work in the worktree first so nothing is left behind.
  const cmt = await ensureGitCommitIfDirty(snapshot.workspaceCwd, commitMessage);
  if (!cmt.ok) return { ok: false, error: `Failed to commit worktree changes: ${cmt.error}` };

  // 2) Refuse to merge into a dirty main checkout so operator's work is never clobbered.
  const mainStatus = await runExec('git', ['status', '--porcelain=v1'], snapshot.mainRepoRoot, 10_000);
  if (!mainStatus.ok) return { ok: false, error: mainStatus.stderr || 'Failed to inspect main repository status' };
  if (mainStatus.stdout.trim().length > 0) {
    return { ok: false, error: 'Main repository has uncommitted changes; commit or stash them before merging' };
  }

  // 3) Attempt merge --no-ff; on conflict, collect conflicting files and immediately abort!
  const ident = await runExec('git', ['var', 'GIT_COMMITTER_IDENT'], snapshot.mainRepoRoot, 5000);
  const who = ident.ok ? [] : ['-c', 'user.name=Munder Difflin', '-c', 'user.email=agent@munderdifflin.local'];
  const merged = await runExec(
    'git',
    [...who, '-c', 'commit.gpgsign=false', 'merge', '--no-ff', '--no-edit', snapshot.branch],
    snapshot.mainRepoRoot,
    30_000
  );

  if (!merged.ok) {
    const conf = await runExec('git', ['diff', '--name-only', '--diff-filter=U'], snapshot.mainRepoRoot, 8000);
    const conflicts = conf.ok ? conf.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean) : [];
    // Always abort half-applied merge so main checkout remains spotless
    await runExec('git', ['merge', '--abort'], snapshot.mainRepoRoot, 8000);
    if (conflicts.length > 0) {
      return {
        ok: false,
        conflicts,
        error: `Merge conflicts in ${conflicts.length} file(s): ${conflicts.join(', ')}`
      };
    }
    return { ok: false, error: merged.stderr.trim() || merged.stdout.trim() || 'git merge failed' };
  }

  const headRes = await runExec('git', ['rev-parse', 'HEAD'], snapshot.mainRepoRoot, 8000);
  return {
    ok: true,
    mergeCommit: headRes.ok ? headRes.stdout.trim() : undefined
  };
}

function parseGitHubOwnerRepo(remoteUrl: string): { owner: string; repo: string } | null {
  const s = remoteUrl.trim().replace(/\.git$/, '');
  const ssh = /^git@github\.com:([^/]+)\/([^/]+)$/.exec(s);
  if (ssh) return { owner: ssh[1], repo: ssh[2] };
  const https = /^https?:\/\/(?:[^@]+@)?github\.com\/([^/]+)\/([^/]+)$/.exec(s);
  if (https) return { owner: https[1], repo: https[2] };
  return null;
}

export async function pushAndCreateLocalPr(
  snapshot: TicketDeliverySnapshot,
  opts: {
    title: string;
    body: string;
    baseBranch?: string;
    githubToken?: string;
    fetchImpl?: typeof fetch;
  }
): Promise<{ ok: boolean; prUrl?: string; error?: string }> {
  const cwd = snapshot.workspaceCwd;
  if (!cwd || !existsSync(cwd)) return { ok: false, error: 'Workspace directory not found' };
  if (!snapshot.branch || !SAFE_BRANCH_RE.test(snapshot.branch)) {
    return { ok: false, error: 'No valid branch to push' };
  }

  const cmt = await ensureGitCommitIfDirty(cwd, opts.title);
  if (!cmt.ok) return { ok: false, error: `Failed to commit changes before push: ${cmt.error}` };

  const push = await runExec('git', ['push', '-u', 'origin', snapshot.branch], cwd, 45_000);
  if (!push.ok) {
    return { ok: false, error: `git push failed: ${push.stderr.trim() || push.stdout.trim()}` };
  }

  const base = opts.baseBranch || snapshot.baseBranch || undefined;

  // 1) Prefer GitHub CLI (`gh`) when installed
  const ghArgs = ['pr', 'create', '--title', opts.title, '--body', opts.body, '--head', snapshot.branch];
  if (base && base !== snapshot.branch) ghArgs.push('--base', base);
  const gh = await runExec('gh', ghArgs, cwd, 30_000);
  if (gh.ok) {
    const urlMatch = /https?:\/\/\S+/.exec(gh.stdout);
    return { ok: true, prUrl: urlMatch ? urlMatch[0] : gh.stdout.trim() };
  }

  // 2) Fallback: GitHub REST API via token
  const token = opts.githubToken || process.env.GH_TOKEN || process.env.GITHUB_TOKEN;
  if (token) {
    const remoteRes = await runExec('git', ['remote', 'get-url', 'origin'], cwd, 8000);
    const parsed = remoteRes.ok ? parseGitHubOwnerRepo(remoteRes.stdout) : null;
    if (parsed) {
      const f = opts.fetchImpl ?? globalThis.fetch;
      const resp = await f(`https://api.github.com/repos/${parsed.owner}/${parsed.repo}/pulls`, {
        method: 'POST',
        headers: {
          'accept': 'application/vnd.github+json',
          'authorization': `Bearer ${token}`,
          'content-type': 'application/json',
          'user-agent': 'munder-difflin-superagent'
        },
        body: JSON.stringify({
          title: opts.title,
          body: opts.body,
          head: snapshot.branch,
          base: base || 'main'
        })
      });
      const json = (await resp.json().catch(() => ({}))) as { html_url?: string; message?: string };
      if (resp.ok && json.html_url) {
        return { ok: true, prUrl: json.html_url };
      }
      return { ok: false, error: json.message || `GitHub API returned HTTP ${resp.status}` };
    }
  }

  return {
    ok: false,
    error: `Branch pushed to origin/${snapshot.branch}, but PR creation failed (${gh.stderr.trim() || 'gh CLI not available and no GH_TOKEN configured'})`
  };
}

// ─── SQLite Row Converters ───────────────────────────────────────────────────

export function toVerificationRow(r: RawVerificationRow): TicketVerificationRow {
  let results: VerificationCommandResult[] = [];
  try { results = JSON.parse(r.results_json || '[]'); } catch { results = []; }
  return {
    id: r.id,
    ticketId: r.ticket_id,
    assignmentId: r.assignment_id ?? null,
    workerId: r.worker_id ?? null,
    workspaceCwd: r.workspace_cwd ?? null,
    remoteMachineId: r.remote_machine_id ?? null,
    passed: Boolean(r.passed),
    summary: r.summary,
    results,
    bounceCount: Number(r.bounce_count ?? 0),
    createdAt: Number(r.created_at)
  };
}

export function toDeliverySnapshot(r: RawDeliveryRow): TicketDeliverySnapshot {
  let files: DiffFileStat[] = [];
  try { files = JSON.parse(r.files_json || '[]'); } catch { files = []; }
  return {
    ticketId: r.ticket_id,
    assignmentId: r.assignment_id ?? null,
    workspaceCwd: r.workspace_cwd ?? null,
    remoteMachineId: r.remote_machine_id ?? null,
    branch: r.branch ?? null,
    baseBranch: r.base_branch ?? null,
    headSha: r.head_sha ?? null,
    isWorktree: Boolean(r.is_worktree),
    mainRepoRoot: r.main_repo_root ?? null,
    dirty: Boolean(r.dirty),
    aheadCount: Number(r.ahead_count ?? 0),
    files,
    totalAdditions: Number(r.total_additions ?? 0),
    totalDeletions: Number(r.total_deletions ?? 0),
    truncated: Boolean(r.truncated),
    prUrl: r.pr_url ?? null,
    mergedAt: r.merged_at !== null && r.merged_at !== undefined ? Number(r.merged_at) : null,
    mergeCommit: r.merge_commit ?? null,
    updatedAt: Number(r.updated_at)
  };
}

function summarizeVerification(results: VerificationCommandResult[]): { passed: boolean; summary: string; digest: string } {
  const passed = results.every((r) => r.ok);
  const passCount = results.filter((r) => r.ok).length;
  const totalMs = results.reduce((acc, r) => acc + r.durationMs, 0);
  if (passed) {
    return {
      passed: true,
      summary: `${passCount}/${results.length} check(s) passed (${(totalMs / 1000).toFixed(1)}s)`,
      digest: ''
    };
  }
  const failed = results.filter((r) => !r.ok);
  const summary = `${failed.length}/${results.length} check(s) failed: ${failed.map((f) => f.command).join(', ')}`;
  const digest = failed.map((f) => {
    const tail = f.outputTail ? f.outputTail.slice(-1200) : '(no output)';
    const reason = f.maskedRejected
      ? 'MASKED EXIT REJECTED'
      : f.timedOut
        ? 'TIMED OUT'
        : `exit ${f.exitCode ?? 'unknown'}`;
    return `$ ${f.command} [${reason}]\n${tail}`;
  }).join('\n\n');
  return { passed: false, summary, digest };
}

// ─── VerifyDeliveryService ───────────────────────────────────────────────────

export class VerifyDeliveryService {
  private readonly now: () => number;

  constructor(private readonly deps: VerifyDeliveryDeps) {
    this.now = deps.now ?? (() => Date.now());
  }

  private getDb(): SqliteDatabase | null {
    return this.deps.getDb();
  }

  listVerifications(ticketId: string, limit = 15): TicketVerificationRow[] {
    const db = this.getDb();
    if (!db) return [];
    const rows = db.prepare(
      'SELECT * FROM ticket_verifications WHERE ticket_id = ? ORDER BY created_at DESC LIMIT ?'
    ).all(ticketId, limit) as RawVerificationRow[];
    return rows.map(toVerificationRow);
  }

  getDelivery(ticketId: string): TicketDeliverySnapshot | null {
    const db = this.getDb();
    if (!db) return null;
    const row = db.prepare('SELECT * FROM ticket_deliveries WHERE ticket_id = ?').get(ticketId) as RawDeliveryRow | undefined;
    return row ? toDeliverySnapshot(row) : null;
  }

  saveVerification(row: TicketVerificationRow): TicketVerificationRow {
    const db = this.getDb();
    if (!db) return row;
    db.prepare(`
      INSERT INTO ticket_verifications (
        id, ticket_id, assignment_id, worker_id, workspace_cwd, remote_machine_id,
        passed, summary, results_json, bounce_count, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      row.id,
      row.ticketId,
      row.assignmentId,
      row.workerId,
      row.workspaceCwd,
      row.remoteMachineId,
      row.passed ? 1 : 0,
      row.summary,
      JSON.stringify(row.results),
      row.bounceCount,
      row.createdAt
    );
    return row;
  }

  saveDelivery(snapshot: TicketDeliverySnapshot): TicketDeliverySnapshot {
    const db = this.getDb();
    if (!db) return snapshot;
    const existing = this.getDelivery(snapshot.ticketId);
    const merged: TicketDeliverySnapshot = {
      ...snapshot,
      prUrl: snapshot.prUrl ?? existing?.prUrl ?? null,
      mergedAt: snapshot.mergedAt ?? existing?.mergedAt ?? null,
      mergeCommit: snapshot.mergeCommit ?? existing?.mergeCommit ?? null
    };
    db.prepare(`
      INSERT INTO ticket_deliveries (
        ticket_id, assignment_id, workspace_cwd, remote_machine_id, branch, base_branch,
        head_sha, is_worktree, main_repo_root, dirty, ahead_count, files_json,
        total_additions, total_deletions, truncated, pr_url, merged_at, merge_commit, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(ticket_id) DO UPDATE SET
        assignment_id = excluded.assignment_id,
        workspace_cwd = excluded.workspace_cwd,
        remote_machine_id = excluded.remote_machine_id,
        branch = excluded.branch,
        base_branch = excluded.base_branch,
        head_sha = excluded.head_sha,
        is_worktree = excluded.is_worktree,
        main_repo_root = excluded.main_repo_root,
        dirty = excluded.dirty,
        ahead_count = excluded.ahead_count,
        files_json = excluded.files_json,
        total_additions = excluded.total_additions,
        total_deletions = excluded.total_deletions,
        truncated = excluded.truncated,
        pr_url = excluded.pr_url,
        merged_at = excluded.merged_at,
        merge_commit = excluded.merge_commit,
        updated_at = excluded.updated_at
    `).run(
      merged.ticketId,
      merged.assignmentId,
      merged.workspaceCwd,
      merged.remoteMachineId,
      merged.branch,
      merged.baseBranch,
      merged.headSha,
      merged.isWorktree ? 1 : 0,
      merged.mainRepoRoot,
      merged.dirty ? 1 : 0,
      merged.aheadCount,
      JSON.stringify(merged.files),
      merged.totalAdditions,
      merged.totalDeletions,
      merged.truncated ? 1 : 0,
      merged.prUrl,
      merged.mergedAt,
      merged.mergeCommit,
      merged.updatedAt
    );
    return merged;
  }

  private resolveTicketContext(ticketId: string): {
    ticket: TicketRow | null;
    assignment: AssignmentRow | null;
    workspace: WorkerWorkspaceInfo;
  } {
    const detail = this.deps.router.getTicketDetail(ticketId);
    if (!detail) return { ticket: null, assignment: null, workspace: { cwd: null, remoteMachineId: null } };
    const latest = detail.assignments.length > 0 ? detail.assignments[detail.assignments.length - 1] : null;
    const savedDelivery = this.getDelivery(detail.ticket.id);
    let workspace: WorkerWorkspaceInfo = { cwd: latest?.worktreePath ?? null, remoteMachineId: null };
    if (latest && this.deps.resolveWorkerWorkspace) {
      const resolved = this.deps.resolveWorkerWorkspace(latest.workerId, latest);
      workspace = {
        cwd: resolved.cwd ?? workspace.cwd,
        remoteMachineId: resolved.remoteMachineId ?? null
      };
    }
    if (!workspace.cwd && savedDelivery?.workspaceCwd) workspace.cwd = savedDelivery.workspaceCwd;
    if (!workspace.remoteMachineId && savedDelivery?.remoteMachineId) workspace.remoteMachineId = savedDelivery.remoteMachineId;
    return { ticket: detail.ticket, assignment: latest, workspace };
  }

  private async captureDelivery(
    ticketId: string,
    assignmentId: string | null,
    workspace: WorkerWorkspaceInfo
  ): Promise<TicketDeliverySnapshot | null> {
    if (!workspace.cwd) return this.getDelivery(ticketId);
    const ts = this.now();
    if (workspace.remoteMachineId) {
      const remote = this.deps.getRemoteProvider?.();
      if (remote) {
        const res = await remote.collectRemoteDiff(workspace.remoteMachineId, workspace.cwd);
        if (res.ok && res.snapshot) {
          return this.saveDelivery({
            ...res.snapshot,
            ticketId,
            assignmentId,
            remoteMachineId: workspace.remoteMachineId,
            prUrl: null,
            mergedAt: null,
            mergeCommit: null,
            updatedAt: ts
          });
        }
      }
      return this.getDelivery(ticketId);
    }
    const snap = await collectLocalDeliverySnapshot(workspace.cwd, ticketId, assignmentId, ts);
    return this.saveDelivery(snap);
  }

  private async executeVerification(
    workspace: WorkerWorkspaceInfo,
    commands: string[],
    timeoutMs: number
  ): Promise<VerificationCommandResult[]> {
    // Reject masked commands up front on the control plane BEFORE touching local OR remote shells!
    const prechecked: Array<{ cmd: string; rejected?: VerificationCommandResult }> = commands.map((cmd) => {
      const reason = detectShellMasking(cmd);
      if (reason) {
        return {
          cmd,
          rejected: {
            command: cmd,
            exitCode: 126,
            ok: false,
            durationMs: 0,
            outputTail: `Verify-on-Stop rejected command: ${reason}`,
            maskedRejected: true
          }
        };
      }
      return { cmd };
    });

    if (workspace.remoteMachineId) {
      const remote = this.deps.getRemoteProvider?.();
      if (!remote || !workspace.cwd) {
        return commands.map((command) => ({
          command,
          exitCode: 1,
          ok: false,
          durationMs: 0,
          outputTail: 'Remote machine provider unavailable for verification'
        }));
      }
      const safeCmds = prechecked.filter((p) => !p.rejected).map((p) => p.cmd);
      let remoteResults: VerificationCommandResult[] = [];
      if (safeCmds.length > 0) {
        const out = await remote.verifyRemoteRepo(workspace.remoteMachineId, workspace.cwd, safeCmds, timeoutMs);
        if (out.ok && Array.isArray(out.results)) {
          remoteResults = out.results;
        } else {
          remoteResults = safeCmds.map((command) => ({
            command,
            exitCode: 1,
            ok: false,
            durationMs: 0,
            outputTail: out.error ?? 'Remote verification failed'
          }));
        }
      }
      let idx = 0;
      return prechecked.map((p) => p.rejected ?? remoteResults[idx++] ?? {
        command: p.cmd,
        exitCode: 1,
        ok: false,
        durationMs: 0,
        outputTail: 'Missing remote verification result'
      });
    }

    if (!workspace.cwd) {
      return commands.map((command) => ({
        command,
        exitCode: 1,
        ok: false,
        durationMs: 0,
        outputTail: 'Workspace directory not found'
      }));
    }

    return runLocalVerification(workspace.cwd, commands, timeoutMs);
  }

  /**
   * Intercept `POST /work/report`.
   * Non-`ready` states pass directly through to `router.onWorkerReport`.
   * For `ready`, runs Verify-on-Stop + captures Delivery Snapshot before allowing closure!
   */
  async handleWorkerReport(report: WorkerReportInput): Promise<{
    ok: boolean;
    verified?: boolean;
    bounced?: boolean;
    escalated?: boolean;
    bounceCount?: number;
    maxBounces?: number;
    verification?: TicketVerificationRow;
    delivery?: TicketDeliverySnapshot | null;
    ticket?: TicketRow;
    assignment?: AssignmentRow;
    outboxId?: string;
    episodeId?: string;
    error?: string;
  }> {
    if (report.state !== 'ready') {
      return this.deps.router.onWorkerReport(report);
    }

    // Locate ticket & assignment without mutating yet
    const db = this.getDb();
    let assignment: AssignmentRow | null = null;
    if (report.assignmentId) {
      assignment = this.deps.router.getAssignment(report.assignmentId);
    } else if (report.ticketId && db) {
      const detail = this.deps.router.getTicketDetail(report.ticketId);
      assignment = detail && detail.assignments.length > 0 ? detail.assignments[detail.assignments.length - 1] : null;
    } else if (report.workerId) {
      const actives = this.deps.router.listActiveAssignments().filter((a) => a.workerId === report.workerId);
      assignment = actives.length > 0 ? actives[actives.length - 1] : null;
    }

    if (!assignment) {
      return this.deps.router.onWorkerReport(report);
    }
    const ticket = this.deps.router.getTicket(assignment.ticketId);
    if (!ticket) {
      return this.deps.router.onWorkerReport(report);
    }

    const workspace = this.deps.resolveWorkerWorkspace
      ? this.deps.resolveWorkerWorkspace(assignment.workerId, assignment)
      : { cwd: assignment.worktreePath, remoteMachineId: null };
    if (!workspace.cwd && assignment.worktreePath) workspace.cwd = assignment.worktreePath;

    // 1) Always capture delivery snapshot (diff + branch/worktree metadata)
    const delivery = await this.captureDelivery(ticket.id, assignment.id, workspace);

    // 2) Resolve Verify-on-Stop commands
    const cfg = this.deps.getVerifyConfig?.() ?? {};
    const resolved = workspace.remoteMachineId
      ? {
          active: cfg.enabled !== false && cfg.mode !== 'off',
          commands: (cfg.commands ?? []).map((s) => s.trim()).filter(Boolean),
          mode: (cfg.enabled === false || cfg.mode === 'off' ? 'off' : (cfg.mode ?? 'auto')) as 'auto' | 'custom' | 'off'
        }
      : resolveVerifyCommands(workspace.cwd, cfg);

    // On remote machines in `auto` mode with no explicit commands, pass `['__AUTO__']` sentinel
    // so the remote daemon / SSH runner auto-detects project scripts on the remote filesystem!
    const commandsToRun = workspace.remoteMachineId && resolved.active && resolved.commands.length === 0 && resolved.mode === 'auto'
      ? ['__AUTO__']
      : resolved.commands;

    if (!resolved.active || commandsToRun.length === 0) {
      const settled = this.deps.router.onWorkerReport(report);
      return { ...settled, verified: true, delivery };
    }

    // 3) Run verification
    const timeoutMs = cfg.timeoutMs ?? DEFAULT_VERIFY_TIMEOUT_MS;
    const results = await this.executeVerification(workspace, commandsToRun, timeoutMs);

    // If remote `__AUTO__` returned 0 detected commands, treat as no verifiable suite -> allow close
    if (results.length === 0) {
      const settled = this.deps.router.onWorkerReport(report);
      return { ...settled, verified: true, delivery };
    }

    const priorFails = db
      ? Number((db.prepare(
          'SELECT COUNT(*) AS cnt FROM ticket_verifications WHERE ticket_id = ? AND assignment_id = ? AND passed = 0'
        ).get(ticket.id, assignment.id) as { cnt?: number } | undefined)?.cnt ?? 0)
      : 0;

    const { passed, summary, digest } = summarizeVerification(results);
    const ts = report.now ?? this.now();
    const maxBounces = Math.max(0, cfg.maxBounces ?? DEFAULT_MAX_BOUNCES);
    const bounceCount = passed ? priorFails : priorFails + 1;

    const verification = this.saveVerification({
      id: `ver-${randomUUID().slice(0, 8)}`,
      ticketId: ticket.id,
      assignmentId: assignment.id,
      workerId: assignment.workerId,
      workspaceCwd: workspace.cwd,
      remoteMachineId: workspace.remoteMachineId,
      passed,
      summary,
      results,
      bounceCount,
      createdAt: ts
    });

    if (passed) {
      const settled = this.deps.router.onWorkerReport(report);
      return { ...settled, verified: true, verification, delivery };
    }

    // Verification FAILED!
    if (bounceCount <= maxBounces) {
      // Bounce back to the Worker without closing the ticket!
      if (db) {
        db.transaction(() => {
          db.prepare('UPDATE assignments SET last_heartbeat_at = ? WHERE id = ?').run(ts, assignment!.id);
          db.prepare('UPDATE tickets SET last_error = ?, updated_at = ? WHERE id = ?')
            .run(`[Verify-on-Stop ${bounceCount}/${maxBounces}] ${summary}`, ts, ticket.id);
        })();
      }
      await this.deps.onBounceToWorker?.({
        workerId: assignment.workerId,
        ticket,
        assignment,
        verification,
        bounceCount,
        maxBounces,
        digest
      });
      this.deps.onChanged?.();
      return {
        ok: false,
        verified: false,
        bounced: true,
        bounceCount,
        maxBounces,
        verification,
        delivery,
        ticket: this.deps.router.getTicket(ticket.id) ?? ticket,
        assignment: this.deps.router.getAssignment(assignment.id) ?? assignment,
        error: `Verify-on-Stop failed (${bounceCount}/${maxBounces}): ${summary}\n\n${digest}`
      };
    }

    // Bounce limit exhausted -> escalate to `blocked` so it lands in Attention / AskMeTab
    const escalated = this.deps.router.onWorkerReport({
      ...report,
      state: 'blocked',
      question: `[Verify-on-Stop failed after ${bounceCount} attempts] ${summary}\n\n${digest}`
    });
    this.deps.onChanged?.();
    return {
      ok: false,
      verified: false,
      bounced: false,
      escalated: true,
      bounceCount,
      maxBounces,
      verification,
      delivery,
      ticket: escalated.ticket,
      assignment: escalated.assignment,
      outboxId: escalated.outboxId,
      error: `Verify-on-Stop failed after ${bounceCount} attempts and escalated to Attention: ${summary}`
    };
  }

  // ─── Manual Operator Actions (TaskDetailOverlay / AskMeTab) ───────────────

  async rerunVerification(ticketId: string, customCommands?: string[]): Promise<VerifyDeliveryActionResult> {
    const { ticket, assignment, workspace } = this.resolveTicketContext(ticketId);
    if (!ticket) return { ok: false, error: `Ticket not found: ${ticketId}` };
    if (!workspace.cwd) return { ok: false, error: 'No workspace directory recorded for this ticket' };

    const cfg = this.deps.getVerifyConfig?.() ?? {};
    const resolved = workspace.remoteMachineId
      ? {
          active: true,
          commands: customCommands?.length
            ? customCommands
            : ((cfg.commands ?? []).length > 0 ? cfg.commands! : ['__AUTO__'])
        }
      : resolveVerifyCommands(workspace.cwd, { ...cfg, enabled: true, mode: cfg.mode === 'off' ? 'auto' : cfg.mode }, customCommands);

    if (resolved.commands.length === 0) {
      return { ok: false, error: 'No verification commands configured or auto-detected for this workspace' };
    }

    const delivery = await this.captureDelivery(ticket.id, assignment?.id ?? null, workspace);
    const results = await this.executeVerification(workspace, resolved.commands, cfg.timeoutMs ?? DEFAULT_VERIFY_TIMEOUT_MS);
    if (results.length === 0) {
      return { ok: false, delivery, error: 'No verification commands detected in workspace' };
    }
    const { passed, summary } = summarizeVerification(results);
    const verification = this.saveVerification({
      id: `ver-${randomUUID().slice(0, 8)}`,
      ticketId: ticket.id,
      assignmentId: assignment?.id ?? null,
      workerId: assignment?.workerId ?? null,
      workspaceCwd: workspace.cwd,
      remoteMachineId: workspace.remoteMachineId,
      passed,
      summary,
      results,
      bounceCount: 0,
      createdAt: this.now()
    });
    this.deps.onChanged?.();
    return { ok: true, verification, delivery };
  }

  async refreshDelivery(ticketId: string): Promise<VerifyDeliveryActionResult> {
    const { ticket, assignment, workspace } = this.resolveTicketContext(ticketId);
    if (!ticket) return { ok: false, error: `Ticket not found: ${ticketId}` };
    const delivery = await this.captureDelivery(ticket.id, assignment?.id ?? null, workspace);
    this.deps.onChanged?.();
    return { ok: true, delivery };
  }

  async mergeWorktree(ticketId: string): Promise<VerifyDeliveryActionResult> {
    const { ticket, assignment, workspace } = this.resolveTicketContext(ticketId);
    if (!ticket) return { ok: false, error: `Ticket not found: ${ticketId}` };
    if (workspace.remoteMachineId) {
      return { ok: false, error: 'One-click local worktree merge is only available for local worktrees; use Push & Create PR for remote workspaces' };
    }
    const delivery = await this.captureDelivery(ticket.id, assignment?.id ?? null, workspace);
    if (!delivery) return { ok: false, error: 'No delivery snapshot available for this ticket' };

    const res = await mergeLocalWorktree(delivery, `feat(${ticket.id}): ${ticket.title}`);
    if (!res.ok) {
      return { ok: false, delivery, conflicts: res.conflicts, error: res.error };
    }
    const updated = this.saveDelivery({
      ...delivery,
      dirty: false,
      mergedAt: this.now(),
      mergeCommit: res.mergeCommit ?? null,
      updatedAt: this.now()
    });
    this.deps.onChanged?.();
    return { ok: true, delivery: updated, merged: true, mergeCommit: res.mergeCommit ?? null };
  }

  async createPr(
    ticketId: string,
    opts: { title?: string; body?: string; baseBranch?: string } = {}
  ): Promise<VerifyDeliveryActionResult> {
    const { ticket, assignment, workspace } = this.resolveTicketContext(ticketId);
    if (!ticket) return { ok: false, error: `Ticket not found: ${ticketId}` };
    if (workspace.remoteMachineId) {
      return { ok: false, error: 'Remote PR creation is not supported directly from local git; push from the remote worker or run local checkout' };
    }
    const delivery = await this.captureDelivery(ticket.id, assignment?.id ?? null, workspace);
    if (!delivery) return { ok: false, error: 'No delivery snapshot available for this ticket' };

    const latestVer = this.listVerifications(ticket.id, 1)[0];
    const verSummary = latestVer
      ? `\n\n### Verification\n- Status: ${latestVer.passed ? 'PASSED' : 'FAILED'} (${latestVer.summary})`
      : '';
    const title = (opts.title?.trim() || `[${ticket.id}] ${ticket.title}`).slice(0, 120);
    const body = opts.body?.trim()
      || `${ticket.resultSummary || ticket.body}${verSummary}`;

    const res = await pushAndCreateLocalPr(delivery, {
      title,
      body,
      baseBranch: opts.baseBranch,
      githubToken: this.deps.getGitHubToken?.(),
      fetchImpl: this.deps.fetchImpl
    });
    if (!res.ok) {
      return { ok: false, delivery, error: res.error };
    }
    const updated = this.saveDelivery({
      ...delivery,
      dirty: false,
      prUrl: res.prUrl ?? null,
      updatedAt: this.now()
    });
    this.deps.onChanged?.();
    return { ok: true, delivery: updated, prUrl: res.prUrl ?? null };
  }

  async rejectAndRework(
    ticketId: string,
    opts: { feedback: string; engine?: string }
  ): Promise<{ ok: boolean; ticket?: TicketRow; assignment?: AssignmentRow; deliveredDirect?: boolean; error?: string }> {
    const feedback = (opts.feedback ?? '').trim();
    if (!feedback) return { ok: false, error: 'Rejection feedback is required' };
    const { ticket, assignment } = this.resolveTicketContext(ticketId);
    if (!ticket) return { ok: false, error: `Ticket not found: ${ticketId}` };

    const db = this.getDb();
    const ts = this.now();

    // If no engine switch requested and the original worker is alive, deliver directly & reopen ticket/assignment
    if (!opts.engine && assignment && this.deps.onRejectReworkToWorker) {
      const sentDirect = await this.deps.onRejectReworkToWorker({
        workerId: assignment.workerId,
        ticket,
        assignment,
        feedback
      });
      if (sentDirect && db) {
        db.transaction(() => {
          db.prepare(
            "UPDATE assignments SET status = 'running', ended_at = NULL, last_heartbeat_at = ? WHERE id = ?"
          ).run(ts, assignment.id);
          db.prepare(
            "UPDATE tickets SET status = 'assigned', current_assignment_id = ?, last_error = ?, updated_at = ? WHERE id = ?"
          ).run(assignment.id, `Operator requested rework: ${feedback}`, ts, ticket.id);
          if (ticket.threadId) {
            db.prepare(
              'UPDATE threads SET subscribed_worker_id = ?, active_assignment_id = ?, updated_at = ? WHERE thread_id = ?'
            ).run(assignment.workerId, assignment.id, ts, ticket.threadId);
          }
        })();
        this.deps.onChanged?.();
        return {
          ok: true,
          deliveredDirect: true,
          ticket: this.deps.router.getTicket(ticket.id) ?? ticket,
          assignment: this.deps.router.getAssignment(assignment.id) ?? assignment
        };
      }
    }

    // Otherwise redispatch a fresh assignment attempt with the operator's feedback prepended
    const re = await this.deps.router.redispatchTicket(ticket.id, {
      reason: `Operator rejected delivery & requested rework: ${feedback}`,
      engine: opts.engine,
      now: ts
    });
    return { ...re, deliveredDirect: false };
  }
}
