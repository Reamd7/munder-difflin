'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { WebSocket } = require('ws');
const loadTs = require('./load-ts.cjs');

const { IpcTapRegistry, encodeWireValue, decodeWireValue } = loadTs('src/main/web/ipcTap.ts');
const { evaluateWebInvokePolicy, shouldForwardBroadcastToWeb } = loadTs('src/main/web/webPolicy.ts');
const { detectWebAccessHosts, classifyHostKind } = loadTs('src/main/web/networkHosts.ts');
const { readWebAccessConfig, writeWebAccessConfig, rotateWebAccessToken } = loadTs('src/main/web/webConfig.ts');
const {
  companyIdForHome,
  registerWebFloor,
  unregisterWebFloor,
  listLiveWebFloors,
  listAllWebCompanies,
  writeWebHubOwner,
  readWebHubOwner,
  releaseWebHubOwner
} = loadTs('src/main/web/floorRegistry.ts');
const { FloorInternalBridge } = loadTs('src/main/web/floorInternalBridge.ts');
const { PtyClientCoordinator, DESKTOP_CLIENT_ID } = loadTs('src/main/web/ptyClientCoordinator.ts');
const { WebAccessHub } = loadTs('src/main/web/webHub.ts');

function mkTmp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function httpReq(port, method, reqPath, { headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body !== undefined ? (typeof body === 'string' ? body : JSON.stringify(body)) : null;
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      method,
      path: reqPath,
      headers: {
        ...(payload !== null ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } : {}),
        ...headers
      }
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch { /* plain text */ }
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

test('networkHosts classifies Tailscale, EasyTier, LAN, and Localhost cleanly', () => {
  assert.equal(classifyHostKind('Tailscale', '100.101.2.3'), 'tailscale');
  assert.equal(classifyHostKind('utun3', '100.88.1.5'), 'tailscale');
  assert.equal(classifyHostKind('EasyTier', '10.126.126.5'), 'easytier');
  assert.equal(classifyHostKind('et0', '10.144.0.2'), 'easytier');
  assert.equal(classifyHostKind('et_7_7ofl', '10.126.126.100'), 'easytier');
  assert.equal(classifyHostKind('Ethernet', '192.168.1.42'), 'lan');
  assert.equal(classifyHostKind('loopback', '127.0.0.1'), 'localhost');

  const fakeIfaces = {
    'Loopback': [{ address: '127.0.0.1', family: 'IPv4', internal: true }],
    'Wi-Fi': [
      { address: '192.168.1.50', family: 'IPv4', internal: false },
      { address: 'fe80::1', family: 'IPv6', internal: false }
    ],
    'Tailscale': [{ address: '100.90.10.20', family: 'IPv4', internal: false }],
    'EasyTier': [{ address: '10.126.126.9', family: 'IPv4', internal: false }],
    'LinkLocal': [{ address: '169.254.1.2', family: 'IPv4', internal: false }]
  };

  const loopOnly = detectWebAccessHosts({ port: 17899, bindMode: 'loopback', token: 'tok123', interfaces: fakeIfaces });
  assert.equal(loopOnly.length, 1);
  assert.equal(loopOnly[0].ip, '127.0.0.1');
  assert.equal(loopOnly[0].tokenUrl, 'http://127.0.0.1:17899/#token=tok123');

  const lanAll = detectWebAccessHosts({ port: 17899, bindMode: 'lan', token: 'tok123', interfaces: fakeIfaces });
  assert.deepEqual(lanAll.map((h) => h.kind), ['tailscale', 'easytier', 'lan', 'localhost']);
  assert.equal(lanAll[0].ip, '100.90.10.20');
  assert.equal(lanAll[1].ip, '10.126.126.9');
  assert.equal(lanAll[2].ip, '192.168.1.50');
});

test('ipcTap captures handlers, mirrors webContents.send, and round-trips Uint8Array', async () => {
  const tap = new IpcTapRegistry();
  const fakeIpc = {
    handle: () => {},
    on: () => {}
  };
  tap.install(fakeIpc);

  fakeIpc.handle('demo:echoBytes', (_evt, name, bytes) => ({
    name,
    len: bytes instanceof Uint8Array ? bytes.length : -1,
    sum: bytes instanceof Uint8Array ? bytes.reduce((a, b) => a + b, 0) : 0
  }));

  const raw = new Uint8Array([10, 20, 30, 40]);
  const wire = JSON.parse(JSON.stringify(encodeWireValue(raw)));
  const decoded = decodeWireValue(wire);
  assert.ok(decoded instanceof Uint8Array);
  assert.deepEqual([...decoded], [10, 20, 30, 40]);

  const res = await tap.invoke('demo:echoBytes', ['file.bin', decoded]);
  assert.deepEqual(res, { name: 'file.bin', len: 4, sum: 100 });

  const mirrored = [];
  tap.onBroadcast((ch, args) => mirrored.push({ ch, args }));
  const fakeWc = { send: () => {} };
  tap.hookWebContents(fakeWc);
  fakeWc.send('superagent:updated', { ok: true });
  assert.equal(mirrored.length, 1);
  assert.equal(mirrored[0].ch, 'superagent:updated');
  assert.deepEqual(mirrored[0].args, [{ ok: true }]);
});

test('webPolicy blocks destructive host IPCs and suppresses window-only broadcasts', () => {
  assert.equal(evaluateWebInvokePolicy('app:resetAll').action, 'deny');
  assert.equal(evaluateWebInvokePolicy('app:confirmClose').action, 'deny');
  assert.equal(evaluateWebInvokePolicy('config:changeHome').action, 'deny');
  assert.equal(evaluateWebInvokePolicy('window:newFloor').action, 'deny');
  assert.equal(evaluateWebInvokePolicy('window:controls').action, 'mock');
  assert.equal(evaluateWebInvokePolicy('app:openExternal').action, 'mock');
  assert.equal(evaluateWebInvokePolicy('app:copyToClipboard').action, 'mock');
  assert.equal(evaluateWebInvokePolicy('app:readClipboard').action, 'mock');
  assert.equal(evaluateWebInvokePolicy('pty:write').action, 'allow');

  assert.equal(shouldForwardBroadcastToWeb('window:visibility'), false);
  assert.equal(shouldForwardBroadcastToWeb('app:closeRequested'), false);
  assert.equal(shouldForwardBroadcastToWeb('pty:data:pty-god'), true);
  assert.equal(shouldForwardBroadcastToWeb('superagent:updated'), true);
});

test('floorRegistry tracks live floors, prunes dead PIDs, merges closed companies, and handles hub lock', () => {
  const sharedDir = mkTmp('md-web-reg-');
  const homeA = path.join(sharedDir, 'CompanyA');
  const homeB = path.join(sharedDir, 'CompanyB');
  const homeC = path.join(sharedDir, 'CompanyC');
  fs.mkdirSync(homeA, { recursive: true });
  fs.mkdirSync(homeB, { recursive: true });
  fs.mkdirSync(homeC, { recursive: true });

  const aliveSet = new Set([1001, 1002]);
  const isAlive = (pid) => aliveSet.has(pid);

  registerWebFloor(sharedDir, {
    id: companyIdForHome(homeA),
    pid: 1001,
    officeNumber: 1,
    name: 'CompanyA',
    harnessHome: homeA,
    port: 50001,
    secret: 'secA',
    isPrimary: true,
    startedAt: new Date().toISOString()
  }, isAlive);

  registerWebFloor(sharedDir, {
    id: companyIdForHome(homeB),
    pid: 1002,
    officeNumber: 2,
    name: 'CompanyB',
    harnessHome: homeB,
    port: 50002,
    secret: 'secB',
    isPrimary: false,
    startedAt: new Date().toISOString()
  }, isAlive);

  assert.equal(listLiveWebFloors(sharedDir, isAlive).length, 2);

  // Company B crashes -> dead PID pruned automatically
  aliveSet.delete(1002);
  const all = listAllWebCompanies(sharedDir, [homeA, homeB, homeC], isAlive);
  assert.equal(all.length, 3);
  assert.equal(all.find((c) => c.name === 'CompanyA').running, true);
  assert.equal(all.find((c) => c.name === 'CompanyB').running, false);
  assert.equal(all.find((c) => c.name === 'CompanyC').running, false);

  // Hub election lock failover
  writeWebHubOwner(sharedDir, { pid: 1001, port: 17899, bindHost: '127.0.0.1', secret: 'hubsec', since: new Date().toISOString() });
  assert.equal(readWebHubOwner(sharedDir, isAlive)?.pid, 1001);
  assert.equal(readWebHubOwner(sharedDir, isAlive)?.secret, 'hubsec');
  aliveSet.delete(1001);
  assert.equal(readWebHubOwner(sharedDir, isAlive), null);

  unregisterWebFloor(sharedDir, 1001);
  releaseWebHubOwner(sharedDir, 1001);
});

test('E2E: unified WebAccessHub authenticates, serves static assets, and proxies WS RPC to 2 isolated companies', async () => {
  const tmp = mkTmp('md-web-e2e-');
  const sharedDir = path.join(tmp, 'shared');
  const distDir = path.join(tmp, 'dist');
  const homeA = path.join(tmp, 'CompanyA');
  const homeB = path.join(tmp, 'CompanyB');
  const homeClosed = path.join(tmp, 'CompanyClosed');
  for (const d of [sharedDir, distDir, homeA, homeB, homeClosed]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(distDir, 'index.html'), '<!doctype html><html><body>MunderWeb</body></html>', 'utf8');

  // Seed shared web config
  const cfg = readWebAccessConfig(sharedDir);
  assert.ok(cfg.token.length >= 16);
  const enabledCfg = writeWebAccessConfig(sharedDir, { enabled: true, bindMode: 'loopback', port: 17899 });

  // Build Company A internal bridge
  const tapA = new IpcTapRegistry();
  const fakeIpcA = { handle: () => {}, on: () => {} };
  tapA.install(fakeIpcA);
  fakeIpcA.handle('company:whoami', () => ({ company: 'A' }));
  fakeIpcA.handle('drop:saveFile', (_e, name, bytes) => ({ ok: true, name, len: bytes.length }));
  const bridgeA = new FloorInternalBridge({
    tap: tapA,
    getCompanyId: () => companyIdForHome(homeA),
    getCompanyName: () => 'CompanyA',
    getHarnessHome: () => homeA,
    getRoster: () => ({ version: 1, agents: [{ id: 'god-a' }] }),
    getAppVersion: () => '0.6.0'
  });

  // Build Company B internal bridge
  const tapB = new IpcTapRegistry();
  const fakeIpcB = { handle: () => {}, on: () => {} };
  tapB.install(fakeIpcB);
  fakeIpcB.handle('company:whoami', () => ({ company: 'B' }));
  const bridgeB = new FloorInternalBridge({
    tap: tapB,
    getCompanyId: () => companyIdForHome(homeB),
    getCompanyName: () => 'CompanyB',
    getHarnessHome: () => homeB,
    getRoster: () => ({ version: 1, agents: [{ id: 'god-b' }] }),
    getAppVersion: () => '0.6.0'
  });

  const infoA = await bridgeA.start();
  const infoB = await bridgeB.start();

  const livePids = new Set([9001, 9002]);
  const isAlive = (pid) => livePids.has(pid);

  registerWebFloor(sharedDir, {
    id: companyIdForHome(homeA),
    pid: 9001,
    officeNumber: 1,
    name: 'CompanyA',
    harnessHome: homeA,
    port: infoA.port,
    secret: infoA.secret,
    isPrimary: true,
    startedAt: new Date().toISOString()
  }, isAlive);

  registerWebFloor(sharedDir, {
    id: companyIdForHome(homeB),
    pid: 9002,
    officeNumber: 2,
    name: 'CompanyB',
    harnessHome: homeB,
    port: infoB.port,
    secret: infoB.secret,
    isPrimary: false,
    startedAt: new Date().toISOString()
  }, isAlive);

  let openedHomes = [];
  const hub = new WebAccessHub({
    sharedDir,
    rendererDistDir: distDir,
    getRecentHives: () => [homeA, homeB, homeClosed],
    openCompany: async (h) => {
      openedHomes.push(h);
      // Simulate the newly spawned floor registering itself in web-floors/<pid>.json
      livePids.add(9003);
      registerWebFloor(sharedDir, {
        id: companyIdForHome(h),
        pid: 9003,
        officeNumber: 3,
        name: 'CompanyClosed',
        harnessHome: h,
        port: infoA.port,
        secret: infoA.secret,
        isPrimary: false,
        startedAt: new Date().toISOString()
      }, isAlive);
      return { ok: true };
    },
    isAlive
  });

  // Bind ephemeral port 0 by overriding port directly on applyConfig
  const startRes = await hub.applyConfig({ ...enabledCfg, port: 0 });
  assert.equal(startRes.ok, true);
  const hubPort = hub.getBoundPort();
  assert.ok(hubPort > 0);

  try {
    // 1. Static asset + path traversal guard
    const indexRes = await httpReq(hubPort, 'GET', '/');
    assert.equal(indexRes.status, 200);
    assert.ok(indexRes.text.includes('MunderWeb'));

    const travRes = await httpReq(hubPort, 'GET', '/..%2F..%2Fpackage.json');
    assert.ok(travRes.status === 403 || travRes.status === 404);

    // 2. Unauthenticated API rejected & query-string ?token= is NEVER accepted (P0-6)
    const unauth = await httpReq(hubPort, 'GET', '/api/companies');
    assert.equal(unauth.status, 401);
    const queryTok = await httpReq(hubPort, 'GET', `/api/companies?token=${encodeURIComponent(enabledCfg.token)}`);
    assert.equal(queryTok.status, 401);

    // 3. Cross-port Origin rejected on mutating POST (P0-6 CSWSH guard)
    const crossOriginPost = await httpReq(hubPort, 'POST', '/api/auth/login', {
      headers: { origin: 'http://127.0.0.1:3000' },
      body: { token: enabledCfg.token }
    });
    assert.equal(crossOriginPost.status, 403);

    // 3b. Bad login rejected
    const badLogin = await httpReq(hubPort, 'POST', '/api/auth/login', { body: { token: 'wrong-token' } });
    assert.equal(badLogin.status, 401);

    // 4. Valid login sets HttpOnly cookie
    const goodLogin = await httpReq(hubPort, 'POST', '/api/auth/login', { body: { token: enabledCfg.token } });
    assert.equal(goodLogin.status, 200);
    const setCookie = goodLogin.headers['set-cookie']?.[0] ?? '';
    assert.ok(setCookie.includes('md_web_session='));
    assert.ok(setCookie.includes('HttpOnly'));
    const cookieHeader = setCookie.split(';')[0];

    // 5. List companies returns 2 running + 1 closed
    const listRes = await httpReq(hubPort, 'GET', '/api/companies', { headers: { cookie: cookieHeader } });
    assert.equal(listRes.status, 200);
    assert.equal(listRes.json.companies.length, 3);

    // 6. Bootstrap routes cleanly to Company A vs Company B
    const idA = companyIdForHome(homeA);
    const idB = companyIdForHome(homeB);
    const bootA = await httpReq(hubPort, 'GET', `/api/bootstrap?company=${idA}`, { headers: { cookie: cookieHeader } });
    assert.equal(bootA.status, 200);
    assert.equal(bootA.json.bootstrap.companyName, 'CompanyA');
    assert.equal(bootA.json.bootstrap.roster.agents[0].id, 'god-a');

    const bootB = await httpReq(hubPort, 'GET', `/api/bootstrap?company=${idB}`, { headers: { cookie: cookieHeader } });
    assert.equal(bootB.status, 200);
    assert.equal(bootB.json.bootstrap.companyName, 'CompanyB');
    assert.equal(bootB.json.bootstrap.roster.agents[0].id, 'god-b');

    // 6b. Strict company routing: explicit offline company NEVER silently falls back to Company A (P0-4)
    const bootOffline = await httpReq(hubPort, 'GET', '/api/bootstrap?company=nonexistent12', { headers: { cookie: cookieHeader } });
    assert.equal(bootOffline.status, 503);
    assert.equal(bootOffline.json.code, 'company-offline');

    // 6c. Cross-port CSWSH on WS upgrade is rejected with 403 (P0-6)
    const cswshRejected = await new Promise((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${hubPort}/api/ws?company=${idA}`, {
        headers: { cookie: cookieHeader, origin: 'http://127.0.0.1:3000' }
      });
      ws.once('unexpected-response', (_req, res) => resolve(res.statusCode));
      ws.once('open', () => { ws.close(); resolve(200); });
      ws.once('error', () => resolve(-1));
    });
    assert.equal(cswshRejected, 403);

    // 7. Bidirectional WS RPC proxy to Company A & Company B + broadcast isolation
    const openWs = (companyId) => new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${hubPort}/api/ws?company=${companyId}`, {
        headers: { cookie: cookieHeader }
      });
      ws.once('open', () => resolve(ws));
      ws.once('error', reject);
    });

    const wsA = await openWs(idA);
    const wsB = await openWs(idB);

    const invokeWs = (ws, id, channel, args = []) => new Promise((resolve) => {
      const onMsg = (raw) => {
        const m = JSON.parse(raw.toString('utf8'));
        if (m.type === 'result' && m.id === id) {
          ws.off('message', onMsg);
          resolve(m);
        }
      };
      ws.on('message', onMsg);
      ws.send(JSON.stringify({ type: 'invoke', id, channel, args }));
    });

    const rA = await invokeWs(wsA, 1, 'company:whoami');
    assert.deepEqual(rA, { type: 'result', id: 1, ok: true, value: { company: 'A' } });

    const rB = await invokeWs(wsB, 1, 'company:whoami');
    assert.deepEqual(rB, { type: 'result', id: 1, ok: true, value: { company: 'B' } });

    // Binary Uint8Array wire roundtrip through WS proxy
    const rBytes = await invokeWs(wsA, 2, 'drop:saveFile', ['img.png', encodeWireValue(new Uint8Array([1, 2, 3, 4, 5]))]);
    assert.deepEqual(rBytes, { type: 'result', id: 2, ok: true, value: { ok: true, name: 'img.png', len: 5 } });

    // Blocked destructive channel denied by policy
    const rBlocked = await invokeWs(wsA, 3, 'app:resetAll');
    assert.equal(rBlocked.ok, false);

    // PTY broadcast on Company A reaches wsA and NOT wsB
    const gotA = new Promise((resolve) => {
      const onMsg = (raw) => {
        const m = JSON.parse(raw.toString('utf8'));
        if (m.type === 'event' && m.channel === 'pty:data:pty-god') {
          wsA.off('message', onMsg);
          resolve(m);
        }
      };
      wsA.on('message', onMsg);
    });
    let leakedToB = false;
    wsB.on('message', (raw) => {
      const m = JSON.parse(raw.toString('utf8'));
      if (m.type === 'event' && m.channel === 'pty:data:pty-god') leakedToB = true;
    });

    bridgeA.emitPtyEvent('pty:data:pty-god', 'hello from company A');
    const evA = await gotA;
    assert.deepEqual(evA.args, ['hello from company A']);
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(leakedToB, false);

    // 8. Remote open closed company
    const openRes = await httpReq(hubPort, 'POST', '/api/companies/open', {
      headers: { cookie: cookieHeader },
      body: { harnessHome: homeClosed }
    });
    assert.equal(openRes.status, 200);
    assert.equal(openRes.json.ok, true);
    assert.deepEqual(openedHomes, [homeClosed]);

    // 9. Kick clients via internal Hub endpoint invalidates session cookie & closes sockets (P1-3)
    const owner = readWebHubOwner(sharedDir, () => true);
    assert.ok(owner && owner.secret);
    const kickRes = await httpReq(hubPort, 'POST', '/internal/hub/kick', {
      headers: { 'x-hub-secret': owner.secret }
    });
    assert.equal(kickRes.status, 200);
    assert.ok(kickRes.json.kicked >= 2);
    const afterKick = await httpReq(hubPort, 'GET', '/api/companies', { headers: { cookie: cookieHeader } });
    assert.equal(afterKick.status, 401);

    // 9b. Bearer token brute-force is rate-limited (P0-6)
    let got429 = false;
    for (let i = 0; i < 12; i++) {
      const r = await httpReq(hubPort, 'GET', '/api/companies', { headers: { authorization: `Bearer wrong-${i}` } });
      if (r.status === 429) { got429 = true; break; }
    }
    assert.equal(got429, true);

    // 10. /internal/hub/apply reconfigures port immediately without self-deadlock (Audit #1)
    const oldPort = hubPort;
    writeWebAccessConfig(sharedDir, { enabled: true, bindMode: 'loopback', port: 0 });
    const applyStart = Date.now();
    const applyRes = await httpReq(oldPort, 'POST', '/internal/hub/apply', {
      headers: { 'x-hub-secret': owner.secret }
    });
    assert.equal(applyRes.status, 200);
    assert.equal(applyRes.json.ok, true);
    assert.ok(Date.now() - applyStart < 2000, 'apply must respond immediately without srv.close deadlock');

    // 11. Rotate token persists a new token
    const rotated = rotateWebAccessToken(sharedDir);
    assert.notEqual(rotated.token, enabledCfg.token);
  } finally {
    await hub.stop();
    await bridgeA.stop();
    await bridgeB.stop();
  }
});

test('PtyClientCoordinator prevents resize tug-of-war and duplicate terminal reports across Desktop + multiple Web tabs', () => {
  let desktopOpen = true;
  const resizes = [];
  const coord = new PtyClientCoordinator({
    hasDesktopWindow: () => desktopOpen,
    applyResize: (id, cols, rows) => resizes.push({ id, cols, rows })
  });

  // 1. Desktop opens at 180x45
  assert.equal(coord.onResize(DESKTOP_CLIENT_ID, 'pty-god', 180, 45), true);
  assert.deepEqual(resizes, [{ id: 'pty-god', cols: 180, rows: 45 }]);

  // 2. Two Web clients attach passively (Laptop 120x35 + Phone 48x24) -> must NOT yank Desktop size!
  coord.attachWebClient('web-1');
  coord.attachWebClient('web-2');
  assert.equal(coord.onResize('web-1', 'pty-god', 120, 35), false);
  assert.equal(coord.onResize('web-2', 'pty-god', 48, 24), false);
  assert.equal(resizes.length, 1);

  // 3. Only Desktop answers automatic terminal reports (wake = false) while Desktop is open
  assert.equal(coord.onWrite(DESKTOP_CLIENT_ID, 'pty-god', false), true);
  assert.equal(coord.onWrite('web-1', 'pty-god', false), false);
  assert.equal(coord.onWrite('web-2', 'pty-god', false), false);

  // 4. Phone actively types (wake = true) -> Phone takes resize ownership and PTY fits to 48x24
  assert.equal(coord.onWrite('web-2', 'pty-god', true), true);
  assert.equal(coord.getOwner('pty-god'), 'web-2');
  assert.deepEqual(resizes.at(-1), { id: 'pty-god', cols: 48, rows: 24 });

  // 5. Desktop actively types -> ownership smoothly returns to Desktop (180x45)
  assert.equal(coord.onWrite(DESKTOP_CLIENT_ID, 'pty-god', true), true);
  assert.deepEqual(resizes.at(-1), { id: 'pty-god', cols: 180, rows: 45 });

  // 6. Desktop closes into Headless mode -> ownership + report responder transfer to web-1 (120x35)
  desktopOpen = false;
  coord.onDesktopClosed();
  assert.equal(coord.getOwner('pty-god'), 'web-1');
  assert.deepEqual(resizes.at(-1), { id: 'pty-god', cols: 120, rows: 35 });
  assert.equal(coord.onWrite('web-1', 'pty-god', false), true);
  assert.equal(coord.onWrite('web-2', 'pty-god', false), false);

  // 7. web-1 disconnects -> web-2 automatically becomes responder and resize owner (48x24)
  coord.detachWebClient('web-1');
  assert.equal(coord.getOwner('pty-god'), 'web-2');
  assert.deepEqual(resizes.at(-1), { id: 'pty-god', cols: 48, rows: 24 });
  assert.equal(coord.onWrite('web-2', 'pty-god', false), true);
});
