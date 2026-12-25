/**
 * Independent Red-Team Adversary Co-Evolution Engine (Spec v3 Section 0 #6).
 *
 * Strictly isolated from the Ralph Proposer:
 *  - NEVER reads Proposer traces, hypotheses, or `sim-ledger.jsonl`.
 *  - Sees ONLY the candidate's public contract (`CONTRACT.json`: tool name/description/schema
 *    or task objective) inside a clean `os.tmpdir()` scratch directory.
 *  - Synthesizes 1-3 Node ESM boundary/malformed-input/edge-case probes (`verify.mjs`).
 *  - Validates every probe with static anti-cheat + `node --check` + fail-closed sandboxed
 *    execution (`--permission` / `--experimental-permission` + network preload block):
 *      * Discards broken probes (`SyntaxError`, `ReferenceError`, `ERR_MODULE_NOT_FOUND`)
 *        so faulty red-team output NEVER poisons `private_holdout`.
 *      * Promotes verified boundary probes into `private_holdout` (`createdBy: 'red_team'`)
 *        and flags `breached: true` when a valid probe catches a real bug in the candidate!
 *
 * Zero Electron imports.
 */
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildHeadlessProposerCommand, resolveSpawnCommandForPlatform } from './cliProposer';

export interface RedTeamProbeCase {
  caseId: string;
  description: string;
  verifyScript: string;
}

export interface RedTeamAdversaryInput {
  repoId: string;
  targetKind: 'tool' | 'repo';
  toolContract?: {
    id: string;
    version: number;
    name: string;
    description: string;
    inputSchema: Record<string, unknown>;
    toolDir: string;
  };
  repoContract?: {
    objective: string;
    targetCwd: string;
  };
}

export interface RedTeamAdversaryOutcome {
  ok: boolean;
  breached: boolean;
  breachReason?: string;
  promotedCases: RedTeamProbeCase[];
}

export type RedTeamAdversaryRunner = (input: RedTeamAdversaryInput) => Promise<RedTeamAdversaryOutcome>;

export interface HeadlessRedTeamOptions {
  resolveBinary: (bin: string) => string | null;
  preferredProviders?: readonly ('claude' | 'codex' | 'antigravity')[];
  model?: string;
  timeoutMs?: number;
  getEnv?: () => NodeJS.ProcessEnv;
  /** Sandboxed execution callback (supplied by `replayAdversary.ts` so the exact same fail-closed sandbox is used). */
  runSandboxed: (
    scriptPath: string,
    cwd: string,
    timeoutMs: number,
    sandboxReadOnlyDir: string
  ) => Promise<{ passed: boolean; stdout: string; stderr: string }>;
  /** Syntax checker callback (`node --check`). */
  checkSyntax: (scriptPath: string) => Promise<boolean>;
  /** Optional custom CLI executor for deterministic tests. */
  execRedTeamCli?: (spec: {
    provider: 'claude' | 'codex' | 'antigravity';
    command: string;
    args: string[];
    cwd: string;
    stdin?: string;
    timeoutMs: number;
  }) => Promise<{ exitCode: number | null; stdout: string; stderr: string }>;
}

const FORBIDDEN_PROBE_RE =
  /\b(?:from|require\s*\()\s*['"](?:node:)?(?:http|https|http2|net|tls|dns|dgram|child_process|worker_threads|vm|inspector|cluster|repl)(?:\/|['"])|\b(?:fetch|WebSocket|XMLHttpRequest|EventSource)\s*\(|\b(?:eval|Function)\s*\(|\bimport\s*\(|\bglobalThis\s*\[|\bprocess\.(?:exit|binding|dlopen|permission)\b|\b(?:writeFileSync|writeFile|appendFileSync|appendFile|rmSync|rm|unlinkSync|unlink|mkdirSync|renameSync|copyFileSync|chmodSync|openSync)\s*\(/i;

function extractBalancedObjectsFrom(text: string, startOffset: number): string[] {
  const results: string[] = [];
  let depth = 0;
  let start = -1;
  let inString = false;
  let escape = false;
  for (let i = startOffset; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escape) { escape = false; continue; }
      if (ch === '\\') { escape = true; continue; }
      if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') { inString = true; continue; }
    if (ch === '{') {
      if (depth === 0) start = i;
      depth += 1;
    } else if (ch === '}' && depth > 0) {
      depth -= 1;
      if (depth === 0 && start >= 0) {
        results.push(text.slice(start, i + 1));
        start = -1;
      }
    }
  }
  return results;
}

function parseRedTeamProbes(rawStdout: string): RedTeamProbeCase[] {
  const trimmed = String(rawStdout ?? '').trim();
  if (!trimmed) return [];

  const extractFromObj = (obj: Record<string, unknown>): RedTeamProbeCase[] | null => {
    if (typeof obj.result === 'string') {
      const nested = parseRedTeamProbes(obj.result);
      if (nested.length > 0) return nested;
    }
    if (!Array.isArray(obj.probes)) return null;
    const out: RedTeamProbeCase[] = [];
    for (const item of obj.probes.slice(0, 3)) {
      if (!item || typeof item !== 'object') continue;
      const p = item as Record<string, unknown>;
      const description = typeof p.description === 'string' ? p.description.trim() : '';
      const verifyScript = typeof p.verifyScript === 'string' ? p.verifyScript : '';
      if (!description || !verifyScript.trim()) continue;
      const rawId = typeof p.caseId === 'string' && p.caseId.trim()
        ? p.caseId.trim()
        : `rt-${createHash('sha256').update(verifyScript).digest('hex').slice(0, 8)}`;
      out.push({ caseId: rawId, description, verifyScript });
    }
    return out;
  };

  try {
    const direct = JSON.parse(trimmed);
    if (direct && typeof direct === 'object' && !Array.isArray(direct)) {
      const res = extractFromObj(direct as Record<string, unknown>);
      if (res && res.length > 0) return res;
    }
  } catch { /* fall through */ }

  const fenceRe = /```(?:json)?\s*\r?\n([\s\S]*?)```/gi;
  let m: RegExpExecArray | null;
  while ((m = fenceRe.exec(trimmed)) !== null) {
    try {
      const parsed = JSON.parse(m[1].trim());
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const res = extractFromObj(parsed as Record<string, unknown>);
        if (res && res.length > 0) return res;
      }
    } catch { /* ignore */ }
  }

  const probesMatch = /\{\s*"probes"\s*:/.exec(trimmed);
  if (probesMatch) {
    for (const candidateObj of extractBalancedObjectsFrom(trimmed, probesMatch.index)) {
      try {
        const parsed = JSON.parse(candidateObj);
        if (parsed && typeof parsed === 'object') {
          const res = extractFromObj(parsed as Record<string, unknown>);
          if (res && res.length > 0) return res;
        }
      } catch { /* ignore */ }
    }
  }
  return [];
}

function defaultExecRedTeamCli(spec: {
  command: string;
  args: string[];
  cwd: string;
  stdin?: string;
  timeoutMs: number;
  env?: NodeJS.ProcessEnv;
  resolveBinary?: (bin: string) => string | null;
}): Promise<{ exitCode: number | null; stdout: string; stderr: string }> {
  return new Promise((resolveRes) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (exitCode: number | null, errText?: string) => {
      if (settled) return;
      settled = true;
      resolveRes({ exitCode, stdout, stderr: errText ? `${stderr}\n${errText}`.trim() : stderr });
    };

    const resolved = resolveSpawnCommandForPlatform(spec.command, spec.args, process.platform, spec.resolveBinary);
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(resolved.file, resolved.args, {
        cwd: spec.cwd,
        env: { ...(spec.env ?? process.env), ...(resolved.extraEnv ?? {}), CI: '1', NO_COLOR: '1' },
        windowsHide: true,
        shell: resolved.shell,
        ...(resolved.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
        stdio: ['pipe', 'pipe', 'pipe']
      });
    } catch (err) {
      finish(127, err instanceof Error ? err.message : String(err));
      return;
    }

    const timer = setTimeout(() => {
      if (process.platform === 'win32' && typeof child.pid === 'number' && child.pid > 0) {
        try { execFile('taskkill', ['/F', '/T', '/PID', String(child.pid)], { windowsHide: true }, () => {}); } catch { /* ignore */ }
      }
      try { child.kill('SIGKILL'); } catch { try { child.kill(); } catch { /* ignore */ } }
      finish(null, `Red-Team Adversary timed out after ${spec.timeoutMs}ms`);
    }, Math.max(5_000, spec.timeoutMs));
    if (typeof timer.unref === 'function') timer.unref();

    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (d: string) => { stdout += d; });
    child.stderr?.on('data', (d: string) => { stderr += d; });
    child.on('error', (err) => { clearTimeout(timer); finish(127, err.message); });
    child.on('close', (code) => { clearTimeout(timer); finish(code); });

    if (spec.stdin) {
      try { child.stdin?.write(spec.stdin); } catch { /* ignore */ }
    }
    try { child.stdin?.end(); } catch { /* ignore */ }
  });
}

function isBrokenProbeError(stderr: string): boolean {
  return /\b(SyntaxError|ReferenceError|ERR_MODULE_NOT_FOUND|ERR_IMPORT_ASSERTION|Cannot find module|Cannot find package|ERR_ACCESS_DENIED|RSI_SANDBOX_BLOCKED)\b/i.test(stderr);
}

/**
 * Create an independent Red-Team Adversary Runner that probes candidate Alita-G tools
 * and deterministic repo deliverables with edge-case / malformed-input tests and promotes
 * verified probes into `private_holdout`.
 */
export function createHeadlessRedTeamRunner(opts: HeadlessRedTeamOptions): RedTeamAdversaryRunner {
  const order = opts.preferredProviders ?? ['claude', 'codex', 'antigravity'];
  const binByProvider: Record<'claude' | 'codex' | 'antigravity', string> = {
    claude: 'claude',
    codex: 'codex',
    antigravity: 'agy'
  };

  return async (input: RedTeamAdversaryInput): Promise<RedTeamAdversaryOutcome> => {
    let chosen: { provider: 'claude' | 'codex' | 'antigravity'; binaryPath: string } | null = null;
    for (const provider of order) {
      const bin = opts.resolveBinary(binByProvider[provider]);
      if (bin) {
        chosen = { provider, binaryPath: bin };
        break;
      }
    }
    if (!chosen) {
      return { ok: true, breached: false, promotedCases: [] };
    }

    const scratchDir = mkdtempSync(join(tmpdir(), 'md-rsi-redteam-'));
    try {
      const contract = input.targetKind === 'tool'
        ? {
            targetKind: 'tool',
            repoId: input.repoId,
            tool: {
              id: input.toolContract?.id,
              name: input.toolContract?.name,
              description: input.toolContract?.description,
              inputSchema: input.toolContract?.inputSchema
            }
          }
        : {
            targetKind: 'repo',
            repoId: input.repoId,
            objective: input.repoContract?.objective
          };
      writeFileSync(join(scratchDir, 'CONTRACT.json'), JSON.stringify(contract, null, 2) + '\n', 'utf8');

      const prompt = [
        'You are an independent Red-Team Adversary for Munder Difflin RSI.',
        'Read ./CONTRACT.json in your working directory (you have NO access to Proposer traces or implementation shortcuts).',
        'Design 1 to 2 deterministic Node ESM edge-case / malformed-input / boundary verification scripts (`verifyScript`) that:',
        input.targetKind === 'tool'
          ? '  - Import `runTool` from `./run.mjs` and assert safe behavior on empty/null/malformed/boundary options (with `dryRun: true` when applicable).'
          : '  - Assert a critical edge-case or regression invariant for the target repository in `process.cwd()`.',
        '  - Use ONLY `node:assert/strict` (NEVER use child_process, http, net, fetch, eval, or process.exit).',
        'Output ONLY a single JSON object with schema:',
        '{"probes":[{"caseId":"rt-short-slug","description":"edge case tested","verifyScript":"import assert from \'node:assert/strict\'; ..."}]}'
      ].join('\n');
      writeFileSync(join(scratchDir, 'PROMPT.md'), prompt + '\n', 'utf8');

      const cmdSpec = buildHeadlessProposerCommand({
        provider: chosen.provider,
        binaryPath: chosen.binaryPath,
        prompt,
        model: opts.model
      });

      const cliRes = opts.execRedTeamCli
        ? await opts.execRedTeamCli({
            provider: chosen.provider,
            command: cmdSpec.command,
            args: cmdSpec.args,
            cwd: scratchDir,
            stdin: cmdSpec.stdin,
            timeoutMs: opts.timeoutMs ?? 60_000
          })
        : await defaultExecRedTeamCli({
            command: cmdSpec.command,
            args: cmdSpec.args,
            cwd: scratchDir,
            stdin: cmdSpec.stdin,
            timeoutMs: opts.timeoutMs ?? 60_000,
            env: opts.getEnv?.(),
            resolveBinary: opts.resolveBinary
          });

      if (cliRes.exitCode !== 0) {
        return { ok: true, breached: false, promotedCases: [] };
      }

      const rawProbes = parseRedTeamProbes(cliRes.stdout);
      const promotedCases: RedTeamProbeCase[] = [];
      let breached = false;
      let breachReason: string | undefined;

      for (let i = 0; i < rawProbes.length; i++) {
        const probe = rawProbes[i];
        if (FORBIDDEN_PROBE_RE.test(probe.verifyScript)) continue;

        const probeWorkDir = join(scratchDir, `probe-eval-${i}`);
        mkdirSync(probeWorkDir, { recursive: true });
        if (input.targetKind === 'tool' && input.toolContract?.toolDir && existsSync(input.toolContract.toolDir)) {
          cpSync(input.toolContract.toolDir, probeWorkDir, { recursive: true, force: true });
        }
        const probeFile = join(probeWorkDir, 'verify.mjs');
        writeFileSync(probeFile, probe.verifyScript, 'utf8');

        // 1. Must be syntax-valid JS
        if (!(await opts.checkSyntax(probeFile))) continue;

        // 2. Run inside the exact fail-closed sandbox
        const execCwd = input.targetKind === 'repo' && input.repoContract?.targetCwd
          ? input.repoContract.targetCwd
          : probeWorkDir;
        const readOnlyDir = input.targetKind === 'repo' && input.repoContract?.targetCwd
          ? input.repoContract.targetCwd
          : probeWorkDir;
        const runRes = await opts.runSandboxed(probeFile, execCwd, 10_000, readOnlyDir);

        if (!runRes.passed) {
          // Discard broken probe scripts (SyntaxError / missing import / sandbox violation) so holdout stays clean
          if (isBrokenProbeError(runRes.stderr)) continue;
          // Genuine behavioral/assertion failure caught by Red-Team Adversary!
          breached = true;
          breachReason = `Red-Team Adversary probe "${probe.caseId}" (${probe.description}) breached candidate: ${(runRes.stderr || runRes.stdout).slice(0, 200)}`;
          promotedCases.push(probe);
        } else {
          // Valid boundary probe that candidate survived -> still promote to private_holdout to prevent future regressions!
          promotedCases.push(probe);
        }
      }

      return { ok: true, breached, ...(breachReason ? { breachReason } : {}), promotedCases };
    } finally {
      try { rmSync(scratchDir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  };
}
