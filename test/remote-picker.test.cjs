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
const { HiveManager } = loadTs('src/main/hive.ts');
const { PtyManager } = loadTs('src/main/pty.ts');
const { RemoteExecutionManager } = loadTs('src/main/remote/manager.ts');
const { REMOTE_SSH_LIST_DIR_SCRIPT, REMOTE_SSH_MKDIR_SCRIPT } = loadTs('src/main/remote/sshDriver.ts');
const {
  remoteCliToProvider,
  remoteDetectedProviders,
  pickRemoteDefaultProvider,
  sortProvidersForRemote,
  parseRemoteBreadcrumbs,
  joinRemotePath
} = loadTs('src/shared/remoteMachines.ts');
const { AGENT_PROVIDER_PRESETS } = loadTs('src/shared/agentProvider.ts');

const ROOT = path.resolve(__dirname, '..');

function killChildTree(child) {
  if (!child || child.exitCode !== null || !child.pid) return;
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: 5000 });
  } else {
    try { child.kill('SIGKILL'); } catch { /* ignore */ }
  }
}

async function waitUntil(pred, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await pred()) return;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`);
}

test('remoteCliToProvider, remoteDetectedProviders, pickRemoteDefaultProvider, and sortProvidersForRemote', () => {
  // Core CLI -> AgentProvider mappings
  assert.equal(remoteCliToProvider('agy'), 'antigravity');
  assert.equal(remoteCliToProvider('antigravity'), 'antigravity');
  assert.equal(remoteCliToProvider('cursor-agent'), 'cursor');
  assert.equal(remoteCliToProvider('cursor'), 'cursor');
  assert.equal(remoteCliToProvider('pi'), 'pi');
  assert.equal(remoteCliToProvider('omp'), 'omp');
  assert.equal(remoteCliToProvider('oh-my-pi'), 'omp');
  assert.equal(remoteCliToProvider('claude'), 'claude');
  assert.equal(remoteCliToProvider('codex'), 'codex');
  assert.equal(remoteCliToProvider('devin'), 'devin');
  assert.equal(remoteCliToProvider('opencode'), 'opencode');
  assert.equal(remoteCliToProvider('gemini'), 'gemini');
  assert.equal(remoteCliToProvider('grok'), 'grok');
  assert.equal(remoteCliToProvider('kimi'), 'kimi');
  assert.equal(remoteCliToProvider('qwen'), 'qwen');
  assert.equal(remoteCliToProvider('copilot'), 'copilot');
  assert.equal(remoteCliToProvider('crush'), 'crush');

  // Paths & Windows extensions
  assert.equal(remoteCliToProvider('C:\\Users\\dev\\bin\\agy.exe'), 'antigravity');
  assert.equal(remoteCliToProvider('/usr/local/bin/cursor-agent'), 'cursor');
  assert.equal(remoteCliToProvider('PI.CMD'), 'pi');
  assert.equal(remoteCliToProvider('unknown-tool'), null);
  assert.equal(remoteCliToProvider(''), null);
  assert.equal(remoteCliToProvider(null), null);

  // Deduplication preserving order
  assert.deepEqual(
    remoteDetectedProviders(['pi', 'agy', 'antigravity', 'cursor-agent', 'unknown', 'omp', 'pi']),
    ['pi', 'antigravity', 'cursor', 'omp']
  );

  // Auto-switch when local default is missing on remote
  assert.deepEqual(
    pickRemoteDefaultProvider('claude', ['pi', 'omp']),
    { provider: 'pi', changed: true }
  );
  // Keep when current is installed on remote
  assert.deepEqual(
    pickRemoteDefaultProvider('antigravity', ['pi', 'agy']),
    { provider: 'antigravity', changed: false }
  );
  // Keep when remote detectedClis is empty
  assert.deepEqual(
    pickRemoteDefaultProvider('claude', []),
    { provider: 'claude', changed: false }
  );

  // Sorting places remote-available providers first in detected order, custom last
  const sorted = sortProvidersForRemote(AGENT_PROVIDER_PRESETS, ['omp', 'agy', 'pi']);
  assert.deepEqual(sorted.ordered.slice(0, 3).map((p) => p.id), ['omp', 'antigravity', 'pi']);
  assert.equal(sorted.ordered[sorted.ordered.length - 1].id, 'custom');
  assert.equal(sorted.available.has('antigravity'), true);
  assert.equal(sorted.available.has('claude'), false);
});

test('parseRemoteBreadcrumbs and joinRemotePath handle POSIX and Windows paths', () => {
  assert.deepEqual(parseRemoteBreadcrumbs('/', 'linux'), [{ label: '/', path: '/' }]);
  assert.deepEqual(parseRemoteBreadcrumbs('/home/dev/app/', 'linux'), [
    { label: '/', path: '/' },
    { label: 'home', path: '/home' },
    { label: 'dev', path: '/home/dev' },
    { label: 'app', path: '/home/dev/app' }
  ]);
  assert.deepEqual(parseRemoteBreadcrumbs('C:\\Users\\dev\\repo', 'win32'), [
    { label: 'C:\\', path: 'C:\\' },
    { label: 'Users', path: 'C:\\Users' },
    { label: 'dev', path: 'C:\\Users\\dev' },
    { label: 'repo', path: 'C:\\Users\\dev\\repo' }
  ]);
  assert.equal(joinRemotePath('/', 'workspace', 'linux'), '/workspace');
  assert.equal(joinRemotePath('/home/dev/', 'proj', 'linux'), '/home/dev/proj');
  assert.equal(joinRemotePath('C:\\', 'work', 'win32'), 'C:\\work');
  assert.equal(joinRemotePath('C:\\Users\\dev', 'proj', 'win32'), 'C:\\Users\\dev\\proj');
});

test('Agent mode WebSocket RPC: fs.listDir and fs.mkdir via real md-remote-worker.cjs', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-remote-fs-'));
  const browseRoot = path.join(dir, 'browse-root');
  fs.mkdirSync(path.join(browseRoot, 'alpha'), { recursive: true });
  fs.mkdirSync(path.join(browseRoot, 'my-repo', '.git'), { recursive: true });
  fs.mkdirSync(path.join(browseRoot, 'wt-repo'), { recursive: true });
  fs.writeFileSync(path.join(browseRoot, 'wt-repo', '.git'), 'gitdir: ../my-repo/.git/worktrees/wt\n', 'utf8');
  fs.mkdirSync(path.join(browseRoot, '.hidden-dir'), { recursive: true });
  fs.writeFileSync(path.join(browseRoot, 'notes.txt'), 'not a dir', 'utf8');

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

  let daemonProc = null;
  t.after(async () => {
    killChildTree(daemonProc);
    if (daemonProc && daemonProc.exitCode === null) {
      await new Promise((r) => { const tm = setTimeout(r, 1500); daemonProc.once('exit', () => { clearTimeout(tm); r(); }); });
    }
    await manager.stop();
    store.close();
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch {}
  });

  await manager.start({ enabled: true, port: 0, bindHost: '127.0.0.1', publicHost: '127.0.0.1' });
  const { machine, bootstrap } = await manager.saveMachine({
    name: 'FS-Agent-Box',
    mode: 'agent',
    defaultCwd: browseRoot
  });

  // Offline machine must return clear error
  const offlineRes = await manager.listRemoteDir(machine.id, browseRoot);
  assert.equal(offlineRes.ok, false);
  assert.match(offlineRes.error, /offline/i);

  // Connect real worker daemon
  const daemonStderr = [];
  daemonProc = spawn(
    process.execPath,
    [path.join(ROOT, 'resources', 'md-remote-worker.cjs'), '--url', bootstrap.wsUrl, '--token', bootstrap.token, '--cwd', browseRoot, '--once'],
    { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }
  );
  daemonProc.stderr.setEncoding('utf8');
  daemonProc.stderr.on('data', (c) => daemonStderr.push(c));

  await waitUntil(
    () => manager.getMachineView(machine.id)?.status === 'online',
    10_000,
    `daemon online (stderr=${daemonStderr.join('')})`
  );

  // 1) listDir without hidden
  const listRes = await manager.listRemoteDir(machine.id, browseRoot, false);
  assert.equal(listRes.ok, true, listRes.error);
  assert.equal(listRes.platform, process.platform);
  assert.ok(listRes.home);
  assert.equal(path.resolve(listRes.cwd), fs.realpathSync(browseRoot));
  assert.equal(path.resolve(listRes.parent), path.dirname(fs.realpathSync(browseRoot)));
  const names = listRes.entries.map((e) => e.name);
  assert.deepEqual(names, ['alpha', 'my-repo', 'wt-repo']);
  const byName = new Map(listRes.entries.map((e) => [e.name, e]));
  assert.equal(byName.get('alpha').isGitRepo, false);
  assert.equal(byName.get('my-repo').isGitRepo, true);
  assert.equal(byName.get('wt-repo').isGitRepo, true);

  // 2) listDir with showHidden = true
  const hiddenRes = await manager.listRemoteDir(machine.id, browseRoot, true);
  assert.equal(hiddenRes.ok, true, hiddenRes.error);
  assert.ok(hiddenRes.entries.some((e) => e.name === '.hidden-dir'));

  // 3) listDir with tilde expansion
  const tildeRes = await manager.listRemoteDir(machine.id, '~', false);
  assert.equal(tildeRes.ok, true, tildeRes.error);
  assert.equal(path.resolve(tildeRes.cwd), fs.realpathSync(os.homedir()));

  // 4) fs.mkdir creates directory and shows up in subsequent listDir
  const newDirTarget = path.join(browseRoot, 'beta-project');
  const mkdirRes = await manager.mkdirRemoteDir(machine.id, newDirTarget);
  assert.equal(mkdirRes.ok, true, mkdirRes.error);
  assert.equal(path.resolve(mkdirRes.path), fs.realpathSync(newDirTarget));
  assert.equal(fs.statSync(newDirTarget).isDirectory(), true);

  const afterList = await manager.listRemoteDir(machine.id, browseRoot, false);
  assert.ok(afterList.entries.some((e) => e.name === 'beta-project'));

  // 5) Error handling: non-existent dir, file instead of dir, mkdir over existing file, invalid control chars
  const badDir = await manager.listRemoteDir(machine.id, path.join(browseRoot, 'does-not-exist'), false);
  assert.equal(badDir.ok, false);

  const fileAsDir = await manager.listRemoteDir(machine.id, path.join(browseRoot, 'notes.txt'), false);
  assert.equal(fileAsDir.ok, false);
  assert.match(fileAsDir.error, /not a directory/i);

  const mkdirOverFile = await manager.mkdirRemoteDir(machine.id, path.join(browseRoot, 'notes.txt'));
  assert.equal(mkdirOverFile.ok, false);
  assert.match(mkdirOverFile.error, /not a directory/i);

  const mkdirControl = await manager.mkdirRemoteDir(machine.id, path.join(browseRoot, 'bad\0name'));
  assert.equal(mkdirControl.ok, false);
});

test('SSH mode remote fs scripts (REMOTE_SSH_LIST_DIR_SCRIPT and REMOTE_SSH_MKDIR_SCRIPT) match RPC protocol', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-ssh-fs-'));
  fs.mkdirSync(path.join(dir, 'repo-a', '.git'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'plain-dir'), { recursive: true });
  fs.mkdirSync(path.join(dir, '.dotdir'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'file.txt'), 'hi', 'utf8');
  t.after(() => {
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 }); } catch {}
  });

  function runScript(script, payload, marker) {
    const b64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64');
    const r = spawnSync(process.execPath, ['-e', script, b64], { encoding: 'utf8', windowsHide: true });
    assert.equal(r.status, 0, r.stderr);
    const idx = r.stdout.lastIndexOf(marker);
    assert.ok(idx >= 0, `missing marker ${marker} in ${r.stdout}`);
    return JSON.parse(r.stdout.slice(idx + marker.length).split(/\r?\n/)[0].trim());
  }

  const list = runScript(REMOTE_SSH_LIST_DIR_SCRIPT, { path: dir, showHidden: false }, '__MD_LIST_DIR__');
  assert.equal(list.ok, true);
  assert.deepEqual(list.entries.map((e) => [e.name, e.isGitRepo]), [
    ['plain-dir', false],
    ['repo-a', true]
  ]);

  const listHidden = runScript(REMOTE_SSH_LIST_DIR_SCRIPT, { path: dir, showHidden: true }, '__MD_LIST_DIR__');
  assert.equal(listHidden.ok, true);
  assert.ok(listHidden.entries.some((e) => e.name === '.dotdir'));

  const createdPath = path.join(dir, 'ssh-created');
  const mk = runScript(REMOTE_SSH_MKDIR_SCRIPT, { path: createdPath }, '__MD_MKDIR__');
  assert.equal(mk.ok, true);
  assert.equal(fs.statSync(createdPath).isDirectory(), true);

  const mkErr = runScript(REMOTE_SSH_MKDIR_SCRIPT, { path: path.join(dir, 'file.txt') }, '__MD_MKDIR__');
  assert.equal(mkErr.ok, false);
  assert.match(mkErr.error, /not a directory/i);
});

test('remoteMachines i18n keys stay 100% aligned across en, zh-CN, and ar', () => {
  const load = (code) => JSON.parse(fs.readFileSync(path.join(ROOT, 'src', 'renderer', 'src', 'i18n', 'locales', `${code}.json`), 'utf8')).remoteMachines;
  const en = load('en');
  const zh = load('zh-CN');
  const ar = load('ar');
  const enKeys = Object.keys(en).sort();
  assert.deepEqual(Object.keys(zh).sort(), enKeys);
  assert.deepEqual(Object.keys(ar).sort(), enKeys);

  const vars = (s) => [...String(s).matchAll(/\{\{\s*([\w.]+)\s*\}\}/g)].map((m) => m[1]).sort().join(',');
  for (const k of enKeys) {
    assert.equal(vars(zh[k]), vars(en[k]), `zh-CN placeholder mismatch on remoteMachines.${k}`);
    assert.equal(vars(ar[k]), vars(en[k]), `ar placeholder mismatch on remoteMachines.${k}`);
    if (/[A-Za-z]{4}/.test(en[k])) {
      assert.notEqual(ar[k], en[k], `ar left English untranslated on remoteMachines.${k}`);
    }
  }
});
