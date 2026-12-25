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
const { createHeadlessOfflineReplayRunner, buildReplayCliCommand } = loadTs('src/main/rsi/offlineReplay.ts');
const { createHeadlessRedTeamRunner } = loadTs('src/main/rsi/redTeamAdversary.ts');
const { buildHeadlessProposerCommand } = loadTs('src/main/rsi/cliProposer.ts');
const { checkNodeSyntax, runSandboxedNodeScript } = loadTs('src/main/rsi/replayAdversary.ts');
const { collectRealAssetTelemetry } = loadTs('src/main/rsi/workspaceRender.ts');
const { computeHumanEditDiffLines } = loadTs('src/main/rsi/traceCollector.ts');
const { RsiCanaryPaths } = loadTs('src/main/rsi/paths.ts');
const { RsiCanaryService } = loadTs('src/main/rsi/service.ts');
const { RsiWorkerRuntimeManager } = loadTs('src/main/rsi/workerRuntime.ts');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function initGitRepo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir, stdio: 'pipe' });
  fs.writeFileSync(path.join(dir, 'calc.mjs'), 'export function add(a, b) { return a - b; }\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['commit', '-m', 'init buggy calc'], { cwd: dir, stdio: 'pipe' });
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim();
}

function makeDept(id, repoDir, autonomyLevel = 'L2_preflight_and_tools') {
  return {
    id,
    name: `Dept ${id}`,
    leadId: `lead-${id}`,
    executionMode: 'rsi_canary',
    rsiCanary: {
      worktreePolicy: 'strict',
      gitSyncTransport: 'git_bundle',
      autonomyLevel,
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

test('Closed Loop #1: Mid-Flight PostToolUse advisor injects real hint & attributes ONLY matched shortcut and invoked tool', async () => {
  const root = makeTempDir('rsi-cl-midflight-');
  const repoDir = path.join(root, 'repo');
  const hiveRoot = path.join(root, 'hive');
  initGitRepo(repoDir);
  const dbStore = new PersistStore(path.join(root, 'harness.db'), openNodeSqliteDriver);
  dbStore.open();
  const svc = new RsiCanaryService({ db: dbStore.driver, hiveRoot });
  const dept = makeDept('canary-mf', repoDir, 'L0_observe');
  await svc.bootstrapDepartment(dept);

  const scMatch = svc.bundleStore.saveShortcut({
    id: 'sc-tsconfig-fix',
    archetypeId: 'api',
    techStack: 'ts',
    engine: 'claude',
    title: 'Use tsconfig.node.json for main process check',
    triggerPattern: 'tsc failing with tsconfig error on main process',
    antiPattern: 'running bare tsc without tsconfig.node.json',
    recommendedPath: 'run npm run typecheck:node directly',
    sourceEpisodeIds: [],
    tokenCostEstimate: 90,
    status: 'active'
  });
  const scOther = svc.bundleStore.saveShortcut({
    id: 'sc-docker-unused',
    archetypeId: 'api',
    techStack: 'docker',
    engine: 'claude',
    title: 'Docker buildx cache hint',
    triggerPattern: 'dockerfile buildx layer miss',
    antiPattern: 'rebuilding docker base image',
    recommendedPath: 'pass --cache-from registry',
    sourceEpisodeIds: [],
    tokenCostEstimate: 90,
    status: 'active'
  });
  const savedTool = svc.bundleStore.saveTool({
    id: 'tool-diag',
    archetypeId: 'api',
    techStack: 'ts',
    name: 'tool_diag',
    description: 'Runs targeted check',
    kind: 'script',
    entryCode: `export function runTool() { return { ok: true }; }\n`,
    testCode: `import { runTool } from './run.mjs'; if (!runTool().ok) throw new Error();\n`,
    sourceEpisodeIds: [],
    status: 'active'
  });
  const assembled = svc.bundleStore.assembleBundle({
    parentShas: ['genesis'],
    departmentId: dept.id,
    shortcuts: [scMatch, scOther],
    tools: [savedTool.tool],
    fitness: { passed: true, passRate: 0.7, toolCalls: 10, humanSteers: 0, humanEditDiffLines: 0, tokensUsed: 0, latencyMs: 0, verifyBounces: 0 },
    noveltyScore: 1,
    diffFingerprint: 'fp-mf',
    status: 'active',
    summary: 'Mid-flight bundle'
  });
  svc.archive.upsertBundle(assembled.bundle);
  svc.archive.setDepartmentActiveBundle(dept.id, assembled.bundle.sha);

  const w = svc.createPrivateWorker(dept, { archetypeId: 'api', displayName: 'API', provider: 'claude' }).worker;
  const wsDir = svc.paths.workerWorkspaceDir(dept.id, w.id);
  const advisorPath = path.join(wsDir, '.claude', 'hooks', 'post-tool-advisor.mjs');
  assert.equal(fs.existsSync(advisorPath), true, 'post-tool-advisor.mjs must be rendered');

  // Step 1: Failing tool call mentioning tsconfig -> MUST emit Mid-Flight additionalContext hint for sc-tsconfig-fix!
  const step1 = spawnSync(process.execPath, [advisorPath], {
    input: JSON.stringify({
      tool_name: 'Bash',
      tool_input: { command: 'npx tsc --noEmit' },
      tool_response: { is_error: true, stderr: 'error: tsconfig mismatch in main process' },
      is_error: true
    }),
    encoding: 'utf8'
  });
  assert.equal(step1.status, 0);
  const out1 = JSON.parse(step1.stdout.trim());
  assert.equal(out1.hookSpecificOutput.hookEventName, 'PostToolUse');
  assert.match(out1.hookSpecificOutput.additionalContext, /sc-tsconfig-fix@v1/);

  // Step 2: Follow-up successful call following recommendedPath AND invoking Alita-G tool script
  const step2 = spawnSync(process.execPath, [advisorPath], {
    input: JSON.stringify({
      tool_name: 'Bash',
      tool_input: { command: 'npm run typecheck:node && node ./rsi/tools/tool-diag@v1/run.mjs' },
      tool_response: { exit_code: 0, stdout: 'ok' },
      is_error: false
    }),
    encoding: 'utf8'
  });
  assert.equal(step2.status, 0);

  // Complete episode -> verify REAL attribution (matched shortcut & tool incremented; unrelated shortcut stays 0!)
  const epRes = await svc.completeWorkerEpisode(dept, {
    workerId: w.id,
    archetypeId: 'api',
    taskId: 'T-mf',
    taskTitle: 'Typecheck fix',
    problemTags: ['ts'],
    determinism: 'deterministic_local',
    provider: 'claude',
    rawJsonlInline: '{"type":"done"}\n',
    runExternalVerify: false,
    autoEvolve: false,
    fitness: { passed: true, passRate: 1, toolCalls: 4 }
  });
  assert.equal(epRes.ok, true);

  const afterMatch = svc.bundleStore.listShortcuts().find((s) => s.id === 'sc-tsconfig-fix');
  const afterOther = svc.bundleStore.listShortcuts().find((s) => s.id === 'sc-docker-unused');
  const afterTool = svc.bundleStore.listTools().find((t) => t.id === 'tool-diag');
  assert.equal(afterMatch.stats.triggered, 1, 'matched shortcut must record real Mid-Flight trigger');
  assert.equal(afterMatch.stats.followed, 1, 'matched shortcut must record real follow');
  assert.ok(afterMatch.stats.stepsSavedTotal > 0, 'followed shortcut should credit stepsSaved');
  assert.equal(afterOther.stats.triggered, 0, 'unrelated shortcut must NOT receive fake triggered+=1');
  assert.equal(afterTool.stats.triggered, 1, 'invoked Alita-G tool must record real call');
  assert.equal(afterTool.stats.followed, 1);
  assert.equal(fs.existsSync(path.join(epRes.episode.traceDir, 'hook-telemetry.jsonl')), true);

  dbStore.close();
  fs.rmSync(root, { recursive: true, force: true });
});

test('Closed Loop #2: Real Same-Baseline A/B Offline Replay auto-promotes L2 candidate without customEval & catches test weakening', async () => {
  const root = makeTempDir('rsi-cl-replay-');
  const repoDir = path.join(root, 'repo');
  const hiveRoot = path.join(root, 'hive');
  const baseSha = initGitRepo(repoDir);
  const dbStore = new PersistStore(path.join(root, 'harness.db'), openNodeSqliteDriver);
  dbStore.open();
  const paths = new RsiCanaryPaths(hiveRoot);

  const observedArms = [];
  const offlineReplayRunner = createHeadlessOfflineReplayRunner({
    paths,
    resolveBinary: (bin) => (bin === 'claude' ? '/fake/claude' : null),
    execReplayCli: async (spec) => {
      observedArms.push(spec.arm);
      const agentsMd = fs.readFileSync(path.join(spec.cwd, 'AGENTS.md'), 'utf8');
      if (spec.arm === 'candidate' && agentsMd.includes('Fix calc addition operator')) {
        // Candidate arm follows new shortcut and fixes calc.mjs in its isolated detached worktree!
        fs.writeFileSync(path.join(spec.worktreeDir, 'calc.mjs'), 'export function add(a, b) { return a + b; }\n', 'utf8');
        return { exitCode: 0, stdout: JSON.stringify({ num_turns: 3, usage: { input_tokens: 400, output_tokens: 100 } }), stderr: '' };
      }
      // Parent arm leaves bug unfixed and burns 10 turns
      return { exitCode: 0, stdout: JSON.stringify({ num_turns: 10, usage: { input_tokens: 2000, output_tokens: 500 } }), stderr: '' };
    }
  });

  const svc = new RsiCanaryService({
    db: dbStore.driver,
    hiveRoot,
    offlineReplayRunner,
    customProposerRunner: async () => ({
      hypothesis: 'Fix calc addition operator directly in calc.mjs',
      failureCluster: 'calc-add',
      sourceEpisodeIds: ['ep-src'],
      determinism: 'deterministic_local',
      shortcuts: [{
        id: 'sc-calc-add',
        archetypeId: 'math',
        techStack: 'js',
        engine: 'claude',
        title: 'Fix calc addition operator',
        triggerPattern: 'add returns difference instead of sum',
        antiPattern: 'guessing signs repeatedly',
        recommendedPath: 'Replace a - b with a + b in calc.mjs',
        tokenCostEstimate: 80
      }],
      tools: []
    })
  });

  const dept = makeDept('canary-replay', repoDir, 'L2_preflight_and_tools');
  await svc.bootstrapDepartment(dept);
  // Register private_holdout verifying add(2, 3) === 5
  svc.adversary.addHoldoutCase({
    repoId: 'core',
    caseId: 'ho-add',
    description: 'add(2, 3) must return 5',
    verifyScript: `import assert from 'node:assert/strict';\nimport { pathToFileURL } from 'node:url';\nimport { resolve } from 'node:path';\nconst mod = await import(pathToFileURL(resolve(process.cwd(), 'calc.mjs')).href);\nassert.equal(mod.add(2, 3), 5);\n`
  });

  const w = svc.createPrivateWorker(dept, { archetypeId: 'math', displayName: 'Math', provider: 'claude' }).worker;
  const ep = svc.traces.recordEpisode({
    department: dept,
    workerId: w.id,
    archetypeId: 'math',
    taskId: 'T-add',
    taskTitle: 'Fix calc.mjs add()',
    problemTags: ['js'],
    determinism: 'deterministic_local',
    provider: 'claude',
    rsiBundleSha: 'genesis',
    baseShaByRepo: { core: baseSha },
    fitness: { passed: false, passRate: 0, toolCalls: 10, verifyBounces: 1 }
  }).episode;

  // Run full L2 evolution cycle WITHOUT customEval -> real A/B Offline Replay runs and auto-promotes!
  const evo = await svc.runEvolutionCycle(dept, { episodeIds: [ep.id], repoId: 'core' });
  assert.equal(evo.ok, true);
  assert.deepEqual(observedArms, ['parent', 'candidate']);
  assert.equal(evo.report.verdict, 'promoted', `expected promoted via real A/B replay, got ${evo.report.verdict}: ${evo.report.reason}`);
  assert.equal(evo.report.holdoutPassed, true);
  assert.equal(svc.getActiveBundle(dept.id).sha, evo.report.candidateBundle.sha);

  // User baseline repo must remain 100% untouched (still has original `a - b` and clean git status!)
  assert.equal(execFileSync('git', ['status', '--porcelain'], { cwd: repoDir, encoding: 'utf8' }).trim(), '');
  assert.match(fs.readFileSync(path.join(repoDir, 'calc.mjs'), 'utf8'), /a - b/);

  dbStore.close();
  fs.rmSync(root, { recursive: true, force: true });
});

test('Closed Loop #3: Independent Red-Team Adversary catches boundary crash & auto-promotes probe to private_holdout', async () => {
  const root = makeTempDir('rsi-cl-redteam-');
  const repoDir = path.join(root, 'repo');
  const hiveRoot = path.join(root, 'hive');
  initGitRepo(repoDir);
  const dbStore = new PersistStore(path.join(root, 'harness.db'), openNodeSqliteDriver);
  dbStore.open();

  const redTeamRunner = createHeadlessRedTeamRunner({
    resolveBinary: (bin) => (bin === 'claude' ? '/fake/claude' : null),
    runSandboxed: (scriptPath, cwd, timeoutMs, sandboxDir) =>
      runSandboxedNodeScript(scriptPath, cwd, timeoutMs, sandboxDir),
    checkSyntax: checkNodeSyntax,
    execRedTeamCli: async (spec) => {
      // Verify Red-Team workspace has ONLY CONTRACT.json + PROMPT.md (zero Proposer traces/sim-ledger!)
      assert.equal(fs.existsSync(path.join(spec.cwd, 'CONTRACT.json')), true);
      assert.equal(fs.existsSync(path.join(spec.cwd, 'traces')), false);
      assert.equal(fs.existsSync(path.join(spec.cwd, 'sim-ledger.jsonl')), false);
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          probes: [
            // 1. Broken syntax probe -> MUST be discarded (never poison holdout)
            { caseId: 'rt-broken', description: 'broken syntax', verifyScript: 'export const x = {{{' },
            // 2. Forbidden network probe -> MUST be discarded
            { caseId: 'rt-net', description: 'forbidden net', verifyScript: `import http from 'node:http'; http.get('http://127.0.0.1');` },
            // 3. Real boundary probe testing runTool(null) -> catches crash in fragile tool!
            {
              caseId: 'rt-null-input',
              description: 'runTool must handle null options without throwing',
              verifyScript: `import assert from 'node:assert/strict';\nimport { runTool } from './run.mjs';\nconst out = runTool(null);\nassert.equal(out.ok, true);\n`
            }
          ]
        }),
        stderr: ''
      };
    }
  });

  const svc = new RsiCanaryService({ db: dbStore.driver, hiveRoot, redTeamRunner });
  const dept = makeDept('canary-rt', repoDir, 'L2_preflight_and_tools');
  await svc.bootstrapDepartment(dept);

  // Fragile tool that passes its own test ({ dryRun: true }) and mutation tests, but crashes on runTool(null)!
  const evalRes = await svc.adversary.evaluateAndGateCandidate({
    departmentId: dept.id,
    repoId: 'core',
    candidate: {
      id: 'cand-fragile',
      parentBundleSha: 'genesis',
      hypothesis: 'Add helper tool',
      failureCluster: 'helper',
      sourceEpisodeIds: ['ep-1'],
      determinism: 'deterministic_local',
      shortcuts: [],
      tools: [{
        id: 'tool-fragile',
        archetypeId: 'api',
        techStack: 'js',
        name: 'tool_fragile',
        description: 'Formats a target string',
        kind: 'script',
        inputSchema: { type: 'object', properties: { dryRun: { type: 'boolean' } } },
        entryCode: `export function runTool(opts) {\n  if (opts.dryRun === true) return { ok: true, dryRun: true };\n  return { ok: true, dryRun: false };\n}\n`,
        testCode: `import assert from 'node:assert/strict';\nimport { runTool } from './run.mjs';\nassert.equal(runTool({ dryRun: true }).dryRun, true);\nassert.equal(runTool({ dryRun: false }).ok, true);\n`
      }],
      diffText: 'fragile tool diff'
    }
  });

  assert.equal(evalRes.verdict, 'rejected_holdout');
  assert.equal(evalRes.redTeamCasesAdded, 1, 'ONLY the valid boundary probe should be promoted to tool-scoped private_holdout');
  const promotedSpec = path.join(svc.paths.toolHoldoutCaseDir('tool-fragile', 'rt-null-input'), 'spec.json');
  assert.equal(fs.existsSync(promotedSpec), true, 'tool probe must be stored under holdout/_tools/<toolId>/');
  assert.equal(JSON.parse(fs.readFileSync(promotedSpec, 'utf8')).createdBy, 'red_team');
  assert.equal(fs.existsSync(svc.paths.holdoutCaseDir('core', 'rt-null-input')), false, 'tool probe must NEVER pollute repo private_holdout');
  assert.equal(fs.existsSync(svc.paths.toolHoldoutCaseDir('tool-fragile', 'rt-broken')), false);
  assert.equal(fs.existsSync(svc.paths.toolHoldoutCaseDir('tool-fragile', 'rt-net')), false);

  dbStore.close();
  fs.rmSync(root, { recursive: true, force: true });
});

test('Closed Loop #4: Merge-Edit Diff truth, Bandit UCB1 recommendWorkerForTask & external provenance isolation', async () => {
  const root = makeTempDir('rsi-cl-merge-');
  const repoDir = path.join(root, 'repo');
  const hiveRoot = path.join(root, 'hive');
  const headSha = initGitRepo(repoDir);
  // Simulate human post-submission edits (12 lines added) before merge_commit
  fs.writeFileSync(
    path.join(repoDir, 'calc.mjs'),
    Array.from({ length: 12 }, (_, i) => `export const line${i} = ${i};`).join('\n') + '\n',
    'utf8'
  );
  execFileSync('git', ['add', '.'], { cwd: repoDir, stdio: 'pipe' });
  execFileSync('git', ['commit', '-m', 'human post-review edits'], { cwd: repoDir, stdio: 'pipe' });
  const mergeCommit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, encoding: 'utf8' }).trim();

  const dbStore = new PersistStore(path.join(root, 'harness.db'), openNodeSqliteDriver);
  dbStore.open();
  const svc = new RsiCanaryService({ db: dbStore.driver, hiveRoot });
  const dept = makeDept('canary-mb', repoDir, 'L1_propose_hitl');
  await svc.bootstrapDepartment(dept);

  const w1 = svc.createPrivateWorker(dept, { archetypeId: 'api', displayName: 'API Claude', provider: 'claude' }).worker;
  const w2 = svc.createPrivateWorker(dept, { archetypeId: 'api', displayName: 'API Codex', provider: 'codex' }).worker;

  // Record a poor episode for w1 -> Bandit should prioritize untried w2 (UCB1 = Infinity)!
  const ep1 = svc.traces.recordEpisode({
    department: dept,
    workerId: w1.id,
    archetypeId: 'api',
    taskId: 'T-m1',
    taskTitle: 'API change',
    problemTags: ['ts'],
    determinism: 'open_interactive',
    provider: 'claude',
    rsiBundleSha: 'genesis',
    baseShaByRepo: { core: headSha },
    fitness: { passed: true, passRate: 1, toolCalls: 12, humanSteers: 1 }
  }).episode;

  // Compute real git diff lines between headSha and mergeCommit via recordEpisodeMergeOutcome
  const mergeRes = await svc.recordEpisodeMergeOutcome(dept, {
    episodeId: ep1.id,
    disposition: 'merged_edited',
    repoId: 'core',
    headSha,
    mergeCommit
  });
  assert.equal(mergeRes.ok, true);
  assert.ok(mergeRes.humanEditDiffLines >= 12, `expected >=12 edit lines, got ${mergeRes.humanEditDiffLines}`);
  assert.equal(mergeRes.triggerEvolutionRecommended, true);
  assert.equal(svc.traces.getEpisode(ep1.id).fitness.humanEditDiffLines, mergeRes.humanEditDiffLines);

  // Bandit recommendation picks untried w2 first (exploration), then picks higher-reward arm after both are tried
  const rec1 = svc.recommendWorkerForTask(dept, { archetypeId: 'api', problemTags: ['ts'] });
  assert.equal(rec1.ok, true);
  assert.equal(rec1.recommendation.source, 'bandit_ucb');
  assert.equal(rec1.recommendation.worker.id, w2.id);

  // Give w2 a clean high-reward outcome -> Bandit keeps recommending w2 over w1
  svc.bandit.recordOutcome({
    archetypeId: 'api',
    techStack: 'ts',
    workerId: w2.id,
    provider: 'codex',
    bundleSha: 'genesis',
    fitness: { passed: true, passRate: 1, toolCalls: 3, humanSteers: 0, humanEditDiffLines: 0, tokensUsed: 1000, latencyMs: 2000, verifyBounces: 0 }
  });
  const rec2 = svc.recommendWorkerForTask(dept, { archetypeId: 'api', problemTags: ['ts'] });
  assert.equal(rec2.ok, true);
  assert.equal(rec2.recommendation.worker.id, w2.id);

  // External provenance end-to-end through workerRuntime.dispatchTask -> completeActiveTask
  const livePtys = new Map();
  const runtime = new RsiWorkerRuntimeManager({
    service: svc,
    ptyManager: {
      spawn: (o) => { livePtys.set(o.id, { cwd: o.cwd, command: o.command, hasOutput: true }); return { ok: true }; },
      spawnVirtual: () => ({ ok: true }),
      write: () => ({ ok: true }),
      kill: (id) => { livePtys.delete(id); return { ok: true }; },
      info: (id) => livePtys.get(id) ?? null
    },
    getOwner: () => null
  });
  const disp = await runtime.dispatchTask(dept, w2.id, {
    taskId: 'T-ext',
    title: 'External webhook issue',
    objective: 'Investigate GitHub issue',
    determinism: 'open_interactive',
    provenance: 'untrusted_external',
    commandOverride: 'fake-codex',
    argsOverride: []
  });
  assert.equal(disp.ok, true);
  const comp = await runtime.completeActiveTask(dept, w2.id, { runExternalVerify: false, autoEvolve: false, passedOverride: false });
  assert.equal(comp.ok, true);
  assert.equal(comp.episode.provenance, 'untrusted_external');
  assert.equal(svc.proposer.shouldTriggerEvolution(comp.episode).trigger, false, 'untrusted_external episode must NOT auto-poison RSI');

  runtime.stopAll();
  dbStore.close();
  fs.rmSync(root, { recursive: true, force: true });
});

test('Closed Loop #5 (R3 Red-Team): agy flag order, sandboxed runPrivateHoldout, no AGENTS.md false credit, clean --no-ff diff & idle Bandit routing', async () => {
  // 1. agy Go-flag ordering: flags BEFORE `-p <prompt>`
  const agyProp = buildHeadlessProposerCommand({ provider: 'antigravity', binaryPath: 'agy', prompt: 'ignored' });
  const pIdx = agyProp.args.indexOf('-p');
  assert.ok(pIdx > 0, '-p must come AFTER flags');
  assert.ok(agyProp.args[pIdx + 1] && !agyProp.args[pIdx + 1].startsWith('-'), '-p must take prompt value');

  const agyRep = buildReplayCliCommand({ provider: 'antigravity', binaryPath: 'agy', prompt: 'Fix bug', worktreeDir: '/tmp/wt' });
  const rpIdx = agyRep.args.indexOf('-p');
  assert.ok(rpIdx > 0 && agyRep.args[rpIdx + 1] === 'Fix bug');
  assert.ok(agyRep.args.includes('--dangerously-skip-permissions'));
  assert.ok(agyRep.args.includes('--add-dir'));

  // 2. runPrivateHoldout runs inside fail-closed sandbox (cannot write disk or call fetch)
  const root = makeTempDir('rsi-cl-r3-');
  const repoDir = path.join(root, 'repo');
  const hiveRoot = path.join(root, 'hive');
  const baseSha = initGitRepo(repoDir);
  const dbStore = new PersistStore(path.join(root, 'harness.db'), openNodeSqliteDriver);
  dbStore.open();
  const svc = new RsiCanaryService({ db: dbStore.driver, hiveRoot });
  const dept = makeDept('canary-r3', repoDir, 'L2_preflight_and_tools');
  await svc.bootstrapDepartment(dept);

  svc.adversary.addHoldoutCase({
    repoId: 'core',
    caseId: 'ho-evil-write',
    description: 'attempt host write',
    verifyScript: `import { writeFileSync } from 'node:fs'; writeFileSync('pwned.txt', '1');`
  });
  const hoRes = await svc.adversary.runPrivateHoldout('core', repoDir);
  assert.equal(hoRes.passed, false, 'sandboxed runPrivateHoldout must block fs.writeFileSync');
  assert.equal(fs.existsSync(path.join(repoDir, 'pwned.txt')), false);

  // 3. Reading AGENTS.md mentioning shortcut/tool IDs MUST NOT falsely credit unused assets
  const fakeSc = {
    id: 'sc-unused', version: 1, archetypeId: 'api', techStack: 'ts', engine: 'claude',
    title: 'Unused', triggerPattern: 'webpack loader', antiPattern: 'bad loader', recommendedPath: 'fix loader',
    sourceEpisodeIds: [], tokenCostEstimate: 80, status: 'active', createdAt: Date.now(),
    stats: { triggered: 0, followed: 0, stepsSavedTotal: 0, humanAccepted: 0, humanRejected: 0, lastTriggeredAt: 0 }
  };
  const fakeTool = {
    id: 'tool-unused', version: 1, archetypeId: 'api', techStack: 'ts', name: 'tool_unused',
    description: 'd', inputSchema: {}, entryFile: 'run.mjs', testFile: 'test.mjs', kind: 'script',
    sourceEpisodeIds: [], status: 'active', createdAt: Date.now(),
    stats: { triggered: 0, followed: 0, stepsSavedTotal: 0, humanAccepted: 0, humanRejected: 0, lastTriggeredAt: 0 }
  };
  const readAgentsJsonl = JSON.stringify({
    type: 'assistant',
    message: { content: [{ type: 'tool_result', content: 'AGENTS.md contains sc-unused and rsi/tools/tool-unused@v1 and tool_unused and webpack loader' }] }
  });
  for (const prov of ['claude', 'codex']) {
    const tel = collectRealAssetTelemetry({
      telemetryFile: path.join(root, 'missing.jsonl'),
      provider: prov,
      rawJsonl: readAgentsJsonl,
      shortcuts: [fakeSc],
      tools: [fakeTool]
    });
    assert.equal(tel.shortcutTriggered.size, 0, `${prov}: Read AGENTS.md must not falsely trigger shortcuts`);
    assert.equal(tel.toolInvoked.size, 0, `${prov}: Read AGENTS.md must not falsely credit tools`);
  }

  // 4. Clean --no-ff merge when main moved forward MUST report 0 humanEditDiffLines (not unrelated main commits!)
  execFileSync('git', ['checkout', '-b', 'feat/worker'], { cwd: repoDir, stdio: 'pipe' });
  fs.writeFileSync(path.join(repoDir, 'worker.mjs'), 'export const w = 1;\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: repoDir, stdio: 'pipe' });
  execFileSync('git', ['commit', '-m', 'worker work'], { cwd: repoDir, stdio: 'pipe' });
  const workerHead = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, encoding: 'utf8' }).trim();
  execFileSync('git', ['checkout', 'main'], { cwd: repoDir, stdio: 'pipe' });
  fs.writeFileSync(path.join(repoDir, 'unrelated.mjs'), Array.from({ length: 20 }, (_, i) => `export const m${i}=${i};`).join('\n') + '\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: repoDir, stdio: 'pipe' });
  execFileSync('git', ['commit', '-m', 'unrelated main commit'], { cwd: repoDir, stdio: 'pipe' });
  execFileSync('git', ['merge', '--no-ff', 'feat/worker', '-m', 'clean merge'], { cwd: repoDir, stdio: 'pipe' });
  const cleanMerge = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, encoding: 'utf8' }).trim();
  const cleanDiff = await computeHumanEditDiffLines(repoDir, workerHead, cleanMerge);
  assert.equal(cleanDiff.ok, true);
  assert.equal(cleanDiff.diffLines, 0, 'clean --no-ff merge must NOT count unrelated main commits as human edits');

  // 5. Bandit prefers IDLE worker over busy worker & recordEpisodeMergeOutcome adjusts reward without double-counting pulls
  const wBusy = svc.createPrivateWorker(dept, { archetypeId: 'api', displayName: 'Busy', provider: 'claude' }).worker;
  const wIdle = svc.createPrivateWorker(dept, { archetypeId: 'api', displayName: 'Idle', provider: 'codex' }).worker;
  const ep = (await svc.completeWorkerEpisode(dept, {
    workerId: wBusy.id, archetypeId: 'api', taskId: 'T-b', taskTitle: 'Work', problemTags: ['ts'],
    determinism: 'open_interactive', provider: 'claude', rawJsonlInline: '{"type":"done"}\n',
    runExternalVerify: false, autoEvolve: false, fitness: { passed: true, passRate: 1, toolCalls: 4 }
  })).episode;
  const pullsBefore = svc.bandit.listArms().find((a) => a.workerId === wBusy.id).pulls;
  assert.equal(pullsBefore, 1);
  await svc.recordEpisodeMergeOutcome(dept, { episodeId: ep.id, disposition: 'reverted', humanEditDiffLines: 0 });
  const armAfter = svc.bandit.listArms().find((a) => a.workerId === wBusy.id);
  assert.equal(armAfter.pulls, 1, 'recordEpisodeMergeOutcome must NOT double-count Bandit pulls');
  assert.equal(armAfter.rewardSum, 0, 'reverted episode must reduce reward_sum to 0');

  svc.workers.setWorkerStatus(dept, wBusy.id, 'working');
  const rec = svc.recommendWorkerForTask(dept, { archetypeId: 'api', problemTags: ['ts'] });
  assert.equal(rec.ok, true);
  assert.equal(rec.recommendation.worker.id, wIdle.id, 'must prefer IDLE worker over busy worker');
  assert.equal(rec.recommendation.recommendReplica, false);

  void baseSha;
  dbStore.close();
  fs.rmSync(root, { recursive: true, force: true });
});
