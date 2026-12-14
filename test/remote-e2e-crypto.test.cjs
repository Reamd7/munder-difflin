'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const WebSocket = require('ws');
const loadTs = require('./load-ts.cjs');

const { PersistStore } = loadTs('src/main/db.ts');
const { openNodeSqliteDriver } = loadTs('src/main/superagent/sqliteAdapter.ts');
const { HiveManager } = loadTs('src/main/hive.ts');
const { PtyManager } = loadTs('src/main/pty.ts');
const { RemoteExecutionManager } = loadTs('src/main/remote/manager.ts');
const {
  SecureChannel,
  computeX25519Shared,
  credentialKeyId,
  deriveSessionKeys,
  formatFingerprint,
  generateEphemeralX25519,
  generateGatewayIdentity,
  generateNonceB64,
  generateSelfSignedTlsCert,
  hydrateGatewayIdentity,
  hydrateGatewayTlsCert,
  importX25519PublicKey,
  serializeGatewayIdentity,
  sha256HexBytes,
  verifyPin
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
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`);
}

function createHarness(t, opts = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-remote-crypto-'));
  const dataDir = path.join(dir, 'userdata');
  const workDir = path.join(dir, 'workspace');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(workDir, { recursive: true });

  const store = new PersistStore(path.join(dir, 'harness.db'), openNodeSqliteDriver);
  store.open();
  const hive = new HiveManager(() => dir);
  const ptyManager = new PtyManager();
  let clock = opts.initialNow ?? Date.now();
  const now = () => (opts.manualClock ? clock : Date.now());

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
    rateLimit: opts.rateLimit,
    handshakeTimeoutMs: opts.handshakeTimeoutMs,
    now
  });

  const children = [];
  const spawnWorker = (args) => {
    const stdout = [];
    const stderr = [];
    const child = spawn(process.execPath, [WORKER_SCRIPT, ...args], {
      windowsHide: true,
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
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch {}
  });

  return {
    dir,
    dataDir,
    workDir,
    store,
    manager,
    ptyManager,
    spawnWorker,
    advanceClock: (ms) => { clock += ms; }
  };
}

/** Raw programmatic Noise-lite client for negative crypto tests (tamper/replay/plaintext injection). */
async function connectRawEncryptedClient(wsUrl, rawToken, authKind = 'static') {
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

  const queue = [];
  let waiter = null;
  ws.on('message', (raw) => {
    const parsed = JSON.parse(String(raw));
    if (waiter) {
      const fn = waiter;
      waiter = null;
      fn(parsed);
    } else {
      queue.push(parsed);
    }
  });
  const nextMsg = (timeoutMs = 5000) => new Promise((resolve, reject) => {
    if (queue.length > 0) return resolve(queue.shift());
    const tm = setTimeout(() => reject(new Error('Timed out waiting for WS message')), timeoutMs);
    waiter = (m) => { clearTimeout(tm); resolve(m); };
  });

  ws.send(JSON.stringify(wHello));
  const gHello = await nextMsg();
  assert.equal(gHello.type, 'enc.hello');
  const gwStatic = importX25519PublicKey(gHello.static);
  const gwEph = importX25519PublicKey(gHello.eph);
  const dh1 = computeX25519Shared(eph.privateKey, gwStatic.publicKey);
  const dh2 = computeX25519Shared(eph.privateKey, gwEph.publicKey);
  const keys = deriveSessionKeys({
    role: 'worker',
    wHello,
    gHello,
    tokenHashHex,
    dh1,
    dh2
  });
  const channel = new SecureChannel(keys);
  const encReady = await nextMsg();
  const ready = channel.open(encReady);
  assert.equal(ready.type, 'enc.ready');

  const authEnv = channel.seal({
    type: 'enc.auth',
    proto: 1,
    worker: 'test-raw-client',
    version: '1.0.0',
    platform: process.platform,
    arch: process.arch,
    hostname: 'raw-test',
    defaultCwd: process.cwd(),
    detectedClis: []
  });
  ws.send(JSON.stringify(authEnv));

  return { ws, channel, authEnv, nextMsg };
}

test('MD-SecureLink crypto primitives: X25519 identity, pin check, AES-GCM tamper/replay defense, pure-Node X.509 cert', () => {
  // 1) Gateway identity persistence & constant-time pin verification
  const id = generateGatewayIdentity(1700000000000);
  assert.match(id.fingerprint, /^SHA256:[A-Za-z0-9_-]{43}$/);
  assert.match(id.fingerprintHex, /^([0-9A-F]{4} ){9}[0-9A-F]{4}$/);
  const hydrated = hydrateGatewayIdentity(serializeGatewayIdentity(id));
  assert.ok(hydrated);
  assert.equal(hydrated.fingerprint, id.fingerprint);
  assert.equal(verifyPin(hydrated.publicKeyDer, id.fingerprint), true);
  assert.equal(verifyPin(hydrated.publicKeyDer, id.fingerprint.slice(7)), true);
  assert.equal(verifyPin(hydrated.publicKeyDer, 'SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'), false);

  // 2) Full Noise-lite session key derivation + SAS match + AES-256-GCM tamper & replay rejection
  const tokenHashHex = sha256HexBytes('mdr_super_secret_token');
  const keyId = credentialKeyId(tokenHashHex);
  const wEph = generateEphemeralX25519();
  const gEph = generateEphemeralX25519();
  const wHello = { type: 'enc.hello', v: 1, authKind: 'static', keyId, eph: wEph.publicKeyB64, nonce: generateNonceB64() };
  const gHello = { type: 'enc.hello', v: 1, eph: gEph.publicKeyB64, static: id.publicKeyDerB64, nonce: generateNonceB64() };

  const wKeys = deriveSessionKeys({
    role: 'worker',
    wHello,
    gHello,
    tokenHashHex,
    dh1: computeX25519Shared(wEph.privateKey, id.publicKey),
    dh2: computeX25519Shared(wEph.privateKey, gEph.publicKey)
  });
  const gKeys = deriveSessionKeys({
    role: 'gateway',
    wHello,
    gHello,
    tokenHashHex,
    dh1: computeX25519Shared(id.privateKey, wEph.publicKey),
    dh2: computeX25519Shared(gEph.privateKey, wEph.publicKey)
  });
  assert.equal(wKeys.sasCode, gKeys.sasCode);
  assert.match(wKeys.sasCode, /^\d{3}-\d{3}$/);

  const wChan = new SecureChannel(wKeys);
  const gChan = new SecureChannel(gKeys);

  const env0 = wChan.seal({ type: 'hello', secret: 'api-key-123' });
  const env1 = wChan.seal({ type: 'pty.input', data: 'ls -la\n' });
  assert.equal(env0.seq, 0);
  assert.equal(env1.seq, 1);
  assert.ok(!env0.ct.includes('api-key-123'));

  // Valid open
  assert.deepEqual(gChan.open(env0), { type: 'hello', secret: 'api-key-123' });
  // Replay seq 0 rejected
  assert.throws(() => gChan.open(env0), /Replay or out-of-order/);
  // Tampered ciphertext rejected (and does not advance recvSeq)
  const tamperedBuf = Buffer.from(env1.ct, 'base64');
  tamperedBuf[0] ^= 0xff;
  assert.throws(() => gChan.open({ type: 'enc', seq: 1, ct: tamperedBuf.toString('base64') }));
  // Original valid env1 still succeeds because failed auth did not advance recvSeq
  assert.deepEqual(gChan.open(env1), { type: 'pty.input', data: 'ls -la\n' });
  // Plaintext object rejected
  assert.throws(() => gChan.open({ type: 'hello' }), /Expected encrypted envelope/);

  // 3) Pure-Node X.509 v3 self-signed certificate generation (no external openssl)
  const tlsCert = generateSelfSignedTlsCert(['127.0.0.1', '192.168.1.10', 'my-host.local']);
  assert.match(tlsCert.certPem, /-----BEGIN CERTIFICATE-----/);
  assert.match(tlsCert.keyPem, /-----BEGIN PRIVATE KEY-----/);
  assert.match(tlsCert.fingerprint, /^SHA256:[A-Za-z0-9_-]{43}$/);
  const x509 = new crypto.X509Certificate(tlsCert.certPem);
  assert.match(x509.subject, /Munder Difflin Remote Gateway/);
  assert.ok(x509.subjectAltName.includes('IP Address:127.0.0.1'));
  assert.ok(x509.subjectAltName.includes('DNS:localhost'));
  const hydratedCert = hydrateGatewayTlsCert(tlsCert);
  assert.equal(hydratedCert?.fingerprint, tlsCert.fingerprint);
});

test('P0 E2E: gateway identity persisted in userData, bootstrap command has SHA-256 + pin, encrypted RPC & PTY work', async (t) => {
  const h = createHarness(t);
  const gwStatus = await h.manager.start({ enabled: true, port: 0, bindHost: '127.0.0.1', publicHost: '127.0.0.1' });

  // Gateway identity persisted to userData file + KV
  const idFile = path.join(h.dataDir, 'remote-gateway-identity.json');
  assert.equal(fs.existsSync(idFile), true, 'gateway identity file must be persisted under userData');
  assert.match(gwStatus.fingerprint, /^SHA256:[A-Za-z0-9_-]{43}$/);
  assert.equal(gwStatus.workerSha256, sha256HexBytes(fs.readFileSync(WORKER_SCRIPT)));

  const { machine, bootstrap } = await h.manager.saveMachine({
    name: 'Encrypted-Node',
    mode: 'agent',
    defaultCwd: h.workDir
  });

  // Bootstrap commands include SHA-256 integrity check + gateway pin + one-time mdb_ bootstrap token
  assert.equal(bootstrap.pin, gwStatus.fingerprint);
  assert.equal(bootstrap.workerSha256, gwStatus.workerSha256);
  assert.ok(bootstrap.bootstrapToken.startsWith('mdb_'));
  assert.ok(bootstrap.bashCommand.includes(gwStatus.workerSha256));
  assert.ok(bootstrap.bashCommand.includes(`--pin "${gwStatus.fingerprint}"`));
  assert.ok(bootstrap.bashCommand.includes(`--token "${bootstrap.bootstrapToken}"`));
  assert.ok(bootstrap.powershellCommand.includes(gwStatus.workerSha256));
  assert.ok(bootstrap.powershellCommand.includes(`--pin "${gwStatus.fingerprint}"`));

  // Connect real worker with --pin + bootstrap token
  const credFile = path.join(h.dir, 'cred-p0.json');
  const w = h.spawnWorker([
    '--url', bootstrap.wsUrl,
    '--token', bootstrap.bootstrapToken,
    '--pin', bootstrap.pin,
    '--cred-file', credFile,
    '--cwd', h.workDir,
    '--once'
  ]);

  await waitUntil(() => h.manager.getMachineView(machine.id)?.status === 'online', 10_000, `online (stderr=${w.stderr()})`);
  const view = h.manager.getMachineView(machine.id);
  assert.equal(view.encrypted, true);
  assert.equal(view.securityMode, 'device-enrolled');
  assert.match(view.sasCode, /^\d{3}-\d{3}$/);
  assert.ok(w.stdout().includes(`SAS: ${view.sasCode}`), `worker stdout must show matching SAS ${view.sasCode}`);

  // Probe + listDir + PTY over encrypted tunnel
  const probe = await h.manager.probeMachine(machine.id);
  assert.equal(probe.probe.ok, true);
  const dirRes = await h.manager.listRemoteDir(machine.id, h.workDir);
  assert.equal(dirRes.ok, true);

  const echoScript = path.join(h.workDir, 'echo-pty.cjs');
  fs.writeFileSync(echoScript, `
process.stdin.setEncoding('utf8');
console.log('ENC_PTY_UP');
process.stdin.on('data', (d) => { const s = d.trim(); if (s) console.log('ENC_ECHO:' + s); });
setInterval(() => {}, 1000);
`, 'utf8');
  const sp = await h.manager.spawnRemoteAgent(
    { id: 'pty-enc-1', cwd: h.workDir, command: process.execPath, args: [echoScript], cols: 80, rows: 24 },
    'custom',
    machine.id,
    null
  );
  assert.equal(sp.ok, true, sp.error);
  await waitUntil(() => h.ptyManager.tail('pty-enc-1').includes('ENC_PTY_UP'), 8000, 'encrypted PTY up');
  h.ptyManager.write('pty-enc-1', 'SECRET_TUNNEL_MSG\r');
  await waitUntil(() => h.ptyManager.tail('pty-enc-1').includes('ENC_ECHO:SECRET_TUNNEL_MSG'), 5000, 'encrypted PTY echo');
  h.ptyManager.kill('pty-enc-1');
});

test('Negative security: wrong token rejected, MITM gateway fingerprint mismatch rejected', async (t) => {
  const h = createHarness(t);
  const gwStatus = await h.manager.start({ enabled: true, port: 0, bindHost: '127.0.0.1', publicHost: '127.0.0.1' });
  const { machine, bootstrap } = await h.manager.saveMachine({ name: 'Neg-Node', mode: 'agent', defaultCwd: h.workDir });

  // 1) Wrong token rejected
  const wBadTok = h.spawnWorker([
    '--url', bootstrap.wsUrl,
    '--token', 'mdb_000000000000000000000000000000000000000000000000',
    '--pin', gwStatus.fingerprint,
    '--cred-file', path.join(h.dir, 'bad-tok.json'),
    '--once'
  ]);
  const badCode = await wBadTok.waitExit(8000);
  assert.notEqual(badCode, 0);
  assert.equal(h.manager.getMachineView(machine.id)?.status, 'offline');
  assert.ok(h.manager.gatewayStatus().failedHandshakeCount >= 1);

  // 2) Wrong gateway pin (MITM simulation) rejected BEFORE sending auth
  const fakePin = 'SHA256:BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB';
  const wMitm = h.spawnWorker([
    '--url', bootstrap.wsUrl,
    '--token', bootstrap.bootstrapToken,
    '--pin', fakePin,
    '--cred-file', path.join(h.dir, 'mitm.json'),
    '--once'
  ]);
  const mitmCode = await wMitm.waitExit(8000);
  assert.equal(mitmCode, 3, `MITM pin mismatch must exit 3 (stderr=${wMitm.stderr()})`);
  assert.match(wMitm.stderr(), /fingerprint mismatch/i);
  assert.equal(h.manager.getMachineView(machine.id)?.status, 'offline');
});

test('Live WS frame tamper, replay nonce/seq, and plaintext injection close encrypted channel (4402)', async (t) => {
  const h = createHarness(t);
  await h.manager.start({ enabled: true, port: 0, bindHost: '127.0.0.1', publicHost: '127.0.0.1' });
  const { machine, bootstrap } = await h.manager.saveMachine({ name: 'Frame-Node', mode: 'agent', defaultCwd: h.workDir });

  // A) Replay seq=0 envelope after handshake
  const c1 = await connectRawEncryptedClient(bootstrap.wsUrl, bootstrap.token, 'static');
  await waitUntil(() => h.manager.getMachineView(machine.id)?.status === 'online', 5000, 'c1 online');
  const c1Close = new Promise((r) => c1.ws.once('close', (code) => r(code)));
  c1.ws.send(JSON.stringify(c1.authEnv)); // replay seq 0!
  assert.equal(await c1Close, 4402);

  // B) Tampered ciphertext on next seq
  const c2 = await connectRawEncryptedClient(bootstrap.wsUrl, bootstrap.token, 'static');
  await waitUntil(() => h.manager.getMachineView(machine.id)?.status === 'online', 5000, 'c2 online');
  const c2Close = new Promise((r) => c2.ws.once('close', (code) => r(code)));
  const validEnv = c2.channel.seal({ type: 'hello' });
  const buf = Buffer.from(validEnv.ct, 'base64');
  buf[buf.length - 1] ^= 0x01; // corrupt GCM auth tag
  c2.ws.send(JSON.stringify({ type: 'enc', seq: validEnv.seq, ct: buf.toString('base64') }));
  assert.equal(await c2Close, 4402);

  // C) Plaintext frame injection on encrypted channel
  const c3 = await connectRawEncryptedClient(bootstrap.wsUrl, bootstrap.token, 'static');
  await waitUntil(() => h.manager.getMachineView(machine.id)?.status === 'online', 5000, 'c3 online');
  const c3Close = new Promise((r) => c3.ws.once('close', (code) => r(code)));
  c3.ws.send(JSON.stringify({ type: 'hello', hostname: 'injected' }));
  assert.equal(await c3Close, 4402);

  const cryptoErrors = h.manager.gateway.getAuditEvents().filter((e) => e.kind === 'frame.crypto_error');
  assert.ok(cryptoErrors.length >= 3, `expected >=3 frame.crypto_error audit events, got ${cryptoErrors.length}`);
});

test('P1 10-minute one-time bootstrap ticket expiry, single-use enforcement, 0600 device credential enrollment, reconnect without token, and revocation', async (t) => {
  const h = createHarness(t, { manualClock: true, initialNow: 1_750_000_000_000 });
  const gwStatus = await h.manager.start({ enabled: true, port: 0, bindHost: '127.0.0.1', publicHost: '127.0.0.1' });
  const { machine } = await h.manager.saveMachine({ name: 'Enroll-Node', mode: 'agent', defaultCwd: h.workDir });

  // 1) Expired bootstrap ticket (advance clock past 10 minutes)
  const expBootstrap = h.manager.getBootstrap(machine.id);
  h.advanceClock(10 * 60 * 1000 + 1000);
  const wExp = h.spawnWorker([
    '--url', expBootstrap.wsUrl,
    '--token', expBootstrap.bootstrapToken,
    '--pin', gwStatus.fingerprint,
    '--cred-file', path.join(h.dir, 'expired.json'),
    '--once'
  ]);
  const expCode = await wExp.waitExit(8000);
  assert.notEqual(expCode, 0);
  assert.match(wExp.stderr(), /ticket-expired/i);
  assert.ok(h.manager.gateway.getAuditEvents().some((e) => e.kind === 'handshake.ticket_expired'));

  // 2) Fresh bootstrap ticket enrolls persistent 0600 device credential
  const fresh = h.manager.getBootstrap(machine.id);
  const credFile = path.join(h.dir, 'device-cred.json');
  const w1 = h.spawnWorker([
    '--url', fresh.wsUrl,
    '--token', fresh.bootstrapToken,
    '--pin', gwStatus.fingerprint,
    '--cred-file', credFile,
    '--cwd', h.workDir,
    '--once'
  ]);
  await waitUntil(() => fs.existsSync(credFile) && h.manager.getMachineView(machine.id)?.status === 'online', 10_000, 'enrolled & cred saved');
  const saved = JSON.parse(fs.readFileSync(credFile, 'utf8'));
  assert.ok(saved.deviceId.startsWith('dev_'));
  assert.ok(saved.deviceSecret.startsWith('mdd_'));
  assert.equal(saved.machineId, machine.id);
  assert.equal(saved.gatewayFingerprint, gwStatus.fingerprint);
  assert.ok(!w1.stdout().includes(saved.deviceSecret), 'device secret must never be printed to stdout');
  assert.ok(!w1.stderr().includes(saved.deviceSecret), 'device secret must never be printed to stderr');
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(credFile).mode & 0o777, 0o600);
  }
  assert.equal(h.manager.getMachineView(machine.id).enrolledDeviceCount, 1);

  // Stop first worker
  await stopChild(w1.child);
  await waitUntil(() => h.manager.getMachineView(machine.id)?.status === 'offline', 5000, 'w1 offline');

  // 3) Replaying the already-used one-time bootstrap ticket MUST fail
  const wReplayTicket = h.spawnWorker([
    '--url', fresh.wsUrl,
    '--token', fresh.bootstrapToken,
    '--pin', gwStatus.fingerprint,
    '--cred-file', path.join(h.dir, 'replay-ticket.json'),
    '--once'
  ]);
  assert.notEqual(await wReplayTicket.waitExit(8000), 0);

  // 4) Reconnect WITHOUT --token using only the saved 0600 device credential (3-DH device-bound!)
  const w2 = h.spawnWorker([
    '--url', fresh.wsUrl,
    '--pin', gwStatus.fingerprint,
    '--cred-file', credFile,
    '--cwd', h.workDir,
    '--once'
  ]);
  await waitUntil(() => h.manager.getMachineView(machine.id)?.status === 'online', 10_000, `device reconnect (stderr=${w2.stderr()})`);
  const view2 = h.manager.getMachineView(machine.id);
  assert.equal(view2.encrypted, true);
  assert.equal(view2.securityMode, 'device-bound');
  assert.equal(view2.deviceId, saved.deviceId);
  const probe2 = await h.manager.probeMachine(machine.id);
  assert.equal(probe2.probe.ok, true);

  // 5) Revoking device disconnects worker and blocks subsequent reconnect with revoked credential
  const revokedCount = h.manager.revokeMachineDevices(machine.id);
  assert.equal(revokedCount, 1);
  assert.equal(h.manager.getMachineView(machine.id).enrolledDeviceCount, 0);
  await waitUntil(() => h.manager.getMachineView(machine.id)?.status === 'offline', 5000, 'revoked offline');
  await stopChild(w2.child);

  const w3 = h.spawnWorker([
    '--url', fresh.wsUrl,
    '--pin', gwStatus.fingerprint,
    '--cred-file', credFile,
    '--once'
  ]);
  assert.notEqual(await w3.waitExit(8000), 0);
});

test('Encryption mode auto vs require: plaintext allowed in auto, dropped & rejected in require while bootstrap/device succeeds', async (t) => {
  const h = createHarness(t);
  await h.manager.start({ enabled: true, port: 0, bindHost: '127.0.0.1', publicHost: '127.0.0.1', encryption: 'auto' });
  const { machine, bootstrap } = await h.manager.saveMachine({ name: 'Mode-Node', mode: 'agent', defaultCwd: h.workDir });

  // 1) In `auto` mode, legacy --plain worker connects and is flagged unencrypted
  const wPlain = h.spawnWorker([
    '--url', bootstrap.wsUrl,
    '--token', bootstrap.token,
    '--plain',
    '--cwd', h.workDir,
    '--once'
  ]);
  await waitUntil(() => h.manager.getMachineView(machine.id)?.status === 'online', 8000, `plain online (stderr=${wPlain.stderr()})`);
  const plainView = h.manager.getMachineView(machine.id);
  assert.equal(plainView.encrypted, false);
  assert.equal(plainView.securityMode, 'plaintext');

  // 2) Switching gateway to `require` immediately drops the active plaintext connection
  const reqStatus = await h.manager.saveGatewayConfig({ encryption: 'require' });
  assert.equal(reqStatus.encryption, 'require');
  await waitUntil(() => h.manager.getMachineView(machine.id)?.status === 'offline', 5000, 'plain disconnected on require');
  await stopChild(wPlain.child);

  // 3) New plaintext connection is rejected in `require` mode (HTTP 426)
  const wPlain2 = h.spawnWorker([
    '--url', bootstrap.wsUrl,
    '--token', bootstrap.token,
    '--plain',
    '--once'
  ]);
  assert.notEqual(await wPlain2.waitExit(8000), 0);
  assert.match(wPlain2.stderr(), /426|Encryption required/i);

  // 4) Legacy static mdr_ token is rejected in `require` mode
  const wStatic = h.spawnWorker([
    '--url', bootstrap.wsUrl,
    '--token', bootstrap.token,
    '--pin', reqStatus.fingerprint,
    '--cred-file', path.join(h.dir, 'static-in-require.json'),
    '--once'
  ]);
  assert.notEqual(await wStatic.waitExit(8000), 0);
  assert.match(wStatic.stderr(), /encryption-required/i);

  // 5) One-time bootstrap ticket + pin succeeds in `require` mode
  const fresh = h.manager.getBootstrap(machine.id);
  const wReqOk = h.spawnWorker([
    '--url', fresh.wsUrl,
    '--token', fresh.bootstrapToken,
    '--pin', fresh.pin,
    '--cred-file', path.join(h.dir, 'require-ok.json'),
    '--cwd', h.workDir,
    '--once'
  ]);
  await waitUntil(() => h.manager.getMachineView(machine.id)?.status === 'online', 8000, `require ok (stderr=${wReqOk.stderr()})`);
  assert.equal(h.manager.getMachineView(machine.id).encrypted, true);
});

test('P1 Handshake rate limiting rejects bursts with HTTP 429 and records audit event', async (t) => {
  const h = createHarness(t, { rateLimit: { maxAttempts: 3, windowMs: 60_000 } });
  const gwStatus = await h.manager.start({ enabled: true, port: 0, bindHost: '127.0.0.1', publicHost: '127.0.0.1' });

  const dialRaw = () => new Promise((resolve) => {
    const ws = new WebSocket(gwStatus.wsUrl);
    ws.once('open', () => {
      ws.close();
      resolve({ status: 101 });
    });
    ws.once('unexpected-response', (_req, res) => {
      resolve({ status: res.statusCode });
    });
    ws.once('error', (err) => resolve({ status: 0, error: err.message }));
  });

  assert.equal((await dialRaw()).status, 101);
  assert.equal((await dialRaw()).status, 101);
  assert.equal((await dialRaw()).status, 101);
  const fourth = await dialRaw();
  assert.equal(fourth.status, 429, `4th handshake within rate window must get 429, got ${JSON.stringify(fourth)}`);

  const st = h.manager.gatewayStatus();
  assert.ok(st.rateLimitedCount >= 1);
  assert.ok(st.recentAuditEvents.some((e) => e.kind === 'handshake.rate_limited'));
});

test('P1 Optional Direct TLS (wss://) with pure-Node self-signed cert pin & identity rotation', async (t) => {
  const h = createHarness(t);
  const tlsStatus = await h.manager.start({
    enabled: true,
    port: 0,
    bindHost: '127.0.0.1',
    publicHost: '127.0.0.1',
    tlsEnabled: true
  });
  assert.equal(tlsStatus.running, true);
  assert.equal(tlsStatus.tlsEnabled, true);
  assert.match(tlsStatus.wsUrl, /^wss:\/\/127\.0\.0\.1:\d+\/remote\/ws$/);
  assert.match(tlsStatus.tlsFingerprint, /^SHA256:[A-Za-z0-9_-]{43}$/);

  const { machine, bootstrap } = await h.manager.saveMachine({ name: 'TLS-Node', mode: 'agent', defaultCwd: h.workDir });
  assert.equal(bootstrap.tlsPin, tlsStatus.tlsFingerprint);
  assert.ok(bootstrap.bashCommand.includes(`--tls-pin "${tlsStatus.tlsFingerprint}"`));

  // 1) Wrong TLS pin rejected immediately with exit code 3
  const wBadTls = h.spawnWorker([
    '--url', bootstrap.wsUrl,
    '--token', bootstrap.bootstrapToken,
    '--pin', bootstrap.pin,
    '--tls-pin', 'SHA256:CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC',
    '--cred-file', path.join(h.dir, 'bad-tls.json'),
    '--once'
  ]);
  const badTlsCode = await wBadTls.waitExit(8000);
  assert.equal(badTlsCode, 3, `bad TLS pin must exit 3 (stderr=${wBadTls.stderr()})`);
  assert.match(wBadTls.stderr(), /TLS certificate pin mismatch/i);

  // 2) Matching TLS pin + gateway Noise pin connects cleanly over wss:// + Noise-lite double encryption
  const wGoodTls = h.spawnWorker([
    '--url', bootstrap.wsUrl,
    '--token', bootstrap.bootstrapToken,
    '--pin', bootstrap.pin,
    '--tls-pin', bootstrap.tlsPin,
    '--cred-file', path.join(h.dir, 'good-tls.json'),
    '--cwd', h.workDir,
    '--once'
  ]);
  await waitUntil(() => h.manager.getMachineView(machine.id)?.status === 'online', 10_000, `tls online (stderr=${wGoodTls.stderr()})`);
  const probe = await h.manager.probeMachine(machine.id);
  assert.equal(probe.probe.ok, true);

  // 3) Resetting gateway identity rotates BOTH X25519 fingerprint & TLS fingerprint and disconnects node
  const rotated = await h.manager.resetGatewayIdentity();
  assert.notEqual(rotated.fingerprint, tlsStatus.fingerprint);
  assert.notEqual(rotated.tlsFingerprint, tlsStatus.tlsFingerprint);
  assert.ok(h.manager.gateway.getAuditEvents().some((e) => e.kind === 'identity.reset'));
});
