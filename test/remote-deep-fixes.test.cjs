'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const loadTs = require('./load-ts.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
const {
  RemoteExecutionManager,
  buildRemoteHooksForProvider,
  defaultResolveResource
} = loadTs('src/main/remote/manager.ts');
const {
  REMOTE_SSH_WS_GIT_SCRIPT,
  buildInteractiveSshTerminalArgs,
  buildRemotePosixPathBootstrap,
  buildSshAgentSpawn,
  buildSshBaseArgs
} = loadTs('src/main/remote/sshDriver.ts');
const { createWorkspaceGitRouter } = loadTs('src/main/remote/workspaceGitRouter.ts');
const {
  isRemoteCliDetected,
  resolveRemoteSpawnTarget
} = loadTs('src/main/remote/remoteSpawnValidator.ts');
const { openNodeSqliteDriver } = loadTs('src/main/superagent/sqliteAdapter.ts');
const { PersistStore } = loadTs('src/main/db.ts');

function killChildTree(child) {
  if (!child || child.exitCode !== null || !child.pid) return;
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: 5000 });
  } else {
    try { child.kill('SIGKILL'); } catch { /* ignore */ }
  }
}

function makeTempGitRepo(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-remote-git-'));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } });
  spawnSync('git', ['init', '-b', 'main'], { cwd: dir, windowsHide: true });
  spawnSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, windowsHide: true });
  spawnSync('git', ['config', 'user.name', 'Test User'], { cwd: dir, windowsHide: true });
  fs.writeFileSync(path.join(dir, 'README.md'), '# hello\n', 'utf8');
  spawnSync('git', ['add', 'README.md'], { cwd: dir, windowsHide: true });
  spawnSync('git', ['commit', '-m', 'initial commit'], { cwd: dir, windowsHide: true });
  fs.writeFileSync(path.join(dir, 'README.md'), '# hello updated\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'staged.txt'), 'staged\n', 'utf8');
  spawnSync('git', ['add', 'staged.txt'], { cwd: dir, windowsHide: true });
  fs.writeFileSync(path.join(dir, 'untracked.txt'), 'new\n', 'utf8');
  return dir;
}

// ─── 1. Live C:\home / C:\ POSIX Path Non-Localization Bug ──────────────────

test('HiveManager.ensureAgent preserves remote POSIX cwd (/home, /) verbatim on Windows without expandTilde corruption', async (t) => {
  const hiveHome = fs.mkdtempSync(path.join(os.tmpdir(), 'md-remote-posix-hive-'));
  t.after(() => { try { fs.rmSync(hiveHome, { recursive: true, force: true }); } catch { /* ignore */ } });

  const hive = new HiveManager(() => hiveHome);
  await hive.ensureAgent({
    id: 'meredith-remote',
    name: 'Meredith',
    provider: 'claude',
    cwd: '/home',
    remoteMachineId: 'ssh-linux-1',
    remoteCwd: '/home'
  });
  await hive.ensureAgent({
    id: 'jim-remote-root',
    name: 'Jim',
    provider: 'pi',
    cwd: '/',
    remoteMachineId: 'ssh-linux-1',
    remoteCwd: '/'
  });

  const reg = hive.registry();
  assert.equal(reg.agents['meredith-remote'].cwd, '/home');
  assert.equal(reg.agents['meredith-remote'].remoteCwd, '/home');
  assert.equal(reg.agents['meredith-remote'].cwdValid, true);
  assert.equal(reg.agents['jim-remote-root'].cwd, '/');
  assert.equal(reg.agents['jim-remote-root'].remoteCwd, '/');
  assert.equal(reg.agents['jim-remote-root'].cwdValid, true);
  assert.ok(!/^[A-Za-z]:/.test(reg.agents['meredith-remote'].cwd), 'remote POSIX cwd must never be rewritten to Windows drive');
  assert.ok(!/^[A-Za-z]:/.test(reg.agents['jim-remote-root'].cwd), 'remote root `/` must never become C:\\');
});

// ─── 2. Fail-Closed Workspace Git Router & SSH Git Script ───────────────────

test('createWorkspaceGitRouter routes remote git ops strictly to remote and never falls back locally', async () => {
  let localCalls = 0;
  const remoteCalls = [];
  const router = createWorkspaceGitRouter(
    {
      isRepo: async () => { localCalls += 1; return true; },
      getBranch: async () => { localCalls += 1; return { current: 'local', detached: false }; },
      getStatus: async () => { localCalls += 1; return { staged: [], unstaged: [], untracked: [] }; },
      getLog: async () => { localCalls += 1; return []; },
      getBranches: async () => { localCalls += 1; return { local: ['local'], remote: [], current: 'local' }; },
      getAheadBehind: async () => { localCalls += 1; return { ahead: 0, behind: 0, upstream: null }; }
    },
    {
      workspaceGitIsRepo: async (m, cwd) => { remoteCalls.push(['isRepo', m, cwd]); return true; },
      workspaceGitBranch: async (m, cwd) => { remoteCalls.push(['branch', m, cwd]); return { current: 'feat/remote', detached: false }; },
      workspaceGitStatus: async (m, cwd) => { remoteCalls.push(['status', m, cwd]); return { staged: [], unstaged: [], untracked: ['a.txt'] }; },
      workspaceGitLog: async (m, cwd, n) => { remoteCalls.push(['log', m, cwd, n]); return []; },
      workspaceGitBranches: async (m, cwd) => { remoteCalls.push(['branches', m, cwd]); return { local: ['feat/remote'], remote: [], current: 'feat/remote' }; },
      workspaceGitAheadBehind: async (m, cwd) => { remoteCalls.push(['aheadBehind', m, cwd]); return { ahead: 2, behind: 1, upstream: 'origin/feat/remote' }; }
    }
  );

  assert.equal(await router.isRepo('/srv/app', 'm-1'), true);
  assert.deepEqual(await router.getBranch('/srv/app', 'm-1'), { current: 'feat/remote', detached: false });
  assert.deepEqual(await router.getStatus('/srv/app', 'm-1'), { staged: [], unstaged: [], untracked: ['a.txt'] });
  assert.deepEqual(await router.getLog('/srv/app', 25, 'm-1'), []);
  assert.deepEqual(await router.getBranches('/srv/app', 'm-1'), { local: ['feat/remote'], remote: [], current: 'feat/remote' });
  assert.deepEqual(await router.getAheadBehind('/srv/app', 'm-1'), { ahead: 2, behind: 1, upstream: 'origin/feat/remote' });
  assert.equal(localCalls, 0, 'local git must never be invoked when remoteMachineId is set');
  assert.equal(remoteCalls.length, 6);
});

test('REMOTE_SSH_WS_GIT_SCRIPT executes cleanly against a real git repo for all 6 read-only ops', (t) => {
  const repoDir = makeTempGitRepo(t);
  const runOp = (op, payload) => {
    const b64 = Buffer.from(JSON.stringify({ op, payload }), 'utf8').toString('base64');
    const r = spawnSync(process.execPath, ['-e', REMOTE_SSH_WS_GIT_SCRIPT, b64], {
      encoding: 'utf8',
      windowsHide: true
    });
    assert.equal(r.status, 0, `op ${op} exited ${r.status}: ${r.stderr}`);
    const marker = '__MD_WS_GIT__';
    const idx = r.stdout.lastIndexOf(marker);
    assert.ok(idx >= 0, `marker missing for ${op}: ${r.stdout}`);
    return JSON.parse(r.stdout.slice(idx + marker.length).trim());
  };

  assert.equal(runOp('git.wsIsRepo', { cwd: repoDir }).isRepo, true);
  assert.equal(runOp('git.wsBranch', { cwd: repoDir }).current, 'main');
  const st = runOp('git.wsStatus', { cwd: repoDir });
  assert.equal(st.ok, true);
  assert.ok(st.staged.some((e) => e.path === 'staged.txt'));
  assert.ok(st.unstaged.some((e) => e.path === 'README.md'));
  assert.ok(st.untracked.includes('untracked.txt'));
  const log = runOp('git.wsLog', { cwd: repoDir, n: 10 });
  assert.equal(log.ok, true);
  assert.equal(log.commits.length, 1);
  assert.equal(log.commits[0].subject, 'initial commit');
  const br = runOp('git.wsBranches', { cwd: repoDir });
  assert.equal(br.ok, true);
  assert.ok(br.local.includes('main'));
  const ab = runOp('git.wsAheadBehind', { cwd: repoDir });
  assert.equal(ab.ok, true);
  assert.equal(ab.upstream, null);
});

// ─── 3. Unified Remote Spawn Validation ─────────────────────────────────────

test('resolveRemoteSpawnTarget and isRemoteCliDetected validate remote paths & CLIs without host FS/PATH', () => {
  const sshMachine = {
    id: 'm-ssh',
    name: 'Prod Linux',
    mode: 'ssh',
    enabled: true,
    defaultCwd: '/srv/default',
    detectedClis: ['pi', 'claude', 'omp']
  };
  const disabledMachine = { ...sshMachine, id: 'm-off', name: 'Disabled', enabled: false };
  const lookup = (q) => (q === 'm-ssh' || q === 'Prod Linux' ? sshMachine : q === 'm-off' ? disabledMachine : null);

  // Explicit remote target preserves POSIX path verbatim
  const r1 = resolveRemoteSpawnTarget({ rawRemoteMachineId: 'Prod Linux', rawCwd: '/opt/app' }, lookup);
  assert.equal(r1.isRemote, true);
  assert.equal(r1.ok, true);
  assert.equal(r1.remoteCwd, '/opt/app');

  // Inherited from remote clone source
  const r2 = resolveRemoteSpawnTarget({ cloneRemoteMachineId: 'm-ssh', cloneRemoteCwd: '/home/dev/repo' }, lookup);
  assert.equal(r2.isRemote, true);
  assert.equal(r2.ok, true);
  assert.equal(r2.remoteCwd, '/home/dev/repo');

  // Missing or disabled machine fails cleanly
  const r3 = resolveRemoteSpawnTarget({ rawRemoteMachineId: 'ghost' }, lookup);
  assert.equal(r3.isRemote, true);
  assert.equal(r3.ok, false);
  const r4 = resolveRemoteSpawnTarget({ rawRemoteMachineId: 'm-off' }, lookup);
  assert.equal(r4.isRemote, true);
  assert.equal(r4.ok, false);

  // Local target returns isRemote: false
  assert.deepEqual(resolveRemoteSpawnTarget({ rawCwd: 'C:\\local\\repo' }, lookup), { isRemote: false });

  // Remote CLI checks
  assert.equal(isRemoteCliDetected('pi', sshMachine.detectedClis).allowed, true);
  assert.equal(isRemoteCliDetected('oh-my-pi', sshMachine.detectedClis).allowed, true);
  assert.equal(isRemoteCliDetected('codex', sshMachine.detectedClis).allowed, false);
  assert.equal(isRemoteCliDetected('codex', []).allowed, true);
  assert.equal(isRemoteCliDetected('codex', []).unprobed, true);
});

// ─── 4. SSH Resume, deleteMachine PTY kill, Bootstrap SSH Refusal, noteSshExit

test('SSH spawn resume returns resumeNotFound=remote, deleteMachine kills SSH PTYs, getBootstrap rejects SSH, noteSshExit updates error status', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-remote-mgr-'));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } });
  const persist = new PersistStore(path.join(dir, 'test.db'), openNodeSqliteDriver);
  persist.open();
  t.after(() => persist.close());

  const killedPtys = [];
  const fakePtyManager = {
    isCommandAvailable: () => true,
    spawn: () => ({ ok: true }),
    kill: (id) => { killedPtys.push(id); },
    gridFor: () => ({ cols: 100, rows: 30 })
  };
  const fakeHive = { enabled: () => false, ensureAgent: async () => ({}) };

  const mgr = new RemoteExecutionManager({
    getDb: () => persist.driver,
    getDataDir: () => dir,
    getHive: () => fakeHive,
    getPtyManager: () => fakePtyManager,
    getLocalAnchorCwd: () => dir,
    getWorkEndpoint: () => 'http://127.0.0.1:41234',
    getWorkToken: () => 'tok-test',
    handleWorkRpc: async () => ({ status: 200, body: { ok: true } })
  });

  const { machine: sshM } = await mgr.saveMachine({
    name: 'SSH Box',
    mode: 'ssh',
    sshHost: 'dev@10.0.0.5',
    sshPort: 2222,
    defaultCwd: '/srv/work'
  });

  // SSH refuses getBootstrap & rotateToken
  assert.throws(() => mgr.getBootstrap(sshM.id), /SSH mode/);
  assert.throws(() => mgr.rotateToken(sshM.id), /SSH mode/);

  // Interactive SSH terminal spec excludes BatchMode=yes, includes -t and -p
  const openSpec = mgr.getInteractiveSshOpenSpec(sshM.id, '/srv/work/sub dir');
  assert.equal(openSpec.ok, true);
  assert.equal(openSpec.args[0], '-t');
  assert.ok(!openSpec.args.includes('BatchMode=yes'));
  assert.ok(openSpec.args.includes('-p'));
  assert.ok(openSpec.args.includes('2222'));

  // Spawn SSH with resume: true explicitly returns resumed: false, resumeNotFound: 'remote'
  const spawnRes = await mgr.spawnRemoteAgent(
    { id: 'pty-ssh-1', cwd: '/srv/work', command: 'claude', args: [], resume: true },
    'claude',
    sshM.id,
    null
  );
  assert.equal(spawnRes.ok, true);
  assert.equal(spawnRes.resumed, false);
  assert.equal(spawnRes.resumeNotFound, 'remote');
  assert.equal(mgr.getMachineView(sshM.id).activeSessionCount, 1);

  // Abnormal SSH exit immediately transitions machine status to error
  mgr.noteSshExit(sshM.id, 'pty-ssh-1', 255);
  const viewAfterCrash = mgr.getMachineView(sshM.id);
  assert.equal(viewAfterCrash.activeSessionCount, 0);
  assert.equal(viewAfterCrash.status, 'error');
  assert.match(viewAfterCrash.lastError || '', /255/);

  // Spawn another SSH session and verify deleteMachine terminates it
  await mgr.spawnRemoteAgent(
    { id: 'pty-ssh-2', cwd: '/srv/work', command: 'claude', args: [] },
    'claude',
    sshM.id,
    null
  );
  assert.equal(mgr.deleteMachine(sshM.id), true);
  assert.deepEqual(killedPtys, ['pty-ssh-2']);
});

// ─── 5. Multi-Engine Remote Hooks & HAG-27 pi Protection ────────────────────

test('buildRemoteHooksForProvider materializes isolated hooks for codex, opencode, gemini while preserving pi protection', () => {
  const codex = buildRemoteHooksForProvider('codex', 'hello codex');
  assert.equal(codex.hookFiles.length, 1);
  assert.equal(codex.hookFiles[0].relPath, 'codex-home/hooks.json');
  assert.equal(codex.hookFiles[0].envDirVar, 'CODEX_HOME');
  assert.ok(codex.extraCliArgs.includes('--dangerously-bypass-hook-trust'));

  const opencode = buildRemoteHooksForProvider('opencode', 'hello opencode');
  assert.equal(opencode.hookFiles.length, 2);
  assert.equal(opencode.hookFiles[0].relPath, 'opencode-config/plugins/hive-bridge.js');
  assert.equal(opencode.hookFiles[0].envDirVar, 'OPENCODE_CONFIG_DIR');
  assert.equal(opencode.hookFiles[0].envDirUp, 1);
  assert.equal(opencode.hookFiles[1].relPath, 'opencode-config/plugin/hive-bridge.js');
  assert.match(opencode.hookFiles[0].content, /\/work\/hook/);

  const gemini = buildRemoteHooksForProvider('gemini', 'hello gemini');
  assert.equal(gemini.hookFiles.length, 1);
  assert.equal(gemini.hookFiles[0].relPath, 'gemini-hive/system-settings.json');
  assert.equal(gemini.hookFiles[0].envVar, 'GEMINI_CLI_SYSTEM_SETTINGS_PATH');
  assert.match(gemini.hookFiles[0].content, /hooksConfig/);

  // HAG-27 regression guard: pi uses -e pi-http-bridge.mjs and NEVER overrides PI_CODING_AGENT_DIR
  const pi = buildRemoteHooksForProvider('pi', 'hello pi');
  assert.equal(pi.hookFiles.length, 1);
  assert.equal(pi.hookFiles[0].relPath, 'pi-http-bridge.mjs');
  assert.equal(pi.hookFiles[0].argFlag, '-e');
  assert.equal(pi.hookFiles[0].envVar, undefined);
  assert.equal(pi.hookFiles[0].envDirVar, undefined);
  assert.ok(!pi.extraCliArgs.includes('--approve'));
});

// ─── 6. SSH BatchMode, nvm/mise/asdf/fnm PATH & defaultResolveResource ──────

test('SSH base args enforce BatchMode=yes, PATH bootstrap covers nvm/mise/asdf/fnm, and defaultResolveResource works outside repo cwd', () => {
  const base = buildSshBaseArgs({ sshPort: 22, sshIdentityFile: null, sshExtraArgs: null });
  assert.equal(base[0], '-o');
  assert.equal(base[1], 'BatchMode=yes');

  const pathBoot = buildRemotePosixPathBootstrap();
  assert.match(pathBoot, /\.nvm\/versions\/node\/\*\/bin/);
  assert.match(pathBoot, /\.local\/share\/mise\/shims/);
  assert.match(pathBoot, /\.asdf\/shims/);
  assert.match(pathBoot, /fnm\/aliases\/default\/bin/);
  assert.match(pathBoot, /\[munder-remote\] node not found/);

  const sshPlan = buildSshAgentSpawn({
    machine: { id: 'm1', name: 'Linux', mode: 'ssh', sshHost: 'u@h', sshPort: 22, defaultCwd: '~', platform: 'linux', keepaliveMode: 'none' },
    agentId: 'a1',
    remoteCwd: '/home/u',
    command: 'codex',
    args: ['--dangerously-bypass-hook-trust'],
    env: {},
    localWorkPort: 45678,
    workToken: 't',
    mdWorkSource: '',
    remoteTunnelPort: 49999
  });
  assert.ok(sshPlan.args.includes('BatchMode=yes'));
  assert.match(sshPlan.args[sshPlan.args.length - 1], /\.nvm\/versions\/node/);

  // Verify defaultResolveResource finds md-work.cjs even when cwd is os.tmpdir()
  const prevCwd = process.cwd();
  try {
    process.chdir(os.tmpdir());
    const resolved = defaultResolveResource('md-work.cjs');
    assert.ok(fs.existsSync(resolved), `expected md-work.cjs to exist at ${resolved}`);
  } finally {
    process.chdir(prevCwd);
  }
});

// ─── 7. md-work.cjs Offline Outbox Fallback + Worker Auto-Flush & Reconnect ─

test('md-work.cjs falls back to MD_HIVE_OUTBOX when offline, and md-remote-worker flushes queued outbox + fires onMachineReconnected + serves remote git', async (t) => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'md-remote-e2e-deep-'));
  const fakeHome = path.join(tmpRoot, 'home');
  const outboxDir = path.join(fakeHome, '.munder-worker', 'agents', 'agent-offline-1', 'outbox');
  fs.mkdirSync(outboxDir, { recursive: true });
  t.after(() => { try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* ignore */ } });

  // Step A: Run md-work.cjs mail send against an unreachable dead loopback port with MD_HIVE_OUTBOX set
  const mdWorkPath = path.resolve(__dirname, '..', 'resources', 'md-work.cjs');
  const offlineRes = spawnSync(
    process.execPath,
    [mdWorkPath, 'mail', 'send', '--to', 'god', '--act', 'done', '--subject', 'Offline report', '--body', 'Queued while tunnel down'],
    {
      encoding: 'utf8',
      windowsHide: true,
      env: {
        ...process.env,
        MD_WORK_ENDPOINT: 'http://127.0.0.1:1',
        MD_WORK_TOKEN: 'dummy-tok',
        MD_WORKER_ID: 'agent-offline-1',
        MD_HIVE_OUTBOX: outboxDir
      }
    }
  );
  assert.equal(offlineRes.status, 0, `md-work offline fallback should exit 0: ${offlineRes.stderr}`);
  const parsedFallback = JSON.parse(offlineRes.stdout.trim());
  assert.equal(parsedFallback.ok, true);
  assert.equal(parsedFallback.via, 'outbox_fallback');
  const queuedFiles = fs.readdirSync(outboxDir).filter((f) => f.endsWith('.json'));
  assert.equal(queuedFiles.length, 1, 'expected 1 queued outbox json file');

  // Step B: Boot RemoteExecutionManager + Gateway + real md-remote-worker.cjs with HOME/USERPROFILE=fakeHome
  const persist = new PersistStore(path.join(tmpRoot, 'gw.db'), openNodeSqliteDriver);
  persist.open();
  t.after(() => persist.close());
  const reconnected = [];
  const receivedWorkRpcs = [];

  const mgr = new RemoteExecutionManager({
    getDb: () => persist.driver,
    getKv: (k) => persist.getKv(k),
    setKv: (k, v) => persist.setKv(k, v),
    getDataDir: () => tmpRoot,
    getHive: () => ({ enabled: () => false }),
    getPtyManager: () => ({ isCommandAvailable: () => true, gridFor: () => ({ cols: 100, rows: 30 }) }),
    getLocalAnchorCwd: () => tmpRoot,
    getWorkEndpoint: () => null,
    getWorkToken: () => 'tok',
    onMachineReconnected: (mid) => reconnected.push(mid),
    handleWorkRpc: async (method, pathname, body) => {
      receivedWorkRpcs.push({ method, pathname, body });
      return { status: 200, body: { ok: true } };
    }
  });
  await mgr.start({ enabled: true, bindHost: '127.0.0.1', port: 0, publicHost: '127.0.0.1', encryption: 'auto' });
  t.after(() => mgr.stop());

  const { machine, bootstrap } = await mgr.saveMachine({ name: 'E2E Agent', mode: 'agent', defaultCwd: tmpRoot });
  assert.ok(bootstrap);
  // Agent mode fails closed on openTerminalAt SSH spec
  const agentOpenSpec = mgr.getInteractiveSshOpenSpec(machine.id, tmpRoot);
  assert.equal(agentOpenSpec.ok, false);
  assert.match(agentOpenSpec.error, /Agent Daemon/);

  const workerScript = path.resolve(__dirname, '..', 'resources', 'md-remote-worker.cjs');
  const child = spawn(
    process.execPath,
    [
      workerScript,
      '--url', bootstrap.wsUrl,
      '--token', bootstrap.bootstrapToken,
      '--pin', bootstrap.pin,
      '--cwd', tmpRoot,
      '--cred-file', path.join(tmpRoot, 'cred.json')
    ],
    {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, HOME: fakeHome, USERPROFILE: fakeHome }
    }
  );
  t.after(() => killChildTree(child));

  const workerLogs = [];
  child.stdout?.on('data', (d) => workerLogs.push('OUT:' + d.toString()));
  child.stderr?.on('data', (d) => workerLogs.push('ERR:' + d.toString()));

  // Wait until worker connects, fires onMachineReconnected, and flushes queued outbox!
  const deadline = Date.now() + 8_000;
  while (Date.now() < deadline && (!reconnected.includes(machine.id) || receivedWorkRpcs.length === 0)) {
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.ok(reconnected.includes(machine.id), `onMachineReconnected must fire on worker auth. logs=${workerLogs.join(' | ')}`);
  assert.ok(receivedWorkRpcs.length >= 1, 'queued offline outbox must auto-flush over work.rpc on connect');
  assert.equal(receivedWorkRpcs[0].pathname, '/work/hive-mail');
  assert.equal(receivedWorkRpcs[0].body.subject, 'Offline report');
  assert.equal(fs.readdirSync(outboxDir).filter((f) => f.endsWith('.json')).length, 0, 'flushed outbox file moved to .sent');
  assert.equal(fs.readdirSync(path.join(outboxDir, '.sent')).filter((f) => f.endsWith('.json')).length, 1);

  // Step C: Verify remote workspace Git RPCs over live encrypted WebSocket tunnel!
  const repoDir = makeTempGitRepo(t);
  assert.equal(await mgr.workspaceGitIsRepo(machine.id, repoDir), true);
  const br = await mgr.workspaceGitBranch(machine.id, repoDir);
  assert.equal('error' in br, false);
  assert.equal(br.current, 'main');
  const st = await mgr.workspaceGitStatus(machine.id, repoDir);
  assert.equal('error' in st, false);
  assert.ok(st.untracked.includes('untracked.txt'));
  const log = await mgr.workspaceGitLog(machine.id, repoDir, 10);
  assert.ok(Array.isArray(log) && log.length === 1 && log[0].subject === 'initial commit');
});
