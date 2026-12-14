'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('./load-ts.cjs');

const {
  parseWindowsRegProxyOutput,
  detectWindowsSystemProxy,
  resolveProxySettings,
  buildProxyEnvPatch
} = loadTs('src/main/proxyEnv.ts');

const {
  parseAgyModelsOutput,
  probeLocalAgyModels,
  resetAgyModelsCache
} = loadTs('src/main/agyModels.ts');

const {
  applyRemoteModelCatalog,
  applyLocalProbedModels,
  modelsForProvider,
  recommendedModelForProvider
} = loadTs('src/renderer/src/store/config.ts');

test.afterEach(() => {
  applyRemoteModelCatalog(null);
  applyLocalProbedModels(null);
  resetAgyModelsCache();
});

test('parseWindowsRegProxyOutput handles single host, protocol map, disabled proxy, and ProxyOverride', () => {
  const single = parseWindowsRegProxyOutput(`
HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings
    ProxyEnable    REG_DWORD    0x1
    ProxyServer    REG_SZ    127.0.0.1:7890
    ProxyOverride    REG_SZ    localhost;127.*;internal.corp;<local>
  `);
  assert.equal(single.enabled, true);
  assert.equal(single.proxyUrl, 'http://127.0.0.1:7890');
  assert.deepEqual(single.bypass, ['localhost', '127.*', 'internal.corp']);

  const mapped = parseWindowsRegProxyOutput(`
    ProxyEnable    REG_DWORD    0x1
    ProxyServer    REG_SZ    http=127.0.0.1:7890;https=127.0.0.1:7891
  `);
  assert.equal(mapped.enabled, true);
  assert.equal(mapped.proxyUrl, 'http://127.0.0.1:7891');

  const off = parseWindowsRegProxyOutput(`
    ProxyEnable    REG_DWORD    0x0
    ProxyServer    REG_SZ    127.0.0.1:7890
  `);
  assert.equal(off.enabled, false);
  assert.equal(off.proxyUrl, null);
});

test('buildProxyEnvPatch enforces priority (config > env > windows-system), direct opt-out, and loopback NO_PROXY', () => {
  // 1) Explicit config wins over env & Windows system proxy
  const cfgPatch = buildProxyEnvPatch({
    configuredProxy: '127.0.0.1:9999',
    parentEnv: { HTTP_PROXY: 'http://127.0.0.1:8888', NO_PROXY: 'corp.local' },
    platform: 'win32',
    winSystemProxy: { proxyUrl: 'http://127.0.0.1:7890', bypass: [] }
  });
  assert.equal(cfgPatch.HTTP_PROXY, 'http://127.0.0.1:9999');
  assert.equal(cfgPatch.HTTPS_PROXY, 'http://127.0.0.1:9999');
  assert.ok(cfgPatch.NO_PROXY.includes('127.0.0.1'));
  assert.ok(cfgPatch.NO_PROXY.includes('localhost'));
  assert.ok(cfgPatch.NO_PROXY.includes('::1'));
  assert.ok(cfgPatch.NO_PROXY.includes('corp.local'));

  // 2) Falls back to Windows system proxy when env has no proxy
  const winPatch = buildProxyEnvPatch({
    configuredProxy: '',
    parentEnv: {},
    platform: 'win32',
    winSystemProxy: { proxyUrl: 'http://127.0.0.1:7890', bypass: ['internal.corp', '10.*'] }
  });
  assert.equal(winPatch.HTTP_PROXY, 'http://127.0.0.1:7890');
  assert.equal(winPatch.HTTPS_PROXY, 'http://127.0.0.1:7890');
  assert.ok(winPatch.NO_PROXY.includes('127.0.0.1'));
  assert.ok(winPatch.NO_PROXY.includes('internal.corp'));
  assert.ok(!winPatch.NO_PROXY.includes('10.*'));

  // 3) 'direct' explicitly removes proxy vars (including ALL_PROXY) rather than setting ""
  const directRes = resolveProxySettings({
    configuredProxy: 'direct',
    parentEnv: { HTTP_PROXY: 'http://127.0.0.1:7890', ALL_PROXY: 'socks5://127.0.0.1:7891' },
    platform: 'win32',
    winSystemProxy: { proxyUrl: 'http://127.0.0.1:7890', bypass: [] }
  });
  assert.equal(directRes.source, 'disabled');
  const directPatch = buildProxyEnvPatch({
    configuredProxy: 'direct',
    parentEnv: { HTTP_PROXY: 'http://127.0.0.1:7890', ALL_PROXY: 'socks5://127.0.0.1:7891' }
  });
  assert.equal(directPatch.HTTP_PROXY, undefined);
  assert.equal(directPatch.HTTPS_PROXY, undefined);
  assert.equal(directPatch.ALL_PROXY, undefined);
  assert.equal(directPatch.http_proxy, undefined);
  assert.equal(directPatch.https_proxy, undefined);
  assert.equal(directPatch.all_proxy, undefined);
  assert.ok('HTTP_PROXY' in directPatch);
  assert.ok('ALL_PROXY' in directPatch);
});

test('parseAgyModelsOutput parses real agy v1.5.30 TSV models (Neon, Carbon, Hydrogen, Orchestrator, Opus 5.5)', () => {
  const sample = [
    'Fetching available models...',
    'gemini-4-neon-high\tGemini 4 Neon (High)',
    'gemini-4-neon-xhigh\tGemini 4 Neon (XHigh)',
    'gemini-4-carbon-high\tGemini 4 Carbon (High)',
    'gemini-4-hydrogen-high\tGemini 4 Hydrogen (High)',
    'gemini-pro-orchestrator-neon\tOrchestrator (Neon)',
    'claude-opus-5-5-high\tClaude Opus 5.5 (High)'
  ].join('\n');

  const parsed = parseAgyModelsOutput(sample);
  assert.equal(parsed[0].label, 'CLI default');
  assert.equal(parsed[0].id, undefined);
  assert.deepEqual(parsed.slice(1, 4), [
    { id: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' },
    { id: 'gemini-4-neon-xhigh', label: 'Gemini 4 Neon (XHigh)' },
    { id: 'gemini-4-carbon-high', label: 'Gemini 4 Carbon (High)' }
  ]);

  // Applying local probed models surfaces Neon in pickers & updates recommendedModelForProvider
  applyLocalProbedModels({ antigravity: parsed });
  const ids = modelsForProvider('antigravity').map((m) => m.id);
  assert.ok(ids.includes('gemini-4-neon-high'));
  assert.ok(ids.includes('gemini-pro-orchestrator-neon'));
  assert.ok(!ids.includes('Gemini 3.1 Pro (High)'));
  assert.equal(recommendedModelForProvider('antigravity'), 'gemini-4-neon-high');
});

test('Live Windows integration: auto-detects system proxy with cleared env and probes real agy models (gemini-4-neon-high)', async (t) => {
  if (process.platform !== 'win32') return;
  const agyExe = path.join(process.env.LOCALAPPDATA || '', 'agy', 'bin', 'agy.exe');
  if (!fs.existsSync(agyExe)) return;

  const sysProxy = detectWindowsSystemProxy(true);
  assert.ok(sysProxy.proxyUrl, 'Expected Windows system proxy (e.g. http://127.0.0.1:7890) to be detected');

  // Simulate launching Electron from Explorer with NO HTTP_PROXY/HTTPS_PROXY in parentEnv
  const bareParent = { ...process.env };
  delete bareParent.HTTP_PROXY;
  delete bareParent.HTTPS_PROXY;
  delete bareParent.http_proxy;
  delete bareParent.https_proxy;
  delete bareParent.ALL_PROXY;
  delete bareParent.all_proxy;

  const patch = buildProxyEnvPatch({ configuredProxy: '', parentEnv: bareParent, platform: 'win32' });
  assert.equal(patch.HTTP_PROXY, sysProxy.proxyUrl);
  assert.equal(patch.HTTPS_PROXY, sysProxy.proxyUrl);
  assert.ok(patch.NO_PROXY.includes('127.0.0.1'));

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-agy-probe-'));
  const cachePath = path.join(dir, 'agy-models-cache.json');
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } });

  const childEnv = { ...bareParent, ...patch };
  const models = await probeLocalAgyModels({
    bin: agyExe,
    env: childEnv,
    cwd: process.cwd(),
    cachePath,
    force: true,
    timeoutMs: 20_000
  });

  assert.ok(models.length > 2, `Expected live agy models, got ${models.length}`);
  assert.ok(models.some((m) => m.id === 'gemini-4-neon-high'), 'Expected live agy models to include gemini-4-neon-high');
  assert.ok(fs.existsSync(cachePath), 'Expected agy-models-cache.json to be persisted');
});
