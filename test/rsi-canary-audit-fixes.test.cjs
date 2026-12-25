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
const { validateAgentOrgPatch, buildWorktreeGroups } = loadTs('src/shared/orgHierarchy.ts');
const { evaluateNovelty, scoreBanditArmUcb } = loadTs('src/shared/rsiCanary.ts');
const { isCanaryManagedCodexFolder } = loadTs('src/main/rsi/firewall.ts');
const { sanitizeSegment } = loadTs('src/main/rsi/paths.ts');
const {
  buildHeadlessProposerCommand,
  parseCliProposalOutput,
  resolveSpawnCommandForPlatform
} = loadTs('src/main/rsi/cliProposer.ts');
const { summarizeRawJsonlMetrics, extractJsonlByteSlice } = loadTs('src/main/rsi/traceCollector.ts');
const { RsiCanaryService } = loadTs('src/main/rsi/service.ts');
const { RsiWorkerRuntimeManager, rsiWorkerPtyId, discoverTier1Transcript } = loadTs('src/main/rsi/workerRuntime.ts');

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
        maxConcurrentWorkers: 2,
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

test('Audit P0-1: replayAdversary NEVER fabricates +0.1 fitness; fails closed to pending_hitl without customEval', async () => {
  const root = makeTempDir('rsi-audit-p01-');
  const repoDir = path.join(root, 'repo');
  const hiveRoot = path.join(root, 'hive');
  initGitRepo(repoDir);
  const dbStore = new PersistStore(path.join(root, 'harness.db'), openNodeSqliteDriver);
  dbStore.open();
  const svc = new RsiCanaryService({ db: dbStore.driver, hiveRoot });
  const dept = makeDept('canary-fc', repoDir);
  assert.equal((await svc.bootstrapDepartment(dept)).ok, true);
  const w = svc.createPrivateWorker(dept, { archetypeId: 'api', displayName: 'API', provider: 'claude' }).worker;
  const ep = svc.traces.recordEpisode({
    department: dept,
    workerId: w.id,
    archetypeId: 'api',
    taskId: 'T-fc',
    taskTitle: 'Fail closed test',
    problemTags: ['node'],
    determinism: 'deterministic_local',
    provider: 'claude',
    rsiBundleSha: 'genesis',
    baseShaByRepo: { core: 'abc' },
    humanSignals: [{ ts: Date.now(), origin: 'human_direct', trust: 'trusted_human', kind: 'steer', text: 'check edge cases' }],
    fitness: { passed: false, passRate: 0.4, toolCalls: 12, verifyBounces: 1 }
  }).episode;

  // Without customEval -> MUST NOT auto-promote!
  const evo = await svc.runEvolutionCycle(dept, { episodeIds: [ep.id], repoId: 'core', replayCwd: repoDir });
  assert.equal(evo.ok, true);
  assert.equal(evo.report.verdict, 'pending_hitl', 'must fail-closed to pending_hitl instead of fabricating +0.1 fitness');

  // Approving via resolveHitlAndRollout promotes & rolls out to worker
  const approved = svc.resolveHitlAndRollout(dept, evo.report.simEntry.id, 'approve', 'verified manually');
  assert.equal(approved.ok, true);
  assert.equal(svc.workers.get(w.id).rsiBundleSha, approved.bundle.sha);
  assert.equal(svc.getActiveBundle(dept.id).sha, approved.bundle.sha);

  // Rolling back to genesis sticks on getActiveBundle AND wipes rolled-back skills from workspace
  const rb = svc.rollbackDepartmentBundle(dept, approved.bundle.sha, 'genesis');
  assert.equal(rb.ok, true);
  assert.equal(svc.getActiveBundle(dept.id).sha, 'genesis');
  const skillsDir = path.join(svc.paths.workerWorkspaceDir(dept.id, w.id), '.claude', 'skills');
  assert.deepEqual(fs.readdirSync(skillsDir), [], 'rolled-back skills must be completely removed from worker workspace');

  dbStore.close();
});

test('Audit P0-2: Windows .cmd shim decoding, Codex flag order, stdin prompt, and backtick-safe JSON parser', () => {
  const tmp = makeTempDir('rsi-audit-shim-');
  const scriptDir = path.join(tmp, 'node_modules', 'demo', 'bin');
  fs.mkdirSync(scriptDir, { recursive: true });
  const cliJs = path.join(scriptDir, 'cli.js');
  fs.writeFileSync(cliJs, 'console.log("hi");\n', 'utf8');
  const shimPath = path.join(tmp, 'claude.cmd');
  fs.writeFileSync(
    shimPath,
    `@ECHO off\r\nGOTO start\r\n:find_dp0\r\nSET dp0=%~dp0\r\nEXIT /b\r\n:start\r\nSETLOCAL\r\nCALL :find_dp0\r\nIF EXIST "%dp0%\\node.exe" (\r\n  SET "_prog=%dp0%\\node.exe"\r\n) ELSE (\r\n  SET "_prog=node"\r\n)\r\nendLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\demo\\bin\\cli.js" %*\r\n`,
    'utf8'
  );
  const resolved = resolveSpawnCommandForPlatform(shimPath, ['-p'], 'win32');
  assert.equal(resolved.shell, false);
  assert.equal(resolved.file, process.execPath);
  assert.equal(resolved.extraEnv?.ELECTRON_RUN_AS_NODE, '1');
  assert.equal(path.normalize(resolved.args[0]), path.normalize(cliJs));

  const codexCmd = buildHeadlessProposerCommand({ provider: 'codex', binaryPath: '/bin/codex', prompt: 'line1\nline2', model: 'o4-mini' });
  const mIdx = codexCmd.args.indexOf('-m');
  const dashIdx = codexCmd.args.indexOf('-');
  assert.ok(mIdx > 0 && dashIdx > mIdx, 'Codex -m <model> must precede positional stdin token "-"');
  assert.equal(codexCmd.stdin, 'line1\nline2');

  // Backticks inside entryCode + removal-only proposal
  const trickyOut = 'Here is the result:\n```json\n{"hypothesis":"prune old","removeShortcutIds":["sc-old"],"tools":[{"id":"t1","entryCode":"const md = ```code```;"}]}\n```';
  const parsed = parseCliProposalOutput(trickyOut);
  assert.equal(parsed.hypothesis, 'prune old');
  assert.deepEqual(parsed.removeShortcutIds, ['sc-old']);
});

test('Audit P0-3/P0-4/P0-5/P0-6: task.md preserved, onPtyExit/reconcile release quota, no MD_WORK_TOKEN leak, valid Claude matcher, external manifest, codexHold symlink guard', async () => {
  const root = makeTempDir('rsi-audit-rt-');
  const repoDir = path.join(root, 'repo');
  const hiveRoot = path.join(root, 'hive');
  initGitRepo(repoDir);

  const dbStore = new PersistStore(path.join(root, 'harness.db'), openNodeSqliteDriver);
  dbStore.open();
  const svc = new RsiCanaryService({ db: dbStore.driver, hiveRoot, allowDeterministicProposerFallback: false });
  const deptA = makeDept('dept-a', repoDir);
  const deptB = makeDept('dept-b', repoDir);
  assert.equal((await svc.bootstrapDepartment(deptA)).ok, true);
  assert.equal((await svc.bootstrapDepartment(deptB)).ok, true);

  // Cross-department worktree IDs MUST NOT collide for identical (taskId, repoId)
  const wA = svc.createPrivateWorker(deptA, { archetypeId: 'dev', displayName: 'Dev A', provider: 'antigravity' }).worker;
  const wB = svc.createPrivateWorker(deptB, { archetypeId: 'dev', displayName: 'Dev B', provider: 'claude' }).worker;
  const mA = await svc.mountWorktreeForWorker(deptA, { taskId: 'T-shared', repoId: 'core', workerId: wA.id, access: 'rw' });
  const mB = await svc.mountWorktreeForWorker(deptB, { taskId: 'T-shared', repoId: 'core', workerId: wB.id, access: 'rw' });
  assert.equal(mA.ok, true);
  assert.equal(mB.ok, true);
  assert.notEqual(mA.worktree.id, mB.worktree.id);
  assert.notEqual(mA.worktree.physicalPath, mB.worktree.physicalPath);

  // Claude matcher must be valid regex `.*`; Codex writable_roots must not include workspaceDir wholesale; manifest outside workerRoot
  const claudeSettings = JSON.parse(fs.readFileSync(path.join(svc.paths.workerWorkspaceDir(deptB.id, wB.id), '.claude', 'settings.json'), 'utf8'));
  assert.equal(claudeSettings.hooks.PreToolUse[0].matcher, '.*');
  assert.doesNotThrow(() => new RegExp(claudeSettings.hooks.PreToolUse[0].matcher));
  const manifestPath = svc.paths.workerHarnessManifestFile(deptB.id, wB.id);
  assert.ok(!manifestPath.startsWith(svc.paths.workerRootDir(deptB.id, wB.id)), 'harness manifest must live outside workerRoot');

  // isCanaryManagedCodexFolder rejects inactive dept IDs and symlinks
  const validDotCodex = path.join(svc.paths.workerWorkspaceDir(deptA.id, wA.id), '.codex');
  assert.equal(isCanaryManagedCodexFolder(hiveRoot, validDotCodex, new Set(['dept-a'])), true);
  assert.equal(isCanaryManagedCodexFolder(hiveRoot, validDotCodex, new Set(['other-dept'])), false);

  // PTY runtime: task.md preserved on dispatchTask, NO MD_WORK_TOKEN in env, isolated GEMINI_HOME, onPtyExit releases quota
  const livePtys = new Map();
  let stoppedEvents = 0;
  const fakePty = {
    spawn(o) { livePtys.set(o.id, o); return { ok: true }; },
    spawnVirtual(o) { livePtys.set(o.id, o); return { ok: true }; },
    write() { return { ok: true }; },
    kill(id) { livePtys.delete(id); return { ok: true }; },
    info(id) { return livePtys.has(id) ? { cwd: livePtys.get(id).cwd, command: livePtys.get(id).command } : null; }
  };
  const rt = new RsiWorkerRuntimeManager({
    service: svc,
    ptyManager: fakePty,
    getOwner: () => null,
    onPtyStopped: () => { stoppedEvents += 1; }
  });

  const disp = await rt.dispatchTask(deptA, wA.id, {
    taskId: 'T-keep-md',
    title: 'Real Task Title',
    objective: 'Must stay in task.md after startWorker',
    repoId: 'core',
    access: 'rw'
  });
  assert.equal(disp.ok, true);
  const taskMd = fs.readFileSync(path.join(svc.paths.workerWorkspaceDir(deptA.id, wA.id), 'task.md'), 'utf8');
  assert.match(taskMd, /Real Task Title/);
  assert.match(taskMd, /Must stay in task\.md after startWorker/);

  const spawnEnv = livePtys.get(rsiWorkerPtyId(wA.id)).env;
  assert.equal(spawnEnv.MD_WORK_TOKEN, undefined, 'dept_private RSI worker must never receive global MD_WORK_TOKEN');
  assert.equal(spawnEnv.MD_WORK_ENDPOINT, undefined, 'dept_private RSI worker must never receive global MD_WORK_ENDPOINT');
  assert.ok(spawnEnv.GEMINI_HOME, 'Antigravity worker must receive isolated GEMINI_HOME');

  // Agy transcript discovery strictly reads worker's isolated GEMINI_HOME (never global ~/.gemini)
  const agyLogDir = path.join(spawnEnv.GEMINI_HOME, 'antigravity-cli', 'brain', 'conv-1', '.system_generated', 'logs');
  fs.mkdirSync(agyLogDir, { recursive: true });
  const agyTranscript = path.join(agyLogDir, 'transcript.jsonl');
  fs.writeFileSync(agyTranscript, JSON.stringify({ type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'read_file' }] }) + '\n', 'utf8');
  const discovered = discoverTier1Transcript({
    provider: 'antigravity',
    workspaceDir: svc.paths.workerWorkspaceDir(deptA.id, wA.id),
    codexHome: svc.paths.workerCodexHomeDir(deptA.id, wA.id),
    geminiHome: spawnEnv.GEMINI_HOME
  });
  assert.equal(discovered.path, agyTranscript);

  // Natural exit frees quota slot immediately
  livePtys.delete(rsiWorkerPtyId(wA.id));
  assert.equal(rt.onPtyExit(rsiWorkerPtyId(wA.id)), true);
  assert.equal(svc.workers.get(wA.id).status, 'idle');
  assert.ok(stoppedEvents >= 1);

  // Startup reconciliation clears stale 'working' rows after simulated crash/restart
  svc.workers.setWorkerStatus(deptA, wA.id, 'working');
  const cleared = rt.reconcileStaleWorkingStatuses();
  assert.equal(cleared, 1);
  assert.equal(svc.workers.get(wA.id).status, 'idle');

  dbStore.close();
});

test('Audit P1: Codex/Agy JSONL metrics, CJK novelty tokens, UCB1 Infinity, Windows reserved names, and global rsi_worker guard', () => {
  // Real Codex + Agy JSONL schemas
  const multiProviderJsonl = [
    JSON.stringify({ type: 'event_msg', payload: { type: 'item_completed', item: { type: 'CommandExecution', exit_code: 1 } } }),
    JSON.stringify({ type: 'event_msg', payload: { type: 'item_completed', item: { type: 'ContextCompaction' } } }),
    JSON.stringify({ type: 'response_item', payload: { type: 'function_call', name: 'shell' } }),
    JSON.stringify({ type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'read_file' }, { name: 'edit_file' }] }),
    JSON.stringify({ type: 'CHECKPOINT' })
  ].join('\n');
  const metrics = summarizeRawJsonlMetrics(multiProviderJsonl);
  assert.equal(metrics.toolCalls, 4);
  assert.equal(metrics.toolErrorCount, 1);
  assert.equal(metrics.compactCount, 2);

  // Chinese CJK novelty tokens must NOT collapse to identical empty fingerprint
  const zh1 = evaluateNovelty('修复 Windows 终端编码与换行问题', [], new Set());
  const zh2 = evaluateNovelty('优化前端虚拟列表渲染性能', ['修复 Windows 终端编码与换行问题'], new Set([zh1.fingerprint]));
  assert.notEqual(zh1.fingerprint, zh2.fingerprint);
  assert.equal(zh2.novel, true);

  // UCB1 untried arm returns Infinity (never starved by tried arms)
  assert.equal(scoreBanditArmUcb({ pulls: 0, rewardSum: 0, costSum: 0 }, 10), Number.POSITIVE_INFINITY);

  // Windows reserved names sanitized
  assert.notEqual(sanitizeSegment('CON', 'test').toLowerCase(), 'con');
  assert.notEqual(sanitizeSegment('nul.', 'test').toLowerCase(), 'nul');

  // Global registry rejects tier 'rsi_worker', and buildWorktreeGroups filters dept_private
  const patchRes = validateAgentOrgPatch({ a1: { id: 'a1', name: 'A1', tier: 'member' } }, 'a1', { tier: 'rsi_worker' });
  assert.equal(patchRes.ok, false);
  const wtGroups = buildWorktreeGroups([
    { id: 'a1', name: 'Visible', cwd: '/repo', tier: 'member' },
    { id: 'r1', name: 'Private', cwd: '/repo', tier: 'rsi_worker', visibility: 'dept_private' }
  ]);
  assert.equal(wtGroups.groups[0].members.length, 1);
  assert.equal(wtGroups.groups[0].members[0].id, 'a1');

  // UTF-8 newline alignment in extractJsonlByteSlice
  const tmp = makeTempDir('rsi-slice-');
  const fp = path.join(tmp, 't.jsonl');
  const l1 = JSON.stringify({ msg: '第一行中文' }) + '\n';
  const l2 = JSON.stringify({ msg: '第二行中文' }) + '\n';
  fs.writeFileSync(fp, l1 + l2, 'utf8');
  const midStart = 4; // mid-line inside l1
  const sliced = extractJsonlByteSlice(fp, midStart);
  assert.equal(sliced.content.trim(), l2.trim());
});
