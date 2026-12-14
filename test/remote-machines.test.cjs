'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const loadTs = require('./load-ts.cjs');

const { PersistStore } = loadTs('src/main/db.ts');
const { openNodeSqliteDriver } = loadTs('src/main/superagent/sqliteAdapter.ts');
const { SuperAgentRuntime } = loadTs('src/main/superagent/runtime.ts');
const { HiveManager } = loadTs('src/main/hive.ts');
const { HookServer } = loadTs('src/core/hookServer.ts');
const { PtyManager } = loadTs('src/main/pty.ts');
const { RemoteExecutionManager } = loadTs('src/main/remote/manager.ts');
const { buildSshAgentSpawn, parseSshProbeOutput, validateSshHost } = loadTs('src/main/remote/sshDriver.ts');

const ROOT = path.resolve(__dirname, '..');

function killChildTree(child) {
  if (!child || child.exitCode !== null || !child.pid) return;
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: 5000 });
  } else {
    try { child.kill('SIGKILL'); } catch { /* ignore */ }
  }
}

function httpGetText(url) {
  return new Promise((resolve, reject) => {
    http.get(url, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8') }));
    }).on('error', reject);
  });
}

async function waitUntil(pred, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await pred()) return;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`);
}

test('RemoteMachineStore Migration v3 CRUD, token verification, rotation, and bootstrap generation', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-remote-crud-'));
  const store = new PersistStore(path.join(dir, 'harness.db'), openNodeSqliteDriver);
  store.open();
  const hive = new HiveManager(() => dir);
  const ptyManager = new PtyManager();
  const manager = new RemoteExecutionManager({
    getDb: () => store.driver,
    getKv: (k) => store.getKv(k),
    setKv: (k, v) => store.setKv(k, v),
    getHive: () => hive,
    getPtyManager: () => ptyManager,
    getLocalAnchorCwd: () => dir,
    getWorkEndpoint: () => 'http://127.0.0.1:45678',
    getWorkToken: () => 'test-work-token',
    handleWorkRpc: async () => ({ status: 200, body: { ok: true } }),
    resolveResourcePath: (f) => path.join(ROOT, 'resources', f)
  });

  t.after(async () => {
    await manager.stop();
    store.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  });

  await manager.start({ enabled: true, port: 0, bindHost: '127.0.0.1', publicHost: '127.0.0.1' });

  // Save Scheme A SSH machine
  const sshSaved = await manager.saveMachine({
    name: 'Linux-DevBox',
    mode: 'ssh',
    sshHost: 'ubuntu@192.168.1.50',
    sshPort: 2222,
    sshIdentityFile: '~/.ssh/id_ed25519',
    keepaliveMode: 'tmux',
    defaultCwd: '/home/ubuntu/app'
  });
  assert.equal(sshSaved.machine.mode, 'ssh');
  assert.equal(sshSaved.machine.sshPort, 2222);
  assert.equal(sshSaved.machine.keepaliveMode, 'tmux');
  assert.equal(sshSaved.bootstrap, undefined);

  // Save Scheme B Agent machine (No-SSH)
  const agentSaved = await manager.saveMachine({
    name: 'Win-NoSSH-GPU',
    mode: 'agent',
    defaultCwd: 'C:\\work\\repo'
  });
  assert.equal(agentSaved.machine.mode, 'agent');
  assert.ok(agentSaved.bootstrap, 'Scheme B agent machine must return bootstrap info');
  assert.match(agentSaved.bootstrap.powershellCommand, /irm "http:\/\/127\.0\.0\.1:\d+\/remote\/worker\.cjs"/);
  assert.match(agentSaved.bootstrap.bashCommand, /curl -fsSL "http:\/\/127\.0\.0\.1:\d+\/remote\/worker\.cjs"/);
  assert.ok(agentSaved.bootstrap.token.startsWith('mdr_'));

  // Token verification + rotation
  const verified = manager.store.verifyToken(agentSaved.bootstrap.token);
  assert.equal(verified?.id, agentSaved.machine.id);
  assert.equal(manager.store.verifyToken('wrong-token'), null);

  const rotated = manager.rotateToken(agentSaved.machine.id);
  assert.notEqual(rotated.token, agentSaved.bootstrap.token);
  assert.equal(manager.store.verifyToken(agentSaved.bootstrap.token), null, 'old token must be invalidated');
  assert.equal(manager.store.verifyToken(rotated.token)?.id, agentSaved.machine.id);

  assert.equal(manager.listMachines().length, 2);
  assert.equal(manager.deleteMachine(sshSaved.machine.id), true);
  assert.equal(manager.listMachines().length, 1);
});

test('Scheme B End-to-End: real md-remote-worker.cjs connects without SSH, runs virtual PTY, and tunnels md-work report + Hive mail + HookServer', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-remote-e2e-'));
  const remoteWorkDir = path.join(dir, 'remote-workspace');
  fs.mkdirSync(remoteWorkDir, { recursive: true });

  const store = new PersistStore(path.join(dir, 'harness.db'), openNodeSqliteDriver);
  store.open();

  const hive = new HiveManager(() => dir);
  await hive.ensureAgent({ id: 'god', name: 'Orchestrator', isGod: true, provider: 'claude', cwd: dir });

  const hookEvents = [];
  const hookServer = new HookServer(
    hive,
    () => ({ isDestroyed: () => false, send: () => {} }),
    () => ({ defaultCommand: 'claude', autoMode: true }),
    undefined,
    undefined,
    undefined,
    (agentId, event, _msg, tool) => {
      hookEvents.push({ agentId, event, tool });
    }
  );

  const ptyManager = new PtyManager();
  const superagent = new SuperAgentRuntime({
    getDb: () => store.driver,
    getHiveRoot: () => hive.root(),
    getKv: (k) => store.getKv(k),
    setKv: (k, v) => store.setKv(k, v),
    onHiveMailSend: (msg) => {
      const sent = hive.send({ to: msg.to, act: msg.act, subject: msg.subject, body: msg.body }, msg.from);
      return { ok: true, id: sent.id };
    },
    onHiveMailInbox: (workerId, drain) => {
      const messages = hive.inbox(workerId);
      if (drain && messages.length > 0) {
        hive.settleInbox(workerId, Number.POSITIVE_INFINITY, new Set(messages.map((m) => m.id)));
      }
      return { ok: true, messages };
    },
    onRemoteHook: (payload) => hookServer.ingestRemoteHook(payload),
    dispatchWorker: () => ({ workerId: 'remote-w1', engine: 'custom' })
  });

  const manager = new RemoteExecutionManager({
    getDb: () => store.driver,
    getKv: (k) => store.getKv(k),
    setKv: (k, v) => store.setKv(k, v),
    getHive: () => hive,
    getPtyManager: () => ptyManager,
    getLocalAnchorCwd: () => dir,
    getWorkEndpoint: () => superagent.endpoint,
    getWorkToken: () => superagent.token,
    handleWorkRpc: (method, pathname, body) => superagent.handleWorkRpc(method, pathname, body),
    resolveResourcePath: (f) => path.join(ROOT, 'resources', f)
  });

  let daemonProc = null;
  t.after(async () => {
    ptyManager.killAll();
    killChildTree(daemonProc);
    if (daemonProc && daemonProc.exitCode === null) {
      await new Promise((r) => { const tm = setTimeout(r, 1500); daemonProc.once('exit', () => { clearTimeout(tm); r(); }); });
    }
    await manager.stop();
    await superagent.stop();
    try { await hive.dropCommits(); } catch {}
    store.close();
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 120 }); } catch {}
  });

  await superagent.start(0);
  const gwStatus = await manager.start({ enabled: true, port: 0, bindHost: '127.0.0.1', publicHost: '127.0.0.1' });
  assert.equal(gwStatus.running, true);

  // 1) Verify GET /remote/worker.cjs serves zero-dependency script
  const fetched = await httpGetText(gwStatus.scriptUrl);
  assert.equal(fetched.status, 200);
  assert.match(fetched.text, /md-remote-worker\.cjs/);

  // 2) Create a Scheme B No-SSH machine
  const { machine, bootstrap } = await manager.saveMachine({
    name: 'NoSSH-TestBox',
    mode: 'agent',
    defaultCwd: remoteWorkDir
  });
  assert.equal(machine.status, 'offline');

  // 3) Launch REAL resources/md-remote-worker.cjs connecting outbound over WebSocket
  const daemonStderr = [];
  daemonProc = spawn(
    process.execPath,
    [path.join(ROOT, 'resources', 'md-remote-worker.cjs'), '--url', bootstrap.wsUrl, '--token', bootstrap.token, '--cwd', remoteWorkDir, '--once'],
    { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }
  );
  daemonProc.stderr.setEncoding('utf8');
  daemonProc.stderr.on('data', (c) => daemonStderr.push(c));

  await waitUntil(
    () => {
      const v = manager.getMachineView(machine.id);
      return v?.status === 'online' && Boolean(v.platform);
    },
    10_000,
    `daemon online + hello (stderr=${daemonStderr.join('')})`
  );

  const onlineView = manager.getMachineView(machine.id);
  assert.equal(onlineView.status, 'online');
  assert.equal(onlineView.platform, process.platform);
  assert.ok(onlineView.hostname);

  // 4) Live probe RPC over WebSocket
  const probeRes = await manager.probeMachine(machine.id);
  assert.equal(probeRes.probe.ok, true);
  assert.equal(probeRes.probe.platform, process.platform);

  // 5) Seed a Super-Agent ticket + assignment via real ingress + router flush so md-work report updates SQLite & Outbox
  const ing = superagent.ingress.ingest({
    channel: 'cli',
    externalRef: 'remote-thread-1',
    text: 'Run remote diagnostics',
    immediate: true
  });
  const fl = await superagent.router.flushThread(ing.thread.threadId);
  assert.equal(fl.action, 'dispatched');
  const ticketId = fl.ticketId;
  const assignmentId = fl.assignmentId;

  // 6) Write a tiny remote worker script that tests interactive stdin/stdout AND runs md-work report / mail / hook!
  const workerScript = path.join(remoteWorkDir, 'fake-remote-cli.cjs');
  fs.writeFileSync(workerScript, `
'use strict';
const { spawnSync } = require('node:child_process');
const mdWork = process.env.MD_WORK_CLI;
console.log('REMOTE_READY:' + process.cwd());

const r1 = spawnSync(process.execPath, [mdWork, 'report', '--state', 'ready', '--summary', 'Remote job finished', '--reply', 'Done on remote'], { encoding: 'utf8', env: process.env });
console.log('REPORT_EXIT:' + r1.status);

const r2 = spawnSync(process.execPath, [mdWork, 'mail', 'send', '--to', 'god', '--act', 'inform', '--subject', 'Remote note', '--body', 'Hello from node'], { encoding: 'utf8', env: process.env });
console.log('MAIL_EXIT:' + r2.status);

const r3 = spawnSync(process.execPath, [mdWork, 'hook', 'PreToolUse'], {
  input: JSON.stringify({ toolName: 'bash', toolInput: { command: 'echo ok' } }),
  encoding: 'utf8',
  env: process.env
});
console.log('HOOK_EXIT:' + r3.status);

process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  const s = chunk.trim();
  if (s) console.log('ECHO:' + s);
});
setInterval(() => {}, 1000);
`, 'utf8');

  const ptyId = 'pty-remote-w1';
  const spawnRes = await manager.spawnRemoteAgent(
    {
      id: ptyId,
      cwd: remoteWorkDir,
      command: process.execPath,
      args: [workerScript],
      cols: 100,
      rows: 30,
      env: {
        MD_TICKET_ID: ticketId,
        MD_ASSIGNMENT_ID: assignmentId,
        MD_THREAD_ID: ing.thread.threadId
      },
      hive: { id: 'remote-w1', name: 'Remote Worker 1', provider: 'custom', cwd: remoteWorkDir }
    },
    'custom',
    machine.id,
    null
  );
  assert.equal(spawnRes.ok, true, spawnRes.error);

  // Wait for remote worker startup + tunneled RPC completions
  await waitUntil(() => ptyManager.tail(ptyId).includes('HOOK_EXIT:0'), 10_000, `remote worker output: ${ptyManager.tail(ptyId)}`);
  assert.match(ptyManager.tail(ptyId), /REPORT_EXIT:0/);
  assert.match(ptyManager.tail(ptyId), /MAIL_EXIT:0/);

  // Test bidirectional PTY write + resize across WebSocket (`\r` submits on real ConPTY/TTY and translates to `\n` on pipe fallback)
  assert.equal(ptyManager.resize(ptyId, 120, 40).ok, true);
  assert.equal(ptyManager.write(ptyId, 'PING_FROM_CONTROL_PLANE\r').ok, true);
  await waitUntil(() => ptyManager.tail(ptyId).includes('ECHO:PING_FROM_CONTROL_PLANE'), 5_000, `bidirectional PTY echo (tail=${JSON.stringify(ptyManager.tail(ptyId))})`);

  // Verify Super-Agent SQLite ticket & outbox were updated via WebSocket tunnel
  const updatedTicket = superagent.router.getTicket(ticketId);
  assert.equal(updatedTicket.status, 'done');
  assert.equal(updatedTicket.resultSummary, 'Remote job finished');
  const outboxRows = superagent.outbox.list({ ticketId });
  assert.ok(outboxRows.some((r) => r.body === 'Done on remote'));

  // Verify Hive Mail arrived in God's inbox
  const godInbox = hive.inbox('god');
  assert.ok(godInbox.some((m) => m.subject === 'Remote note' && m.body === 'Hello from node'));

  // Verify HookServer ingested PreToolUse from remote worker
  assert.ok(hookEvents.some((e) => e.agentId === 'remote-w1' && e.event === 'PreToolUse' && e.tool === 'bash'));

  // Verify virtual PTY kill works cleanly without touching local OS PIDs
  assert.equal(ptyManager.kill(ptyId).ok, true);
  assert.equal(ptyManager.info(ptyId), null);
});

test('Scheme A SSH spawn builder, option-injection defense, probe parser, and HTTP /work/* tunnel', async (t) => {
  // 1) Option-injection defense
  assert.throws(() => validateSshHost('-oProxyCommand=evil'), /Unsafe SSH host/);
  assert.throws(() => validateSshHost('host with spaces'), /Invalid SSH host/);
  assert.equal(validateSshHost('ubuntu@192.168.1.50'), 'ubuntu@192.168.1.50');

  // 2) SSH spawn command & reverse tunnel generation with multi-line prompt + tmux
  const plan = buildSshAgentSpawn({
    machine: {
      id: 'rm_ssh1',
      name: 'BuildBox',
      mode: 'ssh',
      enabled: true,
      sshHost: 'dev@10.0.0.8',
      sshPort: 2222,
      sshIdentityFile: '~/.ssh/id_ed25519',
      sshExtraArgs: '-J bastion',
      keepaliveMode: 'tmux',
      tokenHash: null,
      defaultCwd: '/srv/app',
      tags: [],
      platform: 'linux',
      arch: 'x64',
      hostname: 'buildbox',
      detectedClis: ['omp', 'claude'],
      lastSeenAt: null,
      lastError: null,
      createdAt: 0,
      updatedAt: 0
    },
    agentId: 'ssh-w1',
    remoteCwd: '/srv/app',
    command: 'omp',
    args: ['--auto-approve', '--append-system-prompt', 'Line 1 "quoted"\nLine 2 (parens) $VAR'],
    env: { FOO: 'bar' },
    localWorkPort: 45123,
    workToken: 'tok-xyz',
    mdWorkSource: '// md-work',
    hookFiles: [{ relPath: 'omp-http-bridge.mjs', content: 'export default () => {};', argFlag: '-e' }],
    remoteTunnelPort: 46001
  });
  assert.equal(plan.command, 'ssh');
  assert.ok(plan.args.includes('-tt'));
  assert.ok(plan.args.includes('-R'));
  assert.ok(plan.args.includes('127.0.0.1:46001:127.0.0.1:45123'));
  assert.ok(plan.args.includes('-p'));
  assert.ok(plan.args.includes('2222'));
  assert.ok(plan.args.includes('-J'));
  assert.ok(plan.args.includes('bastion'));
  assert.equal(plan.args[plan.args.length - 2], 'dev@10.0.0.8');

  // Decode base64 payload from remoteCmd and verify multi-line prompt survived intact
  const remoteCmd = plan.args[plan.args.length - 1];
  const b64Matches = [...remoteCmd.matchAll(/"([A-Za-z0-9+/=]{20,})"/g)];
  assert.ok(b64Matches.length >= 1);
  const decoded = JSON.parse(Buffer.from(b64Matches[b64Matches.length - 1][1], 'base64').toString('utf8'));
  assert.equal(decoded.useTmux, true);
  assert.equal(decoded.workEndpoint, 'http://127.0.0.1:46001');
  assert.equal(decoded.args[2], 'Line 1 "quoted"\nLine 2 (parens) $VAR');
  assert.equal(decoded.hookFiles[0].argFlag, '-e');

  // 3) Probe parser ignores MOTD chatter
  const parsed = parseSshProbeOutput('Welcome to Ubuntu 24.04!\n__MD_PROBE__{"platform":"linux","arch":"x64","hostname":"dev1","detectedClis":["omp","claude"]}\n');
  assert.deepEqual(parsed, {
    platform: 'linux',
    arch: 'x64',
    hostname: 'dev1',
    defaultCwd: undefined,
    detectedClis: ['omp', 'claude']
  });

  // 4) Direct HTTP /work/* roundtrip via md-work.cjs (exact path exercised over SSH -R tunnel)
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-remote-ssh-http-'));
  const store = new PersistStore(path.join(dir, 'harness.db'), openNodeSqliteDriver);
  store.open();
  const hive = new HiveManager(() => dir);
  await hive.ensureAgent({ id: 'god', name: 'Orchestrator', isGod: true, provider: 'claude', cwd: dir });
  await hive.ensureAgent({ id: 'ssh-w1', name: 'SSH Worker', provider: 'omp', cwd: '/srv/app', remoteMachineId: 'rm_ssh1', remoteCwd: '/srv/app' });
  assert.equal(hive.registry().agents['ssh-w1'].cwdValid, true, 'remote agent cwdValid must be true even when path is POSIX on Windows');

  const superagent = new SuperAgentRuntime({
    getDb: () => store.driver,
    getHiveRoot: () => hive.root(),
    onHiveMailSend: (msg) => {
      const sent = hive.send({ to: msg.to, act: msg.act, subject: msg.subject, body: msg.body }, msg.from);
      return { ok: true, id: sent.id };
    },
    onHiveMailInbox: (workerId, drain) => {
      const messages = hive.inbox(workerId);
      if (drain && messages.length > 0) {
        hive.settleInbox(workerId, Number.POSITIVE_INFINITY, new Set(messages.map((m) => m.id)));
      }
      return { ok: true, messages };
    }
  });
  t.after(async () => {
    await superagent.stop();
    store.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  });
  const { endpoint } = await superagent.start(0);

  // Send mail to ssh-w1, then fetch & drain via md-work.cjs mail inbox --drain
  hive.send({ to: 'ssh-w1', act: 'request', subject: 'Build release', body: 'Run build on Linux' }, 'god');
  const inboxRes = await new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [path.join(ROOT, 'resources', 'md-work.cjs'), 'mail', 'inbox', '--drain'],
      {
        windowsHide: true,
        env: { ...process.env, MD_WORK_ENDPOINT: endpoint, MD_WORK_TOKEN: superagent.token, MD_WORKER_ID: 'ssh-w1' },
        stdio: ['ignore', 'pipe', 'pipe']
      }
    );
    let out = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (d) => { out += d; });
    child.once('error', reject);
    child.once('close', (code) => resolve({ code, out }));
  });
  assert.equal(inboxRes.code, 0);
  const inboxJson = JSON.parse(inboxRes.out);
  assert.equal(inboxJson.ok, true);
  assert.equal(inboxJson.messages.length, 1);
  assert.equal(inboxJson.messages[0].subject, 'Build release');
  assert.equal(hive.inbox('ssh-w1').length, 0, 'mail inbox --drain must settle messages on control plane');
});
