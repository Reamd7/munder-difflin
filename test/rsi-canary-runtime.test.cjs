'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('./load-ts.cjs');

const { PersistStore } = loadTs('src/main/db.ts');
const { openNodeSqliteDriver } = loadTs('src/main/superagent/sqliteAdapter.ts');
const { RsiCanaryPaths } = loadTs('src/main/rsi/paths.ts');
const { RsiCanaryService } = loadTs('src/main/rsi/service.ts');
const {
  buildHeadlessProposerCommand,
  createHeadlessCliProposerRunner,
  parseCliProposalOutput
} = loadTs('src/main/rsi/cliProposer.ts');
const {
  RsiWorkerRuntimeManager,
  rsiWorkerPtyId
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

function makeDept(repoDir) {
  return {
    id: 'canary-rt',
    name: 'Canary Runtime',
    leadId: 'lead-rt',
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

test('Headless CLI Proposer stages traces+sim+current-bundle (NEVER holdout), executes LLM semantic consolidation, and rejects fallback in prod mode', async () => {
  const root = makeTempDir('rsi-cli-prop-');
  const repoDir = path.join(root, 'repo');
  const hiveRoot = path.join(root, 'hive');
  initGitRepo(repoDir);

  const dbStore = new PersistStore(path.join(root, 'harness.db'), openNodeSqliteDriver);
  dbStore.open();
  const paths = new RsiCanaryPaths(hiveRoot);

  // Verify argv builder for claude / codex / agy
  const claudeCmd = buildHeadlessProposerCommand({ provider: 'claude', binaryPath: '/bin/claude', prompt: 'hello', model: 'claude-opus-4' });
  assert.ok(claudeCmd.args.includes('--output-format'));
  assert.ok(claudeCmd.args.includes('json'));
  assert.ok(claudeCmd.args.includes('--no-session-persistence'));
  const codexCmd = buildHeadlessProposerCommand({ provider: 'codex', binaryPath: '/bin/codex', prompt: 'hello' });
  assert.equal(codexCmd.args[0], 'exec');
  assert.ok(codexCmd.args.includes('read-only'));

  // Verify Claude JSON envelope parsing
  const envelope = JSON.stringify({
    type: 'result',
    result: '```json\n{"hypothesis":"test","shortcuts":[{"id":"sc-1","title":"t","recommendedPath":"p"}],"tools":[]}\n```'
  });
  const parsed = parseCliProposalOutput(envelope);
  assert.equal(parsed.hypothesis, 'test');

  let observedProposerCwd = null;
  let sawHoldoutInCwd = false;
  let sawTracesInCwd = false;
  let sawSimLedgerInCwd = false;
  let sawCurrentBundleInCwd = false;

  const cliRunner = createHeadlessCliProposerRunner({
    paths,
    resolveBinary: (bin) => (bin === 'claude' ? '/usr/local/bin/claude' : null),
    execCli: async (spec) => {
      observedProposerCwd = spec.cwd;
      sawHoldoutInCwd = fs.existsSync(path.join(spec.cwd, 'holdout'));
      sawTracesInCwd = fs.existsSync(path.join(spec.cwd, 'traces'));
      sawSimLedgerInCwd = fs.existsSync(path.join(spec.cwd, 'sim-ledger.jsonl'));
      sawCurrentBundleInCwd = fs.existsSync(path.join(spec.cwd, 'current-bundle'));
      // Emit a real Claude JSON envelope proposing semantic removal of old shortcut + new consolidated shortcut + runnable Alita-G tool
      return {
        exitCode: 0,
        stderr: '',
        stdout: JSON.stringify({
          type: 'result',
          result: JSON.stringify({
            hypothesis: 'Consolidate redundant old shortcut into one check-port shortcut and deterministic port probe tool',
            failureCluster: 'net:port-conflict',
            removeShortcutIds: ['sc-old-noisy'],
            shortcuts: [{
              id: 'sc-consolidated-port',
              archetypeId: 'backend',
              techStack: 'node',
              engine: 'claude',
              title: 'Use ephemeral port 0 in local integration tests',
              triggerPattern: 'EADDRINUSE during local HTTP test startup',
              antiPattern: 'Hardcoding port 4000 and retrying',
              recommendedPath: 'Bind port 0 and read server.address().port',
              tokenCostEstimate: 90
            }],
            tools: [{
              id: 'tool-port-check',
              archetypeId: 'backend',
              techStack: 'node',
              name: 'tool_port_check',
              description: 'Deterministic port sanity helper',
              kind: 'script',
              entryCode: 'export const COMMAND = "port-check";\nexport function runTool(opts = {}) { return { ok: true, dryRun: Boolean(opts.dryRun), command: COMMAND }; }\n',
              testCode: 'import assert from "node:assert/strict";\nimport { COMMAND, runTool } from "./run.mjs";\nconst r = runTool({ dryRun: true });\nassert.equal(r.ok, true);\nassert.equal(r.dryRun, true);\nassert.equal(r.command, COMMAND);\n'
            }]
          })
        })
      };
    }
  });

  const svc = new RsiCanaryService({
    db: dbStore.driver,
    hiveRoot,
    customProposerRunner: cliRunner,
    allowDeterministicProposerFallback: false
  });
  const dept = makeDept(repoDir);
  assert.equal((await svc.bootstrapDepartment(dept)).ok, true);

  // Seed an old shortcut and a private holdout case
  svc.bundleStore.saveShortcut({
    id: 'sc-old-noisy',
    archetypeId: 'backend',
    techStack: 'node',
    engine: 'claude',
    title: 'Old noisy shortcut',
    triggerPattern: 'old',
    antiPattern: 'old',
    recommendedPath: 'old path',
    sourceEpisodeIds: [],
    tokenCostEstimate: 120,
    status: 'active'
  });
  svc.adversary.addHoldoutCase({
    repoId: 'core',
    caseId: 'secret-check',
    description: 'Secret holdout',
    verifyScript: 'process.exit(0);\n'
  });

  const wRes = svc.createPrivateWorker(dept, { archetypeId: 'backend', displayName: 'Backend Dev', provider: 'claude' });
  const epRes = svc.traces.recordEpisode({
    department: dept,
    workerId: wRes.worker.id,
    archetypeId: 'backend',
    taskId: 'T-901',
    taskTitle: 'Fix port bind',
    problemTags: ['node'],
    determinism: 'deterministic_local',
    provider: 'claude',
    rsiBundleSha: 'genesis',
    baseShaByRepo: { core: 'abc' },
    fitness: { passed: false, passRate: 0.4, toolCalls: 14, verifyBounces: 2 }
  });
  assert.equal(epRes.ok, true);

  const evo = await svc.runEvolutionCycle(dept, {
    episodeIds: [epRes.episode.id],
    repoId: 'core',
    replayCwd: repoDir,
    customEval: async () => ({
      candidateFitness: {
        passed: true,
        passRate: 0.9,
        toolCalls: 5,
        humanSteers: 0,
        humanEditDiffLines: 0,
        tokensUsed: 1000,
        latencyMs: 800,
        verifyBounces: 0
      },
      holdoutPassed: true
    })
  });
  assert.equal(evo.ok, true);
  assert.equal(evo.report.verdict, 'promoted');
  assert.equal(sawTracesInCwd, true);
  assert.equal(sawSimLedgerInCwd, true);
  assert.equal(sawCurrentBundleInCwd, true);
  assert.equal(sawHoldoutInCwd, false, 'Proposer workspace must NEVER expose holdout/');
  assert.equal(fs.existsSync(observedProposerCwd), false, 'Stateless scratch dir must be cleaned up after proposer turn');

  // Verify LLM-authored semantic removal pruned `sc-old-noisy` instead of JS blindly stacking it!
  const activeSc = svc.bundleStore.listShortcuts({ status: 'active' });
  assert.ok(activeSc.some((s) => s.id === 'sc-consolidated-port'));
  assert.ok(!activeSc.some((s) => s.id === 'sc-old-noisy'), 'LLM removeShortcutIds must semantically prune obsolete shortcut');

  // Verify prod mode (`allowDeterministicProposerFallback: false`) refuses fake JS synthesis when CLI is missing
  const noCliSvc = new RsiCanaryService({
    db: dbStore.driver,
    hiveRoot,
    customProposerRunner: createHeadlessCliProposerRunner({ paths, resolveBinary: () => null }),
    allowDeterministicProposerFallback: false
  });
  const failEvo = await noCliSvc.runEvolutionCycle(dept, { episodeIds: [epRes.episode.id] });
  assert.equal(failEvo.ok, false);
  assert.match(failEvo.error, /refusing to synthesize fake JS-merged rules/i);

  dbStore.close();
});

test('Private RSI Worker PTY Runtime spawns hidden PTY, dispatches task, captures human_direct steer, and harvests ASI on complete', async () => {
  const root = makeTempDir('rsi-pty-rt-');
  const repoDir = path.join(root, 'repo');
  const hiveRoot = path.join(root, 'hive');
  initGitRepo(repoDir);

  const dbStore = new PersistStore(path.join(root, 'harness.db'), openNodeSqliteDriver);
  dbStore.open();

  const svc = new RsiCanaryService({
    db: dbStore.driver,
    hiveRoot,
    allowDeterministicProposerFallback: false
  });
  const dept = makeDept(repoDir);
  assert.equal((await svc.bootstrapDepartment(dept)).ok, true);

  // Lightweight in-memory PtyManager mock that records exact spawn/write/kill calls
  const livePtys = new Map();
  const writtenLines = [];
  const fakePtyManager = {
    spawn(opts) {
      livePtys.set(opts.id, opts);
      return { ok: true };
    },
    spawnVirtual(opts) {
      livePtys.set(opts.id, opts);
      return { ok: true };
    },
    write(id, data) {
      writtenLines.push({ id, data });
      return { ok: true };
    },
    kill(id) {
      livePtys.delete(id);
      return { ok: true };
    },
    info(id) {
      const s = livePtys.get(id);
      return s ? { cwd: s.cwd, command: s.command } : null;
    }
  };

  const runtime = new RsiWorkerRuntimeManager({
    service: svc,
    ptyManager: fakePtyManager,
    getOwner: () => null,
    getWorkEndpoint: () => 'http://127.0.0.1:49999',
    mintScopedToken: (wid) => `tok-${wid}`,
    getAutoMode: () => true
  });

  const wRes = svc.createPrivateWorker(dept, { archetypeId: 'win-pty', displayName: 'Win PTY Dev', provider: 'codex' });
  assert.equal(wRes.ok, true);
  const w = wRes.worker;

  // Dispatch task -> mounts worktree, starts hidden PTY in workspaceDir, isolates CODEX_HOME, injects prompt
  const disp = await runtime.dispatchTask(dept, w.id, {
    taskId: 'T-501',
    title: 'Add helper',
    objective: 'Implement helper and verify',
    repoId: 'core',
    access: 'rw',
    determinism: 'deterministic_local',
    problemTags: ['node']
  });
  assert.equal(disp.ok, true);
  assert.equal(disp.status.running, true);
  assert.equal(disp.status.ptyId, rsiWorkerPtyId(w.id));

  const spawnedSpec = livePtys.get(rsiWorkerPtyId(w.id));
  assert.ok(spawnedSpec);
  assert.equal(spawnedSpec.cwd, svc.paths.workerWorkspaceDir(dept.id, w.id));
  assert.equal(spawnedSpec.env.MD_RSI_WORKER, '1');
  assert.ok(spawnedSpec.env.CODEX_HOME, 'Codex private worker must get isolated CODEX_HOME');
  assert.equal(writtenLines.length, 1);
  assert.match(writtenLines[0].data, /\[Task T-501\]/);

  // Simulate Codex writing a real rollout JSONL file inside isolated CODEX_HOME
  const rolloutDir = path.join(spawnedSpec.env.CODEX_HOME, 'sessions', '2026', '12', '25');
  fs.mkdirSync(rolloutDir, { recursive: true });
  const rolloutFile = path.join(rolloutDir, 'rollout-2026-12-25T15-00-00-sess1.jsonl');
  fs.writeFileSync(
    rolloutFile,
    [
      JSON.stringify({ type: 'tool_use', name: 'bash', input: { command: 'node -e "console.log(1)"' } }),
      JSON.stringify({ type: 'tool_result', is_error: false })
    ].join('\n') + '\n',
    'utf8'
  );

  // Human types a steer directly in embedded terminal -> tagged human_direct
  runtime.recordHumanSteer(w.id, 'keep the export named', 'steer', false);

  // Harvest episode -> slices real Codex rollout JSONL, separates human_direct steer from machine_injected prompt, checks harness & baseline!
  const done = await runtime.completeActiveTask(dept, w.id, {
    runExternalVerify: false,
    autoEvolve: false,
    passedOverride: true
  });
  assert.equal(done.ok, true);
  assert.equal(done.harnessIntegrity.ok, true);
  assert.equal(done.baselineClean, true);
  assert.equal(done.episode.fitness.humanSteers, 1);
  assert.equal(done.episode.fitness.toolCalls, 1);
  const sliced = fs.readFileSync(path.join(done.episode.traceDir, 'raw-jsonl-slice.jsonl'), 'utf8');
  assert.match(sliced, /console\.log\(1\)/);

  // Stop PTY -> kills private PTY & transitions worker back to idle
  const stopped = runtime.stopWorker(dept, w.id);
  assert.equal(stopped.ok, true);
  assert.equal(stopped.status.running, false);
  assert.equal(svc.workers.get(w.id).status, 'idle');

  dbStore.close();
});
