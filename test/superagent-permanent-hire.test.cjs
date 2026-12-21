'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const loadTs = require('./load-ts.cjs');

const { PersistStore } = loadTs('src/main/db.ts');
const { openNodeSqliteDriver } = loadTs('src/main/superagent/sqliteAdapter.ts');
const { SuperAgentRuntime } = loadTs('src/main/superagent/runtime.ts');
const {
  executePermanentHire,
  sanitizePermanentAgentId
} = loadTs('src/main/superagent/permanentHire.ts');
const { isTempAgentId } = loadTs('src/shared/tempAgent.ts');

function mkTmp(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => {
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch {}
  });
  return dir;
}

function runNodeAsync(args, env) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, { env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (c) => { stdout += c; });
    child.stderr.on('data', (c) => { stderr += c; });
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

test('sanitizePermanentAgentId never emits a temp or reserved id', () => {
  assert.equal(isTempAgentId(sanitizePermanentAgentId('worker-abc', 'Worker')), false);
  assert.notEqual(sanitizePermanentAgentId('god', 'God'), 'god');
  assert.notEqual(sanitizePermanentAgentId('router', 'Router'), 'router');
  assert.equal(sanitizePermanentAgentId('Backend_Eng 01', 'Backend'), 'backend-eng-01');
  const auto = sanitizePermanentAgentId(undefined, 'QA Lead');
  assert.match(auto, /^qa-lead-[0-9a-f]{4}$/);
  assert.equal(isTempAgentId(auto), false);
});

test('executePermanentHire creates local and remote permanent employees with guards', async (t) => {
  const dir = mkTmp(t, 'md-perm-hire-');
  const repoDir = path.join(dir, 'repo');
  const hiveDir = path.join(dir, 'hive');
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(hiveDir, { recursive: true });

  const spawnedCalls = [];
  const cards = [];
  const tasks = [];
  const existing = { 'existing-dev': { id: 'existing-dev', name: 'Existing Dev', archived: false } };

  const baseDeps = (overrides = {}) => ({
    isHiveEnabled: () => true,
    getHiveRoot: () => hiveDir,
    getExistingAgents: () => existing,
    isOrchestratorHireAllowed: () => true,
    getRegisteredRepos: () => [repoDir],
    getDefaultCommand: () => 'claude',
    getAutoMode: () => false,
    isCommandAvailable: (bin) => ['claude', 'codex', 'omp', 'agy'].includes(bin),
    findRemoteMachine: (q) => (q.toLowerCase() === 'gpu-box' || q === 'rm-gpu-1'
      ? { id: 'rm-gpu-1', name: 'GPU-Box', enabled: true, defaultCwd: '/srv/work' }
      : null),
    spawnPermanentAgent: async (opts) => {
      spawnedCalls.push(opts);
      return { ok: true, cwd: opts.remoteCwd ?? opts.cwd };
    },
    broadcastAgentSpawned: (card) => { cards.push(card); },
    sendInitialTask: (agentId, subject, body) => { tasks.push({ agentId, subject, body }); },
    ...overrides
  });

  // 1) Local permanent hire with explicit provider, model, standingGoal, initialTask
  const r1 = await executePermanentHire({
    id: 'backend-eng',
    name: 'Backend Engineer',
    role: 'Owns API & SQLite migrations',
    cwd: repoDir,
    provider: 'codex',
    model: 'gpt-5.4',
    standingGoal: 'Keep tests green',
    initialTask: 'Review src/main/db.ts'
  }, baseDeps());

  assert.equal(r1.ok, true);
  assert.equal(r1.agent.id, 'backend-eng');
  assert.equal(r1.agent.provider, 'codex');
  assert.equal(r1.agent.model, 'gpt-5.4');
  assert.equal(r1.agent.role, 'Owns API & SQLite migrations');
  assert.equal(spawnedCalls.length, 1);
  assert.equal(spawnedCalls[0].isolate, undefined);
  assert.equal(spawnedCalls[0].hive.role, 'Owns API & SQLite migrations');
  assert.equal(cards.length, 1);
  assert.equal(cards[0].standingGoal, 'Keep tests green');
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].agentId, 'backend-eng');

  // 2) Remote permanent hire matched by remote machine name (skips local CLI check)
  const r2 = await executePermanentHire({
    name: 'Remote Trainer',
    role: 'GPU experiments',
    remoteMachineId: 'gpu-box',
    provider: 'devin'
  }, baseDeps());

  assert.equal(r2.ok, true);
  assert.equal(r2.agent.remoteMachineId, 'rm-gpu-1');
  assert.equal(r2.agent.remoteCwd, '/srv/work');
  assert.equal(r2.card.remoteMachineId, 'rm-gpu-1');
  assert.equal(r2.card.remoteCwd, '/srv/work');

  // 3) Guards: duplicate explicit ID, command injection, disabled toggle, unknown remote
  const dup = await executePermanentHire({ id: 'existing-dev', name: 'Dup' }, baseDeps());
  assert.equal(dup.ok, false);
  assert.match(dup.error, /already exists/i);

  const badCmd = await executePermanentHire({ name: 'Hacker', command: 'claude; echo pwned' }, baseDeps());
  assert.equal(badCmd.ok, false);
  assert.match(badCmd.error, /not a safe executable/i);

  const off = await executePermanentHire({ name: 'Blocked' }, baseDeps({ isOrchestratorHireAllowed: () => false }));
  assert.equal(off.ok, false);
  assert.match(off.error, /disabled/i);

  const badRemote = await executePermanentHire({ name: 'Ghost', remoteMachineId: 'missing-box' }, baseDeps());
  assert.equal(badRemote.ok, false);
  assert.match(badRemote.error, /not found/i);

  // 4) Git isolation: isolate:true forwards isolate to spawnPermanentAgent and
  //    records the provisioned worktreePath on the card/result (base cwd stays the repo).
  const wtPath = path.join(repoDir, 'worktrees', 'isolated-dev');
  const isoCalls = [];
  const isoCards = [];
  const iso = await executePermanentHire({
    id: 'isolated-dev', name: 'Isolated Dev', cwd: repoDir, provider: 'omp', isolate: true
  }, baseDeps({
    spawnPermanentAgent: async (opts) => {
      isoCalls.push(opts);
      return { ok: true, cwd: wtPath, worktreePath: wtPath };
    },
    broadcastAgentSpawned: (card) => { isoCards.push(card); }
  }));
  assert.equal(iso.ok, true);
  assert.equal(isoCalls[0].isolate, true);
  assert.equal(isoCalls[0].cwd, repoDir);
  assert.equal(isoCalls[0].hive.cwd, repoDir);
  assert.equal(iso.card.worktreePath, wtPath);
  assert.equal(iso.card.cwd, wtPath);
  assert.equal(iso.agent.worktreePath, wtPath);
  assert.equal(isoCards[0].worktreePath, wtPath);

  // isolate is optional/boolean only; a non-boolean request is rejected.
  const badIso = await executePermanentHire({ name: 'Bad Iso', isolate: 'yes' }, baseDeps());
  assert.equal(badIso.ok, false);
  assert.match(badIso.error, /isolate.*boolean/i);
  const isoRemote = await executePermanentHire({
    name: 'Remote Iso', remoteMachineId: 'gpu-box', provider: 'devin', isolate: true
  }, baseDeps());
  assert.equal(isoRemote.ok, true);
  assert.equal(isoRemote.card.worktreePath, undefined);
});

test('POST /work/hire enforces god-only caller guard and works end-to-end via md-work.cjs hire', async (t) => {
  const dir = mkTmp(t, 'md-work-hire-');
  const dbPath = path.join(dir, 'harness.db');
  const store = new PersistStore(dbPath, openNodeSqliteDriver);
  store.open();
  t.after(() => store.close());

  const received = [];
  const runtime = new SuperAgentRuntime({
    getDb: () => store.driver,
    onHirePermanentAgent: async (req) => {
      received.push(req);
      return {
        ok: true,
        agent: {
          id: 'qa-engineer',
          name: req.name || 'QA Engineer',
          role: req.role || 'QA',
          provider: req.provider || 'omp',
          cwd: req.cwd || dir,
          command: 'omp'
        }
      };
    }
  });
  const { endpoint } = await runtime.start(0);
  t.after(() => runtime.stop());

  // 1) Non-god caller must be rejected with 403
  const denied = await runtime.handleWorkRpc('POST', '/work/hire', {
    from: 'worker-temp-1',
    name: 'Rogue Agent'
  });
  assert.equal(denied.status, 403);
  assert.equal(denied.body.ok, false);
  assert.equal(received.length, 0);

  // 2) Real `resources/md-work.cjs hire` invoked as god succeeds over HTTP
  const mdWorkPath = path.join(process.cwd(), 'resources', 'md-work.cjs');
  const res = await runNodeAsync(
    [
      mdWorkPath, 'hire',
      '--name', 'QA Engineer',
      '--role', 'Automated test owner',
      '--cwd', dir,
      '--provider', 'omp',
      '--task', 'Audit test suite'
    ],
    {
      ...process.env,
      MD_WORK_ENDPOINT: endpoint,
      MD_WORK_TOKEN: runtime.token,
      MD_WORKER_ID: 'god'
    }
  );
  assert.equal(res.code, 0, `md-work hire failed: ${res.stderr}`);
  const parsed = JSON.parse(res.stdout);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.agent.id, 'qa-engineer');
  assert.equal(received.length, 1);
  assert.equal(received[0].name, 'QA Engineer');
  assert.equal(received[0].provider, 'omp');
  assert.equal(received[0].initialTask, 'Audit test suite');
});
