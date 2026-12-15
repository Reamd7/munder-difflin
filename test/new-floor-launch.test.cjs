'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const loadTs = require('./load-ts.cjs');

const {
  parseFloorArgs,
  floorSpawnPlan,
  floorSpawnEnv,
  FLOOR_LAUNCH_TOKEN_FLAG
} = loadTs('src/main/floorArgs.ts');

const {
  acquireFloorLock,
  checkFloorLock,
  releaseFloorLock,
  readFloorLock,
  floorLockPath,
  probeFloor,
  validateFloorRequest
} = loadTs('src/main/floorLock.ts');

const {
  createFloorLaunchToken,
  writeFloorReadySignal,
  openFloorBootLog,
  closeFdQuietly,
  readBootLogTail,
  waitForFloorReady,
  installWindowShowGuard,
  decideFloorBootConflict
} = loadTs('src/main/floorHandshake.ts');

function makeFakeChild(pid = 42424) {
  const ee = new EventEmitter();
  ee.pid = pid;
  ee.exitCode = null;
  ee.unrefCalled = false;
  ee.unref = () => { ee.unrefCalled = true; };
  ee.kill = () => true;
  return ee;
}

function makeFakeWindow() {
  const win = new EventEmitter();
  const wc = new EventEmitter();
  win.webContents = wc;
  win.destroyed = false;
  win.showCount = 0;
  win.loadedUrls = [];
  win.isDestroyed = () => win.destroyed;
  win.show = () => { win.showCount += 1; };
  wc.loadURL = (url) => { win.loadedUrls.push(url); };
  return win;
}

// ─── P0-1: floor:open real readiness handshake ──────────────────────────────

test('P0-1: waitForFloorReady ignores bare spawn and stale tokens, resolving only on matching ready signal', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-floor-ready-'));
  t.after(() => { try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch { /* ignore */ } });

  // Pre-existing stale signal from a previous launch must be ignored
  writeFloorReadySignal(dataDir, { token: 'old-token', state: 'ready', pid: 111 });

  const token = createFloorLaunchToken();
  const child = makeFakeChild(55555);
  let resolved = false;
  const pending = waitForFloorReady({ child, dataDir, launchToken: token, timeoutMs: 2000, pollMs: 25 })
    .then((r) => { resolved = true; return r; });

  // Bare spawn must NOT resolve the handshake
  child.emit('spawn');
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(resolved, false, 'bare spawn event must not prematurely resolve floor:open');

  // Now the child reports window shown with matching launch token
  writeFloorReadySignal(dataDir, { token, state: 'ready', pid: 55555, source: 'ready-to-show' });
  const res = await pending;
  assert.equal(res.ok, true);
  assert.equal(res.state, 'ready');
  assert.equal(res.pid, 55555);
  assert.equal(child.unrefCalled, true);
});

test('P0-1: waitForFloorReady succeeds cleanly on focused-existing (second-instance) exit(0)', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-floor-focus-'));
  t.after(() => { try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch { /* ignore */ } });

  const token = createFloorLaunchToken();
  const child = makeFakeChild(66666);
  const pending = waitForFloorReady({ child, dataDir, launchToken: token, timeoutMs: 2000, pollMs: 25 });

  writeFloorReadySignal(dataDir, { token, state: 'focused-existing', pid: 66666, source: 'second-instance' });
  child.emit('exit', 0, null);

  const res = await pending;
  assert.equal(res.ok, true);
  assert.equal(res.state, 'focused-existing');
});

test('P0-1: waitForFloorReady fails immediately on explicit boot refusal signal', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-floor-fail-'));
  t.after(() => { try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch { /* ignore */ } });

  const token = createFloorLaunchToken();
  const child = makeFakeChild(77777);
  const pending = waitForFloorReady({ child, dataDir, launchToken: token, timeoutMs: 5000, pollMs: 25 });

  writeFloorReadySignal(dataDir, {
    token,
    state: 'failed',
    pid: 77777,
    reason: 'held',
    detail: 'Folder is already open in another floor (pid 1234)'
  });
  child.emit('exit', 1, null);

  const res = await pending;
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'boot-failed');
  assert.match(res.error, /already open in another floor/);
});

test('P0-1 + P1: real child exiting early without ready signal fails fast and surfaces boot.log stderr tail', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-floor-early-'));
  t.after(() => { try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch { /* ignore */ } });

  const token = createFloorLaunchToken();
  const bootLog = openFloorBootLog(dataDir, `test early exit ${token}`);
  assert.ok(bootLog && typeof bootLog.fd === 'number');

  const child = spawn(
    process.execPath,
    ['-e', 'console.error("BOOM_SYNTHETIC_BOOT_ERROR"); process.exit(42);'],
    { detached: false, stdio: ['ignore', bootLog.fd, bootLog.fd], windowsHide: true }
  );
  closeFdQuietly(bootLog.fd);

  const res = await waitForFloorReady({
    child,
    dataDir,
    launchToken: token,
    logPath: bootLog.logPath,
    timeoutMs: 4000,
    pollMs: 25
  });
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'exited-early');
  assert.match(res.error, /code 42/);
  assert.match(res.error, /BOOM_SYNTHETIC_BOOT_ERROR/);
  assert.match(readBootLogTail(bootLog.logPath), /BOOM_SYNTHETIC_BOOT_ERROR/);
});

test('P0-1: waitForFloorReady times out wedged child and kills its pid', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-floor-timeout-'));
  t.after(() => { try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch { /* ignore */ } });

  const token = createFloorLaunchToken();
  const child = makeFakeChild(88888);
  const killedPids = [];

  const res = await waitForFloorReady({
    child,
    dataDir,
    launchToken: token,
    timeoutMs: 180,
    pollMs: 25,
    killProcess: (pid) => killedPids.push(pid)
  });

  assert.equal(res.ok, false);
  assert.equal(res.reason, 'timeout');
  assert.deepEqual(killedPids, [88888]);
});

// ─── P0-2: Eliminate windowless synchronous native boot dialogs ─────────────

test('P0-2: floorGate.ts contains zero windowless synchronous native dialog calls and routes floor-child conflicts to parent', () => {
  const gateSrc = fs.readFileSync(path.resolve(__dirname, '..', 'src', 'main', 'floorGate.ts'), 'utf8');
  assert.equal(/dialog\.showMessageBoxSync\s*\(/.test(gateSrc), false, 'floorGate.ts must not call blocking dialog.showMessageBoxSync');
  assert.equal(/dialog\.showOpenDialogSync\s*\(/.test(gateSrc), false, 'floorGate.ts must not call blocking dialog.showOpenDialogSync');

  const fakeLock = { pid: 9999, userData: '/tmp/other-floor', since: '2026-12-14T00:00:00Z', version: '0.6.0' };
  const childDecision = decideFloorBootConflict({
    isFloorChild: true,
    lock: fakeLock,
    currentHome: '/tmp/hive-a',
    hiveRoot: '/tmp/hive-a/hive'
  });
  assert.equal(childDecision.action, 'fail-to-parent');
  assert.match(childDecision.detail, /pid 9999/);

  const standaloneDecision = decideFloorBootConflict({
    isFloorChild: false,
    lock: fakeLock,
    currentHome: '/tmp/hive-a',
    hiveRoot: '/tmp/hive-a/hive'
  });
  assert.equal(standaloneDecision.action, 'prompt-with-window');
});

// ─── P0-3: BrowserWindow show:false fallback guard ──────────────────────────

test('P0-3: installWindowShowGuard reveals on ready-to-show, did-fail-load, render-process-gone, and timeout', async () => {
  // 1) Normal ready-to-show
  const w1 = makeFakeWindow();
  const events1 = [];
  installWindowShowGuard(w1, { timeoutMs: 200, onShown: (src) => events1.push(src) });
  w1.emit('ready-to-show');
  await new Promise((r) => setTimeout(r, 240));
  assert.equal(w1.showCount, 1);
  assert.deepEqual(events1, ['ready-to-show']);

  // 2) did-fail-load ignores ERR_ABORTED (-3) & subframe, reveals + loads fallback HTML on main-frame error
  const w2 = makeFakeWindow();
  const events2 = [];
  const loadErrors = [];
  installWindowShowGuard(w2, {
    timeoutMs: 2000,
    onShown: (src) => events2.push(src),
    onLoadFailed: (code, desc, url) => loadErrors.push({ code, desc, url })
  });
  w2.webContents.emit('did-fail-load', {}, -3, 'ERR_ABORTED', 'http://127.0.0.1:5173/', true);
  w2.webContents.emit('did-fail-load', {}, -102, 'ERR_CONNECTION_REFUSED', 'http://127.0.0.1:5173/sub', false);
  assert.equal(w2.showCount, 0);
  w2.webContents.emit('did-fail-load', {}, -102, 'ERR_CONNECTION_REFUSED', 'http://127.0.0.1:5173/', true);
  assert.equal(w2.showCount, 1);
  assert.deepEqual(events2, ['did-fail-load']);
  assert.equal(loadErrors.length, 1);
  assert.ok(w2.loadedUrls[0]?.startsWith('data:text/html'));

  // 3) render-process-gone forces visible
  const w3 = makeFakeWindow();
  const events3 = [];
  installWindowShowGuard(w3, { timeoutMs: 2000, onShown: (src) => events3.push(src) });
  w3.webContents.emit('render-process-gone', {}, { reason: 'crashed', exitCode: 1 });
  assert.equal(w3.showCount, 1);
  assert.deepEqual(events3, ['render-process-gone']);

  // 4) timeout forces visible when ready-to-show never fires
  const w4 = makeFakeWindow();
  const events4 = [];
  installWindowShowGuard(w4, { timeoutMs: 80, onShown: (src) => events4.push(src) });
  await new Promise((r) => setTimeout(r, 140));
  assert.equal(w4.showCount, 1);
  assert.deepEqual(events4, ['timeout']);
});

// ─── P1: floorSpawnEnv sanitization & launchToken flag round-trip ───────────

test('P1: floorSpawnEnv strips ELECTRON_RUN_AS_NODE, NODE_OPTIONS, and MD_FLOOR_* while preserving ELECTRON_RENDERER_URL', () => {
  const cleaned = floorSpawnEnv({
    PATH: '/usr/bin',
    ELECTRON_RENDERER_URL: 'http://127.0.0.1:5173',
    ELECTRON_RUN_AS_NODE: '1',
    NODE_OPTIONS: '--inspect=9229',
    NODE_INSPECT_RESUME_ON_START: '1',
    VSCODE_INSPECTOR_OPTIONS: '{"port":1}',
    MD_USER_DATA: '/tmp/parent-data',
    MD_FLOOR_DATA: '/tmp/old-floor',
    MD_FLOOR_SHARED: '/tmp/old-shared',
    MD_FLOOR_HOME: '/tmp/old-home',
    MD_FLOOR_LAUNCH_TOKEN: 'stale-tok',
    CUSTOM_SAFE: 'keep-me'
  });

  assert.equal(cleaned.ELECTRON_RUN_AS_NODE, undefined);
  assert.equal(cleaned.NODE_OPTIONS, undefined);
  assert.equal(cleaned.NODE_INSPECT_RESUME_ON_START, undefined);
  assert.equal(cleaned.VSCODE_INSPECTOR_OPTIONS, undefined);
  assert.equal(cleaned.MD_USER_DATA, undefined);
  assert.equal(cleaned.MD_FLOOR_DATA, undefined);
  assert.equal(cleaned.MD_FLOOR_SHARED, undefined);
  assert.equal(cleaned.MD_FLOOR_HOME, undefined);
  assert.equal(cleaned.MD_FLOOR_LAUNCH_TOKEN, undefined);
  assert.equal(cleaned.ELECTRON_RENDERER_URL, 'http://127.0.0.1:5173');
  assert.equal(cleaned.CUSTOM_SAFE, 'keep-me');

  // Round-trip --floor-launch-token in floorSpawnPlan / parseFloorArgs
  const dataDir = path.resolve(os.tmpdir(), 'floor-data-a');
  const sharedDir = path.resolve(os.tmpdir(), 'floor-shared-a');
  const homeDir = path.resolve(os.tmpdir(), 'floor-home-a');
  const plan = floorSpawnPlan({
    execPath: '/app/munder',
    appPath: '/app',
    packaged: true,
    dataDir,
    sharedDir,
    home: homeDir,
    launchToken: 'floor-tok-123'
  });
  assert.ok(plan.args.includes(`${FLOOR_LAUNCH_TOKEN_FLAG}floor-tok-123`));
  const parsed = parseFloorArgs(plan.args);
  assert.ok(parsed);
  assert.equal(parsed.launchToken, 'floor-tok-123');
});

// ─── P1: .floor-lock PID-reuse stale self-healing & release ─────────────────

test('P1: .floor-lock detects recycled PID from unrelated process as stale and auto-heals on acquire', (t) => {
  const hiveRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'md-floor-lock-'));
  t.after(() => { try { fs.rmSync(hiveRoot, { recursive: true, force: true }); } catch { /* ignore */ } });

  const floorA = { pid: 1001, userData: path.join(hiveRoot, 'ud-a'), version: '0.6.0', exeName: 'munder difflin.exe' };
  const floorB = { pid: 2002, userData: path.join(hiveRoot, 'ud-b'), version: '0.6.0', exeName: 'munder difflin.exe' };

  const acqA = acquireFloorLock(hiveRoot, floorA);
  assert.equal(acqA.ok, true);
  assert.equal(readFloorLock(hiveRoot).exeName, 'munder difflin.exe');

  // Case 1: PID 1001 is alive AND is still Munder Difflin -> held
  const heldCheck = checkFloorLock(hiveRoot, floorB, {
    isAlive: () => true,
    inspectProcessName: () => 'munder difflin.exe'
  });
  assert.equal(heldCheck.state, 'held');

  // Case 2: PID 1001 is alive BUT OS recycled it to an unrelated process (notepad.exe) -> stale!
  const recycledCheck = checkFloorLock(hiveRoot, floorB, {
    isAlive: () => true,
    inspectProcessName: () => 'notepad.exe'
  });
  assert.equal(recycledCheck.state, 'stale');

  // Floor B auto-heals and takes the lock cleanly
  const acqB = acquireFloorLock(hiveRoot, floorB, {
    isAlive: () => true,
    inspectProcessName: () => 'notepad.exe'
  });
  assert.equal(acqB.ok, true);
  assert.equal(acqB.cleared?.pid, 1001);
  assert.equal(readFloorLock(hiveRoot).pid, 2002);

  // Release removes Floor B's own lock, and Floor A cannot remove Floor B's lock
  assert.equal(releaseFloorLock(hiveRoot, floorA), false);
  assert.equal(fs.existsSync(floorLockPath(hiveRoot)), true);
  assert.equal(releaseFloorLock(hiveRoot, floorB), true);
  assert.equal(fs.existsSync(floorLockPath(hiveRoot)), false);
});

test('probeFloor and validateFloorRequest treat orphaned same-userData lock on another folder as free', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'md-orphan-mine-'));
  const currentHome = path.join(tmp, 'company-a');
  const otherHome = path.join(tmp, 'company-b');
  const sharedUserData = path.join(tmp, 'userData');
  fs.mkdirSync(path.join(currentHome, 'hive'), { recursive: true });
  fs.mkdirSync(path.join(otherHome, 'hive'), { recursive: true });

  // Simulate an earlier run of the same userData leaving `.floor-lock` behind in company-b
  acquireFloorLock(path.join(otherHome, 'hive'), { pid: 19744, userData: sharedUserData, version: '0.6.0' });
  // Current run of the same userData is now on company-a
  acquireFloorLock(path.join(currentHome, 'hive'), { pid: process.pid, userData: sharedUserData, version: '0.6.0' });

  const ctx = {
    currentHome,
    userData: sharedUserData,
    hiveRootOf: (h) => path.join(h, 'hive')
  };

  assert.equal(probeFloor(currentHome, ctx).state, 'current');
  assert.equal(probeFloor(otherHome, ctx).state, 'free');

  const vCurrent = validateFloorRequest({ harnessHome: currentHome }, ctx);
  assert.equal(vCurrent.ok, false);
  assert.equal(vCurrent.refusal, 'current');

  const vOther = validateFloorRequest({ harnessHome: otherHome }, ctx);
  assert.equal(vOther.ok, true);
});
