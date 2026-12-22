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
const { executeOrgAssign, executeOrgDepartmentOp, listOrgState } = loadTs('src/main/superagent/orgControl.ts');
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

// ─── 9. RT-ORG-09: god-only `md-work org` department CRUD, batch assign, live broadcast & delete confirm ───

test('RT-ORG-09: god creates department, batch-assigns existing agents, unassigns, and deletes with --confirm via md-work org', async (t) => {
  const dir = mkTmp(t, 'md-org-rt09-');
  const hive = new HiveManager(() => dir);
  const store = new PersistStore(path.join(dir, 'harness.db'), openNodeSqliteDriver);
  store.open();
  t.after(() => store.close());

  await hive.ensureAgent({ id: 'god', name: 'Michael', cwd: dir, isGod: true, provider: 'antigravity' });
  await hive.ensureAgent({ id: 'nsh-lead', name: 'NSH Lead', cwd: dir, provider: 'antigravity', parentId: 'god', tier: 'lead' });
  await hive.ensureAgent({ id: 'core-architect', name: 'Dwight', cwd: dir, provider: 'antigravity' });
  await hive.ensureAgent({ id: 'tasks-engine', name: 'Stanley', cwd: dir, provider: 'antigravity' });
  await hive.ensureAgent({ id: 'chat-agents', name: 'Pam', cwd: dir, provider: 'antigravity' });
  await hive.ensureAgent({ id: 'qa-e2e-auditor', name: 'Angela', cwd: dir, provider: 'antigravity' });

  const broadcasts = [];
  const orgDeps = () => ({
    isHiveEnabled: () => hive.enabled(),
    getRegistry: () => hive.registry(),
    saveDepartments: (depts) => hive.saveDepartments(depts),
    setAgentOrg: (agentId, patch) => hive.setAgentOrg(agentId, patch),
    broadcastOrgChanged: (payload) => broadcasts.push(payload),
    appendHiveLog: (entry) => hive.appendLog(entry)
  });

  const runtime = new SuperAgentRuntime({
    getDb: () => store.driver,
    onOrgList: () => listOrgState(orgDeps()),
    onOrgDepartment: (req) => executeOrgDepartmentOp(req, orgDeps()),
    onOrgAssign: (req) => executeOrgAssign(req, orgDeps())
  });
  const { endpoint } = await runtime.start(0);
  t.after(() => runtime.stop());

  const mdWorkPath = path.join(process.cwd(), 'resources', 'md-work.cjs');
  const godEnv = {
    ...process.env,
    ...runtime.workerEnv({ workerId: 'god' })
  };

  // 1) Create `nsh-refactor` department with lead + 2 initial members in one CLI call
  const createRes = await runNodeAsync(
    [
      mdWorkPath, 'org', 'dept', 'create',
      '--id', 'nsh-refactor',
      '--name', 'NSH 重构',
      '--lead', 'nsh-lead',
      '--description', 'NSH native preview-v2 refactor',
      '--members', 'core-architect,tasks-engine'
    ],
    godEnv
  );
  assert.equal(createRes.code, 0, `org dept create failed: ${createRes.stderr}`);
  const created = JSON.parse(createRes.stdout);
  assert.equal(created.ok, true);
  assert.equal(created.department.id, 'nsh-refactor');
  assert.equal(created.department.leadId, 'nsh-lead');
  assert.equal(created.department.description, 'NSH native preview-v2 refactor');

  let reg = hive.registry();
  assert.equal(reg.agents['nsh-lead'].departmentId, 'nsh-refactor');
  assert.equal(reg.agents['nsh-lead'].tier, 'lead');
  assert.equal(reg.agents['core-architect'].departmentId, 'nsh-refactor');
  assert.equal(reg.agents['core-architect'].parentId, 'nsh-lead');
  assert.equal(reg.agents['tasks-engine'].departmentId, 'nsh-refactor');
  assert.equal(reg.agents['tasks-engine'].parentId, 'nsh-lead');
  assert.equal(broadcasts.length, 1);

  // 2) Batch-assign two more existing employees into `nsh-refactor`
  const assignRes = await runNodeAsync(
    [
      mdWorkPath, 'org', 'assign',
      '--agents', 'chat-agents,qa-e2e-auditor',
      '--department', 'nsh-refactor'
    ],
    godEnv
  );
  assert.equal(assignRes.code, 0, `org assign failed: ${assignRes.stderr}`);
  const assigned = JSON.parse(assignRes.stdout);
  assert.equal(assigned.ok, true);
  assert.equal(assigned.updated.length, 2);

  reg = hive.registry();
  assert.equal(reg.agents['chat-agents'].departmentId, 'nsh-refactor');
  assert.equal(reg.agents['chat-agents'].parentId, 'nsh-lead');
  assert.equal(reg.agents['qa-e2e-auditor'].departmentId, 'nsh-refactor');
  assert.equal(reg.agents['qa-e2e-auditor'].parentId, 'nsh-lead');

  const view = buildOrgView(Object.values(reg.agents), reg.departments, reg.godId);
  const nshDept = view.departments.find((d) => d.id === 'nsh-refactor');
  assert.ok(nshDept);
  assert.equal(nshDept.lead.id, 'nsh-lead');
  assert.equal(nshDept.members.length, 4);

  // 3) Unassign one member back to Boss direct reports (`--department none`)
  const unassignRes = await runNodeAsync(
    [mdWorkPath, 'org', 'assign', '--agent', 'chat-agents', '--department', 'none'],
    godEnv
  );
  assert.equal(unassignRes.code, 0, unassignRes.stderr);
  reg = hive.registry();
  assert.equal(reg.agents['chat-agents'].departmentId, undefined);
  assert.equal(reg.agents['chat-agents'].parentId, 'god');

  // 4) Delete without --confirm must FAIL; delete with --confirm succeeds and clears departmentId
  const delNoConfirm = await runNodeAsync(
    [mdWorkPath, 'org', 'dept', 'delete', '--id', 'nsh-refactor'],
    godEnv
  );
  assert.notEqual(delNoConfirm.code, 0, 'dept delete without --confirm must be rejected');

  const delConfirm = await runNodeAsync(
    [mdWorkPath, 'org', 'dept', 'delete', '--id', 'nsh-refactor', '--confirm'],
    godEnv
  );
  assert.equal(delConfirm.code, 0, delConfirm.stderr);
  reg = hive.registry();
  assert.equal((reg.departments ?? []).length, 0);
  assert.equal(reg.agents['core-architect'].departmentId, undefined);
  assert.ok(broadcasts.length >= 4);
});

// ─── 10. RT-ORG-10: Adversarial auth, Lead privilege isolation, demotion guard & batch atomicity on /work/org/* ───

test('RT-ORG-10: /work/org/* blocks non-god & Lead mutations, rejects unbound remote RPC, guards lead demotion, and enforces atomic batch validation', async (t) => {
  const dir = mkTmp(t, 'md-org-rt10-');
  const hive = new HiveManager(() => dir);
  const store = new PersistStore(path.join(dir, 'harness.db'), openNodeSqliteDriver);
  store.open();
  t.after(() => store.close());

  await hive.ensureAgent({ id: 'god', name: 'Michael', cwd: dir, isGod: true, provider: 'antigravity' });
  await hive.ensureAgent({ id: 'xwing-develop', name: 'Andy', cwd: dir, provider: 'antigravity' });
  await hive.ensureAgent({ id: 'nsh-lead', name: 'NSH Lead', cwd: dir, provider: 'antigravity' });
  await hive.ensureAgent({ id: 'dev-a', name: 'DevA', cwd: dir, provider: 'antigravity' });
  await hive.ensureAgent({ id: 'dev-b', name: 'DevB', cwd: dir, provider: 'antigravity' });
  await hive.ensureAgent({ id: 'archived-dev', name: 'OldDev', cwd: dir, provider: 'antigravity' });
  hive.setArchived('archived-dev', true);

  assert.equal(hive.saveDepartments([
    { id: 'xwing-develop', name: 'hifox', leadId: 'xwing-develop' },
    { id: 'nsh-refactor', name: 'NSH', leadId: 'nsh-lead' }
  ]).ok, true);
  assert.equal(hive.setAgentOrg('xwing-develop', { parentId: 'god', departmentId: 'xwing-develop', tier: 'lead' }).ok, true);
  assert.equal(hive.setAgentOrg('nsh-lead', { parentId: 'god', departmentId: 'nsh-refactor', tier: 'lead' }).ok, true);

  const orgDeps = () => ({
    isHiveEnabled: () => hive.enabled(),
    getRegistry: () => hive.registry(),
    saveDepartments: (depts) => hive.saveDepartments(depts),
    setAgentOrg: (agentId, patch) => hive.setAgentOrg(agentId, patch)
  });

  const runtime = new SuperAgentRuntime({
    getDb: () => store.driver,
    isLeadCaller: (id) => id === 'xwing-develop' || id === 'nsh-lead',
    onOrgList: () => listOrgState(orgDeps()),
    onOrgDepartment: (req) => executeOrgDepartmentOp(req, orgDeps()),
    onOrgAssign: (req) => executeOrgAssign(req, orgDeps())
  });
  const { endpoint } = await runtime.start(0);
  t.after(() => runtime.stop());

  // 1) Empty caller, regular worker, and even an active Lead CANNOT mutate departments or reassign employees
  assert.equal((await runtime.handleWorkRpc('POST', '/work/org/departments', { action: 'create', id: 'rogue', name: 'Rogue' })).status, 403);
  assert.equal((await runtime.handleWorkRpc('POST', '/work/org/assign', { agentId: 'dev-a', departmentId: 'nsh-refactor' })).status, 403);

  const workerToken = runtime.mintScopedToken('dev-a');
  const leadToken = runtime.mintScopedToken('xwing-develop');
  assert.equal((await httpPostJson(`${endpoint}/work/org/departments`, workerToken, { from: 'god', action: 'create', id: 'evil', name: 'Evil' })).status, 403);
  assert.equal((await httpPostJson(`${endpoint}/work/org/departments`, leadToken, { from: 'xwing-develop', action: 'create', id: 'lead-dept', name: 'Lead Dept' })).status, 403);
  assert.equal((await httpPostJson(`${endpoint}/work/org/assign`, leadToken, { from: 'xwing-develop', agentId: 'dev-a', departmentId: 'xwing-develop' })).status, 403);
  assert.equal((await httpPostJson(`${endpoint}/work/org/assign`, leadToken, { from: 'god', agentId: 'dev-a', departmentId: 'xwing-develop' })).status, 403);

  // 2) Lead demotion & moving an active department lead requires explicit `force: true`
  const godToken = runtime.mintScopedToken('god');
  const demoteBlocked = await httpPostJson(`${endpoint}/work/org/assign`, godToken, {
    from: 'god',
    agentId: 'nsh-lead',
    tier: 'member'
  });
  assert.equal(demoteBlocked.status, 400);
  assert.match(demoteBlocked.body.error, /leads department/i);

  const moveLeadBlocked = await httpPostJson(`${endpoint}/work/org/assign`, godToken, {
    from: 'god',
    agentId: 'nsh-lead',
    departmentId: 'xwing-develop'
  });
  assert.equal(moveLeadBlocked.status, 400);

  // 3) Batch atomicity: 1 valid item + 1 invalid item (archived / cycle / split-brain) must leave BOTH untouched
  const atomicFail = await httpPostJson(`${endpoint}/work/org/assign`, godToken, {
    from: 'god',
    updates: [
      { agentId: 'dev-a', departmentId: 'nsh-refactor' },
      { agentId: 'archived-dev', departmentId: 'nsh-refactor' }
    ]
  });
  assert.equal(atomicFail.status, 400);
  assert.equal(hive.registry().agents['dev-a'].departmentId, undefined, 'failed batch must not partially mutate dev-a');

  const cycleFail = await httpPostJson(`${endpoint}/work/org/assign`, godToken, {
    from: 'god',
    updates: [
      { agentId: 'dev-a', parentId: 'dev-b' },
      { agentId: 'dev-b', parentId: 'dev-a' }
    ]
  });
  assert.equal(cycleFail.status, 400);
  assert.equal(hive.registry().agents['dev-a'].parentId, undefined, 'cyclic batch must be rejected atomically');

  const splitBrainFail = await httpPostJson(`${endpoint}/work/org/assign`, godToken, {
    from: 'god',
    agentId: 'dev-a',
    parentId: 'xwing-develop',
    departmentId: 'nsh-refactor'
  });
  assert.equal(splitBrainFail.status, 400);
  assert.match(splitBrainFail.body.error, /Contradictory/i);

  // 4) Unbound remote WebSocket work.rpc cannot call /work/org/departments or /work/org/assign
  const rStore = new RemoteMachineStore({ getDb: () => store.driver, getDataDir: () => dir });
  const saved = rStore.save({ name: 'MacOrgGuard', mode: 'agent', host: '127.0.0.1', defaultCwd: dir });
  const gw = new RemoteWorkerGateway({
    store: rStore,
    getWorkerScriptPath: () => path.join(process.cwd(), 'resources', 'md-remote-worker.cjs'),
    handleWorkRpc: (method, pathname, body, ctx) => runtime.handleWorkRpc(method, pathname, body, ctx)
  });
  const gwStatus = await gw.configure({ enabled: true, bindHost: '127.0.0.1', port: 0, tlsEnabled: false, encryptionMode: 'prefer' });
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
      if (m.type === 'work.rpc.res' && rpcResponses.has(m.reqId)) {
        rpcResponses.get(m.reqId)(m);
        rpcResponses.delete(m.reqId);
      }
    });
    ws.once('open', () => {
      ws.send(JSON.stringify({ type: 'hello', platform: 'darwin', arch: 'arm64', hostname: 'mac', defaultCwd: dir, detectedClis: ['agy'] }));
      setTimeout(resolve, 40);
    });
  });
  const sendRpc = (frame) => new Promise((resolve) => {
    rpcResponses.set(frame.reqId, resolve);
    ws.send(JSON.stringify(frame));
  });
  assert.equal((await sendRpc({ type: 'work.rpc', reqId: 'org-r1', method: 'POST', path: '/work/org/departments', body: { from: 'god', action: 'create', id: 'x', name: 'X' } })).status, 403);
  assert.equal((await sendRpc({ type: 'work.rpc', reqId: 'org-r2', method: 'POST', path: '/work/org/assign', body: { from: 'god', agentId: 'dev-a', departmentId: 'nsh-refactor' } })).status, 403);
  assert.equal((await sendRpc({ type: 'work.rpc', reqId: 'org-r3', method: 'POST', path: '/work/org/list', body: { from: 'god' } })).status, 403);
});

// ─── 11. RT-ORG-11: Red Team hardening for orgControl (H1/H2/M1-M5/L1-L3) ───

test('RT-ORG-11: force lead move clears dangling leadId/leadConfig, dept promotion resets stale parentId atomically, lead swap reparents team, and CLI flags fail closed', async (t) => {
  const dir = mkTmp(t, 'md-org-rt11-');
  const hive = new HiveManager(() => dir);
  const store = new PersistStore(path.join(dir, 'harness.db'), openNodeSqliteDriver);
  store.open();
  t.after(() => store.close());

  await hive.ensureAgent({ id: 'god', name: 'Michael', cwd: dir, isGod: true, provider: 'antigravity' });
  await hive.ensureAgent({ id: 'pam-lead', name: 'Pam', cwd: dir, provider: 'antigravity' });
  await hive.ensureAgent({ id: 'old-lead', name: 'OldLead', cwd: dir, provider: 'antigravity' });
  await hive.ensureAgent({ id: 'new-lead', name: 'NewLead', cwd: dir, provider: 'antigravity' });
  await hive.ensureAgent({ id: 'dev-a', name: 'DevA', cwd: dir, provider: 'antigravity' });
  await hive.ensureAgent({ id: 'dev-b', name: 'DevB', cwd: dir, provider: 'antigravity' });

  const orgDeps = () => ({
    isHiveEnabled: () => hive.enabled(),
    getRegistry: () => hive.registry(),
    saveDepartments: (depts) => hive.saveDepartments(depts),
    setAgentOrg: (agentId, patch) => hive.setAgentOrg(agentId, patch)
  });

  // M4: executeOrgAssign rejects unknown departmentId even when departments is empty ([])
  const emptyDeptFail = executeOrgAssign({ agentId: 'dev-a', departmentId: 'typo-dept' }, orgDeps());
  assert.equal(emptyDeptFail.ok, false);
  assert.match(emptyDeptFail.error, /Unknown department/i);

  // Set up web-team led by pam-lead, with new-lead initially reporting to dev-a under web-team
  assert.equal(hive.saveDepartments([{ id: 'web-team', name: 'Web', leadId: 'pam-lead' }]).ok, true);
  assert.equal(hive.setAgentOrg('pam-lead', { parentId: 'god', departmentId: 'web-team', tier: 'lead' }).ok, true);
  assert.equal(hive.setAgentOrg('dev-a', { parentId: 'pam-lead', departmentId: 'web-team', tier: 'member' }).ok, true);
  assert.equal(hive.setAgentOrg('new-lead', { parentId: 'dev-a', departmentId: 'web-team', tier: 'member' }).ok, true);

  // H2: Atomic pre-validation — invalid member rejects BEFORE writing departments
  const badMemberDept = executeOrgDepartmentOp({
    action: 'create',
    id: 'atomic-dept',
    name: 'Atomic Dept',
    leadId: 'old-lead',
    members: ['nonexistent-agent']
  }, orgDeps());
  assert.equal(badMemberDept.ok, false);
  assert.equal(hive.registry().departments.some((d) => d.id === 'atomic-dept'), false, 'failed dept create must not persist department');

  // H2: Promoting new-lead (whose parentId was dev-a in web-team) to lead `nsh-refactor` with `members: ['dev-a']`
  // MUST reset new-lead.parentId -> 'god' (zero cycle, zero pam-lead cross-dept governance leak!)
  const promoted = executeOrgDepartmentOp({
    action: 'create',
    id: 'nsh-refactor',
    name: 'NSH',
    leadId: 'new-lead',
    repoPath: 'C:\\repo',
    baseBranch: 'develop',
    description: 'Initial desc',
    members: ['dev-a', 'dev-b']
  }, orgDeps());
  assert.equal(promoted.ok, true, promoted.error);
  let reg = hive.registry();
  assert.equal(reg.agents['new-lead'].parentId, 'god', 'promoted lead must not stay under dev-a or pam-lead');
  assert.equal(reg.agents['new-lead'].departmentId, 'nsh-refactor');
  assert.equal(reg.agents['dev-a'].parentId, 'new-lead');
  assert.equal(reg.agents['dev-b'].parentId, 'new-lead');

  // M5 & R2-M1: Swapping leadId from `new-lead` to `old-lead`, and then promoting an existing department
  // member (`dev-a`, who reports to `old-lead`) to replace `old-lead` without false cycle errors!
  assert.equal(hive.setAgentOrg('new-lead', { leadConfig: { maxConcurrentChildren: 3 } }).ok, true);
  const swapped = executeOrgDepartmentOp({
    action: 'update',
    id: 'nsh-refactor',
    leadId: 'old-lead'
  }, orgDeps());
  assert.equal(swapped.ok, true, swapped.error);
  reg = hive.registry();
  assert.equal(reg.agents['old-lead'].tier, 'lead');
  assert.equal(reg.agents['old-lead'].departmentId, 'nsh-refactor');
  assert.equal(reg.agents['new-lead'].tier, 'member');
  assert.equal(reg.agents['new-lead'].parentId, 'old-lead');
  assert.equal(reg.agents['new-lead'].leadConfig, undefined);
  assert.equal(reg.agents['dev-a'].parentId, 'old-lead');
  assert.equal(reg.agents['dev-b'].parentId, 'old-lead');

  // R2-M1: Promote existing department member `dev-a` (parentId: 'old-lead') to replace `old-lead` as lead
  const promoteMember = executeOrgDepartmentOp({
    action: 'update',
    id: 'nsh-refactor',
    leadId: 'dev-a'
  }, orgDeps());
  assert.equal(promoteMember.ok, true, promoteMember.error);
  reg = hive.registry();
  assert.equal(reg.agents['dev-a'].tier, 'lead');
  assert.equal(reg.agents['dev-a'].parentId, 'god', 'promoted member must reset parentId to god to avoid cycle with replaced lead');
  assert.equal(reg.agents['old-lead'].tier, 'member');
  assert.equal(reg.agents['old-lead'].parentId, 'dev-a');
  assert.equal(reg.agents['dev-b'].parentId, 'dev-a');

  // Restore `old-lead` as lead so H1 + R2-L1 force-move test below verifies remaining members reparent cleanly
  const restoreOldLead = executeOrgDepartmentOp({
    action: 'update',
    id: 'nsh-refactor',
    leadId: 'old-lead'
  }, orgDeps());
  assert.equal(restoreOldLead.ok, true, restoreOldLead.error);

  // H1 & R2-L1: force: true moving `old-lead` to `web-team` as member clears dangling `nsh-refactor.leadId`
  // and `leadConfig`, AND reparents remaining `nsh-refactor` members to `god` so they stay in `nsh-refactor`
  assert.equal(hive.setAgentOrg('old-lead', { leadConfig: { maxConcurrentChildren: 2 } }).ok, true);
  const forceMoved = executeOrgAssign({
    agentId: 'old-lead',
    departmentId: 'web-team',
    tier: 'member',
    force: true
  }, orgDeps());
  assert.equal(forceMoved.ok, true, forceMoved.error);
  reg = hive.registry();
  assert.equal(reg.departments.find((d) => d.id === 'nsh-refactor').leadId, undefined, 'dangling leadId must be cleared on force move');
  assert.equal(reg.agents['old-lead'].departmentId, 'web-team');
  assert.equal(reg.agents['old-lead'].parentId, 'pam-lead');
  assert.equal(reg.agents['old-lead'].tier, 'member');
  assert.equal(reg.agents['old-lead'].leadConfig, undefined);
  assert.equal(reg.agents['dev-b'].parentId, 'god', 'remaining member of vacated dept must reparent to god');
  const view = buildOrgView(Object.values(reg.agents), reg.departments, reg.godId);
  const webView = view.departments.find((d) => d.id === 'web-team');
  const nshView = view.departments.find((d) => d.id === 'nsh-refactor');
  assert.ok(webView.members.some((m) => m.id === 'old-lead'), 'force-moved ex-lead must appear in new department');
  assert.ok(nshView.members.some((m) => m.id === 'dev-b'), 'remaining member must stay in vacated department');
  assert.equal(webView.members.some((m) => m.id === 'dev-b'), false, 'remaining member must not be dragged into ex-lead new department');

  // M2 & L3: tier:'temp' rejected; leadConfig on member rejected
  assert.equal(executeOrgAssign({ agentId: 'dev-a', tier: 'temp' }, orgDeps()).ok, false);
  assert.equal(executeOrgAssign({ agentId: 'dev-a', tier: 'member', leadConfig: { maxConcurrentChildren: 2 } }, orgDeps()).ok, false);

  // M3: parentId: null without departmentId clears stale departmentId on non-lead member
  const unparented = executeOrgAssign({ agentId: 'dev-a', parentId: null }, orgDeps());
  assert.equal(unparented.ok, true, unparented.error);
  reg = hive.registry();
  assert.equal(reg.agents['dev-a'].parentId, undefined);
  assert.equal(reg.agents['dev-a'].departmentId, undefined);

  // L1, L2 & M1 over live HTTP + md-work.cjs CLI
  const runtime = new SuperAgentRuntime({
    getDb: () => store.driver,
    isLeadCaller: (id) => id === 'pam-lead',
    onOrgList: () => listOrgState(orgDeps()),
    onOrgDepartment: (req) => executeOrgDepartmentOp(req, orgDeps()),
    onOrgAssign: (req) => executeOrgAssign(req, orgDeps())
  });
  const { endpoint } = await runtime.start(0);
  t.after(() => runtime.stop());

  const workerToken = runtime.mintScopedToken('dev-a');
  const leadToken = runtime.mintScopedToken('pam-lead');
  const godToken = runtime.mintScopedToken('god');
  assert.equal((await httpPostJson(`${endpoint}/work/org/list`, workerToken, { from: 'dev-a' })).status, 403);
  assert.equal((await httpPostJson(`${endpoint}/work/org/list`, leadToken, { from: 'pam-lead' })).status, 200);
  assert.equal((await httpPostJson(`${endpoint}/work/org/departments`, godToken, { from: 'god', action: 123 })).status, 400);

  const mdWorkPath = path.join(process.cwd(), 'resources', 'md-work.cjs');
  const godEnv = { ...process.env, ...runtime.workerEnv({ workerId: 'god' }) };

  // M1: case-insensitive `NONE` clears repoPath/baseBranch/description; valueless flag & dual --agent/--agents exit 2
  const clearRes = await runNodeAsync(
    [mdWorkPath, 'org', 'dept', 'update', '--id', 'nsh-refactor', '--repo', 'NONE', '--branch', 'none', '--description', 'None'],
    godEnv
  );
  assert.equal(clearRes.code, 0, clearRes.stderr);
  const nshAfter = hive.registry().departments.find((d) => d.id === 'nsh-refactor');
  assert.equal(nshAfter.repoPath, undefined);
  assert.equal(nshAfter.baseBranch, undefined);
  assert.equal(nshAfter.description, undefined);

  const valuelessFlag = await runNodeAsync(
    [mdWorkPath, 'org', 'dept', 'update', '--id', 'nsh-refactor', '--repo', '--branch', 'main'],
    godEnv
  );
  assert.equal(valuelessFlag.code, 2, 'valueless --repo must exit 2 instead of storing "true"');

  const dualAgentsFlag = await runNodeAsync(
    [mdWorkPath, 'org', 'assign', '--agent', 'dev-a', '--agents', 'dev-b', '--department', 'web-team'],
    godEnv
  );
  assert.equal(dualAgentsFlag.code, 2, 'specifying both --agent and --agents must exit 2');
});
