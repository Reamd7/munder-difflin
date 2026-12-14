'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const loadTs = require('./load-ts.cjs');

const { PersistStore } = loadTs('src/main/db.ts');
const { openNodeSqliteDriver } = loadTs('src/main/superagent/sqliteAdapter.ts');
const { SuperAgentRuntime } = loadTs('src/main/superagent/runtime.ts');
const {
  detectShellMasking,
  detectVerifyCommands,
  runOneVerifyCommand
} = loadTs('src/main/superagent/verifyDelivery.ts');
const { RemoteExecutionManager } = loadTs('src/main/remote/manager.ts');

function mkTmp(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => {
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch {}
  });
  return dir;
}

function gitSync(cwd, args) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true });
  if (r.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${r.stderr || r.stdout}`);
  }
  return r.stdout.trim();
}

function initGitRepo(dir) {
  gitSync(dir, ['init', '-b', 'main']);
  gitSync(dir, ['config', 'user.name', 'Test Bot']);
  gitSync(dir, ['config', 'user.email', 'bot@example.com']);
  gitSync(dir, ['config', 'commit.gpgsign', 'false']);
  fs.writeFileSync(path.join(dir, 'app.txt'), 'line 1\nline 2\n', 'utf8');
  gitSync(dir, ['add', '-A']);
  gitSync(dir, ['commit', '-m', 'init']);
}

test('detectShellMasking blocks exit-code bypass tricks and allows clean commands', async (t) => {
  const dir = mkTmp(t, 'md-mask-');
  const blocked = [
    'npm test || true',
    'npm test || :',
    'npm test; true',
    'npm test || exit 0',
    'npm test; exit 0',
    'npm test & exit 0',
    'npm test | head -n 20',
    'npm test | tail -n 50'
  ];
  for (const cmd of blocked) {
    assert.ok(detectShellMasking(cmd), `expected masking rejection for: ${cmd}`);
    const res = await runOneVerifyCommand(dir, cmd, 5000);
    assert.equal(res.ok, false);
    assert.equal(res.maskedRejected, true);
    assert.equal(res.exitCode, 126);
  }

  for (const safe of ['npm test', 'npm run typecheck', 'node -e "process.exit(0)"', 'pnpm run build && pnpm test']) {
    assert.equal(detectShellMasking(safe), null, `expected clean command to pass guard: ${safe}`);
  }
});

test('detectVerifyCommands auto-detects project runners while skipping placeholders and watch mode', (t) => {
  const jsDir = mkTmp(t, 'md-auto-js-');
  fs.writeFileSync(path.join(jsDir, 'package.json'), JSON.stringify({
    scripts: { typecheck: 'tsc --noEmit', test: 'node --test' }
  }), 'utf8');
  assert.deepEqual(detectVerifyCommands(jsDir), ['npm run typecheck', 'npm test']);

  const watchDir = mkTmp(t, 'md-auto-watch-');
  fs.writeFileSync(path.join(watchDir, 'package.json'), JSON.stringify({
    scripts: { typecheck: 'tsc --watch', test: 'echo "Error: no test specified" && exit 1' }
  }), 'utf8');
  assert.deepEqual(detectVerifyCommands(watchDir), []);

  const rustDir = mkTmp(t, 'md-auto-rs-');
  fs.writeFileSync(path.join(rustDir, 'Cargo.toml'), '[package]\nname="x"\n', 'utf8');
  assert.deepEqual(detectVerifyCommands(rustDir), ['cargo check']);

  const goDir = mkTmp(t, 'md-auto-go-');
  fs.writeFileSync(path.join(goDir, 'go.mod'), 'module x\n', 'utf8');
  assert.deepEqual(detectVerifyCommands(goDir), ['go test ./...']);
});

test('Verify-on-Stop bounces failing ready reports, escalates on exhaustion, and closes when fixed', async (t) => {
  const dir = mkTmp(t, 'md-vos-');
  const dbPath = path.join(dir, 'harness.db');
  const workspace = path.join(dir, 'repo');
  fs.mkdirSync(workspace, { recursive: true });
  initGitRepo(workspace);

  // Create a verification script that fails until `pass.flag` exists
  const checkScript = path.join(workspace, 'check.cjs');
  fs.writeFileSync(checkScript, [
    'const fs = require("node:fs");',
    'const path = require("node:path");',
    'if (!fs.existsSync(path.join(__dirname, "pass.flag"))) {',
    '  console.error("TEST_FAILURE: pass.flag missing");',
    '  process.exit(1);',
    '}',
    'console.log("ALL_CHECKS_GREEN");'
  ].join('\n'), 'utf8');

  const store = new PersistStore(dbPath, openNodeSqliteDriver);
  store.open();
  t.after(() => store.close());

  const bounces = [];
  const runtime = new SuperAgentRuntime({
    getDb: () => store.driver,
    getVerifyConfig: () => ({
      enabled: true,
      mode: 'custom',
      commands: [`"${process.execPath}" "${checkScript}"`],
      maxBounces: 2,
      timeoutMs: 15_000
    }),
    resolveWorkerWorkspace: () => ({ cwd: workspace, remoteMachineId: null }),
    onBounceToWorker: (info) => { bounces.push(info); }
  });
  t.after(() => runtime.stop());

  const ing = runtime.ingress.ingest({
    channel: 'cli',
    externalRef: 'vos-thread',
    sender: 'user',
    text: 'Implement feature X',
    immediate: true
  });
  assert.equal(ing.accepted, true);
  const flushed = await runtime.router.flushThread(ing.thread.threadId);
  assert.equal(flushed.action, 'dispatched');
  const ticketId = flushed.ticketId;
  const assignmentId = flushed.assignmentId;

  // Attempt 1: FAIL -> Bounce 1/2
  const r1 = await runtime.handleWorkRpc('POST', '/work/report', {
    ticketId, assignmentId, state: 'ready', summary: 'Claimed done 1'
  });
  assert.equal(r1.status, 422);
  assert.equal(r1.body.ok, false);
  assert.equal(r1.body.bounced, true);
  assert.equal(r1.body.bounceCount, 1);
  assert.equal(bounces.length, 1);
  assert.match(bounces[0].digest, /TEST_FAILURE/);
  assert.equal(runtime.router.getTicket(ticketId).status, 'assigned');

  // Attempt 2: FAIL -> Bounce 2/2
  const r2 = await runtime.handleWorkRpc('POST', '/work/report', {
    ticketId, assignmentId, state: 'ready', summary: 'Claimed done 2'
  });
  assert.equal(r2.status, 422);
  assert.equal(r2.body.bounced, true);
  assert.equal(r2.body.bounceCount, 2);
  assert.equal(bounces.length, 2);
  assert.equal(runtime.router.getTicket(ticketId).status, 'assigned');

  // Attempt 3: FAIL -> Exhausted, escalates to blocked + Attention (`verify_failed`)
  const r3 = await runtime.handleWorkRpc('POST', '/work/report', {
    ticketId, assignmentId, state: 'ready', summary: 'Claimed done 3'
  });
  assert.equal(r3.status, 422);
  assert.equal(r3.body.escalated, true);
  assert.equal(runtime.router.getTicket(ticketId).status, 'blocked');
  const attention = runtime.router.listAttention();
  assert.ok(attention.some((a) => a.kind === 'verify_failed' && a.ticketId === ticketId), 'verify_failed must surface in Attention');

  // Now worker fixes the issue and reports ready again!
  fs.writeFileSync(path.join(workspace, 'pass.flag'), 'ok\n', 'utf8');
  const r4 = await runtime.handleWorkRpc('POST', '/work/report', {
    ticketId, assignmentId, state: 'ready', summary: 'Fixed and verified', reply: 'Feature X shipped!'
  });
  assert.equal(r4.status, 200);
  assert.equal(r4.body.ok, true);
  assert.equal(r4.body.verified, true);
  assert.equal(runtime.router.getTicket(ticketId).status, 'done');

  const detail = runtime.router.getTicketDetail(ticketId);
  assert.ok(detail);
  assert.equal(detail.verifications.length, 4);
  assert.equal(detail.verifications[0].passed, true);
  assert.ok(detail.delivery);
  assert.ok(detail.delivery.files.some((f) => f.path === 'pass.flag' && f.status === 'added'));
  assert.ok(detail.outbox.some((o) => o.body === 'Feature X shipped!'));
});

test('Git worktree delivery snapshot, conflict-safe abort, and clean one-click merge', async (t) => {
  const dir = mkTmp(t, 'md-merge-');
  const dbPath = path.join(dir, 'harness.db');
  const mainRepo = path.join(dir, 'main-repo');
  fs.mkdirSync(mainRepo, { recursive: true });
  initGitRepo(mainRepo);

  // Create worktree 1 that will conflict with main on app.txt
  const wtConflict = path.join(dir, 'wt-conflict');
  gitSync(mainRepo, ['worktree', 'add', '-b', 'agent/wt-conflict', wtConflict, 'main']);
  fs.writeFileSync(path.join(wtConflict, 'app.txt'), 'conflict from worker\nline 2\n', 'utf8');
  fs.writeFileSync(path.join(wtConflict, 'extra.txt'), 'untracked note\n', 'utf8');

  // Advance main on the same line to trigger merge conflict
  fs.writeFileSync(path.join(mainRepo, 'app.txt'), 'conflict from main\nline 2\n', 'utf8');
  gitSync(mainRepo, ['add', '-A']);
  gitSync(mainRepo, ['commit', '-m', 'main edit']);

  // Create worktree 2 that merges cleanly
  const wtClean = path.join(dir, 'wt-clean');
  gitSync(mainRepo, ['worktree', 'add', '-b', 'agent/wt-clean', wtClean, 'main']);
  fs.writeFileSync(path.join(wtClean, 'feature.txt'), 'hello from clean worktree\n', 'utf8');

  const store = new PersistStore(dbPath, openNodeSqliteDriver);
  store.open();
  t.after(() => store.close());

  const worktrees = new Map();
  const runtime = new SuperAgentRuntime({
    getDb: () => store.driver,
    getVerifyConfig: () => ({ enabled: false, mode: 'off' }),
    resolveWorkerWorkspace: (workerId) => ({ cwd: worktrees.get(workerId) ?? null, remoteMachineId: null })
  });
  t.after(() => runtime.stop());

  // Ticket 1: conflict worktree
  const i1 = runtime.ingress.ingest({ channel: 'cli', externalRef: 'm1', text: 'Conflict ticket', immediate: true });
  const f1 = await runtime.router.flushThread(i1.thread.threadId);
  const a1 = runtime.router.getAssignment(f1.assignmentId);
  worktrees.set(a1.workerId, wtConflict);

  const snap1 = await runtime.verifyDelivery.refreshDelivery(f1.ticketId);
  assert.equal(snap1.ok, true);
  assert.equal(snap1.delivery.isWorktree, true);
  assert.equal(snap1.delivery.branch, 'agent/wt-conflict');
  assert.ok(snap1.delivery.files.some((f) => f.path === 'app.txt' && f.diff.includes('+conflict from worker')));
  assert.ok(snap1.delivery.files.some((f) => f.path === 'extra.txt' && f.status === 'added'));

  const mergeFail = await runtime.verifyDelivery.mergeWorktree(f1.ticketId);
  assert.equal(mergeFail.ok, false);
  assert.ok(Array.isArray(mergeFail.conflicts) && mergeFail.conflicts.includes('app.txt'));
  // Main repo MUST remain completely clean after abort!
  assert.equal(gitSync(mainRepo, ['status', '--porcelain']), '');

  // Ticket 2: clean worktree merge
  const i2 = runtime.ingress.ingest({ channel: 'cli', externalRef: 'm2', text: 'Clean merge ticket', immediate: true });
  const f2 = await runtime.router.flushThread(i2.thread.threadId);
  const a2 = runtime.router.getAssignment(f2.assignmentId);
  worktrees.set(a2.workerId, wtClean);

  const mergeOk = await runtime.verifyDelivery.mergeWorktree(f2.ticketId);
  assert.equal(mergeOk.ok, true);
  assert.equal(mergeOk.merged, true);
  assert.ok(mergeOk.mergeCommit && mergeOk.mergeCommit.length >= 7);
  assert.equal(fs.readFileSync(path.join(mainRepo, 'feature.txt'), 'utf8'), 'hello from clean worktree\n');
  assert.ok(runtime.verifyDelivery.getDelivery(f2.ticketId).mergedAt > 0);
});

test('Reject & Request Rework delivers direct feedback or redispatches on new engine', async (t) => {
  const dir = mkTmp(t, 'md-rework-');
  const dbPath = path.join(dir, 'harness.db');
  const store = new PersistStore(dbPath, openNodeSqliteDriver);
  store.open();
  t.after(() => store.close());

  const directCalls = [];
  const runtime = new SuperAgentRuntime({
    getDb: () => store.driver,
    getVerifyConfig: () => ({ enabled: false, mode: 'off' }),
    onRejectReworkToWorker: (args) => { directCalls.push(args); return true; }
  });
  t.after(() => runtime.stop());

  const ing = runtime.ingress.ingest({ channel: 'cli', externalRef: 'rw1', text: 'Build endpoint', immediate: true });
  const fl = await runtime.router.flushThread(ing.thread.threadId);
  await runtime.handleWorkRpc('POST', '/work/report', {
    ticketId: fl.ticketId, assignmentId: fl.assignmentId, state: 'ready', summary: 'Done v1'
  });
  assert.equal(runtime.router.getTicket(fl.ticketId).status, 'done');

  // Direct rework to original worker
  const rw1 = await runtime.verifyDelivery.rejectAndRework(fl.ticketId, { feedback: 'Add input validation' });
  assert.equal(rw1.ok, true);
  assert.equal(rw1.deliveredDirect, true);
  assert.equal(directCalls.length, 1);
  assert.equal(directCalls[0].feedback, 'Add input validation');
  assert.equal(runtime.router.getTicket(fl.ticketId).status, 'assigned');

  // Rework with engine override -> redispatches Attempt #2
  const rw2 = await runtime.verifyDelivery.rejectAndRework(fl.ticketId, { feedback: 'Try with codex', engine: 'codex' });
  assert.equal(rw2.ok, true);
  assert.equal(rw2.deliveredDirect, false);
  assert.equal(rw2.assignment.attempt, 2);
  assert.equal(rw2.assignment.engine, 'codex');
  assert.match(rw2.assignment.objective, /Try with codex/);
});

test('Scheme B remote worker executes repo.verify and repo.diff over WebSocket', async (t) => {
  const dir = mkTmp(t, 'md-rem-verify-');
  const dbPath = path.join(dir, 'harness.db');
  const remoteRepo = path.join(dir, 'remote-repo');
  fs.mkdirSync(remoteRepo, { recursive: true });
  initGitRepo(remoteRepo);
  fs.writeFileSync(path.join(remoteRepo, 'app.txt'), 'line 1\nline 2 remote edit\n', 'utf8');
  fs.writeFileSync(path.join(remoteRepo, 'package.json'), JSON.stringify({
    scripts: { test: 'node -e "console.log(\'REMOTE_TEST_OK\')"' }
  }), 'utf8');

  const store = new PersistStore(dbPath, openNodeSqliteDriver);
  store.open();
  t.after(() => store.close());

  let runtime;
  const manager = new RemoteExecutionManager({
    getDb: () => store.driver,
    getKv: (k) => store.getKv(k),
    setKv: (k, v) => store.setKv(k, v),
    getHive: () => ({ enabled: () => false }),
    getPtyManager: () => ({ isCommandAvailable: () => false }),
    getLocalAnchorCwd: () => dir,
    getWorkEndpoint: () => runtime.endpoint,
    getWorkToken: () => runtime.token,
    handleWorkRpc: (m, p, b) => runtime.handleWorkRpc(m, p, b),
    resolveResourcePath: (f) => path.join(process.cwd(), 'resources', f)
  });

  const gw = await manager.start({ enabled: true, port: 0, bindHost: '127.0.0.1', publicHost: '127.0.0.1' });
  assert.equal(gw.running, true);
  t.after(async () => { await manager.stop(); });

  const saved = await manager.saveMachine({ name: 'Remote Verify Box', mode: 'agent', defaultCwd: remoteRepo });
  const machineId = saved.machine.id;

  runtime = new SuperAgentRuntime({
    getDb: () => store.driver,
    getVerifyConfig: () => ({ enabled: true, mode: 'auto', maxBounces: 1 }),
    resolveWorkerWorkspace: () => ({ cwd: remoteRepo, remoteMachineId: machineId })
  });
  runtime.setRemoteProvider(manager);
  t.after(() => runtime.stop());

  // Spawn real md-remote-worker.cjs
  const workerScript = path.join(process.cwd(), 'resources', 'md-remote-worker.cjs');
  const child = spawn(process.execPath, [
    workerScript,
    '--url', saved.bootstrap.wsUrl,
    '--token', saved.bootstrap.token,
    '--cwd', remoteRepo,
    '--once'
  ], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(() => {
    try {
      if (process.platform === 'win32' && child.pid) {
        spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true });
      } else {
        child.kill('SIGKILL');
      }
    } catch {}
  });

  // Wait for machine to connect
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline && !manager.gateway.isMachineOnline(machineId)) {
    await new Promise((r) => setTimeout(r, 80));
  }
  assert.equal(manager.gateway.isMachineOnline(machineId), true, 'remote worker must connect');

  const ing = runtime.ingress.ingest({ channel: 'cli', externalRef: 'rem-v', text: 'Remote task', immediate: true });
  const fl = await runtime.router.flushThread(ing.thread.threadId);

  const reportRes = await runtime.handleWorkRpc('POST', '/work/report', {
    ticketId: fl.ticketId, assignmentId: fl.assignmentId, state: 'ready', summary: 'Remote fix ready'
  });
  assert.equal(reportRes.status, 200);
  assert.equal(reportRes.body.ok, true);
  assert.equal(reportRes.body.verified, true);
  assert.equal(reportRes.body.verification.passed, true);
  assert.equal(reportRes.body.verification.remoteMachineId, machineId);
  assert.match(reportRes.body.verification.results[0].outputTail, /REMOTE_TEST_OK/);
  assert.ok(reportRes.body.delivery);
  assert.equal(reportRes.body.delivery.remoteMachineId, machineId);
  assert.ok(reportRes.body.delivery.files.some((f) => f.path === 'app.txt' && f.diff.includes('+line 2 remote edit')));
});
