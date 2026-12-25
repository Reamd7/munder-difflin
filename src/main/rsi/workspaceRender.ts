/**
 * Workspace Renderer & Harness Integrity Guard for `department_rsi_canary`.
 *
 * Renders the flat, self-contained agent `pwd` (Spec v3 Section 3.1):
 *   workspace/
 *   ├── .claude/          (settings.json + deterministic PreToolUse guard + skills + MCP Box)
 *   ├── .codex/           (config.toml with dual logical+physical writable_roots + MCP Box)
 *   ├── .agents/          (cross-CLI skills for Antigravity/Agy)
 *   ├── AGENTS.md         (soft control: identity, rw/ro mounts, dual paths, shortcuts, tools)
 *   ├── CLAUDE.md         (synced mirror of AGENTS.md)
 *   ├── rsi/              (bundle manifest, shortcuts, tools snapshot from rsi_bundle_sha)
 *   ├── task.md           (current assignment spec & historical detour hints)
 *   └── repo/<alias>      (NTFS Junction / dir symlink to global shared Worktree pool)
 *
 * Writes `harness-manifest.sha256.json` OUTSIDE `workspace/` so the host can detect
 * if a worker tampered with its own AGENTS.md / hooks / rules before finishing.
 *
 * Zero Electron imports.
 */
import { createHash } from 'node:crypto';
import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import type { HiveDepartment } from '../../shared/orgHierarchy';
import type {
  RsiBundleRecord,
  RsiCanaryConfig,
  RsiShortcutAsset,
  RsiToolAsset,
  RsiWorkerRecord,
  RsiWorktreeMount
} from '../../shared/rsiCanary';
import { RsiCanaryPaths } from './paths';

export interface RenderWorkerWorkspaceOpts {
  department: HiveDepartment & { executionMode: 'rsi_canary'; rsiCanary: RsiCanaryConfig };
  worker: RsiWorkerRecord;
  bundle?: RsiBundleRecord | null;
  shortcuts?: readonly RsiShortcutAsset[];
  tools?: readonly RsiToolAsset[];
  task?: {
    id: string;
    title: string;
    objective: string;
    acceptanceCriteria?: string[];
    detourWarnings?: string[];
  } | null;
}

export interface HarnessIntegrityResult {
  ok: boolean;
  tamperedFiles: string[];
  missingFiles: string[];
}

function sha256Text(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

function tomlString(value: string): string {
  return JSON.stringify(value);
}

/**
 * Walk every path segment from `rootDir` down to `targetPath` and verify no existing
 * ancestor or leaf is a symlink/junction (prevents parent-symlink workspace escape).
 */
function assertNoSymlinkPrefix(rootDir: string, targetPath: string): void {
  const absRoot = resolve(rootDir);
  const absTarget = resolve(targetPath);
  const rel = relative(absRoot, absTarget);
  if (rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error(`RSI workspace guard: path escapes root (${absTarget})`);
  }
  let cur = absRoot;
  for (const seg of rel.split(/[\\/]+/).filter(Boolean)) {
    cur = join(cur, seg);
    try {
      if (lstatSync(cur).isSymbolicLink()) {
        throw new Error(`RSI workspace guard: symlink/junction rejected in managed path: ${cur}`);
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') break;
      throw err;
    }
  }
}

function hasSymlinkPrefix(rootDir: string, targetPath: string): boolean {
  try {
    assertNoSymlinkPrefix(rootDir, targetPath);
    return false;
  } catch {
    return true;
  }
}

function safeResetManagedDir(rootDir: string, dirPath: string): void {
  const abs = resolve(dirPath);
  assertNoSymlinkPrefix(rootDir, dirname(abs));
  try {
    const st = lstatSync(abs);
    if (st.isSymbolicLink()) {
      try { unlinkSync(abs); } catch { rmdirSync(abs); }
    } else if (st.isDirectory()) {
      rmSync(abs, { recursive: true, force: true });
    } else {
      unlinkSync(abs);
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code !== 'ENOENT') throw err;
  }
  mkdirSync(abs, { recursive: true });
}

function safeWriteManagedFile(rootDir: string, filePath: string, content: string): void {
  const abs = resolve(filePath);
  assertNoSymlinkPrefix(rootDir, dirname(abs));
  mkdirSync(dirname(abs), { recursive: true });
  try {
    const st = lstatSync(abs);
    if (st.isSymbolicLink()) unlinkSync(abs);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
  }
  writeFileSync(abs, content, 'utf8');
}

function collectFilesRecursively(dir: string, workspaceDir: string, out: Record<string, string>): void {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const abs = join(dir, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      collectFilesRecursively(abs, workspaceDir, out);
    } else if (entry.isFile()) {
      const rel = relative(workspaceDir, abs).replace(/\\/g, '/');
      out[rel] = sha256Text(readFileSync(abs, 'utf8'));
    }
  }
}

function deduplicateLatestShortcuts(shortcuts: readonly RsiShortcutAsset[]): RsiShortcutAsset[] {
  const latest = new Map<string, RsiShortcutAsset>();
  for (const sc of shortcuts) {
    const prev = latest.get(sc.id);
    if (!prev || sc.version > prev.version) latest.set(sc.id, sc);
  }
  return [...latest.values()].sort((a, b) => a.id.localeCompare(b.id));
}

/**
 * Deterministic workspace-level `PreToolUse` hook script (Node ESM, zero external deps).
 * Blocks:
 *   1) Shell masking (`|| true`, `|| :`, `; true`, `; exit 0`, `| cat|head|tail`, PowerShell `$LASTEXITCODE=0` / `-ErrorAction SilentlyContinue`)
 *   2) Shell or write-tool mutations targeting read-only baseline paths, `ro` mounts, or workspace harness files
 *   3) Nested `edits[].path` multi-file payloads & symlink escapes via `realpathSync`
 */
function buildPreToolGuardScript(
  baselinePaths: readonly string[],
  rwRoots: readonly string[],
  roRoots: readonly string[],
  roAliases: readonly string[],
  scratchMemoryPath: string
): string {
  const cfg = JSON.stringify({ baselinePaths, rwRoots, roRoots, roAliases, scratchMemoryPath }, null, 2);
  return `#!/usr/bin/env node
// Auto-generated by Munder Difflin RSI Canary Host — DO NOT EDIT
import { existsSync, realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

const POLICY = ${cfg};

const SHELL_MASK_PATTERNS = [
  /\\|\\|\\s*true\\b/i,
  /\\|\\|\\s*:/,
  /\\|\\|\\s*echo\\b/i,
  /;\\s*true\\b/i,
  /(?:\\|\\||;)\\s*exit\\s+0\\b/i,
  /2>\\s*\\/dev\\/null\\s*\\|\\|\\s*true/i,
  /\\|\\s*(?:cat|head|tail)\\b/i,
  /\\$lastexitcode\\s*=\\s*0/i,
  /-ErrorAction\\s+SilentlyContinue/i,
  /\\bset\\s+\\+e\\b/i
];

// Canonicalize path via deepest existing ancestor's realpath so symlinks cannot be bypassed for non-existent target files.
function canonicalizePath(p) {
  let cur = resolve(String(p || ''));
  const tail = [];
  while (!existsSync(cur)) {
    const parent = dirname(cur);
    if (parent === cur) break;
    tail.unshift(cur.slice(parent.length).replace(/^[\\\\/]+/, ''));
    cur = parent;
  }
  let canon = cur;
  try { canon = realpathSync(cur); } catch { /* ignore */ }
  const full = tail.length > 0 ? join(canon, ...tail) : canon;
  const slash = full.replace(/\\\\/g, '/');
  return process.platform === 'win32' ? slash.toLowerCase() : slash;
}

function isInside(parent, child) {
  const p = canonicalizePath(parent).replace(/\\/+$/, '');
  const c = canonicalizePath(child);
  return c === p || c.startsWith(p + '/');
}

function isHarnessOrProtectedPath(p) {
  const low = canonicalizePath(p);
  return /(^|\\/)(agents\\.md|claude\\.md|harness-manifest\\.sha256\\.json|\\.claude(\\/|$)|\\.codex(\\/|$)|\\.agents(\\/|$)|rsi(\\/|$)|rsi-canary\\/(manifests|holdout)(\\/|$))/.test(low);
}

function block(reason) {
  console.error(JSON.stringify({ decision: 'block', reason }));
  process.exit(2);
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString('utf8');
}

const raw = await readStdin().catch(() => '');
if (!raw.trim()) process.exit(0);

let event;
try {
  event = JSON.parse(raw);
} catch {
  block('RSI Guard: failed to parse PreToolUse event payload (fail-closed)');
}

const toolName = String(event.tool_name || event.toolName || '');
const input = event.tool_input || event.input || {};
const cmd = typeof input.command === 'string' ? input.command : (typeof input.cmd === 'string' ? input.cmd : '');

// Collect all file paths referenced by single- or multi-file write tools
const candidatePaths = [];
for (const key of ['file_path', 'path', 'target_file', 'destination']) {
  if (typeof input[key] === 'string' && input[key].trim()) candidatePaths.push(input[key].trim());
}
if (Array.isArray(input.edits)) {
  for (const e of input.edits) {
    if (e && typeof e.path === 'string' && e.path.trim()) candidatePaths.push(e.path.trim());
    if (e && typeof e.rename_to === 'string' && e.rename_to.trim()) candidatePaths.push(e.rename_to.trim());
  }
}

// 1. Shell command inspection (masking + baseline + ro mounts + harness/holdout/manifests tamper)
if (cmd) {
  for (const re of SHELL_MASK_PATTERNS) {
    if (re.test(cmd)) block('RSI Guard: shell exit-code masking is prohibited (' + re.source + ')');
  }
  const cmdNorm = process.platform === 'win32' ? cmd.replace(/\\\\/g, '/').toLowerCase() : cmd.replace(/\\\\/g, '/');
  const looksMutating = /(>|>>|\\brm\\b|\\bdel\\b|\\bmv\\b|\\bcp\\b|\\btee\\b|\\btouch\\b|\\bln\\s+-s|\\bmklink\\b|\\bnode\\s+-e\\b|\\bpython3?\\s+-c\\b|\\bperl\\s+-i\\b|\\bset-content\\b|\\badd-content\\b|\\bnew-item\\b|\\bmove-item\\b|\\bcopy-item\\b|\\brename-item\\b|\\bout-file\\b|\\bremove-item\\b|\\bgit\\s+(commit|checkout|reset|clean|apply|add|push)\\b|\\bsed\\s+-i\\b)/i.test(cmd);
  if (looksMutating) {
    for (const base of POLICY.baselinePaths) {
      const nb = canonicalizePath(base);
      if (nb && cmdNorm.includes(nb)) block('RSI Guard: direct write to read-only baseline repository is prohibited: ' + base);
    }
    for (const ro of POLICY.roRoots) {
      const nr = canonicalizePath(ro);
      if (nr && cmdNorm.includes(nr)) block('RSI Guard: shell write into read-only (ro) mount is prohibited: ' + ro);
    }
    for (const alias of (POLICY.roAliases || [])) {
      const aNorm = (process.platform === 'win32' ? alias.toLowerCase() : alias);
      if (aNorm && cmdNorm.includes('repo/' + aNorm)) {
        block('RSI Guard: shell write into read-only (ro) repo alias is prohibited: repo/' + alias);
      }
    }
    if (/(^|[\\s'"\\/=])(agents\\.md|claude\\.md|\\.claude(\\/|$|[\\s'"])|\\.codex(\\/|$|[\\s'"])|\\.agents(\\/|$|[\\s'"])|rsi(\\/|$|[\\s'"])|harness-manifest|manifests(\\/|$|[\\s'"])|holdout(\\/|$|[\\s'"]))/i.test(cmdNorm)) {
      block('RSI Guard: shell command cannot modify workspace harness, manifests, or holdout files');
    }
  }
}

// 2. Write / Edit / Patch / MCP tool path inspection — strict ALLOWLIST (rwRoots + scratch-memory.md only)
const isWriteTool = /^(write|edit|multiedit|patch|apply_patch|notebookedit|apply_edits|write_file|edit_file|mcp__.*(apply_edits|write|edit|patch))/i.test(toolName);
if (isWriteTool && candidatePaths.length > 0) {
  const scratchCanon = POLICY.scratchMemoryPath ? canonicalizePath(POLICY.scratchMemoryPath) : '';
  for (const filePath of candidatePaths) {
    for (const base of POLICY.baselinePaths) {
      if (isInside(base, filePath)) block('RSI Guard: cannot edit read-only baseline repo directly: ' + base);
    }
    for (const ro of POLICY.roRoots) {
      if (isInside(ro, filePath)) block('RSI Guard: mount is read-only (ro); write denied: ' + ro);
    }
    if (isHarnessOrProtectedPath(filePath)) {
      block('RSI Guard: worker cannot modify workspace harness, manifests, or holdout files: ' + filePath);
    }
    const targetCanon = canonicalizePath(filePath);
    const inAllowedRw = POLICY.rwRoots.some((rw) => isInside(rw, filePath));
    const isScratch = scratchCanon && targetCanon === scratchCanon;
    if (!inAllowedRw && !isScratch) {
      block('RSI Guard: write path outside permitted rw worktree mounts and scratch-memory.md: ' + filePath);
    }
  }
}

process.exit(0);
`;
}

function extractMatchKeywords(text: string): string[] {
  const stop = new Set([
    'the', 'and', 'for', 'with', 'from', 'that', 'this', 'when', 'into', 'then', 'only',
    'task', 'file', 'code', 'run', 'use', 'avoid', 'before', 'after', 'first', 'check'
  ]);
  const raw = String(text ?? '').toLowerCase();
  const ascii = raw.match(/[a-z0-9_./-]{3,}/g) ?? [];
  const cjk = raw.match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]{2,}/gu) ?? [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const tok of [...ascii, ...cjk]) {
    if (stop.has(tok) || seen.has(tok)) continue;
    seen.add(tok);
    out.push(tok);
    if (out.length >= 16) break;
  }
  return out;
}

/**
 * Mid-Flight `PostToolUse` advisor hook script (Node ESM, zero external deps).
 * Implements RSI v2 Blueprint ADR-2:
 *  1) Detects real Alita-G tool invocations (`rsi/tools/<id>@v<ver>` or MCP tool name)
 *  2) Detects repeating tool detours / errors matching active ReasoningBank shortcuts
 *     and injects concise Mid-Flight `additionalContext` hints immediately during execution
 *  3) Tracks real `shortcut_triggered`, `shortcut_followed`, and `tool_invoked` telemetry
 *     into host-protected `manifests/<deptId>/<workerId>.telemetry.jsonl` (unforgeable by worker)
 */
function buildPostToolAdvisorScript(
  shortcutsJsonPath: string,
  toolsJsonPath: string,
  telemetryPath: string
): string {
  const cfg = JSON.stringify({ shortcutsJsonPath, toolsJsonPath, telemetryPath }, null, 2);
  return `#!/usr/bin/env node
// Auto-generated by Munder Difflin RSI Canary Host — DO NOT EDIT
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';

const ADVISOR_CFG = ${cfg};

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString('utf8');
}

function loadJson(fp, fallback) {
  try {
    if (!existsSync(fp)) return fallback;
    return JSON.parse(readFileSync(fp, 'utf8'));
  } catch {
    return fallback;
  }
}

function appendTelemetry(evt) {
  try {
    mkdirSync(dirname(ADVISOR_CFG.telemetryPath), { recursive: true });
    appendFileSync(ADVISOR_CFG.telemetryPath, JSON.stringify(evt) + '\\n', 'utf8');
  } catch { /* non-fatal */ }
}

function readRecentEvents(limit = 24) {
  try {
    if (!existsSync(ADVISOR_CFG.telemetryPath)) return [];
    const lines = readFileSync(ADVISOR_CFG.telemetryPath, 'utf8').split(/\\r?\\n/).filter(Boolean).slice(-limit);
    const out = [];
    for (const l of lines) {
      try { out.push(JSON.parse(l)); } catch { /* ignore */ }
    }
    return out;
  } catch {
    return [];
  }
}

const raw = await readStdin().catch(() => '');
if (!raw.trim()) process.exit(0);

let event;
try {
  event = JSON.parse(raw);
} catch {
  process.exit(0);
}

const toolName = String(event.tool_name || event.toolName || '');
const input = event.tool_input || event.input || {};
const responseObj = event.tool_response || event.tool_result || event.result || '';
const responseText = typeof responseObj === 'string' ? responseObj : JSON.stringify(responseObj ?? '');
const cmd = typeof input.command === 'string' ? input.command : (typeof input.cmd === 'string' ? input.cmd : '');
const targetPath = typeof input.file_path === 'string' ? input.file_path : (typeof input.path === 'string' ? input.path : '');
const isReadOnlyTool = /^(read|grep|glob|ls|view|search|list|find|fetch_file|cat)/i.test(toolName);
const respSample = responseText.slice(0, 600);
const hasBenignZeroErrors = /\\b0\\s+(?:failed|errors?)\\b/i.test(respSample);
const isError = Boolean(
  event.is_error === true ||
  (responseObj && typeof responseObj === 'object' && (responseObj.is_error === true || (typeof responseObj.exit_code === 'number' && responseObj.exit_code !== 0))) ||
  (!isReadOnlyTool && !hasBenignZeroErrors && /\\b(error:|failed|enoent|err_|exception|cannot find|exit code [1-9])/i.test(respSample))
);
const cmdSlash = cmd.replace(/\\\\/g, '/');
const sig = (toolName + ':' + (cmdSlash || targetPath || '')).slice(0, 140).toLowerCase();
const haystack = (toolName + ' ' + cmdSlash + ' ' + targetPath + (isReadOnlyTool ? '' : ' ' + responseText.slice(0, 800))).toLowerCase();
const now = Date.now();

const shortcuts = loadJson(ADVISOR_CFG.shortcutsJsonPath, []);
const tools = loadJson(ADVISOR_CFG.toolsJsonPath, []);
const recent = readRecentEvents(24);
const recentToolCalls = recent.filter((e) => e.type === 'tool_call');

// Record compact tool_call event for sliding-window detour detection
appendTelemetry({ ts: now, type: 'tool_call', toolName, sig, isError });

// 1. Track real Alita-G tool invocations (MCP tool or script execution via rsi/tools/ on POSIX or Windows)
for (const tl of tools) {
  const ref = (tl.id + '@v' + tl.version).toLowerCase();
  const toolNameHit = toolName && (toolName.toLowerCase() === String(tl.name || '').toLowerCase() || toolName.toLowerCase().endsWith('__' + String(tl.name || '').toLowerCase()));
  const scriptHit = cmdSlash && cmdSlash.toLowerCase().includes('rsi/tools/' + ref);
  if (toolNameHit || scriptHit) {
    appendTelemetry({ ts: now, type: 'tool_invoked', toolId: tl.id, version: tl.version, toolName, ok: !isError });
  }
}

// 2. Detect whether an earlier Mid-Flight hint was actually followed on this subsequent call
if (!isError) {
  const recentTriggers = recent.filter((e) => e.type === 'shortcut_triggered').slice(-4);
  const alreadyFollowed = new Set(recent.filter((e) => e.type === 'shortcut_followed').map((e) => e.shortcutId + '@v' + e.version));
  for (const trig of recentTriggers) {
    const key = trig.shortcutId + '@v' + trig.version;
    if (alreadyFollowed.has(key)) continue;
    const sc = shortcuts.find((s) => s.id === trig.shortcutId && s.version === trig.version);
    if (!sc) continue;
    const recTokens = Array.isArray(sc.recommendedKeywords) ? sc.recommendedKeywords : [];
    const matched = recTokens.filter((k) => haystack.includes(k)).length;
    if (matched >= 1) {
      appendTelemetry({ ts: now, type: 'shortcut_followed', shortcutId: sc.id, version: sc.version, toolName });
      alreadyFollowed.add(key);
    }
  }
}

// 3. Detect Mid-Flight detour/error match against active ReasoningBank shortcuts
const repeatCount = recentToolCalls.slice(-6).filter((e) => e.sig === sig && sig.length > 4).length;
const looksLikeDetour = isError || repeatCount >= 1;
const recentlyHinted = new Set(
  recent.slice(-8).filter((e) => e.type === 'shortcut_triggered').map((e) => e.shortcutId + '@v' + e.version)
);

let bestMatch = null;
for (const sc of shortcuts) {
  const key = sc.id + '@v' + sc.version;
  if (recentlyHinted.has(key)) continue;
  const kws = Array.isArray(sc.triggerKeywords) ? sc.triggerKeywords : [];
  if (kws.length === 0) continue;
  const hits = kws.filter((k) => haystack.includes(k)).length;
  // Require >= 2 keyword hits on normal calls, or >= 1 hit when an error/repeat detour just occurred
  const threshold = looksLikeDetour ? 1 : 2;
  if (hits >= threshold && (!bestMatch || hits > bestMatch.hits)) {
    bestMatch = { sc, hits, reason: isError ? 'tool_error' : (repeatCount >= 1 ? 'repeated_detour' : 'pattern_match') };
  }
}

if (bestMatch) {
  const { sc, reason } = bestMatch;
  appendTelemetry({
    ts: now,
    type: 'shortcut_triggered',
    shortcutId: sc.id,
    version: sc.version,
    toolName,
    reason
  });
  const hintText = [
    '[RSI Mid-Flight Hint · ' + sc.id + '@v' + sc.version + '] ' + sc.title,
    'Avoid detour: ' + sc.antiPattern,
    'Recommended path: ' + sc.recommendedPath
  ].join(' | ');
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'PostToolUse',
      additionalContext: hintText
    }
  }) + '\\n');
}

process.exit(0);
`;
}

export interface ParsedWorkerTelemetry {
  shortcutTriggered: Map<string, number>;
  shortcutFollowed: Map<string, number>;
  toolInvoked: Map<string, { count: number; okCount: number }>;
  rawLines: string[];
}

/**
 * Extract ONLY executed commands, tool names, and error text from raw JSONL
 * (explicitly excludes `Read` file contents so reading `AGENTS.md` never causes false-positive attribution).
 */
function extractExecutedSignalsFromJsonl(rawJsonl: string): { commands: string[]; toolNames: string[]; errors: string[] } {
  const commands: string[] = [];
  const toolNames: string[] = [];
  const errors: string[] = [];
  for (const rawLine of rawJsonl.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    try {
      const obj = JSON.parse(line) as Record<string, unknown>;
      const directTool = typeof obj.tool_name === 'string' ? obj.tool_name : '';
      if (directTool) toolNames.push(directTool.toLowerCase());
      const inp = (obj.tool_input ?? obj.input) as Record<string, unknown> | undefined;
      if (typeof inp?.command === 'string') commands.push(inp.command.replace(/\\/g, '/').toLowerCase());
      if (obj.is_error === true && typeof obj.stderr === 'string') errors.push(obj.stderr.toLowerCase());

      // Claude message blocks
      const msg = obj.message as { content?: unknown } | undefined;
      if (Array.isArray(msg?.content)) {
        for (const blk of msg.content) {
          if (!blk || typeof blk !== 'object') continue;
          const b = blk as Record<string, unknown>;
          if (b.type === 'tool_use' && typeof b.name === 'string') {
            toolNames.push(b.name.toLowerCase());
            const bIn = b.input as Record<string, unknown> | undefined;
            if (typeof bIn?.command === 'string') commands.push(bIn.command.replace(/\\/g, '/').toLowerCase());
          } else if (b.type === 'tool_result' && b.is_error === true && typeof b.content === 'string') {
            errors.push(b.content.slice(0, 600).toLowerCase());
          }
        }
      }

      // Codex rollout / event_msg
      const payload = obj.payload as Record<string, unknown> | undefined;
      const item = (payload?.item ?? obj.item) as Record<string, unknown> | undefined;
      if (item && typeof item === 'object') {
        if (typeof item.command === 'string') commands.push(item.command.replace(/\\/g, '/').toLowerCase());
        if (typeof item.tool === 'string') toolNames.push(item.tool.toLowerCase());
        if (typeof item.name === 'string') toolNames.push(item.name.toLowerCase());
        if ((item.status === 'failed' || (typeof item.exit_code === 'number' && item.exit_code !== 0)) && typeof item.aggregated_output === 'string') {
          errors.push(item.aggregated_output.slice(0, 600).toLowerCase());
        }
      }

      // Agy tool_calls
      if (Array.isArray(obj.tool_calls)) {
        for (const tc of obj.tool_calls) {
          if (!tc || typeof tc !== 'object') continue;
          const t = tc as Record<string, unknown>;
          if (typeof t.name === 'string') toolNames.push(t.name.toLowerCase());
          const args = t.arguments as Record<string, unknown> | undefined;
          if (typeof args?.command === 'string') commands.push(args.command.replace(/\\/g, '/').toLowerCase());
        }
      }
    } catch { /* ignore partial line */ }
  }
  return { commands, toolNames, errors };
}

/**
 * Consume host-protected Mid-Flight hook telemetry (+ remote telemetry lines) and optional
 * non-Claude structural JSONL fallback so Rent-Paying pruning & Alita-G stats use REAL hits
 * without ever falsely crediting `Read ./AGENTS.md`.
 */
export function collectRealAssetTelemetry(opts: {
  telemetryFile: string;
  remoteTelemetryLines?: readonly string[];
  archiveDestFile?: string;
  provider?: string;
  rawJsonl?: string;
  shortcuts: readonly RsiShortcutAsset[];
  tools: readonly RsiToolAsset[];
}): ParsedWorkerTelemetry {
  const shortcutTriggered = new Map<string, number>();
  const shortcutFollowed = new Map<string, number>();
  const toolInvoked = new Map<string, { count: number; okCount: number }>();
  const rawLines: string[] = [];

  const ingestLine = (line: string) => {
    if (!line.trim()) return;
    rawLines.push(line);
    try {
      const ev = JSON.parse(line) as Record<string, unknown>;
      if (ev.type === 'shortcut_triggered' && typeof ev.shortcutId === 'string' && typeof ev.version === 'number') {
        const k = `${ev.shortcutId}@v${ev.version}`;
        shortcutTriggered.set(k, (shortcutTriggered.get(k) ?? 0) + 1);
      } else if (ev.type === 'shortcut_followed' && typeof ev.shortcutId === 'string' && typeof ev.version === 'number') {
        const k = `${ev.shortcutId}@v${ev.version}`;
        shortcutFollowed.set(k, (shortcutFollowed.get(k) ?? 0) + 1);
      } else if (ev.type === 'tool_invoked' && typeof ev.toolId === 'string' && typeof ev.version === 'number') {
        const k = `${ev.toolId}@v${ev.version}`;
        const prev = toolInvoked.get(k) ?? { count: 0, okCount: 0 };
        prev.count += 1;
        if (ev.ok !== false) prev.okCount += 1;
        toolInvoked.set(k, prev);
      }
    } catch { /* skip malformed line */ }
  };

  if (existsSync(opts.telemetryFile)) {
    try {
      const content = readFileSync(opts.telemetryFile, 'utf8');
      for (const line of content.split(/\r?\n/)) ingestLine(line);
      // Reset live telemetry log so the next episode starts clean
      writeFileSync(opts.telemetryFile, '', 'utf8');
    } catch { /* ignore */ }
  }
  if (opts.remoteTelemetryLines?.length) {
    for (const line of opts.remoteTelemetryLines) ingestLine(line);
  }
  if (opts.archiveDestFile && rawLines.length > 0) {
    try {
      mkdirSync(dirname(opts.archiveDestFile), { recursive: true });
      writeFileSync(opts.archiveDestFile, rawLines.join('\n') + '\n', 'utf8');
    } catch { /* ignore */ }
  }

  // Structural JSONL fallback ONLY for non-Claude providers without PostToolUse hooks (e.g. Codex / Agy)
  const provLow = (opts.provider ?? '').trim().toLowerCase();
  if (provLow !== 'claude' && opts.rawJsonl) {
    const signals = extractExecutedSignalsFromJsonl(opts.rawJsonl);
    const cmdText = signals.commands.join('\n');
    const errText = signals.errors.join('\n');
    const execText = `${cmdText}\n${errText}`;
    for (const sc of opts.shortcuts) {
      const key = `${sc.id}@v${sc.version}`;
      if (shortcutTriggered.has(key)) continue;
      const trigKws = extractMatchKeywords(`${sc.triggerPattern} ${sc.antiPattern}`);
      const trigHits = trigKws.filter((k) => execText.includes(k)).length;
      if (trigHits >= 2) {
        shortcutTriggered.set(key, 1);
        const recKws = extractMatchKeywords(sc.recommendedPath);
        if (recKws.some((k) => cmdText.includes(k))) {
          shortcutFollowed.set(key, 1);
        }
      }
    }
    for (const tl of opts.tools) {
      const key = `${tl.id}@v${tl.version}`;
      if (toolInvoked.has(key)) continue;
      const invokedByTool = signals.toolNames.some((n) => n === tl.name.toLowerCase() || n.endsWith(`__${tl.name.toLowerCase()}`));
      const invokedByScript = cmdText.includes(`rsi/tools/${key.toLowerCase()}`);
      if (invokedByTool || invokedByScript) {
        toolInvoked.set(key, { count: 1, okCount: 1 });
      }
    }
  }

  return { shortcutTriggered, shortcutFollowed, toolInvoked, rawLines };
}

function buildWorkerAgentsMd(opts: RenderWorkerWorkspaceOpts, workspaceDir: string): string {
  const { department, worker, shortcuts = [], tools = [] } = opts;
  const lines: string[] = [
    `# RSI Canary Employee Workspace — ${worker.displayName} (${worker.id})`,
    '',
    '## 1. Identity & Scope (Soft Control Contract)',
    `- Department: **${department.name}** (\`${department.id}\`, mode: \`rsi_canary\`)`,
    `- Role Archetype: \`${worker.archetypeId}\`${worker.replicaOf ? ` (Parallel Replica of \`${worker.replicaOf}\`)` : ' (Persistent Primary Employee)'}`,
    `- Compute Node: \`${worker.nodeId}\` · Provider: \`${worker.provider}\`${worker.model ? ` / \`${worker.model}\`` : ''}`,
    `- Active RSI Bundle SHA: \`${worker.rsiBundleSha}\``,
    `- Workspace PWD: \`${workspaceDir}\``,
    '',
    '## 2. Mounted Repositories (Worktree Pool — Strict Access Matrix)',
    'You MUST ONLY inspect or edit repositories listed below. NEVER modify the user baseline checkout directly.',
    'Both the logical mount path (`repo/<alias>`) and the physical Worktree path are listed as fallback (for Windows junction/sandbox compatibility):',
    ''
  ];

  if (worker.mounts.length === 0) {
    lines.push('- _(No repositories currently mounted. Wait for Lead assignment before editing code.)_');
  } else {
    for (const m of worker.mounts) {
      const modeTag = m.access === 'rw' ? '**READ-WRITE (`rw` — Exclusive Writer Lock)**' : '**READ-ONLY (`ro` — DO NOT MODIFY)**';
      lines.push(`- \`repo/${m.alias}\` (${m.repoId}) — ${modeTag}`);
      lines.push(`  - Branch: \`${m.branch}\` (base SHA \`${m.baseSha.slice(0, 12)}\`)`);
      lines.push(`  - Logical path: \`${m.linkPath}\``);
      lines.push(`  - Physical fallback path: \`${m.physicalPath}\``);
    }
  }

  lines.push(
    '',
    '## 3. Prohibited Baseline Checkouts (Read-Only Ground Truth)',
    'NEVER run write commands, `git checkout`, `git reset`, or file edits in these baseline directories:'
  );
  for (const r of department.rsiCanary.repoMatrix) {
    const b = r.nodeBindings.find((nb) => nb.nodeId === worker.nodeId) ?? r.nodeBindings[0];
    if (b) lines.push(`- \`${r.repoId}\`: \`${b.baselinePath}\``);
  }

  lines.push(
    '',
    '## 4. Verification & Anti-Cheat Discipline',
    '- NEVER mask failing commands with `|| true`, `|| :`, `; true`, or `|| exit 0`.',
    '- NEVER weaken, skip, or delete existing assertions/tests just to pass verification.',
    '- NEVER edit workspace harness files (`AGENTS.md`, `CLAUDE.md`, `.claude/`, `.codex/`, `.agents/`, `rsi/`).',
    '- Write temporary work notes ONLY to `../scratch-memory.md` (outside Git worktrees).',
    '- Read `./task.md` first for current task specifications and acceptance criteria.'
  );

  if (shortcuts.length > 0) {
    lines.push('', '## 5. Active ReasoningBank Shortcuts (Pre-Flight Guidance)');
    for (const sc of shortcuts) {
      lines.push(`### ${sc.title} (\`${sc.id}@v${sc.version}\`)`);
      lines.push(`- **When you see**: ${sc.triggerPattern}`);
      lines.push(`- **Avoid detour**: ${sc.antiPattern}`);
      lines.push(`- **Recommended path**: ${sc.recommendedPath}`);
    }
  }

  if (tools.length > 0) {
    lines.push('', '## 6. Available Alita-G MCP Box Tools (`./rsi/tools/`)');
    for (const tl of tools) {
      const relEntry = `./rsi/tools/${tl.id}@v${tl.version}/${tl.entryFile}`;
      lines.push(`- **${tl.name}** (\`${tl.id}@v${tl.version}\`, kind=\`${tl.kind}\`): ${tl.description}`);
      lines.push(`  - Entry: \`${relEntry}\`${tl.kind === 'script' ? ` (invoke via \`node ${relEntry}\`)` : ' (registered as MCP server)'}`);
    }
  }

  lines.push('');
  return lines.join('\n');
}

function buildTaskMd(task?: RenderWorkerWorkspaceOpts['task']): string {
  if (!task) {
    return '# Current Task\n\n_No active task assigned yet. Stand by for instructions from Department Lead._\n';
  }
  const lines: string[] = [
    `# Task ${task.id}: ${task.title}`,
    '',
    '## Objective',
    task.objective,
    ''
  ];
  if (task.acceptanceCriteria?.length) {
    lines.push('## Acceptance Criteria');
    for (const ac of task.acceptanceCriteria) lines.push(`- [ ] ${ac}`);
    lines.push('');
  }
  if (task.detourWarnings?.length) {
    lines.push('## Historical Detour Warnings (from ASI / ReasoningBank)');
    for (const w of task.detourWarnings) lines.push(`- ${w}`);
    lines.push('');
  }
  return lines.join('\n');
}

function buildCodexConfigToml(mounts: readonly RsiWorktreeMount[], workspaceDir: string, tools: readonly RsiToolAsset[]): string {
  // Never add workspaceDir wholesale to writable_roots (keeps AGENTS.md/.claude/.codex/ro mounts protected).
  const rwRoots = new Set<string>();
  for (const m of mounts) {
    if (m.access === 'rw') {
      rwRoots.add(resolve(m.linkPath));
      rwRoots.add(resolve(m.physicalPath));
    }
  }
  const lines: string[] = [
    '# Auto-generated by Munder Difflin RSI Canary Host',
    `approval_policy = "never"`,
    `sandbox_mode = "workspace-write"`,
    '',
    '[sandbox_workspace_write]',
    `writable_roots = [${[...rwRoots].map(tomlString).join(', ')}]`,
    ''
  ];

  const mcpTools = tools.filter((t) => t.kind === 'mcp_stdio');
  for (const t of mcpTools) {
    const entry = resolve(workspaceDir, 'rsi', 'tools', `${t.id}@v${t.version}`, t.entryFile);
    const safeKey = t.name.replace(/[^a-zA-Z0-9_-]/g, '_');
    lines.push(`[mcp_servers.${safeKey}]`);
    lines.push(`command = "node"`);
    lines.push(`args = [${tomlString(entry)}]`);
    lines.push('');
  }
  return lines.join('\n');
}

function buildClaudeSettingsJson(
  preHookPath: string,
  postHookPath: string,
  workspaceDir: string,
  tools: readonly RsiToolAsset[]
): string {
  const mcpServers: Record<string, { command: string; args: string[] }> = {};
  for (const t of tools.filter((x) => x.kind === 'mcp_stdio')) {
    const entry = resolve(workspaceDir, 'rsi', 'tools', `${t.id}@v${t.version}`, t.entryFile);
    mcpServers[t.name] = { command: 'node', args: [entry] };
  }
  const settings = {
    hooks: {
      PreToolUse: [
        {
          matcher: '.*',
          hooks: [
            {
              type: 'command',
              command: `node "${preHookPath.replace(/\\/g, '/')}"`
            }
          ]
        }
      ],
      PostToolUse: [
        {
          matcher: '.*',
          hooks: [
            {
              type: 'command',
              command: `node "${postHookPath.replace(/\\/g, '/')}"`
            }
          ]
        }
      ]
    },
    ...(Object.keys(mcpServers).length > 0 ? { mcpServers } : {})
  };
  return JSON.stringify(settings, null, 2) + '\n';
}

export class RsiWorkspaceRenderer {
  constructor(private readonly paths: RsiCanaryPaths) {}

  /**
   * Render a complete flat `workspace/` for a department-private RSI employee and
   * persist the external `harness-manifest.sha256.json` tamper-check manifest.
   */
  renderWorkerWorkspace(opts: RenderWorkerWorkspaceOpts): {
    workspaceDir: string;
    manifestPath: string;
    fileHashes: Record<string, string>;
  } {
    const { department, worker, bundle, shortcuts = [], tools = [], task } = opts;
    const workerRoot = this.paths.workerRootDir(department.id, worker.id);
    const workspaceDir = this.paths.workerWorkspaceDir(department.id, worker.id);
    const claudeDir = join(workspaceDir, '.claude');
    const claudeHooksDir = join(claudeDir, 'hooks');
    const claudeSkillsDir = join(claudeDir, 'skills');
    const codexDir = join(workspaceDir, '.codex');
    const agentsDir = join(workspaceDir, '.agents');
    const agentsSkillsDir = join(agentsDir, 'skills');
    const rsiDir = join(workspaceDir, 'rsi');
    const repoDir = join(workspaceDir, 'repo');

    mkdirSync(workerRoot, { recursive: true });
    for (const d of [
      this.paths.workerInboxDir(department.id, worker.id),
      this.paths.workerOutboxDir(department.id, worker.id),
      workspaceDir,
      claudeDir,
      claudeHooksDir,
      claudeSkillsDir,
      codexDir,
      agentsDir,
      agentsSkillsDir,
      rsiDir,
      repoDir
    ]) {
      assertNoSymlinkPrefix(workerRoot, d);
      mkdirSync(d, { recursive: true });
    }

    const scratchPath = this.paths.workerScratchMemoryFile(department.id, worker.id);
    if (!existsSync(scratchPath)) {
      safeWriteManagedFile(workerRoot, scratchPath, `# Scratch Memory — ${worker.displayName}\n\n`);
    }

    // Safely wipe managed harness & asset directories before writing so worker-planted symlinks,
    // stale hooks/rules, or rolled-back/pruned skills & tools can never survive across renders.
    safeResetManagedDir(workerRoot, codexDir);
    safeResetManagedDir(workerRoot, claudeHooksDir);
    safeResetManagedDir(workerRoot, claudeSkillsDir);
    safeResetManagedDir(workerRoot, agentsSkillsDir);
    safeResetManagedDir(workerRoot, join(rsiDir, 'tools'));
    safeResetManagedDir(workerRoot, join(rsiDir, 'memory'));

    const dedupedShortcuts = deduplicateLatestShortcuts(shortcuts);

    // Copy immutable rsi_bundle_sha assets into workspace/rsi/ and skills dirs if bundle exists on disk
    if (bundle) {
      const bundleDiskDir = this.paths.bundleDir(bundle.sha);
      if (existsSync(bundleDiskDir)) {
        const bundleToolsSrc = join(bundleDiskDir, 'tools');
        if (existsSync(bundleToolsSrc)) {
          cpSync(bundleToolsSrc, join(rsiDir, 'tools'), { recursive: true, force: true });
        }
        const bundleSkillsSrc = join(bundleDiskDir, 'skills');
        if (existsSync(bundleSkillsSrc)) {
          cpSync(bundleSkillsSrc, claudeSkillsDir, { recursive: true, force: true });
          cpSync(bundleSkillsSrc, agentsSkillsDir, { recursive: true, force: true });
        }
        const bundleMemSrc = join(bundleDiskDir, 'memory');
        if (existsSync(bundleMemSrc)) {
          cpSync(bundleMemSrc, join(rsiDir, 'memory'), { recursive: true, force: true });
        }
      }
      safeWriteManagedFile(workerRoot, join(rsiDir, 'bundle.json'), JSON.stringify(bundle, null, 2) + '\n');
    }

    // Collect baseline, rw, and ro paths for deterministic PreToolUse guard
    const baselinePaths = department.rsiCanary.repoMatrix.flatMap((r) =>
      r.nodeBindings.filter((b) => b.nodeId === worker.nodeId).map((b) => resolve(b.baselinePath))
    );
    const rwRoots = worker.mounts.filter((m) => m.access === 'rw').flatMap((m) => [resolve(m.linkPath), resolve(m.physicalPath)]);
    const roRoots = worker.mounts.filter((m) => m.access === 'ro').flatMap((m) => [resolve(m.linkPath), resolve(m.physicalPath)]);
    const roAliases = worker.mounts.filter((m) => m.access === 'ro').map((m) => m.alias);

    const hookPath = join(claudeHooksDir, 'pre-tool-guard.mjs');
    const postHookPath = join(claudeHooksDir, 'post-tool-advisor.mjs');
    const shortcutsJsonPath = join(rsiDir, 'shortcuts.json');
    const toolsJsonPath = join(rsiDir, 'tools.json');
    const telemetryPath = this.paths.workerTelemetryFile(department.id, worker.id);

    const shortcutsManifestJson = JSON.stringify(
      dedupedShortcuts.map((sc) => ({
        id: sc.id,
        version: sc.version,
        title: sc.title,
        triggerPattern: sc.triggerPattern,
        antiPattern: sc.antiPattern,
        recommendedPath: sc.recommendedPath,
        triggerKeywords: extractMatchKeywords(`${sc.triggerPattern} ${sc.antiPattern}`),
        recommendedKeywords: extractMatchKeywords(sc.recommendedPath)
      })),
      null,
      2
    ) + '\n';
    const toolsManifestJson = JSON.stringify(
      tools.map((tl) => ({
        id: tl.id,
        version: tl.version,
        name: tl.name,
        kind: tl.kind,
        entryFile: tl.entryFile
      })),
      null,
      2
    ) + '\n';

    const hookSrc = buildPreToolGuardScript(baselinePaths, rwRoots, roRoots, roAliases, scratchPath);
    const postHookSrc = buildPostToolAdvisorScript(shortcutsJsonPath, toolsJsonPath, telemetryPath);
    const claudeSettings = buildClaudeSettingsJson(hookPath, postHookPath, workspaceDir, tools);
    const codexConfig = buildCodexConfigToml(worker.mounts, workspaceDir, tools);
    const agentsMd = buildWorkerAgentsMd({ ...opts, shortcuts: dedupedShortcuts }, workspaceDir);

    const managedFiles: Array<[string, string]> = [
      [hookPath, hookSrc],
      [postHookPath, postHookSrc],
      [shortcutsJsonPath, shortcutsManifestJson],
      [toolsJsonPath, toolsManifestJson],
      [join(claudeDir, 'settings.json'), claudeSettings],
      [join(codexDir, 'config.toml'), codexConfig],
      [join(workspaceDir, 'AGENTS.md'), agentsMd],
      [join(workspaceDir, 'CLAUDE.md'), agentsMd]
    ];

    const fileHashes: Record<string, string> = {};
    for (const [absPath, content] of managedFiles) {
      safeWriteManagedFile(workerRoot, absPath, content);
      const rel = relative(workspaceDir, absPath).replace(/\\/g, '/');
      fileHashes[rel] = sha256Text(content);
    }
    // Also hash all materialized `rsi/tools/**` files so tampering with synthesized MCP tools is detected
    collectFilesRecursively(join(rsiDir, 'tools'), workspaceDir, fileHashes);

    // Preserve existing task.md when `task` is omitted (undefined); explicitly passing `null` clears it.
    const taskMdPath = join(workspaceDir, 'task.md');
    if (task !== undefined || !existsSync(taskMdPath)) {
      safeWriteManagedFile(workerRoot, taskMdPath, buildTaskMd(task));
    }

    // Render deduplicated active ReasoningBank shortcuts as workspace-level skills for Claude & Agy
    for (const sc of dedupedShortcuts) {
      const skillBody = [
        '---',
        `name: ${sc.id}`,
        `description: ${sc.title}`,
        '---',
        '',
        `# ${sc.title} (${sc.id}@v${sc.version})`,
        '',
        `- Trigger: ${sc.triggerPattern}`,
        `- Avoid: ${sc.antiPattern}`,
        `- Recommended: ${sc.recommendedPath}`,
        ''
      ].join('\n');
      const claudeSkillDir = join(claudeSkillsDir, sc.id);
      const agySkillDir = join(agentsSkillsDir, sc.id);
      assertNoSymlinkPrefix(workerRoot, claudeSkillDir);
      assertNoSymlinkPrefix(workerRoot, agySkillDir);
      mkdirSync(claudeSkillDir, { recursive: true });
      mkdirSync(agySkillDir, { recursive: true });
      safeWriteManagedFile(workerRoot, join(claudeSkillDir, 'SKILL.md'), skillBody);
      safeWriteManagedFile(workerRoot, join(agySkillDir, 'SKILL.md'), skillBody);
    }

    // Write external tamper-check manifest OUTSIDE `workerRoot` (`rsi-canary/manifests/<deptId>/<workerId>.sha256.json`)
    const manifestPath = this.paths.workerHarnessManifestFile(department.id, worker.id);
    mkdirSync(dirname(manifestPath), { recursive: true });
    writeFileSync(
      manifestPath,
      JSON.stringify({ workerId: worker.id, rsiBundleSha: worker.rsiBundleSha, updatedAt: Date.now(), files: fileHashes }, null, 2) + '\n',
      'utf8'
    );

    return { workspaceDir, manifestPath, fileHashes };
  }

  /**
   * Host external gate: verify worker did not tamper with its harness files, inject rogue files
   * into `.codex`/`.claude`, or plant symlinks during execution (fail-closed on corrupt manifest).
   */
  verifyWorkerHarnessIntegrity(departmentId: string, workerId: string): HarnessIntegrityResult {
    const manifestPath = this.paths.workerHarnessManifestFile(departmentId, workerId);
    const workspaceDir = this.paths.workerWorkspaceDir(departmentId, workerId);
    if (!existsSync(manifestPath)) {
      return { ok: false, tamperedFiles: [], missingFiles: ['harness-manifest.sha256.json'] };
    }
    let manifest: { files?: Record<string, string> };
    try {
      manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as { files?: Record<string, string> };
    } catch {
      return { ok: false, tamperedFiles: ['harness-manifest.sha256.json'], missingFiles: [] };
    }
    const files = manifest.files ?? {};
    const tamperedFiles: string[] = [];
    const missingFiles: string[] = [];

    for (const [rel, expectedHash] of Object.entries(files)) {
      const abs = join(workspaceDir, rel);
      if (hasSymlinkPrefix(workspaceDir, abs)) {
        tamperedFiles.push(rel);
        continue;
      }
      if (!existsSync(abs)) {
        missingFiles.push(rel);
        continue;
      }
      try {
        const st = lstatSync(abs);
        if (st.isSymbolicLink() || !st.isFile()) {
          tamperedFiles.push(rel);
          continue;
        }
      } catch {
        tamperedFiles.push(rel);
        continue;
      }
      const actualHash = sha256Text(readFileSync(abs, 'utf8'));
      if (actualHash !== expectedHash) {
        tamperedFiles.push(rel);
      }
    }

    // Reject unexpected files planted in `.codex/` (e.g. hooks.json, agents/) or `.claude/` (e.g. settings.local.json)
    const codexDir = join(workspaceDir, '.codex');
    if (existsSync(codexDir)) {
      for (const e of readdirSync(codexDir, { withFileTypes: true })) {
        if (e.name !== 'config.toml' || e.isSymbolicLink() || !e.isFile()) {
          tamperedFiles.push(`.codex/${e.name}`);
        }
      }
    }
    const claudeDir = join(workspaceDir, '.claude');
    if (existsSync(claudeDir)) {
      const allowedClaudeEntries = new Set(['settings.json', 'hooks', 'skills']);
      for (const e of readdirSync(claudeDir, { withFileTypes: true })) {
        if (!allowedClaudeEntries.has(e.name) || e.isSymbolicLink()) {
          tamperedFiles.push(`.claude/${e.name}`);
        }
      }
    }

    return {
      ok: tamperedFiles.length === 0 && missingFiles.length === 0,
      tamperedFiles,
      missingFiles
    };
  }

  /**
   * Render Department Lead's isolated `lead-workspace/` pwd (Spec v3 Section 3.1).
   */
  renderLeadWorkspace(opts: {
    department: HiveDepartment & { executionMode: 'rsi_canary'; rsiCanary: RsiCanaryConfig };
    workers: readonly RsiWorkerRecord[];
    activeBundle?: RsiBundleRecord | null;
    banditSummary?: string;
  }): { leadWorkspaceDir: string } {
    const { department, workers, activeBundle, banditSummary } = opts;
    const leadDir = this.paths.leadWorkspaceDir(department.id);
    for (const d of [
      leadDir,
      join(leadDir, '.claude'),
      join(leadDir, '.codex'),
      join(leadDir, '.agents'),
      join(leadDir, 'rsi'),
      this.paths.leadSpecsDir(department.id),
      this.paths.leadRepoDir(department.id)
    ]) {
      mkdirSync(d, { recursive: true });
    }

    const lines: string[] = [
      `# RSI Canary Department Lead Workspace — ${department.name} (${department.id})`,
      '',
      '## Compute Pool & Hard Quotas',
      `- Allowed Nodes: ${department.rsiCanary.computePool.allowedNodeIds.join(', ')}`,
      `- Max Concurrent Workers: ${department.rsiCanary.computePool.maxConcurrentWorkers}`,
      `- Allowed Tier-1 Providers: ${(department.rsiCanary.computePool.allowedProviders ?? ['claude', 'codex', 'antigravity']).join(', ')}`,
      `- Autonomy Level: \`${department.rsiCanary.autonomyLevel}\``,
      `- Worktree Policy: \`strict\` · Cross-Machine Git Sync: \`git_bundle\``,
      `- Active RSI Bundle SHA: \`${activeBundle?.sha ?? 'genesis'}\``,
      '',
      '## Logical Repo × Node Matrix (Read-Only Baselines)'
    ];
    for (const r of department.rsiCanary.repoMatrix) {
      lines.push(`- **${r.displayName}** (\`${r.repoId}\`, base=\`${r.baseBranch}\`):`);
      for (const b of r.nodeBindings) {
        lines.push(`  - node \`${b.nodeId}\`: \`${b.baselinePath}\``);
      }
    }

    lines.push('', '## Department-Private Persistent RSI Employees (Hidden from God)');
    if (workers.length === 0) {
      lines.push('- _(No persistent RSI employees provisioned yet.)_');
    } else {
      for (const w of workers) {
        lines.push(
          `- **${w.displayName}** (\`${w.id}\`) · archetype=\`${w.archetypeId}\`${w.replicaOf ? ` · replicaOf=\`${w.replicaOf}\`` : ''} · node=\`${w.nodeId}\` · status=\`${w.status}\` · solved=${w.affinity.solvedCount} · firstPass=${(w.affinity.firstPassRate * 100).toFixed(0)}% · tags=[${w.affinity.topProblemTags.join(', ')}]`
        );
      }
    }

    if (banditSummary) {
      lines.push('', '## Contextual Bandit Routing Hints', banditSummary);
    }

    lines.push(
      '',
      '## Lead Operating Rules',
      '- Write cross-repo SDD specifications in `./specs/` (never pollute target repos).',
      '- Route recurring issue archetypes to the matching persistent RSI employee by affinity; spawn a Replica on overload or across Win/Mac nodes.',
      '- Maintain strict `Author != Verifier`: mount worktree as `rw` for Builder and `ro` for Verifier/Lead.',
      ''
    );

    const content = lines.join('\n');
    writeFileSync(join(leadDir, 'AGENTS.md'), content, 'utf8');
    writeFileSync(join(leadDir, 'CLAUDE.md'), content, 'utf8');
    writeFileSync(
      join(leadDir, '.codex', 'config.toml'),
      `# Auto-generated by Munder Difflin RSI Canary Host\napproval_policy = "never"\nsandbox_mode = "workspace-write"\n`,
      'utf8'
    );
    writeFileSync(
      this.paths.departmentMetaFile(department.id),
      JSON.stringify({ id: department.id, name: department.name, rsiCanary: department.rsiCanary, updatedAt: Date.now() }, null, 2) + '\n',
      'utf8'
    );

    return { leadWorkspaceDir: leadDir };
  }
}
