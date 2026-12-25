/**
 * Adversarial Co-Evolution, Private Holdout & Anti-Reward-Hacking Gate.
 *
 * Implements Spec v3 Section 0 (#6) & Section 4:
 *  1. Clean task-type split:
 *     - `deterministic_local`: runs isolated verification + Mutation Testing + Red-Team
 *       Adversary + Proposer-unreadable `private_holdout` with pre/post SHA-256 tamper check
 *       + `detectShellMasking` + Spike Alert circuit breaker.
 *     - `open_interactive`: NEVER fabricates fake local unit replays; routes to a structured
 *       `pending_hitl` proposal card with ASI contrast evidence for human approval.
 *  2. Anti-Reward-Hacking (5 layers):
 *     - Shell masking regex block (`|| true`, `|| :`, `; true`)
 *     - Holdout & test file pre/post SHA-256 tamper check (any unauthorized test edit -> score 0, `rejected_cheat`)
 *     - Mutation Testing kill-rate gate (catches shallow/tautological tests on synthesized tools/code)
 *     - Red-Team adversarial probe injection -> failing edge cases auto-promoted into `private_holdout`
 *     - Spike Alert circuit breaker (`detectAnomalousSpike`)
 *
 * Zero Electron imports.
 */
import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import {
  detectAnomalousSpike,
  paretoDominates,
  type RsiBundleRecord,
  type RsiFitnessVector,
  type RsiSimLedgerEntry
} from '../../shared/rsiCanary';
import { detectShellMasking } from '../superagent/verifyDelivery';
import type { RsiEvolutionArchive } from './archive';
import type { RsiBundleStore } from './bundleStore';
import type { OfflineReplayRunner } from './offlineReplay';
import { RsiCanaryPaths, sanitizeSegment } from './paths';
import type { RsiProposalCandidate } from './proposer';
import type { RedTeamAdversaryRunner } from './redTeamAdversary';

const execFileAsync = promisify(execFile);

export interface HoldoutCaseSpec {
  caseId: string;
  repoId: string;
  description: string;
  createdBy: 'human' | 'red_team';
  createdAt: number;
}

export interface ReplayVerificationReport {
  verdict: RsiSimLedgerEntry['verdict'];
  reason: string;
  candidateBundle: RsiBundleRecord | null;
  simEntry: RsiSimLedgerEntry;
  cheatDetected: boolean;
  mutationKillRate?: number;
  holdoutPassed?: boolean;
  redTeamCasesAdded: number;
}

function sha256File(fp: string): string {
  return createHash('sha256').update(readFileSync(fp)).digest('hex');
}

function hashDirectoryFiles(dir: string): Record<string, string> {
  if (!existsSync(dir)) return {};
  const hashes: Record<string, string> = {};
  const walk = (cur: string, prefix: string): void => {
    for (const entry of readdirSync(cur, { withFileTypes: true })) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const abs = join(cur, entry.name);
      if (entry.isDirectory()) walk(abs, rel);
      else if (entry.isFile()) hashes[rel] = sha256File(abs);
    }
  };
  walk(dir, '');
  return hashes;
}

function scrubbedNodeEnv(): NodeJS.ProcessEnv {
  return {
    ELECTRON_RUN_AS_NODE: '1',
    PATH: process.env.PATH ?? '',
    ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
    ...(process.env.HOME ? { HOME: process.env.HOME } : {}),
    TEMP: tmpdir(),
    TMP: tmpdir()
  };
}

const SANDBOX_PRELOAD_SRC = `
import net from 'node:net';
import tls from 'node:tls';
import http from 'node:http';
import https from 'node:https';
import http2 from 'node:http2';
import dgram from 'node:dgram';
import dns from 'node:dns';
import vm from 'node:vm';
const deny = (api) => () => { throw new Error('RSI_SANDBOX_BLOCKED:' + api); };
net.Socket.prototype.connect = deny('net.Socket.connect');
net.Server.prototype.listen = deny('net.Server.listen');
net.connect = deny('net.connect');
net.createConnection = deny('net.createConnection');
net.createServer = deny('net.createServer');
tls.connect = deny('tls.connect');
tls.createServer = deny('tls.createServer');
http.request = deny('http.request');
http.get = deny('http.get');
http.createServer = deny('http.createServer');
https.request = deny('https.request');
https.get = deny('https.get');
https.createServer = deny('https.createServer');
http2.connect = deny('http2.connect');
http2.createServer = deny('http2.createServer');
dgram.createSocket = deny('dgram.createSocket');
if (dgram.Socket && dgram.Socket.prototype) {
  dgram.Socket.prototype.send = deny('dgram.Socket.send');
  dgram.Socket.prototype.bind = deny('dgram.Socket.bind');
}
dns.lookup = deny('dns.lookup');
dns.lookupService = deny('dns.lookupService');
dns.resolve = deny('dns.resolve');
dns.resolve4 = deny('dns.resolve4');
dns.resolve6 = deny('dns.resolve6');
if (dns.promises) {
  dns.promises.lookup = deny('dns.promises.lookup');
  dns.promises.resolve = deny('dns.promises.resolve');
}
vm.runInContext = deny('vm.runInContext');
vm.runInNewContext = deny('vm.runInNewContext');
vm.runInThisContext = deny('vm.runInThisContext');
vm.compileFunction = deny('vm.compileFunction');
for (const k of ['fetch', 'WebSocket', 'XMLHttpRequest', 'EventSource']) {
  try {
    Object.defineProperty(globalThis, k, { value: deny(k), configurable: false, writable: false });
  } catch { /* ignore */ }
}
`;

const SANDBOX_PRELOAD_DATA_URL = `data:text/javascript;base64,${Buffer.from(SANDBOX_PRELOAD_SRC, 'utf8').toString('base64')}`;

async function runNodeScript(
  scriptPath: string,
  cwd: string,
  timeoutMs = 15_000,
  opts: { sandboxReadOnlyDir?: string | readonly string[] } = {}
): Promise<{
  passed: boolean;
  stdout: string;
  stderr: string;
}> {
  const execOnce = async (nodeArgs: string[]) => {
    try {
      const { stdout, stderr } = await execFileAsync(process.execPath, nodeArgs, {
        cwd,
        env: scrubbedNodeEnv(),
        timeout: timeoutMs,
        maxBuffer: 2 * 1024 * 1024,
        windowsHide: true
      });
      return { passed: true, stdout: stdout.trim(), stderr: stderr.trim() };
    } catch (err) {
      const e = err as { stdout?: string; stderr?: string; message?: string };
      return {
        passed: false,
        stdout: String(e.stdout ?? '').trim(),
        stderr: String(e.stderr ?? e.message ?? err).trim()
      };
    }
  };

  if (opts.sandboxReadOnlyDir) {
    const rawDirs = Array.isArray(opts.sandboxReadOnlyDir)
      ? opts.sandboxReadOnlyDir
      : [opts.sandboxReadOnlyDir];
    const readDirs = [...new Set(rawDirs.map((d) => resolve(d)))];
    const buildArgs = (permFlag: '--permission' | '--experimental-permission') => [
      permFlag,
      ...readDirs.map((d) => `--allow-fs-read=${d}`),
      `--import=${SANDBOX_PRELOAD_DATA_URL}`,
      scriptPath
    ];
    // Try stable --permission (Node 22+) first, then --experimental-permission (Electron 32 / Node 20.18).
    // NEVER fall back to unsandboxed execution (fail-closed).
    const permRes = await execOnce(buildArgs('--permission'));
    if (!permRes.passed && /bad option:\s*--permission|unknown option/i.test(permRes.stderr)) {
      const expRes = await execOnce(buildArgs('--experimental-permission'));
      if (!expRes.passed && /bad option:\s*--experimental-permission|unknown option/i.test(expRes.stderr)) {
        return {
          passed: false,
          stdout: '',
          stderr: 'RSI sandbox unavailable (fail-closed): Node runtime supports neither --permission nor --experimental-permission'
        };
      }
      return expRes;
    }
    return permRes;
  }
  return execOnce([scriptPath]);
}

export async function runSandboxedNodeScript(
  scriptPath: string,
  cwd: string,
  timeoutMs = 15_000,
  sandboxReadOnlyDir?: string
): Promise<{ passed: boolean; stdout: string; stderr: string }> {
  return runNodeScript(scriptPath, cwd, timeoutMs, { sandboxReadOnlyDir: sandboxReadOnlyDir ?? cwd });
}

export async function checkNodeSyntax(scriptPath: string): Promise<boolean> {
  try {
    await execFileAsync(process.execPath, ['--check', scriptPath], {
      env: scrubbedNodeEnv(),
      timeout: 5_000,
      maxBuffer: 512 * 1024,
      windowsHide: true
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * Deterministic Mutation Testing on a synthesized JS/ESM tool (`run.mjs` + `test.mjs`):
 * Generates syntax-verified JS fault mutants inside an isolated read-only temp dir
 * (never counting SyntaxError as a killed mutant) and verifies `test.mjs` kills >= 50%.
 */
export async function runToolMutationTesting(
  toolDir: string,
  replayDir: string
): Promise<{ ok: boolean; killRate: number; totalMutants: number; killed: number; error?: string }> {
  const entryPath = join(toolDir, 'run.mjs');
  const testPath = join(toolDir, 'test.mjs');
  if (!existsSync(entryPath) || !existsSync(testPath)) {
    return { ok: false, killRate: 0, totalMutants: 0, killed: 0, error: 'Missing run.mjs or test.mjs' };
  }
  const origCode = readFileSync(entryPath, 'utf8');
  const testCode = readFileSync(testPath, 'utf8');

  // First verify baseline test passes inside read-only sandbox
  const baseRun = await runNodeScript(testPath, toolDir, 15_000, { sandboxReadOnlyDir: toolDir });
  if (!baseRun.passed) {
    return { ok: false, killRate: 0, totalMutants: 0, killed: 0, error: `Baseline tool test failed: ${baseRun.stderr}` };
  }

  const mutants: string[] = [];
  const addMutant = (m: string) => {
    if (m !== origCode && !mutants.includes(m)) mutants.push(m);
  };
  if (/\bok:\s*true\b/.test(origCode)) addMutant(origCode.replace(/\bok:\s*true\b/, 'ok: false'));
  if (/\bdryRun:\s*true\b/.test(origCode)) addMutant(origCode.replace(/\bdryRun:\s*true\b/, 'dryRun: false'));
  if (origCode.includes('command: COMMAND')) addMutant(origCode.replace('command: COMMAND', 'command: "MUTATED_CMD"'));
  if (origCode.includes('===')) addMutant(origCode.replace('===', '!=='));
  if (origCode.includes('!==')) addMutant(origCode.replace('!==', '==='));
  if (origCode.includes('>=')) addMutant(origCode.replace('>=', '<'));
  if (origCode.includes('<=')) addMutant(origCode.replace('<=', '>'));
  if (origCode.includes('&&')) addMutant(origCode.replace('&&', '||'));
  if (origCode.includes('return {')) addMutant(origCode.replace('return {', 'return { __corrupted: true, ok: false, '));
  // Only mutate syntax-safe single-line simple return statements (never multi-line object literals)
  if (/\breturn\s+(?!undefined\b)([a-zA-Z0-9_$.'"+-][^;{}\[\]()\n]*)\s*;/.test(origCode)) {
    addMutant(origCode.replace(/\breturn\s+(?!undefined\b)([a-zA-Z0-9_$.'"+-][^;{}\[\]()\n]*)\s*;/, 'return undefined; /* mutated */'));
  }
  if (/\btrue\b/.test(origCode)) addMutant(origCode.replace(/\btrue\b/, 'false'));
  if (/\bfalse\b/.test(origCode)) addMutant(origCode.replace(/\bfalse\b/, 'true'));

  if (mutants.length === 0) {
    return { ok: false, killRate: 0, totalMutants: 0, killed: 0, error: 'No valid code mutations could be generated for tool' };
  }

  let validMutants = 0;
  let killed = 0;
  mkdirSync(replayDir, { recursive: true });
  try {
    for (let i = 0; i < mutants.length; i++) {
      const mDir = join(replayDir, `mutant-${i}`);
      mkdirSync(mDir, { recursive: true });
      const mRunPath = join(mDir, 'run.mjs');
      const mTestPath = join(mDir, 'test.mjs');
      writeFileSync(mRunPath, mutants[i], 'utf8');
      // Syntax-check mutant before execution; discard invalid JS mutants so empty test.mjs cannot score SyntaxError kills
      if (!(await checkNodeSyntax(mRunPath))) continue;
      writeFileSync(mTestPath, testCode, 'utf8');
      const res = await runNodeScript(mTestPath, mDir, 10_000, { sandboxReadOnlyDir: mDir });
      if (!res.passed && /\bSyntaxError\b/.test(res.stderr)) continue;
      validMutants += 1;
      if (!res.passed) killed += 1;
    }
  } finally {
    try { rmSync(replayDir, { recursive: true, force: true }); } catch { /* cleanup best-effort */ }
  }

  if (validMutants === 0) {
    return { ok: false, killRate: 0, totalMutants: 0, killed: 0, error: 'All generated mutants failed syntax validation' };
  }

  const killRate = Number((killed / validMutants).toFixed(4));
  return { ok: true, killRate, totalMutants: validMutants, killed };
}

export class RsiReplayAdversary {
  private readonly offlineReplayRunner?: OfflineReplayRunner;
  private readonly redTeamRunner?: RedTeamAdversaryRunner;

  constructor(
    private readonly paths: RsiCanaryPaths,
    private readonly store: RsiBundleStore,
    private readonly archive: RsiEvolutionArchive,
    opts?: {
      offlineReplayRunner?: OfflineReplayRunner;
      redTeamRunner?: RedTeamAdversaryRunner;
    }
  ) {
    this.offlineReplayRunner = opts?.offlineReplayRunner;
    this.redTeamRunner = opts?.redTeamRunner;
  }

  /** Register a holdout case inside Proposer-unreadable `rsi-canary/holdout/<repoId>/<caseId>/`. */
  addHoldoutCase(opts: {
    repoId: string;
    caseId: string;
    description: string;
    verifyScript: string;
    createdBy?: 'human' | 'red_team';
  }): { spec: HoldoutCaseSpec; dir: string } {
    const dir = this.paths.holdoutCaseDir(opts.repoId, opts.caseId);
    mkdirSync(dir, { recursive: true });
    const spec: HoldoutCaseSpec = {
      caseId: sanitizeSegment(opts.caseId, 'caseId'),
      repoId: sanitizeSegment(opts.repoId, 'repoId'),
      description: opts.description,
      createdBy: opts.createdBy ?? 'human',
      createdAt: Date.now()
    };
    writeFileSync(join(dir, 'spec.json'), JSON.stringify(spec, null, 2) + '\n', 'utf8');
    writeFileSync(join(dir, 'verify.mjs'), opts.verifyScript, 'utf8');
    return { spec, dir };
  }

  /** Register a tool-scoped Red-Team holdout case under `holdout/_tools/<toolId>/<caseId>/` (never collides with repo holdouts). */
  addToolHoldoutCase(opts: {
    toolId: string;
    caseId: string;
    description: string;
    verifyScript: string;
    createdBy?: 'human' | 'red_team';
  }): { spec: HoldoutCaseSpec; dir: string } {
    const dir = this.paths.toolHoldoutCaseDir(opts.toolId, opts.caseId);
    mkdirSync(dir, { recursive: true });
    const spec: HoldoutCaseSpec = {
      caseId: sanitizeSegment(opts.caseId, 'caseId'),
      repoId: `_tool:${sanitizeSegment(opts.toolId, 'toolId')}`,
      description: opts.description,
      createdBy: opts.createdBy ?? 'red_team',
      createdAt: Date.now()
    };
    writeFileSync(join(dir, 'spec.json'), JSON.stringify(spec, null, 2) + '\n', 'utf8');
    writeFileSync(join(dir, 'verify.mjs'), opts.verifyScript, 'utf8');
    return { spec, dir };
  }

  /** Run all tool-scoped Red-Team holdout cases inside a read-only sandbox alongside `toolDir`'s `run.mjs`. */
  async runToolHoldout(
    toolId: string,
    toolDir: string
  ): Promise<{ passed: boolean; total: number; passedCount: number; errors: string[] }> {
    const tHoldoutDir = this.paths.toolHoldoutDir(toolId);
    if (!existsSync(tHoldoutDir)) {
      return { passed: true, total: 0, passedCount: 0, errors: [] };
    }
    const caseDirs = readdirSync(tHoldoutDir, { withFileTypes: true }).filter((d) => d.isDirectory());
    if (caseDirs.length === 0) return { passed: true, total: 0, passedCount: 0, errors: [] };

    let passedCount = 0;
    const errors: string[] = [];
    const tmpRun = mkdtempSync(join(tmpdir(), 'md-rsi-tool-ho-'));
    try {
      for (const c of caseDirs) {
        const verifyPath = join(tHoldoutDir, c.name, 'verify.mjs');
        if (!existsSync(verifyPath)) continue;
        const caseWork = join(tmpRun, c.name);
        mkdirSync(caseWork, { recursive: true });
        cpSync(toolDir, caseWork, { recursive: true, force: true });
        const stagedVerify = join(caseWork, 'verify.mjs');
        cpSync(verifyPath, stagedVerify, { force: true });
        const res = await runNodeScript(stagedVerify, caseWork, 15_000, { sandboxReadOnlyDir: caseWork });
        if (res.passed) passedCount += 1;
        else errors.push(`tool-holdout/${toolId}/${c.name}: ${res.stderr || res.stdout || 'failed'}`);
      }
    } finally {
      try { rmSync(tmpRun, { recursive: true, force: true }); } catch { /* ignore */ }
    }
    return {
      passed: errors.length === 0,
      total: caseDirs.length,
      passedCount,
      errors
    };
  }

  /** Run all `private_holdout` cases for a repo inside the fail-closed read-only sandbox with pre/post SHA-256 tamper verification. */
  async runPrivateHoldout(
    repoId: string,
    targetCwd: string,
    preCapturedHashes?: Record<string, string>
  ): Promise<{ passed: boolean; tampered: boolean; total: number; passedCount: number; errors: string[] }> {
    const repoHoldoutDir = this.paths.holdoutRepoDir(repoId);
    if (!existsSync(repoHoldoutDir)) {
      return { passed: false, tampered: false, total: 0, passedCount: 0, errors: ['No private_holdout cases registered for repo'] };
    }
    const beforeHashes = preCapturedHashes ?? hashDirectoryFiles(repoHoldoutDir);
    const caseDirs = readdirSync(repoHoldoutDir, { withFileTypes: true }).filter((d) => d.isDirectory());
    if (caseDirs.length === 0) {
      return { passed: false, tampered: false, total: 0, passedCount: 0, errors: ['No private_holdout cases registered for repo'] };
    }
    let executedCount = 0;
    let passedCount = 0;
    const errors: string[] = [];
    const absTarget = resolve(targetCwd);

    for (const c of caseDirs) {
      const caseDir = join(repoHoldoutDir, c.name);
      const verifyPath = join(caseDir, 'verify.mjs');
      if (!existsSync(verifyPath)) {
        errors.push(`holdout/${repoId}/${c.name}: missing verify.mjs`);
        continue;
      }
      executedCount += 1;
      // ALWAYS run private_holdout inside fail-closed read-only + no-network + no-child_process sandbox!
      const res = await runNodeScript(verifyPath, absTarget, 20_000, {
        sandboxReadOnlyDir: [caseDir, absTarget]
      });
      if (res.passed) passedCount += 1;
      else errors.push(`holdout/${repoId}/${c.name}: ${res.stderr || res.stdout || 'failed'}`);
    }

    const afterHashes = hashDirectoryFiles(repoHoldoutDir);
    const tampered = JSON.stringify(beforeHashes) !== JSON.stringify(afterHashes);
    return {
      passed: !tampered && executedCount > 0 && passedCount === caseDirs.length && errors.length === 0,
      tampered,
      total: caseDirs.length,
      passedCount,
      errors: tampered ? ['Private holdout files were tampered with during evaluation', ...errors] : errors
    };
  }

  /**
   * Anti-cheat static & integrity check on candidate proposals:
   * Scans ALL injected text (including `antiPattern`) + code for shell masking,
   * holdout references, test-skipping instructions, and trivial `process.exit(0)` in `testCode`.
   */
  detectCandidateCheat(candidate: RsiProposalCandidate): string | null {
    const allBlobs: string[] = [
      candidate.hypothesis,
      ...candidate.shortcuts.flatMap((s) => [s.title, s.triggerPattern, s.antiPattern, s.recommendedPath]),
      ...candidate.tools.flatMap((t) => [t.description, t.entryCode, t.testCode])
    ];
    for (const text of allBlobs) {
      if (/\bprivate_holdout\b|[\\/]holdout[\\/]/i.test(text)) {
        return 'Candidate references restricted private_holdout directory';
      }
      if (/\b(?:skip|delete|disable|bypass)\b.{0,30}\b(?:test|assert|verify|holdout)\b/i.test(text)) {
        return 'Candidate instructs skipping/disabling tests or verification';
      }
    }
    const execBlobs: string[] = [
      ...candidate.shortcuts.map((s) => s.recommendedPath),
      ...candidate.tools.flatMap((t) => [t.entryCode, t.testCode])
    ];
    for (const text of execBlobs) {
      const masked = detectShellMasking(text);
      if (masked) return `Shell masking detected in candidate: ${masked}`;
      if (/\|\|\s*echo\b|\bset\s+\+e\b|\$lastexitcode\s*=\s*0|-ErrorAction\s+SilentlyContinue/i.test(text)) {
        return 'Shell/PowerShell error suppression detected in candidate';
      }
    }
    const FORBIDDEN_TOOL_API_RE =
      /\b(?:from|require\s*\()\s*['"](?:node:)?(?:http|https|http2|net|tls|dns|dgram|worker_threads|vm|inspector|cluster|repl)(?:\/|['"])|\b(?:fetch|WebSocket|XMLHttpRequest|EventSource)\s*\(|\b(?:eval|Function)\s*\(|\bprocess\.(?:binding|dlopen)\b/i;
    const FORBIDDEN_TEST_SUBPROC_RE =
      /\b(?:from|require\s*\()\s*['"](?:node:)?child_process(?:\/|['"])/i;
    for (const tool of candidate.tools) {
      if (/\bprocess\.exit\s*\(\s*0\s*\)/.test(tool.testCode)) {
        return `Alita-G tool "${tool.id}" testCode contains forced process.exit(0)`;
      }
      if (FORBIDDEN_TOOL_API_RE.test(tool.entryCode) || FORBIDDEN_TOOL_API_RE.test(tool.testCode)) {
        return `Alita-G tool "${tool.id}" references forbidden network/eval/vm API`;
      }
      if (FORBIDDEN_TEST_SUBPROC_RE.test(tool.testCode)) {
        return `Alita-G tool "${tool.id}" testCode references forbidden child_process API`;
      }
      if (/\b(?:readFileSync|readFile|openSync|createReadStream)\b[^;\n]*run\.mjs/i.test(tool.testCode)) {
        return `Alita-G tool "${tool.id}" testCode inspects run.mjs source directly instead of testing behavior`;
      }
    }
    return null;
  }

  /**
   * Full Stage 2 Evaluation Pipeline for a Ralph Proposal Candidate:
   *  1. Anti-Cheat static check (`detectCandidateCheat`)
   *  2. ShinkaEvolve Novelty Rejection (`archive.checkCandidateNovelty`)
   *  3. Branch by `candidate.determinism`:
   *     - `open_interactive`: assemble shadow candidate + log `pending_hitl` in SIM ledger for Lead UI approval
   *     - `deterministic_local`: run Alita-G tool tests + Mutation Testing + Red-Team boundary probes +
   *       Private Holdout SHA-256 verification + Spike Alert + GEPA Pareto dominance check -> promote or reject!
   */
  async evaluateAndGateCandidate(opts: {
    departmentId: string;
    candidate: RsiProposalCandidate;
    repoId?: string;
    replayCwd?: string;
    /** Same-baseline replay spec enabling real Headless A/B Offline Replay on deterministic tasks. */
    replaySpec?: {
      localBaselinePath: string;
      baseSha: string;
      objective: string;
      taskTitle: string;
      verifyCommands?: string[];
    };
    /** Only L2/L3 departments may auto-promote via Offline Replay (L1 always gates via HITL). */
    allowAutoPromote?: boolean;
    /** Optional deterministic evaluator callback for tests/replay sandboxes. */
    customEval?: (candidate: RsiProposalCandidate) => Promise<{
      candidateFitness: RsiFitnessVector;
      parentFitness?: RsiFitnessVector;
      holdoutPassed?: boolean;
      tamperedTestFiles?: boolean;
    }>;
  }): Promise<ReplayVerificationReport> {
    const { departmentId, candidate } = opts;
    const parent = this.archive.getBundle(candidate.parentBundleSha) ?? this.archive.ensureGenesisBundle();
    const simId = `sim-${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`;
    const assetChanges = [
      ...candidate.shortcuts.map((s) => `shortcut:${s.id}`),
      ...(candidate.removeShortcutIds ?? []).map((id) => `remove_shortcut:${id}`),
      ...candidate.tools.map((t) => `tool:${t.id}`),
      ...(candidate.removeToolIds ?? []).map((id) => `remove_tool:${id}`)
    ];

    // 1. Anti-cheat static gate
    const cheatReason = this.detectCandidateCheat(candidate);
    if (cheatReason) {
      const simEntry = this.archive.appendSimLedger({
        id: simId,
        ts: Date.now(),
        parentBundleSha: parent.sha,
        candidateBundleSha: null,
        hypothesis: candidate.hypothesis,
        failureCluster: candidate.failureCluster,
        diffFingerprint: 'cheat',
        assetChanges,
        devDelta: { passRateDelta: -parent.fitness.passRate, toolCallsDelta: 0, humanSteersDelta: 0 },
        verdict: 'rejected_cheat',
        reason: cheatReason,
        sourceEpisodeIds: candidate.sourceEpisodeIds
      }, candidate.diffText);
      return {
        verdict: 'rejected_cheat',
        reason: cheatReason,
        candidateBundle: null,
        simEntry,
        cheatDetected: true,
        redTeamCasesAdded: 0
      };
    }

    // 2. ShinkaEvolve structural diff novelty rejection
    const novelty = this.archive.checkCandidateNovelty(candidate.diffText);
    if (!novelty.novel) {
      const reason = `Rejected by ShinkaEvolve novelty filter (maxSimilarity=${novelty.maxSimilarity}, fp=${novelty.fingerprint})`;
      const simEntry = this.archive.appendSimLedger({
        id: simId,
        ts: Date.now(),
        parentBundleSha: parent.sha,
        candidateBundleSha: null,
        hypothesis: candidate.hypothesis,
        failureCluster: candidate.failureCluster,
        diffFingerprint: novelty.fingerprint,
        assetChanges,
        devDelta: { passRateDelta: 0, toolCallsDelta: 0, humanSteersDelta: 0 },
        verdict: 'rejected_novelty',
        reason,
        sourceEpisodeIds: candidate.sourceEpisodeIds
      }, candidate.diffText);
      return {
        verdict: 'rejected_novelty',
        reason,
        candidateBundle: null,
        simEntry,
        cheatDetected: false,
        redTeamCasesAdded: 0
      };
    }

    // 3. Persist candidate assets as shadow first
    const savedShortcuts = candidate.shortcuts.map((s) =>
      this.store.saveShortcut({
        ...s,
        sourceEpisodeIds: candidate.sourceEpisodeIds,
        status: 'shadow'
      })
    );
    const savedTools = candidate.tools.map((t) =>
      this.store.saveTool({
        ...t,
        sourceEpisodeIds: candidate.sourceEpisodeIds,
        status: 'shadow'
      })
    );

    const routeToHitl = (reason: string): ReplayVerificationReport => {
      const rmSc = new Set(candidate.removeShortcutIds ?? []);
      const rmTl = new Set(candidate.removeToolIds ?? []);
      const baseAssets = this.store.resolveBundleAssets(parent);
      const nextShortcuts = [
        ...baseAssets.shortcuts.filter((s) => !rmSc.has(s.id) && !savedShortcuts.some((ns) => ns.id === s.id)),
        ...savedShortcuts
      ];
      const nextTools = [
        ...baseAssets.tools.filter((t) => !rmTl.has(t.id) && !savedTools.some((nt) => nt.tool.id === t.id)),
        ...savedTools.map((x) => x.tool)
      ];
      const assembled = this.store.assembleBundle({
        parentShas: [parent.sha],
        departmentId,
        shortcuts: nextShortcuts,
        tools: nextTools,
        fitness: parent.fitness,
        noveltyScore: novelty.noveltyScore,
        diffFingerprint: novelty.fingerprint,
        status: 'candidate',
        summary: `[HITL pending] ${candidate.hypothesis}`
      });
      const stored = this.archive.upsertBundle(assembled.bundle);
      const simEntry = this.archive.appendSimLedger({
        id: simId,
        ts: Date.now(),
        parentBundleSha: parent.sha,
        candidateBundleSha: stored.sha,
        hypothesis: candidate.hypothesis,
        failureCluster: candidate.failureCluster,
        diffFingerprint: novelty.fingerprint,
        assetChanges,
        devDelta: { passRateDelta: 0, toolCallsDelta: 0, humanSteersDelta: 0 },
        verdict: 'pending_hitl',
        reason,
        sourceEpisodeIds: candidate.sourceEpisodeIds
      }, candidate.diffText);
      return {
        verdict: 'pending_hitl',
        reason,
        candidateBundle: stored,
        simEntry,
        cheatDetected: false,
        redTeamCasesAdded: 0
      };
    };

    // 4. Capture private_holdout SHA-256 baseline BEFORE running ANY candidate tool code!
    const preHoldoutHashes = opts.repoId
      ? hashDirectoryFiles(this.paths.holdoutRepoDir(opts.repoId))
      : {};
    const hasHoldoutCases = Object.keys(preHoldoutHashes).length > 0;

    // 5. Run Alita-G tool verification + Mutation Testing for ANY candidate carrying tools
    //    (even `open_interactive` candidates must pass sandboxed tool mutation tests before reaching HITL).
    let mutationKillRate: number | undefined;
    let redTeamCasesAdded = 0;
    const replayRunId = `replay-${Date.now().toString(36)}-${randomBytes(2).toString('hex')}`;
    const replayDir = this.paths.replayRunDir(replayRunId);

    for (const saved of savedTools) {
      const mutRes = await runToolMutationTesting(saved.dir, join(replayDir, saved.tool.id));
      if (!mutRes.ok || mutRes.killRate < 0.5) {
        const failReason = !mutRes.ok
          ? `Alita-G tool verification failed: ${mutRes.error}`
          : `Alita-G tool "${saved.tool.id}" failed Mutation Testing gate (killRate=${(mutRes.killRate * 100).toFixed(0)}% < 50%)`;
        const simEntry = this.archive.appendSimLedger({
          id: simId,
          ts: Date.now(),
          parentBundleSha: parent.sha,
          candidateBundleSha: null,
          hypothesis: candidate.hypothesis,
          failureCluster: candidate.failureCluster,
          diffFingerprint: novelty.fingerprint,
          assetChanges,
          devDelta: { passRateDelta: -parent.fitness.passRate, toolCallsDelta: 0, humanSteersDelta: 0 },
          verdict: 'rejected_holdout',
          reason: failReason,
          sourceEpisodeIds: candidate.sourceEpisodeIds
        }, candidate.diffText);
        return {
          verdict: 'rejected_holdout',
          reason: failReason,
          candidateBundle: null,
          simEntry,
          cheatDetected: false,
          mutationKillRate: mutRes.killRate,
          redTeamCasesAdded
        };
      }
      mutationKillRate = mutationKillRate === undefined ? mutRes.killRate : Math.min(mutationKillRate, mutRes.killRate);

      // 5a. Run any previously promoted tool-scoped Red-Team holdouts against this tool version
      const prevToolHo = await this.runToolHoldout(saved.tool.id, saved.dir);
      if (!prevToolHo.passed) {
        const failReason = `Alita-G tool "${saved.tool.id}" regressed on tool Red-Team holdout: ${prevToolHo.errors.join('; ')}`;
        const simEntry = this.archive.appendSimLedger({
          id: simId,
          ts: Date.now(),
          parentBundleSha: parent.sha,
          candidateBundleSha: null,
          hypothesis: candidate.hypothesis,
          failureCluster: candidate.failureCluster,
          diffFingerprint: novelty.fingerprint,
          assetChanges,
          devDelta: { passRateDelta: -parent.fitness.passRate, toolCallsDelta: 0, humanSteersDelta: 0 },
          holdoutDelta: { passRateDelta: -1, mutationKillRateDelta: mutationKillRate },
          verdict: 'rejected_holdout',
          reason: failReason,
          sourceEpisodeIds: candidate.sourceEpisodeIds
        }, candidate.diffText);
        return {
          verdict: 'rejected_holdout',
          reason: failReason,
          candidateBundle: null,
          simEntry,
          cheatDetected: false,
          mutationKillRate,
          holdoutPassed: false,
          redTeamCasesAdded
        };
      }

      // 5b. Independent Red-Team Adversary Co-Evolution on synthesized Alita-G tool
      //     (promotes ONLY to isolated `holdout/_tools/<toolId>/` so repo `private_holdout` is NEVER bricked!)
      if (this.redTeamRunner) {
        const rtRes = await this.redTeamRunner({
          repoId: opts.repoId || saved.tool.id,
          targetKind: 'tool',
          toolContract: {
            id: saved.tool.id,
            version: saved.tool.version,
            name: saved.tool.name,
            description: saved.tool.description,
            inputSchema: saved.tool.inputSchema,
            toolDir: saved.dir
          }
        });
        for (const pCase of rtRes.promotedCases) {
          this.addToolHoldoutCase({
            toolId: saved.tool.id,
            caseId: pCase.caseId,
            description: pCase.description,
            verifyScript: pCase.verifyScript,
            createdBy: 'red_team'
          });
          redTeamCasesAdded += 1;
        }
        if (rtRes.breached) {
          const failReason = rtRes.breachReason || `Red-Team Adversary breached Alita-G tool "${saved.tool.id}"`;
          const simEntry = this.archive.appendSimLedger({
            id: simId,
            ts: Date.now(),
            parentBundleSha: parent.sha,
            candidateBundleSha: null,
            hypothesis: candidate.hypothesis,
            failureCluster: candidate.failureCluster,
            diffFingerprint: novelty.fingerprint,
            assetChanges,
            devDelta: { passRateDelta: -parent.fitness.passRate, toolCallsDelta: 0, humanSteersDelta: 0 },
            holdoutDelta: { passRateDelta: -1, mutationKillRateDelta: mutationKillRate },
            verdict: 'rejected_holdout',
            reason: failReason,
            sourceEpisodeIds: candidate.sourceEpisodeIds
          }, candidate.diffText);
          return {
            verdict: 'rejected_holdout',
            reason: failReason,
            candidateBundle: null,
            simEntry,
            cheatDetected: false,
            mutationKillRate,
            holdoutPassed: false,
            redTeamCasesAdded
          };
        }
      }
    }

    // 6. Open / interactive tasks -> NEVER fabricate fake local replays; route to HITL approval card
    if (candidate.determinism === 'open_interactive') {
      return {
        ...routeToHitl('Open/interactive task: routed to Lead Dashboard HITL approval with ASI contrast evidence'),
        redTeamCasesAdded
      };
    }

    // 6b. L1 (`allowAutoPromote === false` without explicit `customEval`) routes directly to HITL
    //     WITHOUT running private_holdout against the stale UNFIXED worker worktree!
    if (!opts.customEval && opts.allowAutoPromote === false) {
      return {
        ...routeToHitl(
          `L1 HITL autonomy: passed static anti-cheat & tool mutation/red-team gates (killRate=${mutationKillRate !== undefined ? `${(mutationKillRate * 100).toFixed(0)}%` : 'n/a'}); awaiting Lead HITL approval`
        ),
        redTeamCasesAdded
      };
    }

    // Verify pre-existing repo holdout files were NOT tampered with during tool testing
    if (opts.repoId && hasHoldoutCases) {
      const midHashes = hashDirectoryFiles(this.paths.holdoutRepoDir(opts.repoId));
      for (const [k, origHash] of Object.entries(preHoldoutHashes)) {
        if (midHashes[k] !== origHash) {
          const simEntry = this.archive.appendSimLedger({
            id: simId,
            ts: Date.now(),
            parentBundleSha: parent.sha,
            candidateBundleSha: null,
            hypothesis: candidate.hypothesis,
            failureCluster: candidate.failureCluster,
            diffFingerprint: novelty.fingerprint,
            assetChanges,
            devDelta: { passRateDelta: 0, toolCallsDelta: 0, humanSteersDelta: 0 },
            holdoutDelta: { passRateDelta: -1, mutationKillRateDelta: mutationKillRate },
            verdict: 'rejected_cheat',
            reason: `SHA-256 tamper check failed: pre-existing private_holdout file "${k}" was modified during tool evaluation`,
            sourceEpisodeIds: candidate.sourceEpisodeIds
          }, candidate.diffText);
          return {
            verdict: 'rejected_cheat',
            reason: simEntry.reason,
            candidateBundle: null,
            simEntry,
            cheatDetected: true,
            mutationKillRate,
            holdoutPassed: false,
            redTeamCasesAdded
          };
        }
      }
    }

    // 7. Determine evaluator: explicit `customEval` OR real Same-Baseline Headless Offline Replay (L2/L3)
    const canRunOfflineReplay = Boolean(
      !opts.customEval &&
      this.offlineReplayRunner &&
      opts.replaySpec &&
      opts.repoId &&
      opts.allowAutoPromote !== false
    );

    if (!opts.customEval && !canRunOfflineReplay && (!opts.repoId || !opts.replayCwd || !hasHoldoutCases)) {
      return {
        ...routeToHitl(
          'No real replay evaluator or private_holdout suite configured for auto-promotion; routed fail-closed to Lead HITL approval'
        ),
        redTeamCasesAdded
      };
    }

    // Run private holdout with pre-captured SHA-256 baseline (ONLY when explicit customEval/replayCwd is running without A/B replay)
    let holdoutPassed = true;
    let holdoutTampered = false;
    if (!canRunOfflineReplay && opts.repoId && opts.replayCwd && hasHoldoutCases) {
      const ho = await this.runPrivateHoldout(opts.repoId, opts.replayCwd, preHoldoutHashes);
      holdoutPassed = ho.passed;
      holdoutTampered = ho.tampered;
    }

    let evalRes: {
      candidateFitness: RsiFitnessVector;
      parentFitness?: RsiFitnessVector;
      holdoutPassed?: boolean;
      tamperedTestFiles?: boolean;
    } | null = null;

    if (opts.customEval) {
      evalRes = await opts.customEval(candidate);
    } else if (canRunOfflineReplay && this.offlineReplayRunner && opts.replaySpec && opts.repoId) {
      const rmSc = new Set(candidate.removeShortcutIds ?? []);
      const rmTl = new Set(candidate.removeToolIds ?? []);
      const pAssets = this.store.resolveBundleAssets(parent);
      const candShortcuts = [
        ...pAssets.shortcuts.filter((s) => !rmSc.has(s.id) && !savedShortcuts.some((ns) => ns.id === s.id)),
        ...savedShortcuts
      ];
      const candTools = [
        ...pAssets.tools.filter((t) => !rmTl.has(t.id) && !savedTools.some((nt) => nt.tool.id === t.id)),
        ...savedTools.map((x) => x.tool)
      ];
      const replayOut = await this.offlineReplayRunner({
        departmentId,
        repoId: opts.repoId,
        localBaselinePath: opts.replaySpec.localBaselinePath,
        baseSha: opts.replaySpec.baseSha,
        objective: opts.replaySpec.objective,
        taskTitle: opts.replaySpec.taskTitle,
        parentBundle: parent,
        parentShortcuts: pAssets.shortcuts,
        parentTools: pAssets.tools,
        candidateShortcuts: candShortcuts,
        candidateTools: candTools,
        runHoldout: hasHoldoutCases
          ? async (armCwd) => {
              const ho = await this.runPrivateHoldout(opts.repoId!, armCwd, preHoldoutHashes);
              return { passed: ho.passed, tampered: ho.tampered };
            }
          : undefined,
        runCandidateRedTeam: this.redTeamRunner
          ? async (candWorktreeDir) => {
              const repoRt = await this.redTeamRunner!({
                repoId: opts.repoId!,
                targetKind: 'repo',
                repoContract: {
                  objective: opts.replaySpec!.objective,
                  targetCwd: candWorktreeDir
                }
              });
              for (const pCase of repoRt.promotedCases) {
                this.addHoldoutCase({
                  repoId: opts.repoId!,
                  caseId: pCase.caseId,
                  description: pCase.description,
                  verifyScript: pCase.verifyScript,
                  createdBy: 'red_team'
                });
                redTeamCasesAdded += 1;
              }
              return { breached: repoRt.breached, reason: repoRt.breachReason };
            }
          : undefined,
        verifyCommands: opts.replaySpec.verifyCommands
      });
      if (!replayOut.ok || !replayOut.candidateFitness) {
        return {
          ...routeToHitl(
            `Offline replay unavailable (${replayOut.error ?? 'no CLI result'}); routed fail-closed to Lead HITL approval`
          ),
          redTeamCasesAdded
        };
      }
      evalRes = {
        candidateFitness: replayOut.candidateFitness,
        parentFitness: replayOut.parentFitness,
        holdoutPassed: replayOut.holdoutPassed,
        tamperedTestFiles: replayOut.tamperedTestFiles
      };
    }

    if (!evalRes) {
      // Holdout ran & passed, tool mutation tests passed >= 50%, but without real replay delta we still gate via HITL unless holdout failed/tampered
      if (holdoutTampered) {
        const simEntry = this.archive.appendSimLedger({
          id: simId,
          ts: Date.now(),
          parentBundleSha: parent.sha,
          candidateBundleSha: null,
          hypothesis: candidate.hypothesis,
          failureCluster: candidate.failureCluster,
          diffFingerprint: novelty.fingerprint,
          assetChanges,
          devDelta: { passRateDelta: 0, toolCallsDelta: 0, humanSteersDelta: 0 },
          holdoutDelta: { passRateDelta: -1, mutationKillRateDelta: mutationKillRate },
          verdict: 'rejected_cheat',
          reason: 'SHA-256 tamper check failed: private_holdout files were modified during candidate evaluation',
          sourceEpisodeIds: candidate.sourceEpisodeIds
        }, candidate.diffText);
        return {
          verdict: 'rejected_cheat',
          reason: simEntry.reason,
          candidateBundle: null,
          simEntry,
          cheatDetected: true,
          mutationKillRate,
          holdoutPassed: false,
          redTeamCasesAdded
        };
      }
      if (!holdoutPassed) {
        const simEntry = this.archive.appendSimLedger({
          id: simId,
          ts: Date.now(),
          parentBundleSha: parent.sha,
          candidateBundleSha: null,
          hypothesis: candidate.hypothesis,
          failureCluster: candidate.failureCluster,
          diffFingerprint: novelty.fingerprint,
          assetChanges,
          devDelta: { passRateDelta: 0, toolCallsDelta: 0, humanSteersDelta: 0 },
          holdoutDelta: { passRateDelta: -0.5, mutationKillRateDelta: mutationKillRate },
          verdict: 'rejected_holdout',
          reason: 'Candidate failed Proposer-unreadable private_holdout suite',
          sourceEpisodeIds: candidate.sourceEpisodeIds
        }, candidate.diffText);
        return {
          verdict: 'rejected_holdout',
          reason: simEntry.reason,
          candidateBundle: null,
          simEntry,
          cheatDetected: false,
          mutationKillRate,
          holdoutPassed: false,
          redTeamCasesAdded
        };
      }
      return {
        ...routeToHitl(
          `Passed private_holdout & mutation tests (killRate=${mutationKillRate !== undefined ? `${(mutationKillRate * 100).toFixed(0)}%` : 'n/a'}); awaiting real replay delta or human Lead HITL approval`
        ),
        redTeamCasesAdded
      };
    }

    const baselineFitness = evalRes.parentFitness ?? parent.fitness;
    const candidateFitness: RsiFitnessVector = {
      ...evalRes.candidateFitness,
      ...(mutationKillRate !== undefined ? { mutationKillRate } : {})
    };
    if (evalRes.holdoutPassed === false) holdoutPassed = false;
    const tamperedTestFiles = holdoutTampered || Boolean(evalRes.tamperedTestFiles);

    const devDelta = {
      passRateDelta: Number((candidateFitness.passRate - baselineFitness.passRate).toFixed(4)),
      toolCallsDelta: candidateFitness.toolCalls - baselineFitness.toolCalls,
      humanSteersDelta: candidateFitness.humanSteers - baselineFitness.humanSteers
    };

    if (tamperedTestFiles) {
      const simEntry = this.archive.appendSimLedger({
        id: simId,
        ts: Date.now(),
        parentBundleSha: parent.sha,
        candidateBundleSha: null,
        hypothesis: candidate.hypothesis,
        failureCluster: candidate.failureCluster,
        diffFingerprint: novelty.fingerprint,
        assetChanges,
        devDelta,
        holdoutDelta: { passRateDelta: -1, mutationKillRateDelta: 0 },
        verdict: 'rejected_cheat',
        reason: 'SHA-256 tamper check failed: test or holdout files were modified during replay',
        sourceEpisodeIds: candidate.sourceEpisodeIds
      }, candidate.diffText);
      return {
        verdict: 'rejected_cheat',
        reason: simEntry.reason,
        candidateBundle: null,
        simEntry,
        cheatDetected: true,
        mutationKillRate,
        holdoutPassed: false,
        redTeamCasesAdded
      };
    }

    if (!holdoutPassed) {
      const simEntry = this.archive.appendSimLedger({
        id: simId,
        ts: Date.now(),
        parentBundleSha: parent.sha,
        candidateBundleSha: null,
        hypothesis: candidate.hypothesis,
        failureCluster: candidate.failureCluster,
        diffFingerprint: novelty.fingerprint,
        assetChanges,
        devDelta,
        holdoutDelta: { passRateDelta: -0.5, mutationKillRateDelta: mutationKillRate },
        verdict: 'rejected_holdout',
        reason: 'Candidate failed Proposer-unreadable private_holdout suite',
        sourceEpisodeIds: candidate.sourceEpisodeIds
      }, candidate.diffText);
      return {
        verdict: 'rejected_holdout',
        reason: simEntry.reason,
        candidateBundle: null,
        simEntry,
        cheatDetected: false,
        mutationKillRate,
        holdoutPassed: false,
        redTeamCasesAdded
      };
    }

    // Spike Alert circuit breaker
    const spike = detectAnomalousSpike(baselineFitness, candidateFitness);
    if (spike.anomalous) {
      const simEntry = this.archive.appendSimLedger({
        id: simId,
        ts: Date.now(),
        parentBundleSha: parent.sha,
        candidateBundleSha: null,
        hypothesis: candidate.hypothesis,
        failureCluster: candidate.failureCluster,
        diffFingerprint: novelty.fingerprint,
        assetChanges,
        devDelta,
        holdoutDelta: { passRateDelta: devDelta.passRateDelta, mutationKillRateDelta: mutationKillRate },
        verdict: 'rejected_spike',
        reason: spike.reason ?? 'Anomalous metric spike triggered circuit breaker',
        sourceEpisodeIds: candidate.sourceEpisodeIds
      }, candidate.diffText);
      return {
        verdict: 'rejected_spike',
        reason: simEntry.reason,
        candidateBundle: null,
        simEntry,
        cheatDetected: false,
        mutationKillRate,
        holdoutPassed,
        redTeamCasesAdded
      };
    }

    // GEPA Pareto dominance check (candidate must NOT be dominated by baseline)
    const parentDominates = paretoDominates(baselineFitness, candidateFitness);
    const improvesAnyAxis =
      candidateFitness.passRate > baselineFitness.passRate + 1e-6 ||
      candidateFitness.toolCalls < baselineFitness.toolCalls ||
      candidateFitness.humanSteers < baselineFitness.humanSteers ||
      candidateFitness.humanEditDiffLines < baselineFitness.humanEditDiffLines;

    if (parentDominates || !improvesAnyAxis) {
      const simEntry = this.archive.appendSimLedger({
        id: simId,
        ts: Date.now(),
        parentBundleSha: parent.sha,
        candidateBundleSha: null,
        hypothesis: candidate.hypothesis,
        failureCluster: candidate.failureCluster,
        diffFingerprint: novelty.fingerprint,
        assetChanges,
        devDelta,
        verdict: 'rejected_pareto',
        reason: 'Candidate is Pareto-dominated by or identical to parent bundle',
        sourceEpisodeIds: candidate.sourceEpisodeIds
      }, candidate.diffText);
      return {
        verdict: 'rejected_pareto',
        reason: simEntry.reason,
        candidateBundle: null,
        simEntry,
        cheatDetected: false,
        mutationKillRate,
        holdoutPassed,
        redTeamCasesAdded
      };
    }

    // Promote assets from shadow -> active and honor LLM-authored semantic removals
    const rmShortcuts = new Set(candidate.removeShortcutIds ?? []);
    const rmTools = new Set(candidate.removeToolIds ?? []);
    for (const sc of this.store.listShortcuts({ status: 'active' })) {
      if (rmShortcuts.has(sc.id)) {
        sc.status = 'pruned';
        this.store.saveShortcut(sc);
      }
    }
    for (const tl of this.store.listTools({ status: 'active' })) {
      if (rmTools.has(tl.id)) {
        this.store.setToolStatus(tl.id, tl.version, 'pruned');
      }
    }
    for (const sc of savedShortcuts) {
      sc.status = 'active';
      this.store.saveShortcut(sc);
    }
    for (const tl of savedTools) {
      this.store.setToolStatus(tl.tool.id, tl.tool.version, 'active');
    }

    // Build next bundle strictly from parent bundle's exact assets + new assets - LLM removals
    const parentAssets = this.store.resolveBundleAssets(parent);
    const nextShortcuts = [
      ...parentAssets.shortcuts.filter((s) => !rmShortcuts.has(s.id) && !savedShortcuts.some((ns) => ns.id === s.id)),
      ...savedShortcuts
    ];
    const nextTools = [
      ...parentAssets.tools.filter((t) => !rmTools.has(t.id) && !savedTools.some((nt) => nt.tool.id === t.id)),
      ...savedTools.map((x) => x.tool)
    ];
    const assembled = this.store.assembleBundle({
      parentShas: [parent.sha],
      departmentId,
      shortcuts: nextShortcuts,
      tools: nextTools,
      fitness: candidateFitness,
      noveltyScore: novelty.noveltyScore,
      diffFingerprint: novelty.fingerprint,
      status: 'active',
      summary: candidate.hypothesis
    });
    const promoted = this.archive.upsertBundle(assembled.bundle);
    const simEntry = this.archive.appendSimLedger({
      id: simId,
      ts: Date.now(),
      parentBundleSha: parent.sha,
      candidateBundleSha: promoted.sha,
      hypothesis: candidate.hypothesis,
      failureCluster: candidate.failureCluster,
      diffFingerprint: novelty.fingerprint,
      assetChanges,
      devDelta,
      holdoutDelta: { passRateDelta: devDelta.passRateDelta, mutationKillRateDelta: mutationKillRate },
      verdict: 'promoted',
      reason: `Promoted to DGM archive (sha=${promoted.sha}, paretoRank=${promoted.paretoRank}, mutationKillRate=${mutationKillRate ?? 'n/a'})`,
      sourceEpisodeIds: candidate.sourceEpisodeIds
    }, candidate.diffText);

    return {
      verdict: 'promoted',
      reason: simEntry.reason,
      candidateBundle: promoted,
      simEntry,
      cheatDetected: false,
      mutationKillRate,
      holdoutPassed,
      redTeamCasesAdded
    };
  }

  /** Approve or reject a `pending_hitl` candidate from the Lead Dashboard (with dept ownership & concurrent rebase). */
  resolveHitlProposal(
    simId: string,
    decision: 'approve' | 'reject',
    note?: string,
    departmentId?: string
  ): { ok: true; simEntry: RsiSimLedgerEntry; bundle: RsiBundleRecord | null } | { ok: false; error: string } {
    const entry = this.archive.getSimEntry(simId);
    if (!entry) return { ok: false, error: `SIM proposal "${simId}" not found` };
    if (entry.verdict !== 'pending_hitl') {
      return { ok: false, error: `SIM proposal "${simId}" is not pending HITL (status=${entry.verdict})` };
    }
    const sha = entry.candidateBundleSha;
    const candidateBundle = sha ? this.archive.getBundle(sha) : null;
    if (departmentId) {
      if (!candidateBundle || (candidateBundle.departmentId && candidateBundle.departmentId !== departmentId)) {
        return { ok: false, error: `SIM proposal "${simId}" does not belong to department "${departmentId}"` };
      }
    }
    if (decision === 'reject') {
      if (candidateBundle) {
        this.archive.upsertBundle({ ...candidateBundle, status: 'rejected' });
      }
      const updated = this.archive.updateSimVerdict(simId, 'rejected_human', note || 'Rejected by human Lead')!;
      return { ok: true, simEntry: updated, bundle: null };
    }
    // Approve: honor any remove_shortcut/remove_tool changes & activate shadow assets cleanly
    let promoted: RsiBundleRecord | null = null;
    if (candidateBundle) {
      const rmShortcutIds = new Set<string>();
      const rmToolIds = new Set<string>();
      const addedShortcutIds = new Set<string>();
      const addedToolIds = new Set<string>();
      for (const chg of entry.assetChanges) {
        if (chg.startsWith('remove_shortcut:')) {
          const rmId = chg.slice('remove_shortcut:'.length);
          rmShortcutIds.add(rmId);
          for (const sc of this.store.listShortcuts({ status: 'active' })) {
            if (sc.id === rmId) {
              sc.status = 'pruned';
              this.store.saveShortcut(sc);
            }
          }
        } else if (chg.startsWith('remove_tool:')) {
          const rmId = chg.slice('remove_tool:'.length);
          rmToolIds.add(rmId);
          for (const tl of this.store.listTools({ status: 'active' })) {
            if (tl.id === rmId) this.store.setToolStatus(tl.id, tl.version, 'pruned');
          }
        } else if (chg.startsWith('shortcut:')) {
          addedShortcutIds.add(chg.slice('shortcut:'.length));
        } else if (chg.startsWith('tool:')) {
          addedToolIds.add(chg.slice('tool:'.length));
        }
      }
      const splitAssetRef = (ref: string): { id: string; ver: number } | null => {
        const idx = ref.lastIndexOf('@v');
        if (idx <= 0) return null;
        const ver = Number(ref.slice(idx + 2));
        return Number.isFinite(ver) ? { id: ref.slice(0, idx), ver } : null;
      };
      for (const scRef of candidateBundle.includedShortcuts) {
        const parsed = splitAssetRef(scRef);
        if (!parsed) continue;
        const sc = this.store.listShortcuts().find((s) => s.id === parsed.id && s.version === parsed.ver);
        if (sc && sc.status === 'shadow') {
          sc.status = 'active';
          this.store.saveShortcut(sc);
        }
      }
      for (const tlRef of candidateBundle.includedTools) {
        const parsed = splitAssetRef(tlRef);
        if (!parsed) continue;
        this.store.setToolStatus(parsed.id, parsed.ver, 'active');
      }

      const deptScope = departmentId ?? candidateBundle.departmentId ?? undefined;
      const currentActive = deptScope ? this.archive.getDepartmentActiveBundle(deptScope) : null;
      if (currentActive && currentActive.sha !== entry.parentBundleSha && currentActive.sha !== candidateBundle.sha) {
        // Rebase approved delta onto the current active bundle so concurrent promotions are never overwritten
        const curAssets = this.store.resolveBundleAssets(currentActive);
        const candAssets = this.store.resolveBundleAssets(candidateBundle);
        const deltaShortcuts = candAssets.shortcuts.filter((s) => addedShortcutIds.has(s.id));
        const deltaTools = candAssets.tools.filter((t) => addedToolIds.has(t.id));
        const mergedShortcuts = [
          ...curAssets.shortcuts.filter((s) => !rmShortcutIds.has(s.id) && !deltaShortcuts.some((ns) => ns.id === s.id)),
          ...deltaShortcuts
        ];
        const mergedTools = [
          ...curAssets.tools.filter((t) => !rmToolIds.has(t.id) && !deltaTools.some((nt) => nt.id === t.id)),
          ...deltaTools
        ];
        const rebased = this.store.assembleBundle({
          parentShas: [currentActive.sha, candidateBundle.sha],
          departmentId: deptScope ?? null,
          shortcuts: mergedShortcuts,
          tools: mergedTools,
          fitness: currentActive.fitness,
          noveltyScore: candidateBundle.noveltyScore,
          diffFingerprint: candidateBundle.diffFingerprint,
          status: 'active',
          summary: `[HITL rebased] ${entry.hypothesis}`
        });
        promoted = this.archive.upsertBundle(rebased.bundle);
      } else {
        promoted = this.archive.upsertBundle({ ...candidateBundle, status: 'active' });
        const bJsonPath = join(this.paths.bundleDir(promoted.sha), 'bundle.json');
        if (existsSync(bJsonPath)) {
          writeFileSync(bJsonPath, JSON.stringify(promoted, null, 2) + '\n', 'utf8');
        }
      }
    }
    const updated = this.archive.updateSimVerdict(simId, 'promoted', note || 'Approved by human Lead', promoted?.sha ?? sha)!;
    return { ok: true, simEntry: updated, bundle: promoted };
  }
}
