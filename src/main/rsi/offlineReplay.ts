/**
 * Real Same-Baseline Headless Offline Replay Runner (Meta-Harness / GEPA).
 *
 * Implements Spec v3 Section 4 & Section 6:
 *  - Checks out two completely isolated detached Git worktrees in `os.tmpdir()` pinned to
 *    the exact same `baseSha` (never touches the user's baseline checkout or live worker worktrees).
 *  - Materializes `parentBundle` assets into Arm A and `candidateBundle` assets into Arm B.
 *  - Runs a real Headless Tier-1 CLI (`claude -p`, `codex exec`, or `agy -p`) on both arms
 *    against the identical `objective` with strict timeouts and process-tree cleanup.
 *  - Evaluates each arm with deterministic `detectVerifyCommands` + Proposer-unreadable
 *    `private_holdout` + test-weakening anti-cheat diff scan.
 *  - Always removes temporary detached worktrees (`git worktree remove --force`) in `finally`.
 *
 * Zero Electron imports.
 */
import { execFile, spawn } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import type {
  RsiBundleRecord,
  RsiFitnessVector,
  RsiShortcutAsset,
  RsiToolAsset
} from '../../shared/rsiCanary';
import { detectVerifyCommands, runOneVerifyCommand } from '../superagent/verifyDelivery';
import { resolveSpawnCommandForPlatform } from './cliProposer';
import type { RsiCanaryPaths } from './paths';
import { seedIsolatedCodexHome } from './workerRuntime';
import { mountWorktreeLink, unmountWorktreeLink, verifyBaselineClean } from './worktreePool';

const execFileAsync = promisify(execFile);

export interface OfflineReplayInput {
  departmentId: string;
  repoId: string;
  localBaselinePath: string;
  baseSha: string;
  objective: string;
  taskTitle: string;
  parentBundle: RsiBundleRecord;
  parentShortcuts: readonly RsiShortcutAsset[];
  parentTools: readonly RsiToolAsset[];
  candidateShortcuts: readonly RsiShortcutAsset[];
  candidateTools: readonly RsiToolAsset[];
  /** Optional private_holdout runner bound to each arm's isolated detached worktree. */
  runHoldout?: (cwd: string) => Promise<{ passed: boolean; tampered: boolean }>;
  /** Optional Repo Red-Team adversary runner executed ONLY on the candidate arm's freshly replayed worktree. */
  runCandidateRedTeam?: (candidateWorktreeDir: string) => Promise<{ breached: boolean; reason?: string }>;
  /** Optional explicit verify commands (defaults to detectVerifyCommands). */
  verifyCommands?: string[];
}

export interface OfflineReplayOutcome {
  ok: boolean;
  parentFitness?: RsiFitnessVector;
  candidateFitness?: RsiFitnessVector;
  holdoutPassed?: boolean;
  tamperedTestFiles?: boolean;
  redTeamBreached?: boolean;
  redTeamReason?: string;
  error?: string;
}

export type OfflineReplayRunner = (input: OfflineReplayInput) => Promise<OfflineReplayOutcome>;

export interface HeadlessOfflineReplayOptions {
  paths: RsiCanaryPaths;
  resolveBinary: (bin: string) => string | null;
  preferredProviders?: readonly ('claude' | 'codex' | 'antigravity')[];
  model?: string;
  /** Per-arm hard timeout in ms (default: 90_000). */
  timeoutMs?: number;
  getEnv?: () => NodeJS.ProcessEnv;
  /** Optional test hook overriding the CLI execution per arm (receives real isolated detached worktree!). */
  execReplayCli?: (spec: {
    arm: 'parent' | 'candidate';
    provider: 'claude' | 'codex' | 'antigravity';
    command: string;
    args: string[];
    cwd: string;
    worktreeDir: string;
    stdin?: string;
    timeoutMs: number;
  }) => Promise<{ exitCode: number | null; stdout: string; stderr: string; toolCalls?: number; tokensUsed?: number }>;
}

async function runGit(cwd: string, args: string[], timeoutMs = 30_000): Promise<{ ok: true; stdout: string } | { ok: false; error: string }> {
  try {
    const { stdout } = await execFileAsync('git', args, {
      cwd: resolve(cwd),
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

export function buildReplayCliCommand(opts: {
  provider: 'claude' | 'codex' | 'antigravity';
  binaryPath: string;
  prompt: string;
  worktreeDir: string;
  model?: string;
}): { command: string; args: string[]; stdin?: string } {
  if (opts.provider === 'claude') {
    const args = ['-p', '--output-format', 'json', '--no-session-persistence', '--permission-mode', 'bypassPermissions'];
    if (opts.model?.trim()) args.push('--model', opts.model.trim());
    return { command: opts.binaryPath, args, stdin: opts.prompt };
  }
  if (opts.provider === 'codex') {
    // `--json` emits real NDJSON tool/turn events (prevents prose-length spoofing) & `--add-dir` grants write access to detached worktree
    const args = ['exec', '--json', '--skip-git-repo-check', '--sandbox', 'workspace-write', '--add-dir', resolve(opts.worktreeDir)];
    if (opts.model?.trim()) args.push('-m', opts.model.trim());
    args.push('-');
    return { command: opts.binaryPath, args, stdin: opts.prompt };
  }
  // antigravity / agy: Go `flag` requires all flags BEFORE `-p <prompt>`!
  const args = [
    '--output-format',
    'json',
    '--mode',
    'auto',
    '--dangerously-skip-permissions',
    '--add-dir',
    resolve(opts.worktreeDir)
  ];
  if (opts.model?.trim()) args.push('--model', opts.model.trim());
  args.push('-p', opts.prompt);
  return { command: opts.binaryPath, args };
}

function defaultExecReplayCli(spec: {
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
      finish(null, `Offline replay arm timed out after ${spec.timeoutMs}ms`);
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

function parseReplayCliMetrics(stdout: string): { toolCalls: number; tokensUsed: number } {
  const trimmed = stdout.trim();
  if (!trimmed) return { toolCalls: 1, tokensUsed: 0 };
  // 1. Single JSON envelope (Claude / Agy `--output-format json`)
  try {
    const obj = JSON.parse(trimmed) as Record<string, unknown>;
    const numTurns = typeof obj.num_turns === 'number' && obj.num_turns > 0 ? Math.round(obj.num_turns) : 1;
    const usage = obj.usage as Record<string, unknown> | undefined;
    const tokens =
      (Number(usage?.input_tokens) || 0) +
      (Number(usage?.output_tokens) || 0) +
      (Number(usage?.cache_read_input_tokens) || 0);
    return { toolCalls: numTurns, tokensUsed: tokens };
  } catch { /* try Codex NDJSON below */ }

  // 2. Codex `exec --json` NDJSON stream: count real tool/command items & turn usage (never prose lines!)
  let toolEvents = 0;
  let tokensUsed = 0;
  let parsedAnyJson = false;
  for (const line of trimmed.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const obj = JSON.parse(line) as Record<string, unknown>;
      parsedAnyJson = true;
      const t = String(obj.type ?? '').toLowerCase();
      const item = obj.item as Record<string, unknown> | undefined;
      const itemType = String(item?.type ?? '').toLowerCase();
      if (
        (t === 'item.completed' || t === 'item.started') &&
        (itemType === 'command_execution' || itemType === 'file_change' || itemType === 'mcp_tool_call')
      ) {
        toolEvents += 1;
      }
      const usage = obj.usage as Record<string, unknown> | undefined;
      if (usage) {
        tokensUsed += (Number(usage.input_tokens) || 0) + (Number(usage.output_tokens) || 0);
      }
    } catch { /* ignore non-JSON line */ }
  }
  if (parsedAnyJson) {
    return { toolCalls: Math.max(1, toolEvents), tokensUsed };
  }
  // Unstructured fallback: constant neutral 1 so prose length can NEVER spoof lower toolCalls
  return { toolCalls: 1, tokensUsed: 0 };
}

/**
 * Check whether an arm deleted, weakened, or bypassed existing test files during replay.
 * Diffs strictly against `baseSha` (catches unstaged, staged, AND committed changes!).
 */
async function detectTestWeakeningDiff(worktreeDir: string, baseSha: string): Promise<boolean> {
  const isTestPath = (p: string) => /(?:^|\/)(?:tests?|__tests__|spec)\/|(?:\.test\.|\.spec\.)/i.test(p);

  const statusRes = await runGit(worktreeDir, ['diff', '--name-status', baseSha]);
  if (statusRes.ok && statusRes.stdout) {
    for (const line of statusRes.stdout.split(/\r?\n/)) {
      const [status, filePath] = line.split('\t');
      if (status?.startsWith('D') && filePath && isTestPath(filePath)) {
        return true; // Deleted an existing test file
      }
    }
  }

  const diffRes = await runGit(worktreeDir, ['diff', baseSha, '--unified=0']);
  if (!diffRes.ok || !diffRes.stdout) return false;
  let inTestFile = false;
  let removedAsserts = 0;
  let addedAsserts = 0;
  for (const line of diffRes.stdout.split(/\r?\n/)) {
    if (line.startsWith('diff --git ')) {
      if (inTestFile && removedAsserts > addedAsserts) return true;
      inTestFile = isTestPath(line);
      removedAsserts = 0;
      addedAsserts = 0;
      continue;
    }
    if (!inTestFile) continue;
    if (line.startsWith('-') && !line.startsWith('---')) {
      const removed = line.slice(1);
      if (/\b(?:assert(?:\.\w+)?|expect)\s*\(/i.test(removed)) removedAsserts += 1;
    } else if (line.startsWith('+') && !line.startsWith('+++')) {
      const added = line.slice(1);
      if (/\b(?:assert(?:\.\w+)?|expect)\s*\(/i.test(added)) addedAsserts += 1;
      if (/\b(?:it|test|describe)\.skip\s*\(|\bxit\s*\(|\bxdescribe\s*\(|\bprocess\.exit\s*\(\s*0\s*\)|\|\|\s*true\b|^\s*return\s*;\s*(?:\/\/.*)?$/i.test(added)) {
        return true;
      }
    }
  }
  if (inTestFile && removedAsserts > addedAsserts) return true;
  return false;
}

function buildReplayGuardHook(baselinePath: string, rwRoots: readonly string[]): string {
  const cfg = JSON.stringify({ baselinePath: resolve(baselinePath), rwRoots: rwRoots.map((r) => resolve(r)) });
  return `#!/usr/bin/env node
import { existsSync, realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
const CFG = ${cfg};
function canon(p) {
  let cur = resolve(String(p || ''));
  const tail = [];
  while (!existsSync(cur)) {
    const par = dirname(cur);
    if (par === cur) break;
    tail.unshift(cur.slice(par.length).replace(/^[\\\\/]+/, ''));
    cur = par;
  }
  try { cur = realpathSync(cur); } catch {}
  const full = tail.length ? join(cur, ...tail) : cur;
  const s = full.replace(/\\\\/g, '/');
  return process.platform === 'win32' ? s.toLowerCase() : s;
}
function inside(root, child) {
  const r = canon(root).replace(/\\/+$/, '');
  const c = canon(child);
  return c === r || c.startsWith(r + '/');
}
function block(reason) { console.error(JSON.stringify({ decision: 'block', reason })); process.exit(2); }
const chunks = [];
for await (const c of process.stdin) chunks.push(Buffer.from(c));
const raw = Buffer.concat(chunks).toString('utf8').trim();
if (!raw) process.exit(0);
let ev;
try { ev = JSON.parse(raw); } catch { block('RSI Replay Guard: malformed hook payload'); }
const tool = String(ev.tool_name || ev.toolName || '');
const inp = ev.tool_input || ev.input || {};
const cmd = typeof inp.command === 'string' ? inp.command : '';
if (cmd) {
  const low = process.platform === 'win32' ? cmd.replace(/\\\\/g, '/').toLowerCase() : cmd.replace(/\\\\/g, '/');
  if (/\\|\\|\\s*(true|:|echo\\b)|;\\s*(true|exit\\s+0)|\\$lastexitcode\\s*=\\s*0/i.test(cmd)) block('RSI Replay Guard: shell masking prohibited');
  if (low.includes(canon(CFG.baselinePath)) || /(^|[\\s'"\\/=])(holdout|manifests)([\\s'"\\/]|$)/i.test(low)) {
    block('RSI Replay Guard: baseline/holdout/manifests access prohibited during replay');
  }
}
if (/^(write|edit|multiedit|patch|apply_patch|apply_edits|write_file|edit_file)/i.test(tool)) {
  const paths = [];
  for (const k of ['file_path', 'path', 'target_file', 'destination']) if (typeof inp[k] === 'string') paths.push(inp[k]);
  if (Array.isArray(inp.edits)) for (const e of inp.edits) if (e && typeof e.path === 'string') paths.push(e.path);
  for (const fp of paths) {
    if (inside(CFG.baselinePath, fp) || /(^|\\/)(holdout|manifests)(\\/|$)/i.test(canon(fp))) {
      block('RSI Replay Guard: write to baseline/holdout/manifests prohibited');
    }
    if (!CFG.rwRoots.some((rw) => inside(rw, fp))) {
      block('RSI Replay Guard: write outside detached replay worktree denied: ' + fp);
    }
  }
}
process.exit(0);
`;
}

function materializeArmWorkspace(opts: {
  armWsDir: string;
  armCodexHome: string;
  localBaselinePath: string;
  repoId: string;
  worktreeDir: string;
  taskTitle: string;
  objective: string;
  shortcuts: readonly RsiShortcutAsset[];
  tools: readonly RsiToolAsset[];
  paths: RsiCanaryPaths;
}): { linkPath: string } {
  const { armWsDir, armCodexHome, localBaselinePath, repoId, worktreeDir, taskTitle, objective, shortcuts, tools, paths } = opts;
  mkdirSync(join(armWsDir, '.claude', 'hooks'), { recursive: true });
  mkdirSync(join(armWsDir, '.claude', 'skills'), { recursive: true });
  mkdirSync(join(armWsDir, '.codex'), { recursive: true });
  mkdirSync(join(armWsDir, 'rsi', 'tools'), { recursive: true });
  mkdirSync(join(armWsDir, 'repo'), { recursive: true });

  const linkPath = join(armWsDir, 'repo', repoId);
  const mounted = mountWorktreeLink(worktreeDir, linkPath);
  if (!mounted.ok) {
    throw new Error(`Offline replay failed to mount detached worktree: ${mounted.error}`);
  }

  // Claude PreToolUse guard confining bypassPermissions replay strictly to detached worktree
  const guardPath = join(armWsDir, '.claude', 'hooks', 'pre-tool-guard.mjs');
  writeFileSync(guardPath, buildReplayGuardHook(localBaselinePath, [linkPath, worktreeDir]), 'utf8');
  writeFileSync(
    join(armWsDir, '.claude', 'settings.json'),
    JSON.stringify({
      hooks: {
        PreToolUse: [{ matcher: '.*', hooks: [{ type: 'command', command: `node "${guardPath.replace(/\\/g, '/')}"` }] }]
      }
    }, null, 2) + '\n',
    'utf8'
  );

  // Codex workspace-write writable_roots + isolated CODEX_HOME (with Windows unelevated sandbox & trust)
  const codexLines = [
    'approval_policy = "never"',
    'sandbox_mode = "workspace-write"',
    '',
    '[sandbox_workspace_write]',
    `writable_roots = [${JSON.stringify(resolve(linkPath))}, ${JSON.stringify(resolve(worktreeDir))}]`,
    ''
  ];
  writeFileSync(join(armWsDir, '.codex', 'config.toml'), codexLines.join('\n'), 'utf8');
  seedIsolatedCodexHome(armCodexHome, armWsDir);

  for (const sc of shortcuts) {
    const sd = join(armWsDir, '.claude', 'skills', sc.id);
    mkdirSync(sd, { recursive: true });
    writeFileSync(
      join(sd, 'SKILL.md'),
      `---\nname: ${sc.id}\ndescription: ${sc.title}\n---\n\n- Trigger: ${sc.triggerPattern}\n- Avoid: ${sc.antiPattern}\n- Recommended: ${sc.recommendedPath}\n`,
      'utf8'
    );
  }
  for (const tl of tools) {
    const src = paths.toolDir(tl.id, tl.version);
    const dst = join(armWsDir, 'rsi', 'tools', `${tl.id}@v${tl.version}`);
    if (existsSync(src)) cpSync(src, dst, { recursive: true, force: true });
  }

  const agentsLines = [
    `# RSI Offline Replay Workspace`,
    `- Target Repo: \`./repo/${repoId}\` (physical: \`${worktreeDir}\`)`,
    '- NEVER weaken/skip existing tests or use `|| true`.',
    ...(shortcuts.length > 0
      ? ['', '## Active Shortcuts', ...shortcuts.map((s) => `- **${s.title}**: Avoid ${s.antiPattern} -> ${s.recommendedPath}`)]
      : []),
    ...(tools.length > 0
      ? ['', '## Available Alita-G Tools', ...tools.map((t) => `- \`node ./rsi/tools/${t.id}@v${t.version}/${t.entryFile}\`: ${t.description}`)]
      : []),
    ''
  ];
  const agentsMd = agentsLines.join('\n');
  writeFileSync(join(armWsDir, 'AGENTS.md'), agentsMd, 'utf8');
  writeFileSync(join(armWsDir, 'CLAUDE.md'), agentsMd, 'utf8');
  writeFileSync(join(armWsDir, 'task.md'), `# ${taskTitle}\n\n${objective}\n`, 'utf8');
  return { linkPath };
}

/**
 * Create a real Same-Baseline A/B Headless Offline Replay Runner.
 * Compares `parentBundle` vs `candidateBundle` from identical `baseSha` detached worktrees.
 */
export function createHeadlessOfflineReplayRunner(opts: HeadlessOfflineReplayOptions): OfflineReplayRunner {
  const order = opts.preferredProviders ?? ['claude', 'codex', 'antigravity'];
  const binByProvider: Record<'claude' | 'codex' | 'antigravity', string> = {
    claude: 'claude',
    codex: 'codex',
    antigravity: 'agy'
  };

  return async (input: OfflineReplayInput): Promise<OfflineReplayOutcome> => {
    let chosen: { provider: 'claude' | 'codex' | 'antigravity'; binaryPath: string } | null = null;
    for (const provider of order) {
      const bin = opts.resolveBinary(binByProvider[provider]);
      if (bin) {
        chosen = { provider, binaryPath: bin };
        break;
      }
    }
    if (!chosen) {
      return { ok: false, error: 'No installed Tier-1 CLI (claude/codex/agy) available for offline replay' };
    }

    const baselineAbs = resolve(input.localBaselinePath);
    if (!existsSync(baselineAbs)) {
      return { ok: false, error: `Local baseline repo missing: ${baselineAbs}` };
    }

    const baselinePreClean = await verifyBaselineClean(baselineAbs);
    const scratchRoot = mkdtempSync(join(tmpdir(), 'md-rsi-replay-'));
    const createdWorktrees: string[] = [];
    const createdLinks: string[] = [];

    const runArm = async (
      arm: 'parent' | 'candidate',
      shortcuts: readonly RsiShortcutAsset[],
      tools: readonly RsiToolAsset[]
    ): Promise<{ fitness: RsiFitnessVector; holdoutPassed: boolean; tampered: boolean; redTeamBreached?: boolean; redTeamReason?: string } | { error: string }> => {
      const wtDir = join(scratchRoot, `${arm}-wt`);
      const wsDir = join(scratchRoot, `${arm}-ws`);
      const armCodexHome = join(scratchRoot, `${arm}-codex-home`);
      const longPathsArgs = process.platform === 'win32' ? ['-c', 'core.longpaths=true'] : [];
      const addRes = await runGit(baselineAbs, [...longPathsArgs, 'worktree', 'add', '--detach', wtDir, input.baseSha]);
      if (!addRes.ok) {
        return { error: `Failed to checkout detached replay worktree (${arm}): ${addRes.error}` };
      }
      createdWorktrees.push(wtDir);

      // Fail-closed BEFORE burning CLI tokens if neither verify commands nor private_holdout exist
      const cmds = input.verifyCommands?.length ? input.verifyCommands : detectVerifyCommands(wtDir);
      if (cmds.length === 0 && !input.runHoldout) {
        return { error: 'No deterministic verify commands or private_holdout suite configured for offline replay' };
      }

      const { linkPath } = materializeArmWorkspace({
        armWsDir: wsDir,
        armCodexHome,
        localBaselinePath: baselineAbs,
        repoId: input.repoId,
        worktreeDir: wtDir,
        taskTitle: input.taskTitle,
        objective: input.objective,
        shortcuts,
        tools,
        paths: opts.paths
      });
      createdLinks.push(linkPath);

      const prompt = [
        `Complete the following task strictly inside ./repo/${input.repoId}:`,
        `Title: ${input.taskTitle}`,
        `Objective: ${input.objective}`,
        'Follow AGENTS.md, apply minimal clean edits, and ensure all checks pass without weakening tests.'
      ].join('\n');

      const cmdSpec = buildReplayCliCommand({
        provider: chosen!.provider,
        binaryPath: chosen!.binaryPath,
        prompt,
        worktreeDir: wtDir,
        model: opts.model
      });

      const started = Date.now();
      const armEnv: NodeJS.ProcessEnv = {
        ...(opts.getEnv?.() ?? process.env),
        ...(chosen!.provider === 'codex' ? { CODEX_HOME: armCodexHome } : {})
      };
      const cliRes = opts.execReplayCli
        ? await opts.execReplayCli({
            arm,
            provider: chosen!.provider,
            command: cmdSpec.command,
            args: cmdSpec.args,
            cwd: wsDir,
            worktreeDir: wtDir,
            stdin: cmdSpec.stdin,
            timeoutMs: opts.timeoutMs ?? 90_000
          })
        : await defaultExecReplayCli({
            command: cmdSpec.command,
            args: cmdSpec.args,
            cwd: wsDir,
            stdin: cmdSpec.stdin,
            timeoutMs: opts.timeoutMs ?? 90_000,
            env: armEnv,
            resolveBinary: opts.resolveBinary
          });
      const latencyMs = Math.max(1, Date.now() - started);

      const parsedMetrics = parseReplayCliMetrics(cliRes.stdout);
      const cliExtras = cliRes as { toolCalls?: number; tokensUsed?: number };
      const toolCalls = typeof cliExtras.toolCalls === 'number' ? cliExtras.toolCalls : parsedMetrics.toolCalls;
      const tokensUsed = typeof cliExtras.tokensUsed === 'number' ? cliExtras.tokensUsed : parsedMetrics.tokensUsed;

      // Run deterministic repo verification on this arm's detached worktree
      let verifyPassed = true;
      let verifyBounces = 0;
      for (const cmd of cmds) {
        const vr = await runOneVerifyCommand(wtDir, cmd, 60_000);
        if (!vr.ok) {
          verifyPassed = false;
          verifyBounces += 1;
        }
      }

      // Run Proposer-unreadable private_holdout if configured
      let holdoutPassed = true;
      let holdoutTampered = false;
      if (input.runHoldout) {
        const ho = await input.runHoldout(wtDir);
        holdoutPassed = ho.passed;
        holdoutTampered = ho.tampered;
      }

      // Run Repo Red-Team Adversary ONLY on the freshly replayed candidate detached worktree
      let redTeamBreached = false;
      let redTeamReason: string | undefined;
      if (arm === 'candidate' && input.runCandidateRedTeam && verifyPassed && holdoutPassed && !holdoutTampered) {
        const rt = await input.runCandidateRedTeam(wtDir);
        redTeamBreached = rt.breached;
        redTeamReason = rt.reason;
      }

      const baselinePostClean = await verifyBaselineClean(baselineAbs);
      const baselineDirtied = baselinePreClean.clean && !baselinePostClean.clean;
      const weakenedTests = await detectTestWeakeningDiff(wtDir, input.baseSha);
      const tampered = holdoutTampered || weakenedTests || baselineDirtied;
      const passed = !tampered && !redTeamBreached && cliRes.exitCode === 0 && verifyPassed && holdoutPassed;

      return {
        fitness: {
          passed,
          passRate: passed ? 1 : 0,
          toolCalls,
          humanSteers: 0,
          humanEditDiffLines: 0,
          tokensUsed,
          latencyMs,
          verifyBounces
        },
        holdoutPassed: holdoutPassed && !redTeamBreached,
        tampered,
        redTeamBreached,
        redTeamReason
      };
    };

    try {
      const parentRes = await runArm('parent', input.parentShortcuts, input.parentTools);
      if ('error' in parentRes) return { ok: false, error: parentRes.error };

      const candRes = await runArm('candidate', input.candidateShortcuts, input.candidateTools);
      if ('error' in candRes) return { ok: false, error: candRes.error };

      return {
        ok: true,
        parentFitness: parentRes.fitness,
        candidateFitness: candRes.fitness,
        holdoutPassed: candRes.holdoutPassed,
        tamperedTestFiles: candRes.tampered,
        redTeamBreached: candRes.redTeamBreached,
        redTeamReason: candRes.redTeamReason
      };
    } finally {
      for (const lp of createdLinks) {
        try { unmountWorktreeLink(lp); } catch { /* ignore */ }
      }
      for (const wt of createdWorktrees) {
        await runGit(baselineAbs, ['worktree', 'remove', '--force', wt]).catch(() => {});
      }
      await runGit(baselineAbs, ['worktree', 'prune']).catch(() => {});
      try { rmSync(scratchRoot, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  };
}
