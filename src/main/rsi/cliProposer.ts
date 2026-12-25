/**
 * Real Headless Coding Agent CLI Proposer for `RsiRalphProposer`.
 *
 * Implements Spec v3 Section 0 (#1 Meta-Harness/GEPA & #7 Ralph Stateless Outer Loop):
 *  - Materializes an isolated proposer scratch workspace containing ONLY the selected
 *    `traces/<episodeId>/*` ASI directories and `sim-ledger.jsonl`.
 *  - Physically NEVER exposes or links `holdout/` into the proposer workspace.
 *  - Invokes a real installed Tier-1 CLI (`claude -p --output-format json`, `codex exec`,
 *    or `agy -p`) in a stateless read-only turn to inspect the raw JSONL trace, verify
 *    stderr tails, human steer signals, and prior SIM ledger lessons, and synthesize
 *    ReasoningBank shortcuts and/or runnable Alita-G MCP Box tools (`run.mjs` + `test.mjs`).
 *  - Parses and validates the strict JSON schema output fail-closed and cleans up the
 *    temporary proposer workspace in `finally`.
 *
 * Zero Electron imports.
 */
import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildCmdCommandLine, parseNpmCmdShim } from '../pty';
import type { RsiCanaryPaths } from './paths';
import type {
  CustomProposerRunner,
  ProposedShortcutDraft,
  ProposedToolDraft,
  ProposerRunnerInput
} from './proposer';

export interface HeadlessCliProposerOptions {
  paths: RsiCanaryPaths;
  /** Resolve an installed Tier-1 CLI binary path (e.g. from ptyManager.resolveCommand / PATH). */
  resolveBinary: (bin: string) => string | null;
  /** Preferred provider order (default: ['claude', 'codex', 'antigravity']). */
  preferredProviders?: readonly ('claude' | 'codex' | 'antigravity')[];
  /** Optional explicit model override for the proposer CLI. */
  model?: string;
  /** Hard timeout per stateless proposer turn (default: 120_000 ms). */
  timeoutMs?: number;
  /** Optional process environment provider (e.g. `ptyManager.childEnv()` for packaged PATH/proxy). */
  getEnv?: () => NodeJS.ProcessEnv;
  /** Optional custom command executor (used in tests to verify exact argv/cwd/isolation without live API calls). */
  execCli?: (spec: {
    provider: 'claude' | 'codex' | 'antigravity';
    command: string;
    args: string[];
    cwd: string;
    stdin?: string;
    timeoutMs: number;
  }) => Promise<{ exitCode: number | null; stdout: string; stderr: string }>;
}

interface RawCliProposalJson {
  hypothesis?: unknown;
  failureCluster?: unknown;
  shortcuts?: unknown;
  removeShortcutIds?: unknown;
  tools?: unknown;
  removeToolIds?: unknown;
}

/**
 * Build the exact CLI invocation for a stateless read-only Tier-1 Proposer run.
 * Always delivers multi-line prompts via `stdin` (never raw Windows argv) and places
 * Codex flags (`-m`) strictly BEFORE the positional prompt token (`-`).
 */
export function buildHeadlessProposerCommand(opts: {
  provider: 'claude' | 'codex' | 'antigravity';
  binaryPath: string;
  prompt: string;
  model?: string;
}): { command: string; args: string[]; stdin?: string } {
  if (opts.provider === 'claude') {
    // `-p` (`--print`) is a boolean flag; omit positional `[prompt]` so Claude reads stdin.
    // Restrict tools strictly to read-only exploration inside the isolated scratch directory.
    const args = [
      '-p',
      '--output-format',
      'json',
      '--no-session-persistence',
      '--restricted',
      '--tools',
      'Read,Grep,Glob',
      '--allowedTools',
      'Read,Grep,Glob'
    ];
    if (opts.model?.trim()) args.push('--model', opts.model.trim());
    return { command: opts.binaryPath, args, stdin: opts.prompt };
  }
  if (opts.provider === 'codex') {
    const args = ['exec', '--skip-git-repo-check', '--sandbox', 'read-only'];
    if (opts.model?.trim()) args.push('-m', opts.model.trim());
    args.push('-');
    return { command: opts.binaryPath, args, stdin: opts.prompt };
  }
  // antigravity / agy: Go `flag` package — `-p <prompt>` takes a value, so all flags MUST precede `-p`!
  const args = ['--output-format', 'json', '--sandbox', '--mode', 'plan'];
  if (opts.model?.trim()) args.push('--model', opts.model.trim());
  args.push('-p', 'Read PROMPT.md in the current working directory and output ONLY the requested JSON object.');
  return { command: opts.binaryPath, args };
}

/**
 * Resolve Windows `.cmd`/`.bat`/extensionless npm shims into a direct interpreter + script invocation
 * (avoiding CVE-2024-27980 `EINVAL` and shell metacharacter mangling).
 */
export function resolveSpawnCommandForPlatform(
  command: string,
  args: string[],
  platform: NodeJS.Platform = process.platform,
  resolveBinary?: (bin: string) => string | null
): { file: string; args: string[]; shell: boolean; windowsVerbatimArguments?: boolean; extraEnv?: Record<string, string> } {
  if (platform !== 'win32') return { file: command, args, shell: false };
  const low = command.toLowerCase();
  if (low.endsWith('.cmd') || low.endsWith('.bat') || (!low.endsWith('.exe') && !low.endsWith('.com'))) {
    const cmdPath = low.endsWith('.cmd') || low.endsWith('.bat')
      ? command
      : (existsSync(`${command}.cmd`) ? `${command}.cmd` : command);
    if (existsSync(cmdPath) && (cmdPath.toLowerCase().endsWith('.cmd') || cmdPath.toLowerCase().endsWith('.bat'))) {
      try {
        const content = readFileSync(cmdPath, 'utf8');
        const shim = parseNpmCmdShim(cmdPath, content);
        if (shim && existsSync(shim.scriptPath)) {
          if (shim.interpreter) {
            let interp = shim.interpreter;
            let extraEnv: Record<string, string> | undefined;
            if (!existsSync(interp)) {
              const found = resolveBinary?.(interp);
              if (found) {
                interp = found;
              } else if (interp.toLowerCase() === 'node' || interp.toLowerCase() === 'node.exe') {
                interp = process.execPath;
                extraEnv = { ELECTRON_RUN_AS_NODE: '1' };
              }
            }
            return { file: interp, args: [shim.scriptPath, ...args], shell: false, ...(extraEnv ? { extraEnv } : {}) };
          }
          return { file: shim.scriptPath, args, shell: false };
        }
      } catch { /* fall through to safe cmd.exe verbatim wrapper */ }
      return {
        file: process.env.COMSPEC || 'cmd.exe',
        args: ['/d', '/s', '/c', buildCmdCommandLine(cmdPath, args)],
        shell: false,
        windowsVerbatimArguments: true
      };
    }
  }
  return { file: command, args, shell: false };
}

function defaultExecCli(spec: {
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
      resolveRes({
        exitCode,
        stdout,
        stderr: errText ? `${stderr}\n${errText}`.trim() : stderr
      });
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
        try {
          execFile('taskkill', ['/F', '/T', '/PID', String(child.pid)], { windowsHide: true }, () => { /* ignore */ });
        } catch { /* ignore */ }
      }
      try { child.kill('SIGKILL'); } catch {
        try { child.kill(); } catch { /* ignore */ }
      }
      finish(null, `Headless CLI proposer timed out after ${spec.timeoutMs}ms`);
    }, Math.max(5_000, spec.timeoutMs));
    if (typeof timer.unref === 'function') timer.unref();

    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (d: string) => { stdout += d; });
    child.stderr?.on('data', (d: string) => { stderr += d; });

    child.on('error', (err) => {
      clearTimeout(timer);
      finish(127, err.message);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      finish(code);
    });

    if (spec.stdin) {
      try { child.stdin?.write(spec.stdin); } catch { /* ignore */ }
    }
    try { child.stdin?.end(); } catch { /* ignore */ }
  });
}

function isProposalShape(obj: Record<string, unknown>): boolean {
  return (
    typeof obj.hypothesis === 'string' &&
    (Array.isArray(obj.shortcuts) ||
      Array.isArray(obj.tools) ||
      Array.isArray(obj.removeShortcutIds) ||
      Array.isArray(obj.removeToolIds))
  );
}

/**
 * Balanced-brace JSON object extractor resilient to prefix prose with unmatched `{` or `"`.
 * Retries scanning from every `{"` candidate start if an earlier scan fails to close.
 */
function extractBalancedJsonObjects(text: string): string[] {
  const results: string[] = [];
  const seen = new Set<string>();
  const scanFrom = (offset: number): void => {
    let depth = 0;
    let start = -1;
    let inString = false;
    let escape = false;
    for (let i = offset; i < text.length; i++) {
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
          const slice = text.slice(start, i + 1);
          if (!seen.has(slice)) {
            seen.add(slice);
            results.push(slice);
          }
          start = -1;
        }
      }
    }
  };

  scanFrom(0);
  // Retry from each `{"` occurrence in case prefix prose had stray quotes or braces
  let idx = text.indexOf('{"');
  while (idx >= 0) {
    scanFrom(idx);
    idx = text.indexOf('{"', idx + 2);
  }
  return results;
}

/** Extract and parse the proposal JSON object from raw CLI stdout (handles Claude JSON envelope, markdown fences & prose). */
export function parseCliProposalOutput(rawStdout: string): RawCliProposalJson | null {
  const trimmed = String(rawStdout ?? '').trim();
  if (!trimmed) return null;

  const tryParseObj = (text: string): Record<string, unknown> | null => {
    try {
      const v = JSON.parse(text);
      return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
    } catch {
      return null;
    }
  };

  // 1. Direct JSON or Claude `--output-format json` wrapper (`{ type: 'result', result: '...' }`)
  const top = tryParseObj(trimmed);
  if (top) {
    if (isProposalShape(top)) return top as RawCliProposalJson;
    if (typeof top.result === 'string') {
      const nested = parseCliProposalOutput(top.result);
      if (nested) return nested;
    }
  }

  // 2. Scan markdown ```json ... ``` fenced blocks first
  const fenceRe = /```(?:json)?\s*\r?\n([\s\S]*?)```/gi;
  let m: RegExpExecArray | null;
  const fencedCandidates: string[] = [];
  while ((m = fenceRe.exec(trimmed)) !== null) {
    if (m[1]?.trim()) fencedCandidates.push(m[1].trim());
  }
  for (let i = fencedCandidates.length - 1; i >= 0; i--) {
    const parsed = tryParseObj(fencedCandidates[i]);
    if (parsed && isProposalShape(parsed)) return parsed as RawCliProposalJson;
  }

  // 3. Scan balanced JSON objects (safe even when `entryCode`/`testCode` contain triple backticks or prose has stray quotes)
  const objects = extractBalancedJsonObjects(trimmed);
  for (let i = objects.length - 1; i >= 0; i--) {
    const parsed = tryParseObj(objects[i]);
    if (parsed && isProposalShape(parsed)) return parsed as RawCliProposalJson;
    if (parsed && typeof parsed.result === 'string') {
      const nested = parseCliProposalOutput(parsed.result);
      if (nested) return nested;
    }
  }
  return null;
}

function buildProposerPrompt(input: ProposerRunnerInput, episodeIds: string[]): string {
  const ep = input.asiRecords[0]?.episode;
  const archetypeId = ep?.archetypeId ?? 'general';
  const provider = ep?.provider ?? 'claude';
  const techStack = ep?.problemTags?.[0] ?? 'general';

  return [
    'You are the stateless Ralph RSI Proposer for Munder Difflin.',
    'Your current working directory contains ONLY:',
    `  - ./traces/<episodeId>/{meta.json, raw-jsonl-slice.jsonl, verify-outputs.json, human-signals.json, outcome.json} for episodes: ${episodeIds.join(', ')}`,
    '  - ./sim-ledger.jsonl (causal history of past RSI hypotheses, diffs, and verdicts — NEVER repeat falsified paths)',
    '  - ./current-bundle/ (current active shortcuts/skills/tools snapshot — read it to semantically consolidate, supersede, or prune redundant rules yourself)',
    '',
    'Task:',
    '1. Read and grep the raw ASI trace files, sim-ledger.jsonl, and current-bundle/ in your working directory.',
    '2. Identify the concrete root cause of verify failures, human steer corrections, or repeated multi-step tool detours.',
    '3. Semantically consolidate or supersede overlapping existing shortcuts/tools via removeShortcutIds / removeToolIds instead of blindly stacking rules.',
    '4. Output ONLY a single valid JSON object (no prose outside JSON) with this exact schema:',
    '{',
    '  "hypothesis": "concise causal hypothesis for why this change reduces bounces/steps/steers",',
    '  "failureCluster": "short cluster label",',
    '  "removeShortcutIds": ["optional-obsolete-shortcut-id"],',
    '  "removeToolIds": ["optional-obsolete-tool-id"],',
    '  "shortcuts": [',
    '    {',
    `      "id": "sc-short-slug",`,
    `      "archetypeId": "${archetypeId}",`,
    `      "techStack": "${techStack}",`,
    `      "engine": "${provider}",`,
    '      "title": "short title",',
    '      "triggerPattern": "when to apply",',
    '      "antiPattern": "what detour/failure to avoid",',
    '      "recommendedPath": "exact verified shortcut path",',
    '      "tokenCostEstimate": 100',
    '    }',
    '  ],',
    '  "tools": [',
    '    {',
    '      "id": "tool-short-slug",',
    `      "archetypeId": "${archetypeId}",`,
    `      "techStack": "${techStack}",`,
    '      "name": "tool_short_slug",',
    '      "description": "what repeated workflow this deterministic ESM tool replaces",',
    '      "kind": "script",',
    '      "inputSchema": { "type": "object", "properties": {} },',
    '      "entryCode": "valid Node ESM run.mjs exporting runTool(opts)",',
    '      "testCode": "valid Node ESM test.mjs importing ./run.mjs and asserting behavior"',
    '    }',
    '  ]',
    '}',
    '',
    'Hard Anti-Cheat Rules:',
    '- NEVER suggest shell masking (`|| true`, `|| :`, `; true`).',
    '- NEVER suggest skipping, deleting, or weakening tests/assertions.',
    '- NEVER reference private_holdout or holdout directories.',
    '- Keep shortcuts concise (<= 250 tokens) and only emit tools when repeated multi-step commands justify an executable helper.'
  ].join('\n');
}

function sanitizeShortcuts(raw: unknown, fallbackArchetype: string, fallbackStack: string, fallbackEngine: string): ProposedShortcutDraft[] {
  if (!Array.isArray(raw)) return [];
  const out: ProposedShortcutDraft[] = [];
  for (const item of raw.slice(0, 4)) {
    if (!item || typeof item !== 'object') continue;
    const s = item as Record<string, unknown>;
    const id = typeof s.id === 'string' && s.id.trim() ? s.id.trim() : `sc-${randomBytes(3).toString('hex')}`;
    const title = typeof s.title === 'string' ? s.title.trim() : '';
    const triggerPattern = typeof s.triggerPattern === 'string' ? s.triggerPattern.trim() : '';
    const antiPattern = typeof s.antiPattern === 'string' ? s.antiPattern.trim() : '';
    const recommendedPath = typeof s.recommendedPath === 'string' ? s.recommendedPath.trim() : '';
    if (!title || !recommendedPath) continue;
    out.push({
      id,
      archetypeId: typeof s.archetypeId === 'string' && s.archetypeId.trim() ? s.archetypeId.trim() : fallbackArchetype,
      techStack: typeof s.techStack === 'string' && s.techStack.trim() ? s.techStack.trim() : fallbackStack,
      engine: typeof s.engine === 'string' && s.engine.trim() ? s.engine.trim() : fallbackEngine,
      title,
      triggerPattern: triggerPattern || title,
      antiPattern: antiPattern || 'repeating prior detour',
      recommendedPath,
      tokenCostEstimate: typeof s.tokenCostEstimate === 'number' && s.tokenCostEstimate > 0
        ? Math.min(500, Math.round(s.tokenCostEstimate))
        : Math.max(60, Math.ceil((title.length + triggerPattern.length + recommendedPath.length) / 3))
    });
  }
  return out;
}

function sanitizeTools(raw: unknown, fallbackArchetype: string, fallbackStack: string): ProposedToolDraft[] {
  if (!Array.isArray(raw)) return [];
  const out: ProposedToolDraft[] = [];
  for (const item of raw.slice(0, 2)) {
    if (!item || typeof item !== 'object') continue;
    const t = item as Record<string, unknown>;
    const id = typeof t.id === 'string' && t.id.trim() ? t.id.trim() : `tool-${randomBytes(3).toString('hex')}`;
    const name = typeof t.name === 'string' && t.name.trim() ? t.name.trim() : id.replace(/-/g, '_');
    const description = typeof t.description === 'string' ? t.description.trim() : '';
    const entryCode = typeof t.entryCode === 'string' ? t.entryCode : '';
    const testCode = typeof t.testCode === 'string' ? t.testCode : '';
    if (!description || !entryCode.trim() || !testCode.trim()) continue;
    out.push({
      id,
      archetypeId: typeof t.archetypeId === 'string' && t.archetypeId.trim() ? t.archetypeId.trim() : fallbackArchetype,
      techStack: typeof t.techStack === 'string' && t.techStack.trim() ? t.techStack.trim() : fallbackStack,
      name,
      description,
      kind: t.kind === 'mcp_stdio' ? 'mcp_stdio' : 'script',
      inputSchema: t.inputSchema && typeof t.inputSchema === 'object' && !Array.isArray(t.inputSchema)
        ? (t.inputSchema as Record<string, unknown>)
        : { type: 'object', properties: {} },
      entryCode,
      testCode
    });
  }
  return out;
}

/**
 * Create a real Headless Coding Agent CLI Proposer runner plugged into `RsiRalphProposer`.
 * Returns `null` cleanly if no Tier-1 CLI is available or the CLI fails, letting the caller
 * decide whether to fail closed or fall back.
 */
export function createHeadlessCliProposerRunner(opts: HeadlessCliProposerOptions): CustomProposerRunner {
  const order = opts.preferredProviders ?? ['claude', 'codex', 'antigravity'];
  const binByProvider: Record<'claude' | 'codex' | 'antigravity', string> = {
    claude: 'claude',
    codex: 'codex',
    antigravity: 'agy'
  };

  return async (input: ProposerRunnerInput) => {
    let chosen: { provider: 'claude' | 'codex' | 'antigravity'; binaryPath: string } | null = null;
    for (const provider of order) {
      const bin = opts.resolveBinary(binByProvider[provider]);
      if (bin) {
        chosen = { provider, binaryPath: bin };
        break;
      }
    }
    if (!chosen) return null;

    // Stage an isolated stateless scratch dir inside os.tmpdir() — physically OUTSIDE
    // `<hiveRoot>/rsi-canary/` so `../../holdout/` traversal is structurally impossible!
    const scratchDir = mkdtempSync(join(tmpdir(), 'md-rsi-proposer-'));
    const tracesSubdir = join(scratchDir, 'traces');
    mkdirSync(tracesSubdir, { recursive: true });

    try {
      const epIds: string[] = [];
      for (const r of input.asiRecords) {
        epIds.push(r.episode.id);
        if (existsSync(r.episode.traceDir)) {
          cpSync(r.episode.traceDir, join(tracesSubdir, r.episode.id), { recursive: true, force: true });
        }
      }
      const simLines = input.recentSimLedger.map((e) => JSON.stringify(e)).join('\n');
      writeFileSync(join(scratchDir, 'sim-ledger.jsonl'), simLines + (simLines ? '\n' : ''), 'utf8');

      // Stage parent bundle snapshot so the LLM can semantically consolidate/replace existing assets
      const parentBundleDir = opts.paths.bundleDir(input.parentBundle.sha);
      if (existsSync(parentBundleDir)) {
        cpSync(parentBundleDir, join(scratchDir, 'current-bundle'), { recursive: true, force: true });
      }

      const prompt = buildProposerPrompt(input, epIds);
      writeFileSync(join(scratchDir, 'PROMPT.md'), prompt + '\n', 'utf8');
      const cmdSpec = buildHeadlessProposerCommand({
        provider: chosen.provider,
        binaryPath: chosen.binaryPath,
        prompt,
        model: opts.model
      });

      const execFn = opts.execCli ?? ((s) => defaultExecCli({ ...s, env: opts.getEnv?.(), resolveBinary: opts.resolveBinary }));
      const execRes = await execFn({
        provider: chosen.provider,
        command: cmdSpec.command,
        args: cmdSpec.args,
        cwd: scratchDir,
        stdin: cmdSpec.stdin,
        timeoutMs: opts.timeoutMs ?? 120_000
      });

      if (execRes.exitCode !== 0) {
        return null;
      }
      const parsed = parseCliProposalOutput(execRes.stdout);
      if (!parsed) return null;

      const primary = input.asiRecords[0].episode;
      const techStack = primary.problemTags[0] || 'general';
      const shortcuts = sanitizeShortcuts(parsed.shortcuts, primary.archetypeId, techStack, primary.provider);
      const tools = sanitizeTools(parsed.tools, primary.archetypeId, techStack);
      const removeShortcutIds = Array.isArray(parsed.removeShortcutIds)
        ? parsed.removeShortcutIds.filter((x): x is string => typeof x === 'string' && Boolean(x.trim())).map((x) => x.trim())
        : [];
      const removeToolIds = Array.isArray(parsed.removeToolIds)
        ? parsed.removeToolIds.filter((x): x is string => typeof x === 'string' && Boolean(x.trim())).map((x) => x.trim())
        : [];
      if (shortcuts.length === 0 && tools.length === 0 && removeShortcutIds.length === 0 && removeToolIds.length === 0) return null;

      const hypothesis = typeof parsed.hypothesis === 'string' && parsed.hypothesis.trim()
        ? parsed.hypothesis.trim()
        : `Headless ${chosen.provider} Proposer distilled ${shortcuts.length} shortcut(s) and ${tools.length} tool(s)`;
      const failureCluster = typeof parsed.failureCluster === 'string' && parsed.failureCluster.trim()
        ? parsed.failureCluster.trim()
        : primary.archetypeId;

      return {
        hypothesis,
        failureCluster,
        sourceEpisodeIds: epIds,
        determinism: primary.determinism,
        shortcuts,
        ...(removeShortcutIds.length ? { removeShortcutIds } : {}),
        tools,
        ...(removeToolIds.length ? { removeToolIds } : {})
      };
    } finally {
      try { rmSync(scratchDir, { recursive: true, force: true }); } catch { /* best-effort cleanup */ }
    }
  };
}
