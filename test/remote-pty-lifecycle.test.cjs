'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const WebSocket = require('ws');
const loadTs = require('./load-ts.cjs');

const { PersistStore } = loadTs('src/main/db.ts');
const { openNodeSqliteDriver } = loadTs('src/main/superagent/sqliteAdapter.ts');
const { HiveManager } = loadTs('src/main/hive.ts');
const { PtyManager, findWedgedLocalPtys } = loadTs('src/main/pty.ts');
const { RemoteExecutionManager, resolveRemoteMachineIdForPtyKill } = loadTs('src/main/remote/manager.ts');
const { createSpawnAgent } = loadTs('src/core/spawnAgent.ts');
const {
  SecureChannel,
  computeX25519Shared,
  credentialKeyId,
  deriveSessionKeys,
  generateEphemeralX25519,
  generateNonceB64,
  importX25519PublicKey,
  sha256HexBytes
} = loadTs('src/main/remote/crypto.ts');

const ROOT = path.resolve(__dirname, '..');
const WORKER_SCRIPT = path.join(ROOT, 'resources', 'md-remote-worker.cjs');

function killChildTree(child) {
  if (!child || child.exitCode !== null || !child.pid) return;
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: 5000 });
  } else {
    try { child.kill('SIGKILL'); } catch { /* ignore */ }
  }
}

async function stopChild(child) {
  if (!child) return;
  killChildTree(child);
  if (child.exitCode === null) {
    await new Promise((r) => {
      const tm = setTimeout(r, 1500);
      child.once('exit', () => { clearTimeout(tm); r(); });
    });
  }
}

async function waitUntil(pred, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await pred()) return;
    await new Promise((r) => setTimeout(r, 30));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`);
}

function createHarness(t, opts = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-remote-pty-life-'));
  const dataDir = path.join(dir, 'userdata');
  const workDir = path.join(dir, 'workspace');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(workDir, { recursive: true });

  const store = new PersistStore(path.join(dir, 'harness.db'), openNodeSqliteDriver);
  store.open();
  const hive = new HiveManager(() => dir);
  const ptyManager = new PtyManager();

  const manager = new RemoteExecutionManager({
    getDb: () => store.driver,
    getKv: (k) => store.getKv(k),
    setKv: (k, v) => store.setKv(k, v),
    getDataDir: () => dataDir,
    getHive: () => hive,
    getPtyManager: () => ptyManager,
    getLocalAnchorCwd: () => dir,
    getWorkEndpoint: () => 'http://127.0.0.1:45678',
    getWorkToken: () => 'test-work-token',
    handleWorkRpc: async () => ({ status: 200, body: { ok: true } }),
    resolveResourcePath: (f) => path.join(ROOT, 'resources', f),
    heartbeatIntervalMs: opts.heartbeatIntervalMs
  });

  const children = [];
  const spawnWorker = (args, extraEnv = {}) => {
    const stdout = [];
    const stderr = [];
    const child = spawn(process.execPath, [WORKER_SCRIPT, ...args], {
      windowsHide: true,
      env: { ...process.env, ...extraEnv },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (c) => stdout.push(c));
    child.stderr.on('data', (c) => stderr.push(c));
    children.push(child);
    return {
      child,
      stdout: () => stdout.join(''),
      stderr: () => stderr.join(''),
      waitExit: (timeoutMs = 8000) => new Promise((resolve, reject) => {
        if (child.exitCode !== null) return resolve(child.exitCode);
        const tm = setTimeout(() => reject(new Error(`Worker did not exit in ${timeoutMs}ms (stderr=${stderr.join('')})`)), timeoutMs);
        child.once('exit', (code) => { clearTimeout(tm); resolve(code); });
      })
    };
  };

  t.after(async () => {
    ptyManager.killAll();
    for (const c of children) await stopChild(c);
    await manager.stop();
    store.close();
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch { /* ignore */ }
  });

  return { dir, dataDir, workDir, store, hive, manager, ptyManager, spawnWorker };
}

async function connectRawEncryptedWorker(wsUrl, rawToken, authKind = 'static') {
  const ws = new WebSocket(wsUrl);
  await new Promise((resolve, reject) => {
    ws.once('open', resolve);
    ws.once('error', reject);
  });

  const tokenHashHex = sha256HexBytes(rawToken);
  const keyId = credentialKeyId(tokenHashHex);
  const eph = generateEphemeralX25519();
  const wHello = {
    type: 'enc.hello',
    v: 1,
    authKind,
    keyId,
    eph: eph.publicKeyB64,
    nonce: generateNonceB64()
  };

  const rawQueue = [];
  let rawWaiter = null;
  const controlQueue = [];
  let controlWaiter = null;
  let channel = null;

  ws.on('message', (raw) => {
    const parsed = JSON.parse(String(raw));
    if (channel && parsed.type === 'enc' && !rawWaiter) {
      const inner = channel.open(parsed);
      if (controlWaiter) {
        const fn = controlWaiter;
        controlWaiter = null;
        fn(inner);
      } else {
        controlQueue.push(inner);
      }
      return;
    }
    if (rawWaiter) {
      const fn = rawWaiter;
      rawWaiter = null;
      fn(parsed);
    } else {
      rawQueue.push(parsed);
    }
  });

  const nextRaw = (timeoutMs = 5000) => new Promise((resolve, reject) => {
    if (rawQueue.length > 0) return resolve(rawQueue.shift());
    const tm = setTimeout(() => reject(new Error('Timed out waiting for raw WS msg')), timeoutMs);
    rawWaiter = (m) => { clearTimeout(tm); resolve(m); };
  });

  const nextControl = (timeoutMs = 5000) => new Promise((resolve, reject) => {
    if (controlQueue.length > 0) return resolve(controlQueue.shift());
    const tm = setTimeout(() => reject(new Error('Timed out waiting for encrypted control msg')), timeoutMs);
    controlWaiter = (m) => { clearTimeout(tm); resolve(m); };
  });

  ws.send(JSON.stringify(wHello));
  const gHello = await nextRaw();
  assert.equal(gHello.type, 'enc.hello');
  const gwStatic = importX25519PublicKey(gHello.static);
  const gwEph = importX25519PublicKey(gHello.eph);
  const keys = deriveSessionKeys({
    role: 'worker',
    wHello,
    gHello,
    tokenHashHex,
    dh1: computeX25519Shared(eph.privateKey, gwStatic.publicKey),
    dh2: computeX25519Shared(eph.privateKey, gwEph.publicKey)
  });
  const ch = new SecureChannel(keys);
  const encReady = await nextRaw();
  assert.equal(ch.open(encReady).type, 'enc.ready');
  channel = ch;

  const sendEnc = (obj) => ws.send(JSON.stringify(channel.seal(obj)));
  sendEnc({
    type: 'enc.auth',
    proto: 1,
    worker: 'mock-remote-worker',
    version: '1.0.0',
    platform: 'darwin',
    arch: 'arm64',
    hostname: 'mock-mac',
    defaultCwd: '/Users/mock',
    detectedClis: ['agy']
  });

  return { ws, sendEnc, nextControl };
}

function makeSpawnAgentForTest(h) {
  const ptyToAgent = new Map();
  const ptyOwners = new Map();
  const agentRuns = new Map();
  const spawnAgentCore = createSpawnAgent({
    ptyManager: h.ptyManager,
    launchEnvReady: async () => {},
    ptyOwners,
    loginWatcher: { forget() {}, pastLogin() {}, track() {} },
    enableCodexRemoteForSpawn: async () => false,
    ptyToAgent,
    pendingInstallRelaunch: new Map(),
    pendingCliMissing: new Map(),
    sendCliMissing() {},
    pendingCliSetup: new Map(),
    agentRuns,
    watchSignIn() {},
    endCliSetup: () => undefined,
    sendCliSetup() {},
    hive: h.hive,
    workerWake: { noteSpawn() {}, forget() {} },
    memory: { active: () => false, bin: () => '', env: () => ({}) },
    knowledge: { active: () => false, env: () => ({}) },
    nextRestoreSlowSeq: () => 1,
    isPackaged: () => false,
    worktreePaths: new Map(),
    worktreeOrigins: new Map(),
    worktreeBases: new Map(),
    worktreeFinalizing: new Map(),
    brokerGrants: { release() {} },
    BACKEND_KEY_ENV: {},
    providerKeyRef: () => '',
    syncKeepAwake() {},
    breakerToast() {},
    skillsResourceDir: () => '',
    findCodexHomeForSession: () => null,
    spawnFailReason: () => 'unknown',
    claudeHookTransport: async () => ({ kind: 'socket' }),
    readConfig: () => ({ autoMode: false }),
    ensureClaudePermissionsAccepted() {},
    modelForRole: () => undefined,
    integrations: { getSecret: () => null, listSecretRefs: () => [] },
    remoteManager: h.manager
  });
  return { spawnAgentCore, ptyToAgent, ptyOwners, agentRuns };
}

// ─── 1. Windows power-resume health check must NEVER probe remote virtual PIDs ───

test('findWedgedLocalPtys skips virtual remote PTYs while catching dead local PIDs', () => {
  const ptyManager = new PtyManager();
  const virtualProc = {
    pid: 48291, // macOS PID that does not exist on Windows
    cols: 100,
    rows: 30,
    process: 'Macos:agy',
    write() {},
    resize() {},
    kill() {},
    onData() {},
    onExit() {}
  };
  assert.equal(
    ptyManager.spawnVirtual({ id: 'andy-mac-bugfix1', cwd: '/Users/gemini/xwing', command: 'Macos:agy', proc: virtualProc }).ok,
    true
  );

  const listed = ptyManager.list();
  assert.equal(listed.length, 1);
  assert.equal(listed[0].virtual, true);

  const probed = [];
  const dead = findWedgedLocalPtys(
    [
      ...listed,
      { id: 'local-alive', pid: 1001 },
      { id: 'local-eperm', pid: 1002 },
      { id: 'local-dead', pid: 1003 }
    ],
    (pid) => {
      probed.push(pid);
      if (pid === 1002) {
        const err = new Error('EPERM');
        err.code = 'EPERM';
        throw err;
      }
      if (pid === 1003 || pid === 48291) {
        const err = new Error('ESRCH');
        err.code = 'ESRCH';
        throw err;
      }
    }
  );

  assert.deepEqual(probed, [1001, 1002, 1003], 'virtual remote PID 48291 must never be probed locally');
  assert.deepEqual(dead, ['local-dead'], 'only genuine ESRCH local PIDs may be marked wedged');
  ptyManager.killAll();
});

// ─── 2. Cross-wire stale pty.exit during pty.spawn must NEVER poison the new virtual PTY ───

test('RemoteWorkerGateway ignores stale pty.exit during in-flight pty.spawn and buffers early pty.data', async (t) => {
  const h = createHarness(t, { heartbeatIntervalMs: 0 });
  const status = await h.manager.start({ enabled: true, port: 0, bindHost: '127.0.0.1', publicHost: '127.0.0.1', tlsEnabled: false, encryption: 'auto' });
  const saved = await h.manager.saveMachine({ name: 'MockMac', mode: 'agent', defaultCwd: '/Users/mock' });
  const machineId = saved.machine.id;

  const wsUrl = `ws://127.0.0.1:${status.port}/remote/ws`;
  const client = await connectRawEncryptedWorker(wsUrl, saved.bootstrap.token, 'static');
  t.after(() => { try { client.ws.terminate(); } catch { /* ignore */ } });
  await waitUntil(() => h.manager.gateway.isMachineOnline(machineId), 3000, 'mock worker online');

  // Kick off spawnRemotePty — gateway registers `active` and awaits `pty.spawn` RPC
  const spawnPromise = h.manager.gateway.spawnRemotePty(machineId, {
    ptyId: 'andy-mac-bugfix1',
    agentId: 'andy-mac-bugfix1',
    command: 'agy',
    args: [],
    remoteCwd: '/Users/mock',
    cols: 120,
    rows: 36,
    env: {},
    mdWorkSource: ''
  });

  const req = await client.nextControl();
  assert.equal(req.type, 'pty.spawn');
  assert.equal(req.payload.replace, true);
  const newSessionId = req.payload.sessionId;
  assert.ok(typeof newSessionId === 'string' && newSessionId.length > 0);

  // Inject BOTH a mismatched-sessionId stale exit AND a legacy (no sessionId) stale exit
  // plus stale legacy stdout while `pty.spawn` is still awaiting rpc.res!
  client.sendEnc({ type: 'pty.data', ptyId: 'andy-mac-bugfix1', data: 'STALE-LEGACY-OUT' });
  client.sendEnc({ type: 'pty.exit', ptyId: 'andy-mac-bugfix1', sessionId: 's-old-dead', exitCode: 0, signal: 1 });
  client.sendEnc({ type: 'pty.exit', ptyId: 'andy-mac-bugfix1', exitCode: 0, signal: 1 });

  // Now reply ok for the NEW spawn and emit early startup output BEFORE onData is attached
  client.sendEnc({
    type: 'rpc.res',
    reqId: req.reqId,
    ok: true,
    data: { pid: 55555, resolvedCwd: '/Users/mock', sessionId: newSessionId }
  });
  client.sendEnc({ type: 'pty.data', ptyId: 'andy-mac-bugfix1', sessionId: newSessionId, seq: 1, data: 'EARLY-BOOT-FRAME\r\n' });

  const spawned = await spawnPromise;
  assert.equal(spawned.ok, true);
  assert.ok(spawned.proc);
  assert.equal(h.manager.gateway.activeSessionCount(machineId), 1, 'stale exits must NOT remove the new PTY from node.ptys');

  const received = [];
  const exits = [];
  spawned.proc.onData((chunk) => received.push(chunk));
  spawned.proc.onExit((e) => exits.push(e));

  // Buffered early frame arrives immediately on attach; stale frame was ignored
  assert.deepEqual(received, ['EARLY-BOOT-FRAME\r\n']);
  assert.equal(exits.length, 0);

  // Live output + write still flow normally (NOT a zombie PTY!)
  client.sendEnc({ type: 'pty.data', ptyId: 'andy-mac-bugfix1', sessionId: newSessionId, seq: 2, data: 'READY-PROMPT>' });
  await waitUntil(() => received.join('').includes('READY-PROMPT>'), 2000, 'live pty.data delivery');
  assert.equal(received.join(''), 'EARLY-BOOT-FRAME\r\nREADY-PROMPT>');

  spawned.proc.write('hello\r');
  const inp = await client.nextControl();
  assert.equal(inp.type, 'pty.input');
  assert.equal(inp.sessionId, newSessionId);
  assert.equal(inp.data, 'hello\r');

  // Explicit kill forwards pty.kill with matching sessionId
  spawned.proc.kill();
  const killMsg = await client.nextControl();
  assert.equal(killMsg.type, 'pty.kill');
  assert.equal(killMsg.ptyId, 'andy-mac-bugfix1');
  assert.equal(killMsg.sessionId, newSessionId);
});

// ─── 3. Fast-exiting remote command through spawnAgentCore (RT-REMOTE-03 / C1) ───

test('spawnAgentCore handles fast-exiting remote PTY without leaking ptyToAgent or leaving stopped=false', async (t) => {
  const h = createHarness(t, { heartbeatIntervalMs: 0 });
  const status = await h.manager.start({ enabled: true, port: 0, bindHost: '127.0.0.1', publicHost: '127.0.0.1', tlsEnabled: false, encryption: 'auto' });
  const saved = await h.manager.saveMachine({ name: 'FastMac', mode: 'agent', defaultCwd: '/Users/mock' });
  const machineId = saved.machine.id;

  const wsUrl = `ws://127.0.0.1:${status.port}/remote/ws`;
  const client = await connectRawEncryptedWorker(wsUrl, saved.bootstrap.token, 'static');
  t.after(() => { try { client.ws.terminate(); } catch { /* ignore */ } });
  await waitUntil(() => h.manager.gateway.isMachineOnline(machineId), 3000, 'mock worker online');

  const { spawnAgentCore, ptyToAgent, agentRuns } = makeSpawnAgentForTest(h);
  const exitObserved = [];
  h.ptyManager.setExitHandler((id, exitCode, info) => {
    const mapped = ptyToAgent.get(id);
    exitObserved.push({ id, exitCode, mapped, hasRun: agentRuns.has(id), tail: info?.tail ?? '' });
    if (mapped) {
      ptyToAgent.delete(id);
      h.hive.setStopped(mapped, true);
    }
    agentRuns.delete(id);
  });

  const spawnPromise = spawnAgentCore(
    {
      id: 'pty-fast-agent',
      cwd: '/Users/mock',
      remoteCwd: '/Users/mock',
      remoteMachineId: machineId,
      command: 'agy',
      args: [],
      cols: 80,
      rows: 24,
      hive: {
        id: 'fast-agent',
        name: 'FastAgent',
        provider: 'antigravity',
        cwd: '/Users/mock',
        remoteMachineId: machineId,
        remoteCwd: '/Users/mock'
      }
    },
    null
  );

  const req = await client.nextControl();
  const sid = req.payload.sessionId;
  // Same-tick burst: rpc.res + pty.data + pty.exit with matching sessionId
  client.sendEnc({ type: 'rpc.res', reqId: req.reqId, ok: true, data: { pid: 66666, resolvedCwd: '/Users/mock', sessionId: sid } });
  client.sendEnc({ type: 'pty.data', ptyId: 'pty-fast-agent', sessionId: sid, seq: 1, data: 'FAST-CRASH-TAIL\r\n' });
  client.sendEnc({ type: 'pty.exit', ptyId: 'pty-fast-agent', sessionId: sid, exitCode: 42 });

  const res = await spawnPromise;
  assert.equal(res.ok, true);

  await waitUntil(() => exitObserved.length === 1, 2000, 'deferred exitHandler firing after spawnAgentCore');
  assert.equal(exitObserved[0].exitCode, 42);
  assert.equal(exitObserved[0].mapped, 'fast-agent', 'ptyToAgent must be registered BEFORE exitHandler runs');
  assert.equal(exitObserved[0].hasRun, true, 'agentRuns must be registered BEFORE exitHandler runs');
  assert.equal(exitObserved[0].tail, 'FAST-CRASH-TAIL\r\n');
  assert.equal(ptyToAgent.has('pty-fast-agent'), false, 'ptyToAgent must be torn down cleanly');
  assert.equal(agentRuns.has('pty-fast-agent'), false, 'agentRuns must be torn down cleanly');
  assert.equal(h.hive.registry().agents['fast-agent'].stopped, true, 'fast-exiting agent must end up stopped=true');
});

// ─── 3b. C3a + C3b: resolveRemoteMachineIdForPtyKill & killRemotePty vs in-flight spawn ───

test('resolveRemoteMachineIdForPtyKill resolves UI pty-<agentId> and killRemotePty aborts in-flight spawnRemotePty cleanly', async (t) => {
  // Part A: resolveRemoteMachineIdForPtyKill across all fallback sources (esp. UI `pty-${agentId}`)
  assert.equal(
    resolveRemoteMachineIdForPtyKill('pty-andy-mac-bugfix1', {
      registryAgents: { 'andy-mac-bugfix1': { remoteMachineId: 'rm_mac' } }
    }),
    'rm_mac'
  );
  assert.equal(
    resolveRemoteMachineIdForPtyKill('custom-pty-id', {
      rosterAgents: [{ id: 'custom-agent', ptyId: 'custom-pty-id', remoteMachineId: 'rm_roster' }]
    }),
    'rm_roster'
  );
  assert.equal(
    resolveRemoteMachineIdForPtyKill('inflight-pty', {
      gatewayMachineId: 'rm_inflight'
    }),
    'rm_inflight'
  );

  // Part B: killRemotePty racing with an in-flight spawnRemotePty must NOT produce a zombie PTY
  const h = createHarness(t, { heartbeatIntervalMs: 0 });
  const status = await h.manager.start({ enabled: true, port: 0, bindHost: '127.0.0.1', publicHost: '127.0.0.1', tlsEnabled: false, encryption: 'auto' });
  const saved = await h.manager.saveMachine({ name: 'RaceMac', mode: 'agent', defaultCwd: '/Users/mock' });
  const machineId = saved.machine.id;

  const wsUrl = `ws://127.0.0.1:${status.port}/remote/ws`;
  const client = await connectRawEncryptedWorker(wsUrl, saved.bootstrap.token, 'static');
  t.after(() => { try { client.ws.terminate(); } catch { /* ignore */ } });
  await waitUntil(() => h.manager.gateway.isMachineOnline(machineId), 3000, 'race mock online');

  const spawnPromise = h.manager.spawnRemoteAgent(
    { id: 'pty-race-agent', cwd: '/Users/mock', remoteCwd: '/Users/mock', command: 'agy', args: [] },
    'antigravity',
    machineId,
    null
  );
  const req = await client.nextControl();
  assert.equal(req.type, 'pty.spawn');
  assert.equal(h.manager.findMachineForPty('pty-race-agent'), machineId, 'findMachineForPty must detect in-flight spawn');

  // User clicks Stop/Kill while pty.spawn RPC is still in flight
  assert.equal(h.manager.killRemotePty(machineId, 'pty-race-agent'), true);
  const killMsg = await client.nextControl();
  assert.equal(killMsg.type, 'pty.kill');
  assert.equal(killMsg.ptyId, 'pty-race-agent');

  // Worker's rpc.res arrives late
  client.sendEnc({
    type: 'rpc.res',
    reqId: req.reqId,
    ok: true,
    data: { pid: 77777, resolvedCwd: '/Users/mock', sessionId: req.payload.sessionId }
  });

  const res = await spawnPromise;
  assert.equal(res.ok, false, 'spawn killed in flight must return ok: false');
  assert.match(res.error || '', /killed during spawn/i);
  assert.equal(h.ptyManager.info('pty-race-agent'), null, 'killed in-flight spawn must NEVER attach a zombie PTY');
});

// ─── 3c. H1: Duplicate concurrent spawnRemoteAgent must NOT kill live session ───

test('Duplicate spawnRemoteAgent on an already-live virtual PTY fails fast without killing the live remote session', async (t) => {
  const h = createHarness(t, { heartbeatIntervalMs: 0 });
  const status = await h.manager.start({ enabled: true, port: 0, bindHost: '127.0.0.1', publicHost: '127.0.0.1', tlsEnabled: false, encryption: 'auto' });
  const saved = await h.manager.saveMachine({ name: 'DupMac', mode: 'agent', defaultCwd: '/Users/mock' });
  const machineId = saved.machine.id;

  const wsUrl = `ws://127.0.0.1:${status.port}/remote/ws`;
  const client = await connectRawEncryptedWorker(wsUrl, saved.bootstrap.token, 'static');
  t.after(() => { try { client.ws.terminate(); } catch { /* ignore */ } });
  await waitUntil(() => h.manager.gateway.isMachineOnline(machineId), 3000, 'dup mock online');

  const firstPromise = h.manager.spawnRemoteAgent(
    { id: 'pty-dup', cwd: '/Users/mock', remoteCwd: '/Users/mock', command: 'agy', args: [] },
    'antigravity',
    machineId,
    null
  );
  const req1 = await client.nextControl();
  client.sendEnc({
    type: 'rpc.res',
    reqId: req1.reqId,
    ok: true,
    data: { pid: 11111, resolvedCwd: '/Users/mock', sessionId: req1.payload.sessionId }
  });
  assert.equal((await firstPromise).ok, true);

  // Second spawn on the SAME ptyId without killing first must fail fast before sending any RPC
  const second = await h.manager.spawnRemoteAgent(
    { id: 'pty-dup', cwd: '/Users/mock', remoteCwd: '/Users/mock', command: 'agy', args: [] },
    'antigravity',
    machineId,
    null
  );
  assert.equal(second.ok, false);
  assert.match(second.error || '', /pty already exists/i);
  assert.equal(h.manager.gateway.activeSessionCount(machineId), 1, 'live session must remain intact');

  // Verify the original session still delivers output
  client.sendEnc({ type: 'pty.data', ptyId: 'pty-dup', sessionId: req1.payload.sessionId, seq: 1, data: 'STILL_ALIVE' });
  await waitUntil(() => h.ptyManager.tail('pty-dup').includes('STILL_ALIVE'), 2000, 'original session still streaming');
});

// ─── 3d. H5: Backward compatibility with legacy worker (no sessionId, no replace:true) ───

test('RemoteWorkerGateway stays backward-compatible with legacy workers lacking sessionId and replace support', async (t) => {
  const h = createHarness(t, { heartbeatIntervalMs: 0 });
  const status = await h.manager.start({ enabled: true, port: 0, bindHost: '127.0.0.1', publicHost: '127.0.0.1', tlsEnabled: false, encryption: 'auto' });
  const saved = await h.manager.saveMachine({ name: 'LegacyMac', mode: 'agent', defaultCwd: '/Users/mock' });
  const machineId = saved.machine.id;

  const wsUrl = `ws://127.0.0.1:${status.port}/remote/ws`;
  // Mock legacy worker: enc.auth has NO `capabilities`, rejects first spawn with `pty already exists`,
  // and replies without `sessionId` on `rpc.res` / `pty.data`.
  const client = await connectRawEncryptedWorker(wsUrl, saved.bootstrap.token, 'static');
  t.after(() => { try { client.ws.terminate(); } catch { /* ignore */ } });
  await waitUntil(() => h.manager.gateway.isMachineOnline(machineId), 3000, 'legacy mock online');

  const spawnPromise = h.manager.gateway.spawnRemotePty(machineId, {
    ptyId: 'pty-legacy-1',
    agentId: 'legacy-1',
    command: 'agy',
    args: [],
    remoteCwd: '/Users/mock',
    cols: 100,
    rows: 30,
    env: {},
    mdWorkSource: ''
  });

  const req1 = await client.nextControl();
  assert.equal(req1.type, 'pty.spawn');
  // Legacy worker ignores `replace: true` and returns `pty already exists`
  client.sendEnc({ type: 'rpc.res', reqId: req1.reqId, ok: false, error: 'pty already exists: pty-legacy-1' });

  // Gateway must automatically send `pty.kill` and retry `pty.spawn` once
  const killMsg = await client.nextControl();
  assert.equal(killMsg.type, 'pty.kill');
  assert.equal(killMsg.ptyId, 'pty-legacy-1');

  const req2 = await client.nextControl();
  assert.equal(req2.type, 'pty.spawn');
  // Same-tick legacy rpc.res (no sessionId) + legacy pty.data (no sessionId) must be accepted via synchronous onSuccess
  client.sendEnc({ type: 'rpc.res', reqId: req2.reqId, ok: true, data: { pid: 22222, resolvedCwd: '/Users/mock' } });
  client.sendEnc({ type: 'pty.data', ptyId: 'pty-legacy-1', seq: 1, data: 'LEGACY_RECOVERED' });

  const res = await spawnPromise;
  assert.equal(res.ok, true);
  let out = '';
  res.proc.onData((d) => { out += d; });
  assert.equal(out, 'LEGACY_RECOVERED');
});

// ─── 4. Failed remote spawn must NOT pollute hive registry or kill live session on invalid cwd (RT-REMOTE-08 / M3) ───

test('spawnRemoteAgent does not log phantom spawn on failure and invalid remoteCwd does not kill existing live session', async (t) => {
  const h = createHarness(t, { heartbeatIntervalMs: 0 });
  const status = await h.manager.start({ enabled: true, port: 0, bindHost: '127.0.0.1', publicHost: '127.0.0.1', tlsEnabled: false, encryption: 'require' });
  const saved = await h.manager.saveMachine({ name: 'OfflineMac', mode: 'agent', defaultCwd: h.workDir });

  // Pre-seed a stopped agent in registry
  await h.hive.ensureAgent({
    id: 'andy-mac-offline',
    name: 'Andy-MacOffline',
    provider: 'antigravity',
    cwd: h.workDir,
    remoteMachineId: saved.machine.id,
    remoteCwd: h.workDir
  });
  h.hive.setStopped('andy-mac-offline', true);

  const logPath = path.join(h.dir, 'hive', 'log.jsonl');
  const beforeLines = fs.readFileSync(logPath, 'utf8').trim().split(/\r?\n/).length;

  // Part A: offline machine failure does not pollute registry or log.jsonl
  const res = await h.manager.spawnRemoteAgent(
    {
      id: 'pty-andy-mac-offline',
      cwd: h.workDir,
      remoteCwd: h.workDir,
      command: 'agy',
      args: [],
      hive: {
        id: 'andy-mac-offline',
        name: 'Andy-MacOffline',
        provider: 'antigravity',
        cwd: h.workDir,
        remoteMachineId: saved.machine.id,
        remoteCwd: h.workDir
      }
    },
    'antigravity',
    saved.machine.id,
    null
  );

  assert.equal(res.ok, false);
  assert.equal(h.hive.registry().agents['andy-mac-offline'].stopped, true, 'failed remote spawn must leave agent stopped');
  assert.equal(fs.readFileSync(logPath, 'utf8').trim().split(/\r?\n/).length, beforeLines, 'failed offline spawn must NOT append phantom spawn log line');

  // Part B: online real worker with nonexistent remoteCwd must NOT kill existing live session or log phantom spawn
  const credFile = path.join(h.dir, 'cred-cwd.json');
  const worker = h.spawnWorker([
    '--url', `ws://127.0.0.1:${status.port}/remote/ws`,
    '--token', saved.bootstrap.bootstrapToken,
    '--cwd', h.workDir,
    '--pin', saved.bootstrap.pin,
    '--cred-file', credFile
  ]);
  await waitUntil(() => h.manager.gateway.isMachineOnline(saved.machine.id), 8000, 'real worker online');

  const live = await h.manager.spawnRemoteAgent(
    {
      id: 'pty-keep-alive',
      cwd: h.workDir,
      remoteCwd: h.workDir,
      command: process.execPath,
      args: ['-e', 'console.log("KEEP_ALIVE_STARTED"); setInterval(() => console.log("PULSE"), 150);'],
      cols: 100,
      rows: 30
    },
    'antigravity',
    saved.machine.id,
    null
  );
  assert.equal(live.ok, true);
  await waitUntil(() => h.ptyManager.tail('pty-keep-alive').includes('KEEP_ALIVE_STARTED'), 5000, 'live session started');

  // Issue a bad replace spawn with nonexistent remoteCwd directly via gateway.sendRpc / spawnRemotePty
  const missingCwd = path.join(h.dir, 'does-not-exist-subdir');
  const badRes = await h.manager.spawnRemoteAgent(
    {
      id: 'pty-andy-mac-offline',
      cwd: missingCwd,
      remoteCwd: missingCwd,
      command: process.execPath,
      args: ['-e', 'console.log("never")'],
      hive: {
        id: 'andy-mac-offline',
        name: 'Andy-MacOffline',
        provider: 'antigravity',
        cwd: missingCwd,
        remoteMachineId: saved.machine.id,
        remoteCwd: missingCwd
      }
    },
    'antigravity',
    saved.machine.id,
    null
  );
  assert.equal(badRes.ok, false);
  assert.match(badRes.error || '', /does not exist/i);
  assert.equal(h.hive.registry().agents['andy-mac-offline'].stopped, true);
  assert.equal(fs.readFileSync(logPath, 'utf8').trim().split(/\r?\n/).length, beforeLines);

  // Verify an invalid-cwd replace RPC on `pty-keep-alive` fails cleanly WITHOUT killing
  // the existing live session on the worker (worker validates remoteCwd before replacing).
  const node = h.manager.gateway.nodes.get(saved.machine.id);
  const badReplace = await h.manager.gateway.sendRpc(node, 'pty.spawn', {
    ptyId: 'pty-keep-alive',
    agentId: 'keep-alive',
    command: process.execPath,
    args: ['-e', 'console.log("nope")'],
    remoteCwd: missingCwd,
    cols: 100,
    rows: 30,
    env: {},
    mdWorkSource: '',
    replace: true
  }, 5000);
  assert.equal(badReplace.ok, false);
  assert.match(badReplace.error || '', /does not exist/i);
  const probeAfter = await h.manager.gateway.sendRpc(node, 'node.probe', undefined, 5000);
  assert.equal(probeAfter.ok, true);
  assert.ok(
    Array.isArray(probeAfter.data?.activePtyIds) && probeAfter.data.activePtyIds.includes('pty-keep-alive'),
    'worker must keep existing live session alive when replace spawn has invalid remoteCwd'
  );
  await stopChild(worker.child);
});

// ─── 5. Real md-remote-worker.cjs: rapid kill+respawn loop + replace:true orphan recovery ───

test('Real md-remote-worker.cjs survives rapid kill+respawn on the same ptyId and replaces orphaned sessions', async (t) => {
  const h = createHarness(t, { heartbeatIntervalMs: 0 });
  const status = await h.manager.start({ enabled: true, port: 0, bindHost: '127.0.0.1', publicHost: '127.0.0.1', tlsEnabled: false, encryption: 'require' });
  const saved = await h.manager.saveMachine({ name: 'RealWorkerBox', mode: 'agent', defaultCwd: h.workDir });
  const machineId = saved.machine.id;
  const bootstrap = saved.bootstrap;
  const credFile = path.join(h.dir, 'cred-rapid.json');

  const worker = h.spawnWorker([
    '--url', `ws://127.0.0.1:${status.port}/remote/ws`,
    '--token', bootstrap.bootstrapToken,
    '--cwd', h.workDir,
    '--pin', bootstrap.pin,
    '--cred-file', credFile
  ]);
  await waitUntil(() => h.manager.gateway.isMachineOnline(machineId), 8000, 'real worker online');

  const ptyId = 'andy-mac-rapid';
  // Rapid kill + respawn 4 times in a row under the SAME ptyId (reproduces power:resume + manual restart race)
  for (let round = 1; round <= 4; round += 1) {
    if (round > 1) {
      h.ptyManager.kill(ptyId);
    }
    const marker = `ROUND_${round}_READY`;
    const res = await h.manager.spawnRemoteAgent(
      {
        id: ptyId,
        cwd: h.workDir,
        remoteCwd: h.workDir,
        command: process.execPath,
        args: ['-e', `console.log(${JSON.stringify(marker)}); setInterval(() => {}, 10000);`],
        cols: 100,
        rows: 30
      },
      'antigravity',
      machineId,
      null
    );
    assert.equal(res.ok, true, `round ${round} spawn failed: ${res.error}`);
    await waitUntil(
      () => h.ptyManager.tail(ptyId).includes(marker),
      5000,
      `round ${round} stdout (${marker})`
    );
  }

  // Wait briefly to ensure no late stale pty.exit from rounds 1-3 kills round 4
  await new Promise((r) => setTimeout(r, 250));
  assert.ok(h.ptyManager.list().some((p) => p.id === ptyId && p.virtual === true), 'round 4 PTY must still be alive');

  // Simulate host losing track of the PTY (e.g. post-disconnect) while worker still holds `ptyId` in `sessions`:
  // delete directly from host maps without sending pty.kill, then respawn under the SAME ptyId!
  h.ptyManager.sessions.delete(ptyId);
  const replaced = await h.manager.spawnRemoteAgent(
    {
      id: ptyId,
      cwd: h.workDir,
      remoteCwd: h.workDir,
      command: process.execPath,
      args: ['-e', 'console.log("REPLACED_ORPHAN_OK"); setInterval(() => {}, 10000);'],
      cols: 100,
      rows: 30
    },
    'antigravity',
    machineId,
    null
  );
  assert.equal(replaced.ok, true, `respawn over orphaned remote session must succeed via replace:true: ${replaced.error}`);
  await waitUntil(
    () => h.ptyManager.tail(ptyId).includes('REPLACED_ORPHAN_OK'),
    5000,
    'replaced orphan stdout'
  );

  // Also test killRemotePty cleaning up an orphaned remote session when host ptyManager no longer has it
  h.ptyManager.sessions.delete(ptyId);
  assert.equal(h.manager.killRemotePty(machineId, ptyId), true);
  assert.equal(h.manager.gateway.activeSessionCount(machineId), 0);

  await stopChild(worker.child);
});

// ─── 5b. H4: Tier 2/3 'close' drains final crash output before pty.exit ───

test('Real md-remote-worker.cjs flushes final stderr/stdout before pty.exit on fast-crashing commands', async (t) => {
  const h = createHarness(t, { heartbeatIntervalMs: 0 });
  const status = await h.manager.start({ enabled: true, port: 0, bindHost: '127.0.0.1', publicHost: '127.0.0.1', tlsEnabled: false, encryption: 'require' });
  const saved = await h.manager.saveMachine({ name: 'CrashDrainBox', mode: 'agent', defaultCwd: h.workDir });
  const machineId = saved.machine.id;
  const credFile = path.join(h.dir, 'cred-crash.json');

  const worker = h.spawnWorker([
    '--url', `ws://127.0.0.1:${status.port}/remote/ws`,
    '--token', saved.bootstrap.bootstrapToken,
    '--cwd', h.workDir,
    '--pin', saved.bootstrap.pin,
    '--cred-file', credFile
  ]);
  await waitUntil(() => h.manager.gateway.isMachineOnline(machineId), 8000, 'crash-drain worker online');

  let exitInfo = null;
  h.ptyManager.setExitHandler((id, exitCode, info) => {
    if (id === 'pty-crash-drain') exitInfo = { exitCode, tail: info?.tail ?? '' };
  });

  const res = await h.manager.spawnRemoteAgent(
    {
      id: 'pty-crash-drain',
      cwd: h.workDir,
      remoteCwd: h.workDir,
      command: process.execPath,
      args: ['-e', 'process.stderr.write("FATAL_AUTH_EXPIRED_MARKER_991\\n"); process.exit(7);'],
      cols: 100,
      rows: 30
    },
    'antigravity',
    machineId,
    null
  );
  assert.equal(res.ok, true);
  await waitUntil(() => exitInfo !== null, 5000, 'fast-crashing command exit');
  assert.equal(exitInfo.exitCode, 7);
  assert.match(exitInfo.tail, /FATAL_AUTH_EXPIRED_MARKER_991/, 'final stderr must not be dropped by premature exit event');
  await stopChild(worker.child);
});

// ─── 6. Heartbeat / liveness timeout & wake-resume safety (RT-REMOTE-11 / H2) ───

test('RemoteWorkerGateway server heartbeat terminates silent sockets and resetHeartbeatsOnResume prevents false wake disconnects', async (t) => {
  const h = createHarness(t, { heartbeatIntervalMs: 140 });
  const status = await h.manager.start({ enabled: true, port: 0, bindHost: '127.0.0.1', publicHost: '127.0.0.1', tlsEnabled: false, encryption: 'auto' });
  const saved = await h.manager.saveMachine({ name: 'SilentMac', mode: 'agent', defaultCwd: '/Users/mock' });
  const machineId = saved.machine.id;

  const wsUrl = `ws://127.0.0.1:${status.port}/remote/ws`;
  const client = await connectRawEncryptedWorker(wsUrl, saved.bootstrap.token, 'static');
  t.after(() => { try { client.ws.terminate(); } catch { /* ignore */ } });
  await waitUntil(() => h.manager.gateway.isMachineOnline(machineId), 3000, 'silent mock online');

  // Healthy socket survives multiple heartbeat intervals + resume reset
  h.manager.onSystemResume();
  await new Promise((r) => setTimeout(r, 380));
  assert.equal(h.manager.gateway.isMachineOnline(machineId), true, 'responsive socket must stay online across heartbeat intervals');

  // Freeze client socket reads so ws stops answering pings (simulates black-hole NAT / Mac sleep)
  client.ws._socket.pause();
  await waitUntil(() => !h.manager.gateway.isMachineOnline(machineId), 3000, 'gateway heartbeat disconnect');
  assert.equal(h.manager.gateway.isMachineOnline(machineId), false);
});

test('md-remote-worker.cjs disconnects on missed pongs and clamps invalid ping env safely', async (t) => {
  // Minimal HTTP server that accepts WS upgrade and intentionally ignores all client pings (no pong)
  const sockets = new Set();
  const srv = http.createServer((_req, res) => { res.writeHead(404); res.end(); });
  srv.on('upgrade', (req, socket) => {
    const key = req.headers['sec-websocket-key'];
    const accept = crypto.createHash('sha1').update(String(key) + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n'
      + 'Upgrade: websocket\r\n'
      + 'Connection: Upgrade\r\n'
      + `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
    );
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.resume();
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  t.after(async () => {
    for (const s of sockets) { try { s.destroy(); } catch { /* ignore */ } }
    await new Promise((r) => srv.close(r));
  });

  const stderr = [];
  const child = spawn(
    process.execPath,
    [WORKER_SCRIPT, '--url', `ws://127.0.0.1:${port}/remote/ws`, '--token', 'mdr_dummy', '--plain', '--once'],
    {
      windowsHide: true,
      env: { ...process.env, MD_WORKER_PING_INTERVAL_MS: '80', MD_WORKER_PING_TIMEOUT_MS: '220' },
      stdio: ['ignore', 'pipe', 'pipe']
    }
  );
  t.after(() => stopChild(child));
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (c) => stderr.push(c));

  const code = await new Promise((resolve, reject) => {
    const tm = setTimeout(() => reject(new Error(`Worker did not time out on missing pong (stderr=${stderr.join('')})`)), 4000);
    child.once('exit', (c) => { clearTimeout(tm); resolve(c); });
  });
  assert.equal(code, 1);
  assert.match(stderr.join(''), /Ping timeout/i);

  // Encrypted tunnel with healthy ping/pong + invalid `Infinity` env stays online without busy-looping
  const h = createHarness(t, { heartbeatIntervalMs: 120 });
  const status = await h.manager.start({ enabled: true, port: 0, bindHost: '127.0.0.1', publicHost: '127.0.0.1', tlsEnabled: false, encryption: 'require' });
  const saved = await h.manager.saveMachine({ name: 'EncHeartbeatMac', mode: 'agent', defaultCwd: h.workDir });
  const credFile = path.join(h.dir, 'cred-hb.json');
  const encWorker = h.spawnWorker(
    [
      '--url', `ws://127.0.0.1:${status.port}/remote/ws`,
      '--token', saved.bootstrap.bootstrapToken,
      '--cwd', h.workDir,
      '--pin', saved.bootstrap.pin,
      '--cred-file', credFile
    ],
    { MD_WORKER_PING_INTERVAL_MS: 'Infinity', MD_WORKER_PING_TIMEOUT_MS: 'NaN' }
  );
  await waitUntil(() => h.manager.gateway.isMachineOnline(saved.machine.id), 8000, 'encrypted worker online with clamped env');
  await new Promise((r) => setTimeout(r, 350));
  assert.equal(h.manager.gateway.isMachineOnline(saved.machine.id), true, 'encrypted worker stays healthy with clamped ping env');
  await stopChild(encWorker.child);
});

// ─── 7. Worker script syntax + PYTHON_PTY_HELPER non-blocking paste & cleanup invariants (RT-REMOTE-04 / C2 / H3 / M2) ───

test('md-remote-worker.cjs has valid JS syntax and PYTHON_PTY_HELPER enforces non-blocking paste buffering, startup signal safety, and process-group cleanup', () => {
  const chk = spawnSync(process.execPath, ['--check', WORKER_SCRIPT], { encoding: 'utf8', windowsHide: true });
  assert.equal(chk.status, 0, chk.stderr);

  const src = fs.readFileSync(WORKER_SCRIPT, 'utf8');
  assert.match(src, /const WORKER_VERSION = '1\.1\.0';/);
  assert.match(src, /const WORKER_CAPABILITIES = \['pty\.sessionId', 'pty\.replace'\];/);
  assert.match(src, /class _StopHelper\(BaseException\):/);
  assert.match(src, /def _is_transient\(exc\):/);
  assert.match(src, /write_buf = bytearray\(\)/);
  assert.match(src, /wlist = \[master\] if write_buf else \[\]/);
  assert.match(src, /os\.killpg\(proc\.pid, signal\.SIGTERM\)/);
  assert.match(src, /os\.killpg\(proc\.pid, signal\.SIGKILL\)/);
  assert.match(src, /rc = 128 \+ \(-rc\)/);
  assert.match(src, /detached:\s*true/);
  assert.match(src, /child\.stdin\?\.on\('error'/);
  assert.match(src, /child\.stdio\[3\]\?\.on\('error'/);
  assert.match(src, /req\.setTimeout\(15_000/);
  assert.match(src, /if \(activeWs === openedWs\) activeWs = null;/);
  assert.match(src, /if \(activeWs === secureWs\) activeWs = null;/);
});
