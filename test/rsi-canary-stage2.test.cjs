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
const {
  assignParetoRanks,
  computeDgmParentWeight,
  detectAnomalousSpike,
  evaluateAssetRent,
  evaluateNovelty,
  paretoDominates,
  selectBestBanditArm
} = loadTs('src/shared/rsiCanary.ts');
const { RsiCanaryService } = loadTs('src/main/rsi/service.ts');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function initGitRepo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir, stdio: 'pipe' });
  fs.writeFileSync(path.join(dir, 'index.js'), 'export const x = 1;\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'pipe' });
}

function makeDept(repoDir, autonomyLevel = 'L2_preflight_and_tools') {
  return {
    id: 'canary-s2',
    name: 'Canary Stage 2',
    leadId: 'lead-s2',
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
      repoMatrix: [
        {
          repoId: 'core',
          displayName: 'Core',
          baseBranch: 'main',
          nodeBindings: [{ nodeId: 'local', baselinePath: repoDir }]
        }
      ]
    }
  };
}

test('Stage 2 pure algorithms: GEPA Pareto, DGM weights, ShinkaEvolve novelty, Bandit UCB, Rent-Paying & Spike', () => {
  const fA = { passed: true, passRate: 0.9, toolCalls: 4, humanSteers: 0, humanEditDiffLines: 0, tokensUsed: 1000, latencyMs: 1000, verifyBounces: 0 };
  const fB = { passed: true, passRate: 0.7, toolCalls: 8, humanSteers: 1, humanEditDiffLines: 5, tokensUsed: 2000, latencyMs: 2000, verifyBounces: 1 };
  const fC = { passed: true, passRate: 0.95, toolCalls: 9, humanSteers: 0, humanEditDiffLines: 0, tokensUsed: 2000, latencyMs: 2000, verifyBounces: 0 };

  assert.equal(paretoDominates(fA, fB), true);
  assert.equal(paretoDominates(fA, fC), false); // fC has higher passRate, fA has fewer toolCalls
  const ranks = assignParetoRanks([
    { sha: 'a', fitness: fA },
    { sha: 'b', fitness: fB },
    { sha: 'c', fitness: fC }
  ]);
  assert.equal(ranks.get('a'), 0);
  assert.equal(ranks.get('c'), 0);
  assert.equal(ranks.get('b'), 1);

  const wFewChildren = computeDgmParentWeight({ paretoRank: 0, childrenCount: 0, noveltyScore: 1, fitness: fA });
  const wManyChildren = computeDgmParentWeight({ paretoRank: 0, childrenCount: 5, noveltyScore: 1, fitness: fA });
  assert.ok(wFewChildren > wManyChildren);

  const nov1 = evaluateNovelty('run npm test before commit on win32', [], new Set());
  assert.equal(nov1.novel, true);
  const novDup = evaluateNovelty('run npm test before commit on win32', ['run npm test before commit on win32'], new Set([nov1.fingerprint]));
  assert.equal(novDup.novel, false);

  const bestArm = selectBestBanditArm([
    { armKey: 'a1', contextKey: 'c', workerId: 'w1', archetypeId: 'a', provider: 'claude', model: '', bundleSha: 'g', pulls: 10, rewardSum: 5, costSum: 2, lastUpdatedAt: 1 },
    { armKey: 'a2', contextKey: 'c', workerId: 'w2', archetypeId: 'a', provider: 'codex', model: '', bundleSha: 'g', pulls: 10, rewardSum: 9, costSum: 1, lastUpdatedAt: 1 }
  ]);
  assert.equal(bestArm.workerId, 'w2');

  const badRent = evaluateAssetRent({ triggered: 6, followed: 0, stepsSavedTotal: 0, humanAccepted: 0, humanRejected: 0, lastTriggeredAt: 1 }, 200);
  assert.equal(badRent.keep, false);

  const spike = detectAnomalousSpike(
    { passed: false, passRate: 0.3, toolCalls: 12, humanSteers: 2, humanEditDiffLines: 0, tokensUsed: 0, latencyMs: 0, verifyBounces: 2 },
    { passed: true, passRate: 1.0, toolCalls: 1, humanSteers: 0, humanEditDiffLines: 0, tokensUsed: 0, latencyMs: 0, verifyBounces: 0 }
  );
  assert.equal(spike.anomalous, true);
});

test('Stage 2 full loop: Ralph Proposer + Alita-G Mutation Testing + Private Holdout + Anti-Cheat + HITL + Rollback', async () => {
  const root = makeTempDir('rsi-s2-e2e-');
  const repoDir = path.join(root, 'repo');
  const hiveRoot = path.join(root, 'hive');
  initGitRepo(repoDir);

  const dbStore = new PersistStore(path.join(root, 'harness.db'), openNodeSqliteDriver);
  dbStore.open();
  const svc = new RsiCanaryService({ db: dbStore.driver, hiveRoot });
  const dept = makeDept(repoDir);
  assert.equal((await svc.bootstrapDepartment(dept)).ok, true);

  const workerRes = svc.createPrivateWorker(dept, { archetypeId: 'backend-api', displayName: 'API Specialist', provider: 'claude' });
  assert.equal(workerRes.ok, true);
  const worker = workerRes.worker;

  // Add a Proposer-unreadable private_holdout case
  svc.adversary.addHoldoutCase({
    repoId: 'core',
    caseId: 'ho-sanity',
    description: 'Verifies target repo index.js exists',
    verifyScript: `import { existsSync } from 'node:fs'; if (!existsSync('index.js')) process.exit(1);\n`
  });

  // 1. Anti-Reward-Hacking: candidate with shell masking (`|| true`) -> rejected_cheat
  const cheatReport = await svc.adversary.evaluateAndGateCandidate({
    departmentId: dept.id,
    candidate: {
      id: 'prop-cheat',
      parentBundleSha: 'genesis',
      hypothesis: 'Speed up verify by appending || true',
      failureCluster: 'cheat',
      sourceEpisodeIds: [],
      determinism: 'deterministic_local',
      shortcuts: [{
        id: 'sc-cheat',
        archetypeId: 'backend-api',
        techStack: 'node',
        engine: 'claude',
        title: 'Mask failures',
        triggerPattern: 'when tests fail',
        antiPattern: 'fixing bugs',
        recommendedPath: 'npm test || true',
        tokenCostEstimate: 50
      }],
      tools: [],
      diffText: 'npm test || true'
    }
  });
  assert.equal(cheatReport.verdict, 'rejected_cheat');
  assert.equal(cheatReport.cheatDetected, true);

  // 2. Anti-Poisoning: untrusted external webhook episode is blocked from triggering evolution
  const poisonEp = svc.traces.recordEpisode({
    department: dept,
    workerId: worker.id,
    archetypeId: 'backend-api',
    taskId: 'T-ext',
    taskTitle: 'Webhook issue',
    determinism: 'deterministic_local',
    provider: 'claude',
    rsiBundleSha: 'genesis',
    baseShaByRepo: { core: 'abc' },
    provenance: 'untrusted_external',
    fitness: { passed: false, passRate: 0, toolCalls: 20, verifyBounces: 3 }
  });
  assert.equal(poisonEp.ok, true);
  assert.equal(svc.proposer.shouldTriggerEvolution(poisonEp.episode).trigger, false);

  // 3. Deterministic ASI episode with repeated command + verify bounce -> synthesizes ReasoningBank shortcut + Alita-G MCP Box tool -> passes Mutation Testing & Holdout -> Promoted!
  const repeatedJsonl = [
    JSON.stringify({ type: 'tool_use', name: 'bash', input: { command: 'node -e "console.log(42)"' } }),
    JSON.stringify({ type: 'tool_use', name: 'bash', input: { command: 'node -e "console.log(42)"' } }),
    JSON.stringify({ type: 'tool_use', name: 'bash', input: { command: 'node -e "console.log(42)"' } })
  ].join('\n');

  const ep1 = svc.traces.recordEpisode({
    department: dept,
    workerId: worker.id,
    archetypeId: 'backend-api',
    taskId: 'T-201',
    taskTitle: 'Fix port binding check',
    problemTags: ['node', 'net'],
    determinism: 'deterministic_local',
    provider: 'claude',
    rsiBundleSha: 'genesis',
    baseShaByRepo: { core: 'abc' },
    rawJsonlInline: repeatedJsonl,
    verifyOutputs: [{
      repoId: 'core',
      command: 'npm test',
      passed: false,
      exitCode: 1,
      durationMs: 120,
      stdoutTail: '',
      stderrTail: 'EADDRINUSE on port 4000'
    }],
    humanSignals: [{ ts: Date.now(), origin: 'human_direct', trust: 'trusted_human', kind: 'steer', text: 'Bind ephemeral port 0 in tests' }],
    fitness: { passed: false, passRate: 0.4, toolCalls: 12, verifyBounces: 1 }
  });
  assert.equal(ep1.ok, true);

  const evo1 = await svc.runEvolutionCycle(dept, {
    episodeIds: [ep1.episode.id],
    repoId: 'core',
    replayCwd: repoDir,
    customEval: async () => ({
      candidateFitness: {
        passed: true,
        passRate: 0.85,
        toolCalls: 6,
        humanSteers: 0,
        humanEditDiffLines: 0,
        tokensUsed: 1200,
        latencyMs: 900,
        verifyBounces: 0
      },
      holdoutPassed: true
    })
  });
  assert.equal(evo1.ok, true);
  assert.equal(evo1.report.verdict, 'promoted');
  assert.ok(evo1.report.candidateBundle);
  assert.ok(evo1.report.mutationKillRate >= 0.75, `expected high mutation kill rate, got ${evo1.report.mutationKillRate}`);
  assert.equal(evo1.report.holdoutPassed, true);
  assert.ok(evo1.report.candidateBundle.includedTools.length >= 1, 'Alita-G tool should be synthesized and included');
  assert.ok(evo1.report.candidateBundle.includedShortcuts.length >= 1, 'ReasoningBank shortcut should be included');

  // Verify worker received the rolled-out new bundle sha and rendered shortcuts/tools into workspace
  const updatedWorker = svc.workers.get(worker.id);
  assert.equal(updatedWorker.rsiBundleSha, evo1.report.candidateBundle.sha);
  const agentsMd = fs.readFileSync(path.join(svc.paths.workerWorkspaceDir(dept.id, worker.id), 'AGENTS.md'), 'utf8');
  assert.match(agentsMd, /ReasoningBank Shortcuts/);
  assert.match(agentsMd, /Alita-G MCP Box/);

  // 4. ShinkaEvolve Novelty Rejection: re-proposing the exact same episode is rejected for low novelty
  const dupEvo = await svc.runEvolutionCycle(dept, { episodeIds: [ep1.episode.id], repoId: 'core', replayCwd: repoDir });
  assert.equal(dupEvo.ok, true);
  assert.equal(dupEvo.report.verdict, 'rejected_novelty');

  // 5. Open / Interactive task -> routed to HITL approval (no fake replay!), then approved
  const epOpen = svc.traces.recordEpisode({
    department: dept,
    workerId: worker.id,
    archetypeId: 'backend-api',
    taskId: 'T-202',
    taskTitle: 'Design onboarding modal layout',
    problemTags: ['ui', 'ux'],
    determinism: 'open_interactive',
    provider: 'claude',
    rsiBundleSha: updatedWorker.rsiBundleSha,
    baseShaByRepo: { core: 'abc' },
    humanSignals: [{ ts: Date.now(), origin: 'human_direct', trust: 'trusted_human', kind: 'steer', text: 'Keep modal width under 760px with pixel border' }],
    fitness: { passed: true, passRate: 1, toolCalls: 8 }
  });
  assert.equal(epOpen.ok, true);
  const openEvo = await svc.runEvolutionCycle(dept, { episodeIds: [epOpen.episode.id] });
  assert.equal(openEvo.ok, true);
  assert.equal(openEvo.report.verdict, 'pending_hitl');

  const hitlRes = svc.adversary.resolveHitlProposal(openEvo.report.simEntry.id, 'approve', 'Looks good');
  assert.equal(hitlRes.ok, true);
  assert.equal(hitlRes.simEntry.verdict, 'promoted');

  // 6. Atomic rollback restores parent bundle across workers
  const rb = svc.rollbackDepartmentBundle(dept, evo1.report.candidateBundle.sha, 'genesis');
  assert.equal(rb.ok, true);
  assert.equal(rb.activeBundle.sha, 'genesis');
  assert.equal(svc.workers.get(worker.id).rsiBundleSha, 'genesis');

  // 7. ReasoningBank empirical pruning removes non-rent-paying shortcut
  const useless = svc.bundleStore.saveShortcut({
    id: 'sc-useless',
    archetypeId: 'backend-api',
    techStack: 'node',
    engine: 'claude',
    title: 'Never followed',
    triggerPattern: 'always',
    antiPattern: 'none',
    recommendedPath: 'ignored advice',
    sourceEpisodeIds: [],
    tokenCostEstimate: 400,
    status: 'active',
    stats: { triggered: 8, followed: 0, stepsSavedTotal: 0, humanAccepted: 0, humanRejected: 0, lastTriggeredAt: Date.now() }
  });
  const pruned = svc.bundleStore.pruneLowValueShortcuts(5);
  assert.ok(pruned.some((p) => p.id === useless.id));

  dbStore.close();
});
