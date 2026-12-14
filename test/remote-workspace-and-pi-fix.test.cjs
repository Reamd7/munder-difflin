'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const loadTs = require('./load-ts.cjs');

const {
  providerPreset,
  autoModeFlagForProvider,
  argsWithAutoModeFlag
} = loadTs('src/shared/agentProvider.ts');
const { buildSpawnCommand } = loadTs('src/renderer/src/store/config.ts');
const { HiveManager } = loadTs('src/main/hive.ts');
const {
  RemoteExecutionManager,
  sanitizeRemoteSpawnEnv,
  sanitizeRemoteCliArgs
} = loadTs('src/main/remote/manager.ts');
const { REMOTE_SSH_WS_FS_SCRIPT } = loadTs('src/main/remote/sshDriver.ts');
const { createWorkspaceFsRouter } = loadTs('src/main/remote/workspaceFsRouter.ts');
const { planIdeOpen } = loadTs('src/renderer/src/ide/ideOpenPlan.ts');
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

// ─── Bug 2: pi --approve removal & remote PI_CODING_AGENT_DIR protection ────

test('Bug 2: pi preset has no --approve flag and legacy --approve is defensively stripped', () => {
  const preset = providerPreset('pi');
  assert.equal(preset.autoModeFlag, '');
  assert.equal(preset.autoFlag, undefined);
  assert.equal(autoModeFlagForProvider('pi'), '');

  const cmd = buildSpawnCommand({ autoMode: true }, undefined, 'pi');
  assert.equal(cmd, 'pi');
  assert.ok(!cmd.includes('--approve'), `pi spawn command must not contain --approve: ${cmd}`);

  // Legacy saved args with --approve are cleaned, while args after `--` stay verbatim
  assert.deepEqual(
    argsWithAutoModeFlag(['--approve', '--model', 'openai/gpt-4o', '--', '--approve'], true, 'pi'),
    ['--model', 'openai/gpt-4o', '--', '--approve']
  );
  assert.deepEqual(
    sanitizeRemoteCliArgs(['--approve', '--thinking', 'high'], 'pi'),
    ['--thinking', 'high']
  );
});

test('Bug 2: HiveManager.ensureAgent and sanitizeRemoteSpawnEnv never inject host PI_CODING_AGENT_DIR for remote pi agents', async (t) => {
  const hiveHome = fs.mkdtempSync(path.join(os.tmpdir(), 'md-remote-pi-hive-'));
  t.after(() => { try { fs.rmSync(hiveHome, { recursive: true, force: true }); } catch { /* ignore */ } });

  const hive = new HiveManager(() => hiveHome);
  const remoteInj = await hive.ensureAgent({
    id: 'jim-remote',
    name: 'Jim',
    provider: 'pi',
    cwd: '/root/work',
    remoteMachineId: 'kiri-node-e2e',
    remoteCwd: '/root/work'
  });
  assert.equal(remoteInj.env.PI_CODING_AGENT_DIR, undefined, 'remote pi agent must not receive host PI_CODING_AGENT_DIR');
  assert.equal(
    fs.existsSync(path.join(hiveHome, 'agents', 'jim-remote', '.pi-agent')),
    false,
    'host .pi-agent dir must not be created for remote pi agent'
  );

  // sanitizeRemoteSpawnEnv strips host-local path vars and injects pi non-interactive defaults
  const sanitized = sanitizeRemoteSpawnEnv(
    {
      PI_CODING_AGENT_DIR: 'C:\\Users\\host\\.pi-agent',
      PI_CODING_AGENT_SESSION_DIR: 'C:\\Users\\host\\sessions',
      CODEX_HOME: 'C:\\Users\\host\\.codex',
      HIVE_SOCK: '\\\\.\\pipe\\hive',
      HIVE_ROOT: 'C:\\Users\\host\\hive',
      MD_WORK_CLI: 'C:\\app\\resources\\md-work.cjs',
      OPENAI_API_KEY: 'sk-keep'
    },
    'pi'
  );
  assert.equal(sanitized.PI_CODING_AGENT_DIR, undefined);
  assert.equal(sanitized.PI_CODING_AGENT_SESSION_DIR, undefined);
  assert.equal(sanitized.CODEX_HOME, undefined);
  assert.equal(sanitized.HIVE_SOCK, undefined);
  assert.equal(sanitized.HIVE_ROOT, undefined);
  assert.equal(sanitized.MD_WORK_CLI, undefined);
  assert.equal(sanitized.OPENAI_API_KEY, 'sk-keep');
  assert.equal(sanitized.PI_TELEMETRY, '0');
  assert.equal(sanitized.PI_SKIP_VERSION_CHECK, '1');
});

test('Bug 2: RemoteExecutionManager.spawnRemoteAgent spawns remote pi without --approve or PI_CODING_AGENT_DIR', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-remote-pi-mgr-'));
  const store = new PersistStore(path.join(dir, 'test.db'), openNodeSqliteDriver);
  store.open();
  const hive = new HiveManager(() => path.join(dir, 'hive'));
  let capturedReq = null;

  const ptyStub = {
    gridFor: () => ({ cols: 100, rows: 30 }),
    spawnVirtual: () => ({ ok: true })
  };

  const mgr = new RemoteExecutionManager({
    getDb: () => store.driver,
    getKv: (k) => store.getKv(k),
    setKv: (k, v) => store.setKv(k, v),
    getDataDir: () => dir,
    getHive: () => hive,
    getPtyManager: () => ptyStub,
    getLocalAnchorCwd: () => dir,
    getWorkEndpoint: () => 'http://127.0.0.1:18999',
    getWorkToken: () => 'tok',
    handleWorkRpc: async () => ({ status: 200, body: { ok: true } })
  });
  t.after(async () => {
    await mgr.stop();
    try { store.close(); } catch { /* ignore */ }
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  const saved = await mgr.saveMachine({ name: 'kiri-node-e2e', mode: 'agent', defaultCwd: '/' });
  // Stub gateway.spawnRemotePty to inspect exact payload sent to remote worker
  mgr.gateway.spawnRemotePty = async (_machineId, req) => {
    capturedReq = req;
    return {
      ok: true,
      resolvedCwd: req.remoteCwd,
      proc: { pid: 123, cols: 100, rows: 30, process: 'pi', write() {}, resize() {}, kill() {}, onData() {}, onExit() {} }
    };
  };

  const res = await mgr.spawnRemoteAgent(
    {
      id: 'pty-jim',
      cwd: '/',
      remoteCwd: '/',
      command: 'pi',
      args: ['--approve'],
      env: { PI_CODING_AGENT_DIR: 'C:\\Users\\host\\.pi-agent', CUSTOM_FLAG: '1' },
      hive: { id: 'jim', name: 'Jim', provider: 'pi', cwd: '/' }
    },
    'pi',
    saved.machine.id,
    null
  );

  assert.equal(res.ok, true);
  assert.ok(capturedReq, 'spawnRemotePty must be called');
  assert.ok(!capturedReq.args.includes('--approve'), `remote pi args must not include --approve: ${JSON.stringify(capturedReq.args)}`);
  assert.ok(capturedReq.args.includes('--append-system-prompt'), 'remote pi should receive protocol via --append-system-prompt');
  assert.ok(capturedReq.hookFiles.some((hf) => hf.argFlag === '-e' && hf.relPath === 'pi-http-bridge.mjs'));
  assert.equal(capturedReq.env.PI_CODING_AGENT_DIR, undefined, 'remote pi env must not override PI_CODING_AGENT_DIR');
  assert.equal(capturedReq.env.CUSTOM_FLAG, '1');
});

// ─── Bug 1: Remote workspace fs:* routing & zero local C:\ leakage ──────────

test('Bug 1: createWorkspaceFsRouter routes all remote fs ops exclusively to remoteManager and never touches local fs', async () => {
  let localCalls = 0;
  const remoteCalls = [];
  const localStub = {
    listDir: async () => { localCalls++; return { ok: true, entries: [{ name: 'Windows', isDir: true, size: 0, mtime: 0 }], path: 'C:\\' }; },
    readFile: async () => { localCalls++; return { ok: true, content: 'local', path: 'C:\\a', size: 5 }; },
    readBinary: async () => { localCalls++; return { ok: true, bytes: new Uint8Array(), mime: 'image/png', path: 'C:\\a.png', size: 0 }; },
    writeFile: async () => { localCalls++; return { ok: true, path: 'C:\\a' }; },
    statAbs: async () => { localCalls++; return { exists: true, isFile: true, path: 'C:\\a' }; },
    search: async () => { localCalls++; return { ok: true, hits: [], truncated: false, filesScanned: 0 }; },
    mkdir: async () => { localCalls++; return { ok: true, path: 'C:\\d', rel: 'd' }; },
    createFile: async () => { localCalls++; return { ok: true, path: 'C:\\f', rel: 'f' }; },
    rename: async () => { localCalls++; return { ok: true, path: 'C:\\b', rel: 'b' }; },
    trash: async () => { localCalls++; return { ok: true, path: 'C:\\a' }; }
  };
  const remoteStub = {
    workspaceFsListDir: async (mid, root, rel) => { remoteCalls.push(['listDir', mid, root, rel]); return { ok: false, error: 'Remote worker agent is offline' }; },
    workspaceFsReadFile: async (mid, root, rel) => { remoteCalls.push(['readFile', mid, root, rel]); return { ok: true, content: 'linux-file', path: '/etc/hosts', size: 10 }; },
    workspaceFsReadBinary: async (mid, root, rel) => { remoteCalls.push(['readBinary', mid, root, rel]); return { ok: true, bytes: new Uint8Array([1, 2]), mime: 'image/png', path: '/a.png', size: 2 }; },
    workspaceFsWriteFile: async (mid, root, rel, c) => { remoteCalls.push(['writeFile', mid, root, rel, c]); return { ok: true, path: '/a.txt' }; },
    workspaceFsStatAbs: async (mid, p) => { remoteCalls.push(['statAbs', mid, p]); return { exists: true, isFile: true, path: p }; },
    workspaceFsSearch: async (mid, root, q) => { remoteCalls.push(['search', mid, root, q]); return { ok: true, hits: [], truncated: false, filesScanned: 1 }; },
    workspaceFsMkdir: async (mid, root, rel) => { remoteCalls.push(['mkdir', mid, root, rel]); return { ok: true, path: '/d', rel }; },
    workspaceFsCreateFile: async (mid, root, rel) => { remoteCalls.push(['createFile', mid, root, rel]); return { ok: true, path: '/f', rel }; },
    workspaceFsRename: async (mid, root, from, to) => { remoteCalls.push(['rename', mid, root, from, to]); return { ok: true, path: '/b', rel: to }; },
    workspaceFsDelete: async (mid, root, rel) => { remoteCalls.push(['trash', mid, root, rel]); return { ok: true, path: '/f' }; }
  };

  const router = createWorkspaceFsRouter(localStub, remoteStub);

  // Even when remote is offline and root is `/`, NEVER fall back to local C:\
  const listRes = await router.listDir('/', '', 'kiri-node-e2e');
  assert.equal(listRes.ok, false);
  assert.match(listRes.error, /offline/i);
  assert.equal(localCalls, 0, 'local fs must NEVER be called for a remote workspace');

  await router.readFile('/', 'etc/hosts', 'kiri-node-e2e');
  await router.readBinary('/', 'a.png', 'kiri-node-e2e');
  await router.writeFile('/', 'a.txt', 'hello', 'kiri-node-e2e');
  await router.statAbs('/root/file.md', 'kiri-node-e2e');
  await router.search('/', 'needle', {}, 'kiri-node-e2e');
  await router.mkdir('/', 'sub', 'kiri-node-e2e');
  await router.createFile('/', 'new.txt', 'kiri-node-e2e');
  await router.rename('/', 'new.txt', 'renamed.txt', 'kiri-node-e2e');
  await router.trash('/', 'renamed.txt', 'kiri-node-e2e');

  assert.equal(localCalls, 0, 'all 10 remote fs operations must bypass local fs completely');
  assert.equal(remoteCalls.length, 10);

  // Without remoteMachineId, routes to local fs as before
  const localRes = await router.listDir('C:\\proj', '');
  assert.equal(localRes.ok, true);
  assert.equal(localCalls, 1);
});

test('Bug 1: planIdeOpen distinguishes local and remote workspaces that share the same cwd', () => {
  const agents = [
    { id: 'local-1', name: 'Local', cwd: '/' },
    { id: 'remote-1', name: 'Jim', cwd: '/', remoteMachineId: 'kiri-node-e2e' }
  ];
  const plan = planIdeOpen({
    root: '/',
    remoteMachineId: null,
    anyDirty: false,
    agents,
    req: { path: null, agentId: 'remote-1' }
  });
  assert.equal(plan.kind, 'switch');
  assert.equal(plan.agent.id, 'remote-1');
});

test('Bug 1: SSH workspace fs script supports listDir, create, write, read, binary, mkdir, rename, search, stat, delete, and confinement', (t) => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'md-ssh-ws-fs-'));
  t.after(() => { try { fs.rmSync(ws, { recursive: true, force: true }); } catch { /* ignore */ } });

  const runOp = (op, payload) => {
    const b64 = Buffer.from(JSON.stringify({ op, payload }), 'utf8').toString('base64');
    const res = spawnSync(process.execPath, ['-e', REMOTE_SSH_WS_FS_SCRIPT, b64], { encoding: 'utf8', timeout: 10_000 });
    assert.equal(res.status, 0, res.stderr || res.stdout);
    const idx = res.stdout.lastIndexOf('__MD_WS_FS__');
    assert.ok(idx >= 0, `missing marker in output: ${res.stdout}`);
    return JSON.parse(res.stdout.slice(idx + '__MD_WS_FS__'.length).trim());
  };

  assert.equal(runOp('fs.wsMkdir', { root: ws, rel: 'docs' }).ok, true);
  assert.equal(runOp('fs.wsCreateFile', { root: ws, rel: 'docs/hello.txt' }).ok, true);
  assert.equal(runOp('fs.wsWriteFile', { root: ws, rel: 'docs/hello.txt', content: 'hello remote linux world' }).ok, true);

  const read = runOp('fs.wsReadFile', { root: ws, rel: 'docs/hello.txt' });
  assert.equal(read.ok, true);
  assert.equal(read.content, 'hello remote linux world');

  const listed = runOp('fs.wsListDir', { root: ws, rel: '' });
  assert.equal(listed.ok, true);
  assert.equal(listed.entries.length, 1);
  assert.equal(listed.entries[0].name, 'docs');
  assert.equal(listed.entries[0].isDir, true);

  const search = runOp('fs.wsSearch', { root: ws, query: 'remote linux', opts: {} });
  assert.equal(search.ok, true);
  assert.equal(search.hits.length, 1);
  assert.equal(search.hits[0].rel, 'docs/hello.txt');

  assert.equal(runOp('fs.wsRename', { root: ws, from: 'docs/hello.txt', to: 'docs/renamed.txt' }).ok, true);
  const st = runOp('fs.wsStatAbs', { path: path.join(ws, 'docs', 'renamed.txt') });
  assert.equal(st.exists, true);
  assert.equal(st.isFile, true);

  // Path escape and root deletion are refused
  assert.equal(runOp('fs.wsReadFile', { root: ws, rel: '../../etc/passwd' }).ok, false);
  assert.equal(runOp('fs.wsDelete', { root: ws, rel: '.' }).ok, false);

  assert.equal(runOp('fs.wsDelete', { root: ws, rel: 'docs/renamed.txt' }).ok, true);
  assert.equal(fs.existsSync(path.join(ws, 'docs', 'renamed.txt')), false);
});

test('Bug 1 (live E2E): md-remote-worker.cjs executes all workspace fs.* RPCs over encrypted tunnel and fails closed when offline', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-remote-ws-e2e-'));
  const remoteWs = path.join(dir, 'remote-workspace');
  fs.mkdirSync(remoteWs, { recursive: true });
  const store = new PersistStore(path.join(dir, 'test.db'), openNodeSqliteDriver);
  store.open();
  const hive = new HiveManager(() => path.join(dir, 'hive'));
  const workerScript = path.resolve(__dirname, '..', 'resources', 'md-remote-worker.cjs');

  const mgr = new RemoteExecutionManager({
    getDb: () => store.driver,
    getKv: (k) => store.getKv(k),
    setKv: (k, v) => store.setKv(k, v),
    getDataDir: () => dir,
    getHive: () => hive,
    getPtyManager: () => ({ gridFor: () => ({ cols: 80, rows: 24 }), spawnVirtual: () => ({ ok: true }) }),
    getLocalAnchorCwd: () => dir,
    getWorkEndpoint: () => null,
    getWorkToken: () => 'tok',
    handleWorkRpc: async () => ({ status: 200, body: { ok: true } })
  });

  let workerProc = null;
  t.after(async () => {
    killChildTree(workerProc);
    await mgr.stop();
    try { store.close(); } catch { /* ignore */ }
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  const gwStatus = await mgr.start({ enabled: true, bindHost: '127.0.0.1', port: 0, publicHost: '127.0.0.1', encryption: 'require' });
  const saved = await mgr.saveMachine({ name: 'e2e-ws-node', mode: 'agent', defaultCwd: remoteWs });
  const boot = saved.bootstrap;
  assert.ok(boot && boot.bootstrapToken);

  const credPath = path.join(dir, 'device-cred.json');
  workerProc = spawn(
    process.execPath,
    [
      workerScript,
      '--url', gwStatus.wsUrl,
      '--token', boot.bootstrapToken,
      '--pin', boot.pin,
      '--cwd', remoteWs,
      '--cred-file', credPath,
      '--once'
    ],
    { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }
  );

  // Wait for worker to come online
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (mgr.gateway.isMachineOnline(saved.machine.id)) break;
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.equal(mgr.gateway.isMachineOnline(saved.machine.id), true, 'remote worker should connect online');

  // Exercise all workspace fs RPCs through RemoteExecutionManager
  assert.equal((await mgr.workspaceFsMkdir(saved.machine.id, remoteWs, 'src')).ok, true);
  assert.equal((await mgr.workspaceFsCreateFile(saved.machine.id, remoteWs, 'src/index.ts')).ok, true);
  assert.equal((await mgr.workspaceFsWriteFile(saved.machine.id, remoteWs, 'src/index.ts', 'export const ok = "remote-ok";\n')).ok, true);

  const readText = await mgr.workspaceFsReadFile(saved.machine.id, remoteWs, 'src/index.ts');
  assert.equal(readText.ok, true);
  assert.equal(readText.content, 'export const ok = "remote-ok";\n');

  // Binary read (PNG signature)
  const pngPath = path.join(remoteWs, 'pixel.png');
  fs.writeFileSync(pngPath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  const readBin = await mgr.workspaceFsReadBinary(saved.machine.id, remoteWs, 'pixel.png');
  assert.equal(readBin.ok, true);
  assert.equal(readBin.mime, 'image/png');
  assert.equal(readBin.bytes.byteLength, 8);

  const listed = await mgr.workspaceFsListDir(saved.machine.id, remoteWs, '');
  assert.equal(listed.ok, true);
  assert.deepEqual(listed.entries.map((e) => e.name), ['src', 'pixel.png']);

  const search = await mgr.workspaceFsSearch(saved.machine.id, remoteWs, 'remote-ok', {});
  assert.equal(search.ok, true);
  assert.equal(search.hits.length, 1);
  assert.equal(search.hits[0].rel, 'src/index.ts');

  assert.equal((await mgr.workspaceFsRename(saved.machine.id, remoteWs, 'src/index.ts', 'src/main.ts')).ok, true);
  const statRes = await mgr.workspaceFsStatAbs(saved.machine.id, path.join(remoteWs, 'src', 'main.ts'));
  assert.equal(statRes.exists, true);
  assert.equal(statRes.isFile, true);

  // Traversal blocked on remote worker
  const escapeRes = await mgr.workspaceFsReadFile(saved.machine.id, remoteWs, '../test.db');
  assert.equal(escapeRes.ok, false);

  assert.equal((await mgr.workspaceFsDelete(saved.machine.id, remoteWs, 'src/main.ts')).ok, true);
  assert.equal(fs.existsSync(path.join(remoteWs, 'src', 'main.ts')), false);

  // Disconnect worker -> offline must fail closed, never fall back to local fs
  mgr.gateway.disconnectMachine(saved.machine.id, 'test-offline');
  const offlineRes = await mgr.workspaceFsListDir(saved.machine.id, '/', '');
  assert.equal(offlineRes.ok, false);
  assert.match(offlineRes.error, /offline/i);
});
