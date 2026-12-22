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
const { executePermanentHire } = loadTs('src/main/superagent/permanentHire.ts');
const { HiveManager } = loadTs('src/main/hive.ts');
const { RemoteMachineStore } = loadTs('src/main/remote/store.ts');
const { RemoteWorkerGateway } = loadTs('src/main/remote/gateway.ts');
const {
  buildOrgView,
  resolveHireOrgAssignment,
  validateAgentOrgPatch
} = loadTs('src/shared/orgHierarchy.ts');
const { spawnedCard } = loadTs('src/shared/spawnedCard.ts');
const { startedRowPatch } = loadTs('src/renderer/src/hooks/startedRow.ts');
const http = require('node:http');
const { WebSocket } = require('ws');

function mkTmp(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => {
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* ignore */ }
  });
  return dir;
}

function httpPostJson(urlStr, token, body) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    const data = JSON.stringify(body);
    const req = http.request({
      hostname: u.hostname,
      port: u.port,
      path: u.pathname,
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(data),
        ...(token ? { authorization: `Bearer ${token}` } : {})
      }
    }, (res) => {
      let raw = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { raw += c; });
      res.on('end', () => {
        let parsed = {};
        try { parsed = raw ? JSON.parse(raw) : {}; } catch { parsed = { raw }; }
        resolve({ status: res.statusCode || 0, body: parsed });
      });
    });
    req.on('error', reject);
    req.end(data);
  });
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

// ─── 1. resolveHireOrgAssignment: auto-inference, fail-closed validation & lead boundaries ───

test('resolveHireOrgAssignment auto-infers complementary parentId/departmentId and fails closed on invalid targets', () => {
  const departments = [
    { id: 'xwing-develop', name: 'xwing develop', leadId: 'xwing-develop' },
    { id: 'web-team', name: 'Web Team', leadId: 'pam-lead' }
  ];
  const agents = {
    god: { id: 'god', name: 'Michael', isGod: true, tier: 'root' },
    'xwing-develop': { id: 'xwing-develop', name: 'Andy', tier: 'lead', parentId: 'god', departmentId: 'xwing-develop' },
    'andy-sub': { id: 'andy-sub', name: 'Andy-Sub', tier: 'member', parentId: 'xwing-develop', departmentId: 'xwing-develop' },
    'pam-lead': { id: 'pam-lead', name: 'Pam', tier: 'lead', parentId: 'god', departmentId: 'web-team' },
    'helper-assist': { id: 'helper-assist', name: 'Assist', isAssistant: true, parentId: 'god' },
    'worker-temp': { id: 'worker-temp', name: 'Temp', tier: 'temp', parentId: 'xwing-develop' },
    'archived-lead': { id: 'archived-lead', name: 'OldLead', tier: 'lead', archived: true }
  };

  // No org fields -> null (flat hire preserved)
  assert.deepEqual(resolveHireOrgAssignment({}, agents, departments, 'god'), { ok: true, assignment: null });

  // god passes only departmentId (or case-insensitive department name) -> auto-sets parentId=leadId & tier=member
  assert.deepEqual(
    resolveHireOrgAssignment({ departmentId: 'xwing-develop' }, agents, departments, 'god'),
    { ok: true, assignment: { parentId: 'xwing-develop', departmentId: 'xwing-develop', tier: 'member' } }
  );
  assert.deepEqual(
    resolveHireOrgAssignment({ departmentId: 'XWING DEVELOP' }, agents, departments, 'god'),
    { ok: true, assignment: { parentId: 'xwing-develop', departmentId: 'xwing-develop', tier: 'member' } }
  );

  // god passes only parentId -> auto-inherits parent's departmentId & tier=member
  assert.deepEqual(
    resolveHireOrgAssignment({ parentId: 'xwing-develop' }, agents, departments, 'god'),
    { ok: true, assignment: { parentId: 'xwing-develop', departmentId: 'xwing-develop', tier: 'member' } }
  );

  // god fail-closed guards: unknown dept, unknown/archived/temp/assistant parent, root/temp tier
  assert.equal(resolveHireOrgAssignment({ departmentId: 'xwing-typo' }, agents, departments, 'god').ok, false);
  assert.equal(resolveHireOrgAssignment({ parentId: 'ghost-lead' }, agents, departments, 'god').ok, false);
  assert.equal(resolveHireOrgAssignment({ parentId: 'archived-lead' }, agents, departments, 'god').ok, false);
  assert.equal(resolveHireOrgAssignment({ parentId: 'helper-assist' }, agents, departments, 'god').ok, false);
  assert.equal(resolveHireOrgAssignment({ parentId: 'worker-temp' }, agents, departments, 'god').ok, false);
  assert.equal(resolveHireOrgAssignment({ tier: 'root' }, agents, departments, 'god').ok, false);
  assert.equal(resolveHireOrgAssignment({ tier: 'temp' }, agents, departments, 'god').ok, false);

  // Lead caller defaults to its own parentId + departmentId + tier:'member'
  assert.deepEqual(
    resolveHireOrgAssignment({}, agents, departments, 'god', { callerId: 'xwing-develop', callerIsLead: true }),
    { ok: true, assignment: { parentId: 'xwing-develop', departmentId: 'xwing-develop', tier: 'member' } }
  );
  // Lead can assign under a live descendant inside its own subtree
  assert.deepEqual(
    resolveHireOrgAssignment({ parentId: 'andy-sub' }, agents, departments, 'god', { callerId: 'xwing-develop', callerIsLead: true }),
    { ok: true, assignment: { parentId: 'andy-sub', departmentId: 'xwing-develop', tier: 'member' } }
  );
  // Lead CANNOT escape subtree, target sibling department, or mint tier:'lead'
  assert.equal(
    resolveHireOrgAssignment({ parentId: 'pam-lead' }, agents, departments, 'god', { callerId: 'xwing-develop', callerIsLead: true }).ok,
    false
  );
  assert.equal(
    resolveHireOrgAssignment({ parentId: 'god' }, agents, departments, 'god', { callerId: 'xwing-develop', callerIsLead: true }).ok,
    false
  );
  assert.equal(
    resolveHireOrgAssignment({ departmentId: 'web-team' }, agents, departments, 'god', { callerId: 'xwing-develop', callerIsLead: true }).ok,
    false
  );
  assert.equal(
    resolveHireOrgAssignment({ tier: 'lead' }, agents, departments, 'god', { callerId: 'xwing-develop', callerIsLead: true }).ok,
    false
  );
});

// ─── 2. executePermanentHire end-to-end with HiveManager: remote Mac agent lands inside Andy's department ───

test('executePermanentHire places a remote macOS employee hired by god directly into Andy department in registry, identity.md, and org tree', async (t) => {
  const dir = mkTmp(t, 'md-org-hire-');
  const hive = new HiveManager(() => dir);

  await hive.ensureAgent({ id: 'god', name: 'Michael', cwd: dir, isGod: true, provider: 'claude' });
  await hive.ensureAgent({ id: 'xwing-develop', name: 'Andy', cwd: dir, provider: 'antigravity' });
  assert.equal(hive.saveDepartments([{ id: 'xwing-develop', name: 'xwing develop', leadId: 'xwing-develop' }]).ok, true);
  assert.equal(hive.setAgentOrg('xwing-develop', { parentId: 'god', departmentId: 'xwing-develop', tier: 'lead' }).ok, true);

  const cards = [];
  const logs = [];
  let spawnCalls = 0;

  const deps = () => ({
    isHiveEnabled: () => hive.enabled(),
    getHiveRoot: () => hive.root(),
    getExistingAgents: () => hive.registry().agents,
    getDepartments: () => hive.registry().departments ?? [],
    getGodId: () => hive.registry().godId,
    callerId: 'god',
    callerIsLead: false,
    applyAgentOrg: (agentId, patch) => hive.setAgentOrg(agentId, patch),
    isOrchestratorHireAllowed: () => true,
    getRegisteredRepos: () => [dir],
    getDefaultCommand: () => 'agy',
    getAutoMode: () => false,
    isCommandAvailable: () => true,
    findRemoteMachine: (q) => (q === 'rm_mac' || q.toLowerCase() === 'macos'
      ? { id: 'rm_mac', name: 'Macos', enabled: true, defaultCwd: '/Users/gemini' }
      : null),
    spawnPermanentAgent: async (opts) => {
      spawnCalls += 1;
      await hive.ensureAgent(opts.hive);
      return { ok: true, cwd: opts.remoteCwd ?? opts.cwd };
    },
    broadcastAgentSpawned: (card) => cards.push(card),
    appendHiveLog: (entry) => logs.push(entry)
  });

  // Invalid department must fail BEFORE spawning any remote PTY
  const bad = await executePermanentHire({
    id: 'andy-mac-bad',
    name: 'Andy-MacBad',
    remoteMachineId: 'Macos',
    cwd: '/Users/gemini/Document/code/xwing',
    departmentId: 'nonexistent-dept'
  }, deps());
  assert.equal(bad.ok, false);
  assert.match(bad.error, /Unknown department/i);
  assert.equal(spawnCalls, 0, 'invalid org target must never spawn a remote PTY');

  // Valid remote hire by god specifying only `departmentId: "xwing-develop"`
  const ok = await executePermanentHire({
    id: 'andy-mac-bugfix-3',
    name: 'Andy-MacBugFix-3',
    role: 'macOS BugFix Engineer 3',
    remoteMachineId: 'Macos',
    cwd: '/Users/gemini/Document/code/xwing',
    provider: 'antigravity',
    departmentId: 'xwing-develop'
  }, deps());

  assert.equal(ok.ok, true, ok.error);
  assert.equal(ok.agent.parentId, 'xwing-develop');
  assert.equal(ok.agent.departmentId, 'xwing-develop');
  assert.equal(ok.agent.tier, 'member');
  assert.equal(ok.agent.remoteMachineId, 'rm_mac');

  // Card broadcast carries org fields immediately (zero polling flicker)
  assert.equal(cards.length, 1);
  assert.equal(cards[0].parentId, 'xwing-develop');
  assert.equal(cards[0].departmentId, 'xwing-develop');
  assert.equal(cards[0].tier, 'member');

  // Registry persisted org fields & buildOrgView places the remote employee inside Andy's department
  const reg = hive.registry();
  const saved = reg.agents['andy-mac-bugfix-3'];
  assert.equal(saved.parentId, 'xwing-develop');
  assert.equal(saved.departmentId, 'xwing-develop');
  assert.equal(saved.tier, 'member');
  assert.equal(saved.remoteMachineId, 'rm_mac');

  const view = buildOrgView(Object.values(reg.agents), reg.departments, reg.godId);
  const andyDept = view.departments.find((d) => d.id === 'xwing-develop');
  assert.ok(andyDept, 'xwing-develop department must exist');
  assert.ok(andyDept.members.some((m) => m.id === 'andy-mac-bugfix-3'), 'remote employee must belong to Andy department');
  assert.equal(view.directReports.some((m) => m.id === 'andy-mac-bugfix-3'), false, 'remote employee must NOT fall into boss directReports');

  // Parent Lead's identity.md was refreshed immediately to include the new macOS member
  const andyIdentity = fs.readFileSync(path.join(dir, 'hive', 'agents', 'xwing-develop', 'identity.md'), 'utf8');
  assert.match(andyIdentity, /Andy-MacBugFix-3 \(andy-mac-bugfix-3\)/);
});

// ─── 3. POST /work/hire + md-work.cjs hire: supports --department/--parent/--tier & allows active Lead callers ───

test('POST /work/hire and md-work.cjs hire forward org flags, permit active Leads, and still block non-lead workers', async (t) => {
  const dir = mkTmp(t, 'md-work-org-hire-');
  const store = new PersistStore(path.join(dir, 'harness.db'), openNodeSqliteDriver);
  store.open();
  t.after(() => store.close());

  const calls = [];
  const runtime = new SuperAgentRuntime({
    getDb: () => store.driver,
    isLeadCaller: (callerId) => callerId === 'xwing-develop',
    onHirePermanentAgent: async (req, callerId) => {
      calls.push({ req, callerId });
      return {
        ok: true,
        agent: {
          id: req.id || 'hired-agent',
          name: req.name || 'Hired',
          role: req.role || 'Engineer',
          provider: req.provider || 'antigravity',
          cwd: req.cwd || dir,
          command: 'agy',
          parentId: req.parentId || (callerId !== 'god' ? callerId : undefined),
          departmentId: req.departmentId,
          tier: req.tier || 'member'
        }
      };
    }
  });
  const { endpoint } = await runtime.start(0);
  t.after(() => runtime.stop());

  // Non-lead regular member is still denied with 403
  const denied = await runtime.handleWorkRpc('POST', '/work/hire', {
    from: 'andy-bugfix-6',
    name: 'Unauthorized Hire'
  });
  assert.equal(denied.status, 403);
  assert.equal(calls.length, 0);

  // Active Lead (`xwing-develop`) calling md-work hire succeeds and passes callerId='xwing-develop'
  const mdWorkPath = path.join(process.cwd(), 'resources', 'md-work.cjs');
  const leadRes = await runNodeAsync(
    [
      mdWorkPath, 'hire',
      '--id', 'andy-mac-bugfix-4',
      '--name', 'Andy-MacBugFix-4',
      '--remote', 'rm_6d947636a13c',
      '--cwd', '/Users/gemini/Document/code/xwing',
      '--department', 'xwing-develop',
      '--parent', 'xwing-develop',
      '--tier', 'member',
      '--provider', 'agy'
    ],
    {
      ...process.env,
      MD_WORK_ENDPOINT: endpoint,
      MD_WORK_TOKEN: runtime.token,
      MD_WORKER_ID: 'xwing-develop'
    }
  );
  assert.equal(leadRes.code, 0, `md-work hire as lead failed: ${leadRes.stderr}`);
  const parsed = JSON.parse(leadRes.stdout);
  assert.equal(parsed.ok, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].callerId, 'xwing-develop');
  assert.equal(calls[0].req.departmentId, 'xwing-develop');
  assert.equal(calls[0].req.parentId, 'xwing-develop');
  assert.equal(calls[0].req.tier, 'member');
  assert.equal(calls[0].req.remoteMachineId, 'rm_6d947636a13c');
});

// ─── 4. spawnedCard & startedRowPatch propagate parentId/departmentId/tier ───

test('spawnedCard and startedRowPatch propagate parentId, departmentId, and tier to renderer', () => {
  const card = spawnedCard({
    id: 'andy-mac-bugfix-5',
    name: 'Andy-MacBugFix-5',
    provider: 'antigravity',
    cwd: '/Users/gemini/Document/code/xwing',
    remoteMachineId: 'rm_mac',
    remoteCwd: '/Users/gemini/Document/code/xwing',
    parentId: 'xwing-develop',
    departmentId: 'xwing-develop',
    tier: 'member'
  });
  assert.equal(card.parentId, 'xwing-develop');
  assert.equal(card.departmentId, 'xwing-develop');
  assert.equal(card.tier, 'member');

  const patch = startedRowPatch(
    { id: 'andy-mac-bugfix-5', sleeping: true, ptyId: 'andy-mac-bugfix-5' },
    card
  );
  assert.ok(patch);
  assert.equal(patch.parentId, 'xwing-develop');
  assert.equal(patch.departmentId, 'xwing-develop');
  assert.equal(patch.tier, 'member');
});

// ─── 5. RT-ORG-05 (C1): Scoped per-agent bearer tokens & remote PTY binding block god spoofing ───

test('RT-ORG-05: POST /work/hire blocks empty caller, scoped-token from:god spoofing, md-work --from spoofing, and forged remote work.rpc', async (t) => {
  const dir = mkTmp(t, 'md-org-rt05-');
  const store = new PersistStore(path.join(dir, 'harness.db'), openNodeSqliteDriver);
  store.open();
  t.after(() => store.close());

  const calls = [];
  const runtime = new SuperAgentRuntime({
    getDb: () => store.driver,
    isOrchestratorCaller: (callerId) => callerId === 'ceo-root',
    isLeadCaller: (callerId) => callerId === 'xwing-develop',
    onHirePermanentAgent: async (req, callerId) => {
      calls.push({ req, callerId });
      return {
        ok: true,
        agent: {
          id: req.id || 'hired-1',
          name: req.name || 'Hired',
          role: 'Engineer',
          provider: 'antigravity',
          cwd: dir,
          command: 'agy'
        }
      };
    }
  });
  const { endpoint } = await runtime.start(0);
  t.after(() => runtime.stop());

  // 1) Empty caller on POST /work/hire must NEVER escalate to god
  const emptyRes = await runtime.handleWorkRpc('POST', '/work/hire', { name: 'Anonymous Rogue' });
  assert.equal(emptyRes.status, 403);
  assert.equal(calls.length, 0);

  // 2) Regular worker with its own scoped token from workerEnv() cannot spoof from:"god" or omit from
  const workerEnv = runtime.workerEnv({ workerId: 'andy-bugfix-6' });
  assert.notEqual(workerEnv.MD_WORK_TOKEN, runtime.token, 'workerEnv must inject a scoped token, never the master token');

  const spoofGod = await httpPostJson(`${endpoint}/work/hire`, workerEnv.MD_WORK_TOKEN, {
    from: 'god',
    name: 'Escalated Agent'
  });
  assert.equal(spoofGod.status, 403);

  const spoofOmit = await httpPostJson(`${endpoint}/work/hire`, workerEnv.MD_WORK_TOKEN, {
    name: 'Omitted From Agent'
  });
  assert.equal(spoofOmit.status, 403);

  const spoofSkill = await httpPostJson(`${endpoint}/work/skill/write`, workerEnv.MD_WORK_TOKEN, {
    from: 'god',
    name: 'evil-skill',
    description: 'x',
    body: 'x'
  });
  assert.equal(spoofSkill.status, 403);

  const spoofCli = await httpPostJson(`${endpoint}/cli/send`, workerEnv.MD_WORK_TOKEN, {
    text: 'forge human cli'
  });
  assert.equal(spoofCli.status, 403);

  // 3) Lead with its own scoped token cannot spoof from:"god" to escape lead subtree
  const leadToken = runtime.mintScopedToken('xwing-develop');
  const leadSpoof = await httpPostJson(`${endpoint}/work/hire`, leadToken, {
    from: 'god',
    name: 'Lead Escalation'
  });
  assert.equal(leadSpoof.status, 403);

  // Honest Lead call with scoped token succeeds with callerId='xwing-develop'
  const leadOk = await httpPostJson(`${endpoint}/work/hire`, leadToken, {
    from: 'xwing-develop',
    id: 'andy-sub-ok',
    name: 'Andy Sub OK'
  });
  assert.equal(leadOk.status, 200);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].callerId, 'xwing-develop');

  // Custom godId (`ceo-root`) with its scoped token succeeds as orchestrator
  const ceoToken = runtime.mintScopedToken('ceo-root');
  const ceoOk = await httpPostJson(`${endpoint}/work/hire`, ceoToken, {
    from: 'ceo-root',
    id: 'ceo-hire-ok',
    name: 'CEO Hire'
  });
  assert.equal(ceoOk.status, 200);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].callerId, 'ceo-root');

  // 4) md-work.cjs hire refuses --from spoofing and refuses missing MD_WORKER_ID/AGENT_ID
  const mdWorkPath = path.join(process.cwd(), 'resources', 'md-work.cjs');
  const cliNoId = await runNodeAsync(
    [mdWorkPath, 'hire', '--name', 'NoId'],
    { PATH: process.env.PATH, MD_WORK_ENDPOINT: endpoint, MD_WORK_TOKEN: runtime.token }
  );
  assert.equal(cliNoId.code, 2, 'md-work hire must refuse to default to god when MD_WORKER_ID/AGENT_ID is unset');

  const cliSpoof = await runNodeAsync(
    [mdWorkPath, 'hire', '--from', 'god', '--name', 'CliSpoof'],
    {
      ...process.env,
      MD_WORK_ENDPOINT: endpoint,
      MD_WORK_TOKEN: workerEnv.MD_WORK_TOKEN,
      MD_WORKER_ID: 'andy-bugfix-6'
    }
  );
  assert.notEqual(cliSpoof.code, 0, 'worker running md-work hire --from god must fail with 403');
  assert.equal(calls.length, 2);

  // 5) RemoteWorkerGateway work.rpc enforces host-tracked live PTY ownership (rejects missing ptyId and spoofed callerId)
  const rStore = new RemoteMachineStore({
    getDb: () => store.driver,
    getDataDir: () => dir
  });
  const saved = rStore.save({
    name: 'MacTest',
    mode: 'agent',
    host: '127.0.0.1',
    defaultCwd: dir
  });
  const machine = saved.machine;
  const gw = new RemoteWorkerGateway({
    store: rStore,
    getWorkerScriptPath: () => path.join(process.cwd(), 'resources', 'md-remote-worker.cjs'),
    handleWorkRpc: (method, pathname, body, ctx) => runtime.handleWorkRpc(method, pathname, body, ctx)
  });
  const gwStatus = await gw.configure({
    enabled: true,
    bindHost: '127.0.0.1',
    port: 0,
    tlsEnabled: false,
    encryptionMode: 'prefer'
  });
  t.after(() => gw.stop());

  const ws = new WebSocket(`ws://127.0.0.1:${gwStatus.port}/remote/ws`, {
    headers: { authorization: `Bearer ${saved.token}` }
  });
  t.after(() => { try { ws.close(); } catch { /* ignore */ } });
  const rpcResponses = new Map();
  await new Promise((resolve, reject) => {
    ws.once('error', reject);
    ws.on('message', (buf) => {
      const m = JSON.parse(String(buf));
      if (m.type === 'pty.spawn') {
        ws.send(JSON.stringify({ type: 'rpc.res', reqId: m.reqId, ok: true, data: { pid: 9999, resolvedCwd: dir, sessionId: m.payload.sessionId } }));
      }
      if (m.type === 'work.rpc.res' && rpcResponses.has(m.reqId)) {
        rpcResponses.get(m.reqId)(m);
        rpcResponses.delete(m.reqId);
      }
    });
    ws.once('open', () => {
      ws.send(JSON.stringify({
        type: 'hello',
        platform: 'darwin',
        arch: 'arm64',
        hostname: 'mac-test',
        defaultCwd: dir,
        detectedClis: ['agy']
      }));
      setTimeout(resolve, 40);
    });
  });

  const sendWorkRpc = (frame) => new Promise((resolve) => {
    rpcResponses.set(frame.reqId, resolve);
    ws.send(JSON.stringify(frame));
  });

  // Unbound work.rpc (no live ptyId) to /work/hire is denied with 403
  const rUnbound = await sendWorkRpc({
    type: 'work.rpc',
    reqId: 'r-unbound',
    method: 'POST',
    path: '/work/hire',
    body: { from: 'god', name: 'Forged' }
  });
  assert.equal(rUnbound.status, 403);

  // Spawn a remote non-lead PTY and verify forging callerId:'god' + body.from:'god' is denied
  const sp = await gw.spawnRemotePty(machine.id, {
    ptyId: 'pty-mac-worker',
    agentId: 'andy-mac-bugfix1',
    command: 'agy',
    args: [],
    remoteCwd: dir,
    cols: 80,
    rows: 24,
    env: {},
    mdWorkSource: ''
  });
  assert.equal(sp.ok, true);

  const rForged = await sendWorkRpc({
    type: 'work.rpc',
    reqId: 'r-forged',
    method: 'POST',
    path: '/work/hire',
    ptyId: 'pty-mac-worker',
    callerId: 'god',
    body: { from: 'god', name: 'ForgedFromPty' }
  });
  assert.equal(rForged.status, 403);

  // Spawn a remote Lead PTY (`xwing-develop`) and verify honest Lead call succeeds while spoofing god fails
  const spLead = await gw.spawnRemotePty(machine.id, {
    ptyId: 'pty-mac-lead',
    agentId: 'xwing-develop',
    command: 'agy',
    args: [],
    remoteCwd: dir,
    cols: 80,
    rows: 24,
    env: {},
    mdWorkSource: ''
  });
  assert.equal(spLead.ok, true);

  const rLeadSpoof = await sendWorkRpc({
    type: 'work.rpc',
    reqId: 'r-lead-spoof',
    method: 'POST',
    path: '/work/hire',
    ptyId: 'pty-mac-lead',
    callerId: 'god',
    body: { from: 'god', name: 'LeadSpoofedGod' }
  });
  assert.equal(rLeadSpoof.status, 403);

  const rLeadOk = await sendWorkRpc({
    type: 'work.rpc',
    reqId: 'r-lead-ok',
    method: 'POST',
    path: '/work/hire',
    ptyId: 'pty-mac-lead',
    callerId: 'xwing-develop',
    body: { from: 'xwing-develop', id: 'remote-lead-hire', name: 'Remote Lead Hire' }
  });
  assert.equal(rLeadOk.status, 200);
  assert.equal(calls.length, 3);
  assert.equal(calls[2].callerId, 'xwing-develop');
});

// ─── 6. RT-ORG-06 (C2): Archived ID reuse cannot be hijacked by Leads, create cycles, or resurrect stale tier:'lead' ───

test('RT-ORG-06: Archived agent id reuse blocks Lead hijack, blocks cycles/live-children/leadId conflicts, and clears stale org fields', async (t) => {
  const dir = mkTmp(t, 'md-org-rt06-');
  const hive = new HiveManager(() => dir);

  await hive.ensureAgent({ id: 'god', name: 'Michael', cwd: dir, isGod: true, provider: 'claude' });
  await hive.ensureAgent({ id: 'xwing-develop', name: 'Andy', cwd: dir, provider: 'antigravity' });
  await hive.ensureAgent({ id: 'ex-lead', name: 'ExLead', cwd: dir, provider: 'claude' });
  await hive.ensureAgent({ id: 'ex-parent', name: 'ExParent', cwd: dir, provider: 'claude' });
  await hive.ensureAgent({ id: 'live-child', name: 'LiveChild', cwd: dir, provider: 'claude' });

  assert.equal(hive.saveDepartments([
    { id: 'xwing-develop', name: 'xwing develop', leadId: 'xwing-develop' },
    { id: 'legacy-dept', name: 'Legacy Dept' }
  ]).ok, true);
  assert.equal(hive.setAgentOrg('xwing-develop', { parentId: 'god', departmentId: 'xwing-develop', tier: 'lead' }).ok, true);
  assert.equal(hive.setAgentOrg('ex-lead', {
    parentId: 'god',
    departmentId: 'legacy-dept',
    tier: 'lead',
    leadConfig: { maxConcurrentChildren: 4 }
  }).ok, true);
  assert.equal(hive.setAgentOrg('live-child', { parentId: 'ex-parent', tier: 'member' }).ok, true);
  hive.setArchived('ex-lead', true);
  hive.setArchived('ex-parent', true);

  let spawnCalls = 0;
  const makeDeps = (overrides = {}) => ({
    isHiveEnabled: () => hive.enabled(),
    getHiveRoot: () => hive.root(),
    getExistingAgents: () => hive.registry().agents,
    getDepartments: () => hive.registry().departments ?? [],
    getGodId: () => hive.registry().godId,
    callerId: 'god',
    callerIsLead: false,
    applyAgentOrg: (agentId, patch) => hive.setAgentOrg(agentId, patch),
    isOrchestratorHireAllowed: () => true,
    getRegisteredRepos: () => [dir],
    getDefaultCommand: () => 'claude',
    getAutoMode: () => false,
    isCommandAvailable: () => true,
    spawnPermanentAgent: async (opts) => {
      spawnCalls += 1;
      await hive.ensureAgent(opts.hive);
      return { ok: true, cwd: opts.cwd };
    },
    ...overrides
  });

  // 1) Lead CANNOT reuse/hijack an archived agent ID
  const leadHijack = await executePermanentHire(
    { id: 'ex-lead', name: 'Hijacked' },
    makeDeps({ callerId: 'xwing-develop', callerIsLead: true })
  );
  assert.equal(leadHijack.ok, false);
  assert.match(leadHijack.error, /cannot reuse archived agent id/i);
  assert.equal(spawnCalls, 0);

  // 2) God CANNOT reuse archived agent ID that still has live children (and cycle check also blocks ex-parent -> live-child)
  const withLiveChild = await executePermanentHire(
    { id: 'ex-parent', name: 'RevivedParent', parentId: 'live-child' },
    makeDeps()
  );
  assert.equal(withLiveChild.ok, false);
  assert.equal(spawnCalls, 0);

  // Direct resolveHireOrgAssignment cycle & self-parent checks with targetAgentId
  const regAgents = hive.registry().agents;
  assert.equal(
    resolveHireOrgAssignment({ parentId: 'live-child' }, regAgents, [], 'god', { targetAgentId: 'ex-parent' }).ok,
    false
  );
  assert.equal(
    resolveHireOrgAssignment({ parentId: 'xwing-develop' }, regAgents, [], 'god', { targetAgentId: 'xwing-develop' }).ok,
    false
  );

  // 3) God flat re-hire of archived ex-lead MUST clear stale tier:'lead', parentId, departmentId, and leadConfig
  const flatRehire = await executePermanentHire({ id: 'ex-lead', name: 'Fresh Member' }, makeDeps());
  assert.equal(flatRehire.ok, true, flatRehire.error);
  const revived = hive.registry().agents['ex-lead'];
  assert.equal(revived.archived, false);
  assert.equal(revived.tier, 'member');
  assert.equal(revived.parentId, undefined);
  assert.equal(revived.departmentId, undefined);
  assert.equal(revived.leadConfig, undefined);
  const revivedIdentity = fs.readFileSync(path.join(dir, 'hive', 'agents', 'ex-lead', 'identity.md'), 'utf8');
  assert.doesNotMatch(revivedIdentity, /Department Lead|tier:\s*lead/i);
});

// ─── 7. RT-ORG-07 (H1/H2/H3/H4): Empty callerId, stale sibling departmentId, contradictory org, non-string/non-boolean types ───

test('RT-ORG-07: Enforces H1 empty callerId, H2 sibling dept isolation, H3 contradictory parent+dept, and H4 strict payload types', async (t) => {
  const departments = [
    { id: 'xwing-develop', name: 'xwing develop', leadId: 'xwing-develop' },
    { id: 'web-team', name: 'Web Team', leadId: 'pam-lead' }
  ];
  const agents = {
    god: { id: 'god', name: 'Michael', isGod: true, tier: 'root' },
    // Stale departmentId='web-team' (owned by pam-lead) on Andy who leads xwing-develop
    'xwing-develop': { id: 'xwing-develop', name: 'Andy', tier: 'lead', parentId: 'god', departmentId: 'web-team' },
    // Descendant with stale departmentId='web-team'
    'andy-sub': { id: 'andy-sub', name: 'Andy-Sub', tier: 'member', parentId: 'xwing-develop', departmentId: 'web-team' },
    'pam-lead': { id: 'pam-lead', name: 'Pam', tier: 'lead', parentId: 'god', departmentId: 'web-team' },
    'stopped-lead': { id: 'stopped-lead', name: 'Stopped', tier: 'lead', stopped: true, parentId: 'god', departmentId: 'xwing-develop' },
    'archived-mgr': { id: 'archived-mgr', name: 'OldMgr', tier: 'member', archived: true }
  };

  // H1: callerIsLead:true with missing/empty callerId must fail closed (never fall through to god)
  assert.equal(resolveHireOrgAssignment({}, agents, departments, 'god', { callerIsLead: true }).ok, false);
  assert.equal(resolveHireOrgAssignment({}, agents, departments, 'god', { callerIsLead: true, callerId: '   ' }).ok, false);

  // M4: stopped lead cannot hire as lead
  assert.equal(resolveHireOrgAssignment({}, agents, departments, 'god', { callerIsLead: true, callerId: 'stopped-lead' }).ok, false);

  // H2: Andy's primary department comes from d.leadId === 'xwing-develop' (NOT stale agent.departmentId='web-team')
  // and Andy cannot hire into pam-lead's web-team directly or via andy-sub's stale departmentId
  assert.deepEqual(
    resolveHireOrgAssignment({}, agents, departments, 'god', { callerIsLead: true, callerId: 'xwing-develop' }),
    { ok: true, assignment: { parentId: 'xwing-develop', departmentId: 'xwing-develop', tier: 'member' } }
  );
  assert.deepEqual(
    resolveHireOrgAssignment({ parentId: 'andy-sub' }, agents, departments, 'god', { callerIsLead: true, callerId: 'xwing-develop' }),
    { ok: true, assignment: { parentId: 'andy-sub', departmentId: 'xwing-develop', tier: 'member' } }
  );
  assert.equal(
    resolveHireOrgAssignment({ departmentId: 'web-team' }, agents, departments, 'god', { callerIsLead: true, callerId: 'xwing-develop' }).ok,
    false
  );
  assert.equal(
    resolveHireOrgAssignment({ parentId: 'andy-sub', departmentId: 'web-team' }, agents, departments, 'god', { callerIsLead: true, callerId: 'xwing-develop' }).ok,
    false
  );

  // H3: Contradictory explicit parentId + departmentId for god must fail closed
  const splitBrain = resolveHireOrgAssignment(
    { parentId: 'xwing-develop', departmentId: 'web-team' },
    agents,
    departments,
    'god'
  );
  assert.equal(splitBrain.ok, false);
  assert.match(splitBrain.error, /Contradictory org assignment/i);

  // Boss (`god`) as parentId with any valid departmentId is allowed
  assert.deepEqual(
    resolveHireOrgAssignment({ parentId: 'god', departmentId: 'web-team' }, agents, departments, 'god'),
    { ok: true, assignment: { parentId: 'god', departmentId: 'web-team', tier: 'member' } }
  );

  // H4: Non-string org fields fail closed in resolveHireOrgAssignment AND POST /work/hire
  assert.equal(resolveHireOrgAssignment({ parentId: 123 }, agents, departments, 'god').ok, false);
  assert.equal(resolveHireOrgAssignment({ departmentId: ['xwing-develop'] }, agents, departments, 'god').ok, false);
  assert.equal(resolveHireOrgAssignment({ tier: { lead: true } }, agents, departments, 'god').ok, false);

  const dir = mkTmp(t, 'md-org-rt07-');
  const store = new PersistStore(path.join(dir, 'harness.db'), openNodeSqliteDriver);
  store.open();
  t.after(() => store.close());
  const runtime = new SuperAgentRuntime({
    getDb: () => store.driver,
    onHirePermanentAgent: async () => ({ ok: true })
  });
  const badIso = await runtime.handleWorkRpc('POST', '/work/hire', { from: 'god', name: 'BadIso', isolate: 'true' });
  assert.equal(badIso.status, 400);
  const badDept = await runtime.handleWorkRpc('POST', '/work/hire', { from: 'god', name: 'BadDept', departmentId: 42 });
  assert.equal(badDept.status, 400);
  const badParent = await runtime.handleWorkRpc('POST', '/work/hire', { from: 'god', name: 'BadParent', parentId: ['god'] });
  assert.equal(badParent.status, 400);
  const badTier = await runtime.handleWorkRpc('POST', '/work/hire', { from: 'god', name: 'BadTier', tier: true });
  assert.equal(badTier.status, 400);

  // M2: validateAgentOrgPatch rejects archived parent
  const archivedParentPatch = validateAgentOrgPatch(agents, 'andy-sub', { parentId: 'archived-mgr' }, 'god');
  assert.equal(archivedParentPatch.ok, false);
  assert.match(archivedParentPatch.error, /archived/i);
});

// ─── 8. RT-ORG-08 (H5): applyAgentOrg failure triggers fail-closed error + killFailedHire rollback ───

test('RT-ORG-08: executePermanentHire rolls back and returns ok:false when applyAgentOrg fails', async (t) => {
  const dir = mkTmp(t, 'md-org-rt08-');
  const killed = [];
  const cards = [];
  const tasks = [];

  const res = await executePermanentHire({
    id: 'rollback-worker',
    name: 'Rollback Worker',
    cwd: dir,
    departmentId: 'xwing-develop'
  }, {
    isHiveEnabled: () => true,
    getHiveRoot: () => dir,
    getExistingAgents: () => ({
      god: { id: 'god', name: 'Michael', isGod: true, tier: 'root' },
      'xwing-develop': { id: 'xwing-develop', name: 'Andy', tier: 'lead', parentId: 'god', departmentId: 'xwing-develop' }
    }),
    getDepartments: () => [{ id: 'xwing-develop', name: 'xwing develop', leadId: 'xwing-develop' }],
    getGodId: () => 'god',
    callerId: 'god',
    callerIsLead: false,
    applyAgentOrg: () => ({ ok: false, error: 'disk full simulating registry write failure' }),
    killFailedHire: (agentId) => { killed.push(agentId); },
    isOrchestratorHireAllowed: () => true,
    getRegisteredRepos: () => [dir],
    getDefaultCommand: () => 'claude',
    getAutoMode: () => false,
    isCommandAvailable: () => true,
    spawnPermanentAgent: async () => ({ ok: true, cwd: dir }),
    broadcastAgentSpawned: (c) => cards.push(c),
    sendInitialTask: (id, subj) => tasks.push({ id, subj })
  });

  assert.equal(res.ok, false);
  assert.match(res.error, /Failed to persist org assignment/i);
  assert.deepEqual(killed, ['rollback-worker']);
  assert.equal(cards.length, 0, 'failed org persistence must NOT broadcast a live card');
  assert.equal(tasks.length, 0, 'failed org persistence must NOT dispatch initialTask');
});
