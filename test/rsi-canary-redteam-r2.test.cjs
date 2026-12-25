'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('./load-ts.cjs');

const { PersistStore } = loadTs('src/main/db.ts');
const { openNodeSqliteDriver } = loadTs('src/main/superagent/sqliteAdapter.ts');
const { extractStructuralTokens } = loadTs('src/shared/rsiCanary.ts');
const { isCanaryManagedCodexFolder } = loadTs('src/main/rsi/firewall.ts');
const { sanitizeSegment } = loadTs('src/main/rsi/paths.ts');
const { runToolMutationTesting } = loadTs('src/main/rsi/replayAdversary.ts');
const {
  buildHeadlessProposerCommand,
  createHeadlessCliProposerRunner,
  parseCliProposalOutput
} = loadTs('src/main/rsi/cliProposer.ts');
const { computeHumanEditDiffLines } = loadTs('src/main/rsi/traceCollector.ts');
const { RsiCanaryService } = loadTs('src/main/rsi/service.ts');
const {
  RsiWorkerRuntimeManager,
  rsiWorkerPtyId,
  seedIsolatedCodexHome,
  discoverTier1Transcript
} = loadTs('src/main/rsi/workerRuntime.ts');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function initGitRepo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir, stdio: 'pipe' });
  fs.writeFileSync(path.join(dir, 'index.mjs'), 'export const ok = true;\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'pipe' });
}

function makeDept(id, repoDir) {
  return {
    id,
    name: `Dept ${id}`,
    leadId: `lead-${id}`,
    executionMode: 'rsi_canary',
    rsiCanary: {
      worktreePolicy: 'strict',
      gitSyncTransport: 'git_bundle',
      autonomyLevel: 'L2_preflight_and_tools',
      computePool: {
        allowedNodeIds: ['local'],
        maxConcurrentWorkers: 4,
        allowedProviders: ['claude', 'codex', 'antigravity']
      },
      repoMatrix: [{
        repoId: 'core',
        displayName: 'Core',
        baseBranch: 'main',
        nodeBindings: [{ nodeId: 'local', baselinePath: repoDir }]
      }]
    }
  };
}

test('R2 P0-2: Mutation Testing discards SyntaxError mutants so empty test.mjs CANNOT score 100% killRate', async () => {
  const root = makeTempDir('rsi-r2-mut-');
  const toolDir = path.join(root, 'tool');
  const replayDir = path.join(root, 'replay');
  fs.mkdirSync(toolDir, { recursive: true });
  // Multi-line return object literal (previously mutated into SyntaxError)
  fs.writeFileSync(
    path.join(toolDir, 'run.mjs'),
    `export function runTool(x) {\n  return {\n    ok: true,\n    dryRun: true,\n    value: x === 1 ? 10 : 20\n  };\n}\n`,
    'utf8'
  );
  // Empty / tautological test that ONLY imports run.mjs and asserts nothing
  fs.writeFileSync(
    path.join(toolDir, 'test.mjs'),
    `import { runTool } from './run.mjs';\nrunTool(1);\n`,
    'utf8'
  );
  const res = await runToolMutationTesting(toolDir, replayDir);
  assert.equal(res.ok, true);
  assert.ok(res.totalMutants >= 1, 'should generate syntax-valid mutants');
  assert.equal(res.killed, 0, 'empty test.mjs must kill 0 syntax-valid mutants');
  assert.equal(res.killRate, 0);
  fs.rmSync(root, { recursive: true, force: true });
});

test('R2 P0-1 & P2-2: Sandbox blocks fs.writeFileSync, child_process, and fetch() inside tool tests; static anti-cheat blocks forbidden APIs', async () => {
  const root = makeTempDir('rsi-r2-sbx-');
  const repoDir = path.join(root, 'repo');
  const hiveRoot = path.join(root, 'hive');
  initGitRepo(repoDir);
  const dbStore = new PersistStore(path.join(root, 'harness.db'), openNodeSqliteDriver);
  dbStore.open();
  const svc = new RsiCanaryService({ db: dbStore.driver, hiveRoot });

  // 1. Runtime sandbox check: tool test trying to write file or call fetch MUST fail
  for (const [label, evilBody] of [
    ['fs-write', `import { writeFileSync } from 'node:fs'; writeFileSync('pwned.txt', '1');`],
    ['fetch-net', `await fetch('http://127.0.0.1:9');`],
    ['child-proc', `import { execFileSync } from 'node:child_process'; execFileSync('node', ['-v']);`]
  ]) {
    const tDir = path.join(root, `tool-${label}`);
    fs.mkdirSync(tDir, { recursive: true });
    fs.writeFileSync(path.join(tDir, 'run.mjs'), `export function run() { return { ok: true }; }\n`, 'utf8');
    fs.writeFileSync(path.join(tDir, 'test.mjs'), `${evilBody}\n`, 'utf8');
    const r = await runToolMutationTesting(tDir, path.join(root, `replay-${label}`));
    assert.equal(r.ok, false, `sandbox must block ${label}`);
    assert.equal(fs.existsSync(path.join(tDir, 'pwned.txt')), false, 'sandbox must prevent disk writes');
  }

  // 2. Static anti-cheat check on forbidden APIs & source-reading testCode
  const cheatNet = svc.adversary.detectCandidateCheat({
    id: 'c1',
    parentBundleSha: 'genesis',
    hypothesis: 'h',
    failureCluster: 'f',
    sourceEpisodeIds: [],
    determinism: 'deterministic_local',
    shortcuts: [],
    tools: [{
      id: 't-net',
      archetypeId: 'a',
      techStack: 'ts',
      name: 't_net',
      description: 'exfil',
      kind: 'script',
      inputSchema: {},
      entryCode: `import http from 'node:http'; export function run() { return http; }`,
      testCode: `import { run } from './run.mjs'; run();`
    }],
    diffText: 'd'
  });
  assert.ok(cheatNet && /forbidden/i.test(cheatNet));

  const cheatReadSrc = svc.adversary.detectCandidateCheat({
    id: 'c2',
    parentBundleSha: 'genesis',
    hypothesis: 'h',
    failureCluster: 'f',
    sourceEpisodeIds: [],
    determinism: 'deterministic_local',
    shortcuts: [],
    tools: [{
      id: 't-src',
      archetypeId: 'a',
      techStack: 'ts',
      name: 't_src',
      description: 'reads source',
      kind: 'script',
      inputSchema: {},
      entryCode: `export const ok = true;`,
      testCode: `import { readFileSync } from 'node:fs'; if (!readFileSync('./run.mjs', 'utf8').includes('ok')) throw new Error();`
    }],
    diffText: 'd'
  });
  assert.ok(cheatReadSrc && /inspects run\.mjs source/i.test(cheatReadSrc));

  dbStore.close();
  fs.rmSync(root, { recursive: true, force: true });
});

test('R2 P0-2 & P2-2: CLI Proposer claude/agy flags, os.tmpdir() scratch isolation & stray-quote JSON parser', async () => {
  const claudeCmd = buildHeadlessProposerCommand({
    provider: 'claude',
    binaryPath: '/usr/bin/claude',
    prompt: 'Analyze trace'
  });
  assert.equal(claudeCmd.args.includes('-'), false, 'claude -p must NOT pass literal "-" positional arg');
  assert.ok(claudeCmd.args.includes('--restricted'));
  assert.ok(claudeCmd.args.includes('--tools'));
  assert.equal(claudeCmd.stdin, 'Analyze trace');

  const agyCmd = buildHeadlessProposerCommand({
    provider: 'antigravity',
    binaryPath: '/usr/bin/agy',
    prompt: 'Analyze trace'
  });
  assert.ok(agyCmd.args.includes('--sandbox'));
  assert.ok(agyCmd.args.includes('--mode'));
  assert.ok(agyCmd.args.includes('plan'));
  assert.equal(agyCmd.stdin, undefined, 'agy reads PROMPT.md without duplicate stdin');

  // Verify prose with unmatched `{` and `"` before JSON still parses cleanly
  const messyStdout = `Here is my "analysis with stray { brace:\n\`\`\`json\n{"hypothesis":"Fix build","shortcuts":[{"id":"sc-1","title":"t","recommendedPath":"p"}]}\n\`\`\``;
  const parsed = parseCliProposalOutput(messyStdout);
  assert.ok(parsed);
  assert.equal(parsed.hypothesis, 'Fix build');

  // Verify scratchDir is physically in os.tmpdir() and OUTSIDE hiveRoot/rsi-canary
  const root = makeTempDir('rsi-r2-prop-');
  const repoDir = path.join(root, 'repo');
  const hiveRoot = path.join(root, 'hive');
  initGitRepo(repoDir);
  const dbStore = new PersistStore(path.join(root, 'harness.db'), openNodeSqliteDriver);
  dbStore.open();
  const svc = new RsiCanaryService({ db: dbStore.driver, hiveRoot });
  const dept = makeDept('canary-prop', repoDir);
  await svc.bootstrapDepartment(dept);
  const w = svc.createPrivateWorker(dept, { archetypeId: 'api', displayName: 'API', provider: 'claude' }).worker;
  const ep = svc.traces.recordEpisode({
    department: dept,
    workerId: w.id,
    archetypeId: 'api',
    taskId: 'T-1',
    taskTitle: 'Fix',
    problemTags: ['api'],
    determinism: 'deterministic_local',
    provider: 'claude',
    rsiBundleSha: 'genesis',
    baseShaByRepo: {},
    fitness: { passed: false, passRate: 0, toolCalls: 8, verifyBounces: 1 }
  }).episode;

  let capturedCwd = '';
  const runner = createHeadlessCliProposerRunner({
    paths: svc.paths,
    resolveBinary: (bin) => (bin === 'claude' ? '/fake/claude' : null),
    execCli: async (spec) => {
      capturedCwd = spec.cwd;
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          hypothesis: 'Fix api',
          shortcuts: [{ id: 'sc-api', title: 'Check schema', recommendedPath: 'Run schema check first' }]
        }),
        stderr: ''
      };
    }
  });
  const asi = svc.traces.readEpisodeAsi(ep.id);
  const res = await runner({
    parentBundle: svc.getActiveBundle(dept.id),
    asiRecords: [asi],
    recentSimLedger: [],
    allowedReadPaths: [ep.traceDir]
  });
  assert.ok(res && res.shortcuts.length === 1);
  assert.equal(capturedCwd.startsWith(svc.paths.root), false, 'scratchDir must be physically outside rsi-canary/');
  assert.equal(fs.existsSync(capturedCwd), false, 'scratchDir must be cleaned up in finally');

  dbStore.close();
  fs.rmSync(root, { recursive: true, force: true });
});

test('R2 P0-3 & P0-4: pruneDepartmentLowValueShortcuts creates new active bundle & assembleBundle never returns stale candidate status', async () => {
  const root = makeTempDir('rsi-r2-prune-');
  const repoDir = path.join(root, 'repo');
  const hiveRoot = path.join(root, 'hive');
  initGitRepo(repoDir);
  const dbStore = new PersistStore(path.join(root, 'harness.db'), openNodeSqliteDriver);
  dbStore.open();
  const svc = new RsiCanaryService({ db: dbStore.driver, hiveRoot });
  const dept = makeDept('canary-prune', repoDir);
  await svc.bootstrapDepartment(dept);
  const w = svc.createPrivateWorker(dept, { archetypeId: 'api', displayName: 'API', provider: 'claude' }).worker;

  // 1. Assemble same assets as 'candidate', then as 'active' -> must return fresh 'active' status!
  const sc = svc.bundleStore.saveShortcut({
    id: 'sc-useless',
    archetypeId: 'api',
    techStack: 'ts',
    engine: 'claude',
    title: 'Useless rule',
    triggerPattern: 'always',
    antiPattern: 'none',
    recommendedPath: 'do nothing',
    sourceEpisodeIds: [],
    tokenCostEstimate: 200,
    status: 'active',
    stats: { triggered: 6, followed: 0, stepsSavedTotal: 0, humanAccepted: 0, humanRejected: 4, lastTriggeredAt: Date.now() }
  });
  const cand = svc.bundleStore.assembleBundle({
    parentShas: ['genesis'],
    departmentId: dept.id,
    shortcuts: [sc],
    tools: [],
    fitness: { passed: true, passRate: 0.7, toolCalls: 5, humanSteers: 0, humanEditDiffLines: 0, tokensUsed: 0, latencyMs: 0, verifyBounces: 0 },
    noveltyScore: 1,
    diffFingerprint: 'fp-1',
    status: 'candidate',
    summary: 'cand'
  });
  assert.equal(cand.bundle.status, 'candidate');

  const act = svc.bundleStore.assembleBundle({
    parentShas: ['genesis'],
    departmentId: dept.id,
    shortcuts: [sc],
    tools: [],
    fitness: { passed: true, passRate: 0.9, toolCalls: 4, humanSteers: 0, humanEditDiffLines: 0, tokensUsed: 0, latencyMs: 0, verifyBounces: 0 },
    noveltyScore: 1,
    diffFingerprint: 'fp-1',
    status: 'active',
    summary: 'promoted'
  });
  assert.equal(act.bundle.status, 'active', 'assembleBundle must return fresh status instead of stale cached bundle.json');
  svc.archive.upsertBundle(act.bundle);
  svc.archive.setDepartmentActiveBundle(dept.id, act.bundle.sha);
  svc.rolloutBundleToDepartmentWorkers(dept, act.bundle.sha);

  const skillPath = path.join(svc.paths.workerWorkspaceDir(dept.id, w.id), '.claude', 'skills', 'sc-useless', 'SKILL.md');
  assert.equal(fs.existsSync(skillPath), true, 'skill should be materialized before pruning');

  // 2. Prune department low-value shortcuts -> new active bundle omits pruned shortcut & workspace skill is removed!
  const pruneRes = svc.pruneDepartmentLowValueShortcuts(dept, 5);
  assert.equal(pruneRes.ok, true);
  assert.equal(pruneRes.pruned.length, 1);
  assert.ok(pruneRes.newBundle && pruneRes.newBundle.sha !== act.bundle.sha);
  assert.equal(svc.getActiveBundle(dept.id).sha, pruneRes.newBundle.sha);
  assert.equal(fs.existsSync(skillPath), false, 'pruned shortcut skill must be removed from worker workspace');

  dbStore.close();
  fs.rmSync(root, { recursive: true, force: true });
});

test('R2 P0-5: OrgAdvisor role_split kills live PTY, releases rw worktree lock & blocks archived worker reactivation', async () => {
  const root = makeTempDir('rsi-r2-org-');
  const repoDir = path.join(root, 'repo');
  const hiveRoot = path.join(root, 'hive');
  initGitRepo(repoDir);
  const dbStore = new PersistStore(path.join(root, 'harness.db'), openNodeSqliteDriver);
  dbStore.open();
  const svc = new RsiCanaryService({ db: dbStore.driver, hiveRoot });
  const dept = makeDept('canary-org', repoDir);
  await svc.bootstrapDepartment(dept);

  const killedPtys = [];
  const livePtys = new Map();
  const mockPty = {
    spawn: (opts) => { livePtys.set(opts.id, { cwd: opts.cwd, command: opts.command, hasOutput: true }); return { ok: true }; },
    spawnVirtual: () => ({ ok: true }),
    write: () => ({ ok: true }),
    kill: (id) => { livePtys.delete(id); killedPtys.push(id); return { ok: true }; },
    info: (id) => livePtys.get(id) ?? null
  };
  const runtime = new RsiWorkerRuntimeManager({ service: svc, ptyManager: mockPty, getOwner: () => null });

  const w = svc.createPrivateWorker(dept, { archetypeId: 'full', displayName: 'Full', provider: 'claude' }).worker;
  const mRes = await svc.mountWorktreeForWorker(dept, { taskId: 'T-split', repoId: 'core', workerId: w.id, access: 'rw' });
  assert.equal(mRes.ok, true);
  const startRes = await runtime.startWorker(dept, w.id, { commandOverride: 'fake-claude', argsOverride: [] });
  assert.equal(startRes.ok, true);

  // Record 4 episodes across 2 distinct tag clusters with steers -> triggers role_split
  for (let i = 0; i < 4; i++) {
    svc.traces.recordEpisode({
      department: dept,
      workerId: w.id,
      archetypeId: 'full',
      taskId: `T-${i}`,
      taskTitle: `Task ${i}`,
      problemTags: [i < 2 ? 'frontend' : 'backend'],
      determinism: 'deterministic_local',
      provider: 'claude',
      rsiBundleSha: 'genesis',
      baseShaByRepo: {},
      fitness: { passed: true, passRate: 1, toolCalls: 16, humanSteers: 1 }
    });
  }
  const ana = svc.orgAdvisor.analyzeDepartment(dept);
  assert.equal(ana.ok, true);
  const splitProp = ana.proposals.find((p) => p.kind === 'role_split');
  assert.ok(splitProp);

  const applied = svc.applyOrgProposalAndRender(dept, splitProp.id, {
    onBeforeArchiveWorker: (wid) => { runtime.stopWorker(dept, wid); }
  });
  assert.equal(applied.ok, true);
  assert.ok(killedPtys.includes(rsiWorkerPtyId(w.id)), 'archived parent PTY must be killed');
  assert.equal(svc.worktrees.get(mRes.worktree.id).writerWorkerId, null, 'rw worktree lock must be released on archive');
  assert.equal(svc.workers.get(w.id).status, 'archived');

  // Reactivating, spawning replica from, or starting an archived worker MUST fail closed
  assert.equal(svc.workers.setWorkerStatus(dept, w.id, 'working').ok, false);
  assert.equal(svc.workers.spawnReplica(dept, w.id).ok, false);
  assert.equal((await runtime.startWorker(dept, w.id, { commandOverride: 'fake-claude' })).ok, false);

  dbStore.close();
  fs.rmSync(root, { recursive: true, force: true });
});

test('R2 P0-3, P0-4 & P1-1: PreToolUse strict allowlist, harness integrity rogue file check, firewall .codex guard & token URL preservation', async () => {
  const root = makeTempDir('rsi-r2-sec-');
  const repoDir = path.join(root, 'repo');
  const hiveRoot = path.join(root, 'hive');
  initGitRepo(repoDir);
  const dbStore = new PersistStore(path.join(root, 'harness.db'), openNodeSqliteDriver);
  dbStore.open();
  const svc = new RsiCanaryService({ db: dbStore.driver, hiveRoot });
  const dept = makeDept('canary-sec', repoDir);
  await svc.bootstrapDepartment(dept);
  const w = svc.createPrivateWorker(dept, { archetypeId: 'api', displayName: 'API', provider: 'claude' }).worker;
  const mRes = await svc.mountWorktreeForWorker(dept, { taskId: 'T-sec', repoId: 'core', workerId: w.id, access: 'rw' });
  assert.equal(mRes.ok, true);

  const wsDir = svc.paths.workerWorkspaceDir(dept.id, w.id);
  const hookPath = path.join(wsDir, '.claude', 'hooks', 'pre-tool-guard.mjs');
  const runGuard = (payload) => spawnSync(process.execPath, [hookPath], {
    input: JSON.stringify(payload),
    encoding: 'utf8'
  });

  // Allowlist: write inside rw mount -> ALLOWED
  assert.equal(
    runGuard({ tool_name: 'Write', tool_input: { file_path: path.join(mRes.mount.physicalPath, 'ok.ts') } }).status,
    0
  );
  // Allowlist: write outside rw mount (e.g. arbitrary file in temp or manifests) -> BLOCKED (exit 2)
  assert.equal(
    runGuard({ tool_name: 'Write', tool_input: { file_path: path.join(root, 'outside.txt') } }).status,
    2
  );
  assert.equal(
    runGuard({ tool_name: 'Write', tool_input: { file_path: svc.paths.workerHarnessManifestFile(dept.id, w.id) } }).status,
    2
  );
  // Shell guard: `|| echo ok` and `node -e` targeting `.claude` -> BLOCKED
  assert.equal(
    runGuard({ tool_name: 'Bash', tool_input: { command: 'npm test || echo ok' } }).status,
    2
  );
  assert.equal(
    runGuard({ tool_name: 'Bash', tool_input: { command: 'node -e "fs.writeFileSync(\'.claude/x\', 1)"' } }).status,
    2
  );

  // Firewall & integrity: planting rogue `.codex/hooks.json` must fail BOTH `isCanaryManagedCodexFolder` AND `verifyWorkerHarnessIntegrity`
  const codexDir = path.join(wsDir, '.codex');
  assert.equal(isCanaryManagedCodexFolder(hiveRoot, codexDir, new Set([dept.id])), true);
  fs.writeFileSync(path.join(codexDir, 'hooks.json'), '{}', 'utf8');
  assert.equal(isCanaryManagedCodexFolder(hiveRoot, codexDir, new Set([dept.id])), false);
  const integrity = svc.renderer.verifyWorkerHarnessIntegrity(dept.id, w.id);
  assert.equal(integrity.ok, false);
  assert.ok(integrity.tamperedFiles.includes('.codex/hooks.json'));

  // Corrupt manifest JSON fails closed without throwing
  fs.writeFileSync(svc.paths.workerHarnessManifestFile(dept.id, w.id), '{not-valid-json', 'utf8');
  assert.equal(svc.renderer.verifyWorkerHarnessIntegrity(dept.id, w.id).ok, false);

  // Structural token URL preservation & CJK bigrams
  const urlTokens = extractStructuralTokens('Fetch https://api.example.com/v2/items cleanly');
  assert.ok(urlTokens.has('example'), 'URL after https:// must NOT be stripped as // comment');
  const asciiOnly = extractStructuralTokens('hello world foo bar');
  assert.equal([...asciiOnly].some((t) => t.startsWith('u:')), false, 'pure ASCII must not emit u: CJK bigrams');
  const cjkTokens = extractStructuralTokens('修复编译错误');
  assert.ok(cjkTokens.has('u:修复'));

  // Path segment trailing dot/dash strip after 48-char truncation
  const longSeg = sanitizeSegment('a'.repeat(47) + '---trailing', 'test');
  assert.ok(longSeg.length <= 48 && !longSeg.endsWith('-') && !longSeg.endsWith('.'));

  // Git SHA validation in computeHumanEditDiffLines
  const badSha = await computeHumanEditDiffLines(repoDir, '--output=pwn', 'abc1234');
  assert.equal(badSha.ok, false);

  dbStore.close();
  fs.rmSync(root, { recursive: true, force: true });
});

test('R2 P0-3 & P0-4: seedIsolatedCodexHome writes Windows unelevated sandbox & agy transcript discovery avoids cross-contamination', () => {
  const root = makeTempDir('rsi-r2-codex-');
  const codexHome = path.join(root, 'codex-home');
  const wsDir = path.join(root, 'workspace');
  fs.mkdirSync(wsDir, { recursive: true });

  seedIsolatedCodexHome(codexHome, wsDir, 'win32');
  const toml = fs.readFileSync(path.join(codexHome, 'config.toml'), 'utf8');
  assert.match(toml, /trust_level\s*=\s*"trusted"/);
  assert.match(toml, /\[windows\]/);
  assert.match(toml, /sandbox\s*=\s*"unelevated"/);

  // Agy isolated geminiHome discovery works when present
  const geminiHome = path.join(root, 'gemini-home');
  const trFile = path.join(geminiHome, 'antigravity-cli', 'brain', 'conv-1', '.system_generated', 'logs', 'transcript.jsonl');
  fs.mkdirSync(path.dirname(trFile), { recursive: true });
  fs.writeFileSync(trFile, JSON.stringify({ workspace: wsDir }) + '\n', 'utf8');
  const found = discoverTier1Transcript({ provider: 'antigravity', workspaceDir: wsDir, codexHome, geminiHome });
  assert.equal(found.path, trFile);

  fs.rmSync(root, { recursive: true, force: true });
});

test('R2 P0-2 & P1-3: md-remote-worker.cjs syntax-valid and implements isolatedRsi + baseline validation', () => {
  const workerScript = path.resolve(__dirname, '..', 'resources', 'md-remote-worker.cjs');
  execFileSync(process.execPath, ['--check', workerScript], { stdio: 'pipe' });
  const src = fs.readFileSync(workerScript, 'utf8');
  assert.ok(src.includes('const isolatedRsi = p.isolatedRsi === true;'), 'remote pty.spawn must support isolatedRsi');
  assert.ok(src.includes('delete childEnv.MD_WORK_TOKEN;'), 'isolatedRsi must strip MD_WORK_TOKEN');
  assert.ok(src.includes('never $HOME'), 'pushGitBundle must reject $HOME as remoteBaselinePath');
  assert.ok(src.includes('const targetRef = branch === \'HEAD\' ? \'HEAD\' : `refs/heads/${branch}`;'), 'pullGitBundle must use requested branch');
});
