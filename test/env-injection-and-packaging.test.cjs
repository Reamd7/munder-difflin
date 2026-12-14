'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('./load-ts.cjs');

const { withLoopbackNoProxy } = loadTs('src/main/hookTransport.ts');
const {
  withLoopbackBypass,
  buildProxyEnvPatch,
  applyProxyEnvPatch
} = loadTs('src/main/proxyEnv.ts');
const { buildPtyEnv } = loadTs('src/main/ptyEnv.ts');
const {
  parseWindowsRegPathOutput,
  expandWindowsEnvVars,
  mergeWindowsPaths,
  windowsRefreshedPath,
  resetWindowsPathCache
} = loadTs('src/main/shellEnv.ts');
const { HiveManager } = loadTs('src/main/hive.ts');

// ─── Bug 1: NO_PROXY quote stripping, ::1, and incremental merge in hive.ts ───

test('Bug 1: withLoopbackNoProxy strips outer quotes, deduplicates case-insensitively, and enforces ::1', () => {
  assert.equal(
    withLoopbackNoProxy('"127.0.0.1,localhost",127.0.0.1,localhost'),
    '127.0.0.1,localhost,::1'
  );
  assert.equal(
    withLoopbackNoProxy('"127.0.0.1,localhost"'),
    '127.0.0.1,localhost,::1'
  );
  assert.equal(
    withLoopbackNoProxy(' "corp.local" , \'LocalHost\' , ::1 '),
    'corp.local,LocalHost,::1,127.0.0.1'
  );
  assert.equal(withLoopbackNoProxy('""'), '127.0.0.1,localhost,::1');
  assert.equal(withLoopbackNoProxy(undefined), '127.0.0.1,localhost,::1');

  // proxyEnv.withLoopbackBypass also cleans stray quotes
  assert.equal(
    withLoopbackBypass('"127.0.0.1,localhost"', ['internal.corp', '"extra.local"', '10.*']),
    '127.0.0.1,localhost,::1,internal.corp,extra.local'
  );
});

test('Bug 1: HiveManager.ensureAgent merges NO_PROXY incrementally from proxy-merged baseEnv without overwriting', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'md-hive-noproxy-'));
  const prevNoProxy = process.env.NO_PROXY;
  const prevLowerNoProxy = process.env.no_proxy;
  t.after(() => {
    if (prevNoProxy === undefined) delete process.env.NO_PROXY;
    else process.env.NO_PROXY = prevNoProxy;
    if (prevLowerNoProxy === undefined) delete process.env.no_proxy;
    else process.env.no_proxy = prevLowerNoProxy;
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  // Simulate dirty quoted process.env.NO_PROXY
  process.env.NO_PROXY = '"127.0.0.1,localhost"';
  delete process.env.no_proxy;

  const hive = new HiveManager(() => tmp);

  const proxyPatch = buildProxyEnvPatch({
    configuredProxy: '',
    parentEnv: { NO_PROXY: '"127.0.0.1,localhost"' },
    platform: 'win32',
    winSystemProxy: { proxyUrl: 'http://127.0.0.1:7890', bypass: ['internal.corp', '10.*'] }
  });
  const baseEnv = applyProxyEnvPatch({ NO_PROXY: '"127.0.0.1,localhost"' }, proxyPatch, 'win32');

  // Non-Claude provider (e.g. antigravity)
  const agyInj = await hive.ensureAgent(
    { id: 'agy-1', name: 'Agy', provider: 'antigravity', cwd: tmp },
    { baseEnv }
  );
  assert.ok(!agyInj.env.NO_PROXY.includes('"'), `unexpected quote in NO_PROXY: ${agyInj.env.NO_PROXY}`);
  assert.equal(agyInj.env.NO_PROXY, '127.0.0.1,localhost,::1,internal.corp');

  // Claude provider
  const claudeInj = await hive.ensureAgent(
    { id: 'claude-1', name: 'Claude', provider: 'claude', cwd: tmp },
    { baseEnv }
  );
  assert.ok(!claudeInj.env.NO_PROXY.includes('"'), `unexpected quote in NO_PROXY: ${claudeInj.env.NO_PROXY}`);
  assert.equal(claudeInj.env.NO_PROXY, '127.0.0.1,localhost,::1,internal.corp');
});

// ─── Bug 2: Windows case-insensitive dedup across all env keys in ptyEnv.ts ──

test('Bug 2: buildPtyEnv deduplicates ALL keys case-insensitively on win32 while preserving POSIX case sensitivity', () => {
  const winEnv = buildPtyEnv(
    {
      Path: 'C:\\stale',
      ComSpec: 'C:\\Windows\\system32\\cmd.exe',
      Http_Proxy: 'http://old:1111',
      no_proxy: 'old.local',
      MixedKey: 'from-parent'
    },
    'C:\\fresh\\bin',
    {
      HTTP_PROXY: 'http://127.0.0.1:7890',
      http_proxy: 'http://127.0.0.1:7890',
      NO_PROXY: '127.0.0.1,localhost,::1',
      no_proxy: '127.0.0.1,localhost,::1',
      MIXEDKEY: 'from-agent',
      comspec: 'C:\\Windows\\system32\\cmd.exe'
    },
    'win32'
  );

  // Ensure zero case-folded duplicate keys exist in the Windows env block
  const lowerKeys = Object.keys(winEnv).map((k) => k.toLowerCase());
  assert.equal(lowerKeys.length, new Set(lowerKeys).size, `duplicate case keys found: ${Object.keys(winEnv).join(', ')}`);

  assert.equal(winEnv.PATH, 'C:\\fresh\\bin');
  assert.ok(!('Path' in winEnv));
  assert.equal(winEnv.HTTP_PROXY, 'http://127.0.0.1:7890');
  assert.ok(!('http_proxy' in winEnv));
  assert.equal(winEnv.NO_PROXY, '127.0.0.1,localhost,::1');
  assert.ok(!('no_proxy' in winEnv));
  assert.equal(winEnv.MIXEDKEY, 'from-agent');
  assert.ok(!('MixedKey' in winEnv));

  // Same-layer different values: later entry wins, still 1 key
  const overrideLater = buildPtyEnv({}, 'C:\\bin', { FOO: 'first', foo: 'second' }, 'win32');
  assert.equal(overrideLater.foo, 'second');
  assert.ok(!('FOO' in overrideLater));

  // POSIX retains both HTTP_PROXY and http_proxy
  const posixEnv = buildPtyEnv(
    {},
    '/usr/bin',
    {
      HTTP_PROXY: 'http://127.0.0.1:7890',
      http_proxy: 'http://127.0.0.1:7890',
      NO_PROXY: '127.0.0.1,localhost,::1',
      no_proxy: '127.0.0.1,localhost,::1'
    },
    'darwin'
  );
  assert.equal(posixEnv.HTTP_PROXY, 'http://127.0.0.1:7890');
  assert.equal(posixEnv.http_proxy, 'http://127.0.0.1:7890');
  assert.equal(posixEnv.NO_PROXY, '127.0.0.1,localhost,::1');
  assert.equal(posixEnv.no_proxy, '127.0.0.1,localhost,::1');
});

// ─── Bug 3: Disabled proxy deletes HTTP_PROXY/HTTPS_PROXY/ALL_PROXY (no "") ──

test('Bug 3: disabled proxy (off/direct/none) genuinely removes inherited HTTP_PROXY, HTTPS_PROXY, ALL_PROXY and lowercase variants', () => {
  const inherited = {
    HTTP_PROXY: 'http://127.0.0.1:7890',
    HTTPS_PROXY: 'http://127.0.0.1:7890',
    ALL_PROXY: 'socks5://127.0.0.1:7891',
    http_proxy: 'http://127.0.0.1:7890',
    https_proxy: 'http://127.0.0.1:7890',
    all_proxy: 'socks5://127.0.0.1:7891',
    KEEP_ME: 'yes'
  };

  for (const mode of ['off', 'direct', 'none']) {
    const patch = buildProxyEnvPatch({
      configuredProxy: mode,
      parentEnv: inherited,
      platform: 'win32',
      winSystemProxy: { proxyUrl: 'http://127.0.0.1:7890', bypass: [] }
    });

    for (const key of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy']) {
      assert.equal(patch[key], undefined, `${mode}: ${key} must be undefined (not empty string)`);
    }

    for (const platform of ['win32', 'darwin']) {
      const child = buildPtyEnv(
        platform === 'win32' ? { ...inherited, All_Proxy: 'socks5://127.0.0.1:9999' } : inherited,
        platform === 'win32' ? 'C:\\bin' : '/usr/bin',
        patch,
        platform
      );
      for (const k of Object.keys(child)) {
        assert.ok(
          !['http_proxy', 'https_proxy', 'all_proxy'].includes(k.toLowerCase()),
          `${mode}/${platform}: proxy var ${k} must be deleted, got ${JSON.stringify(child[k])}`
        );
      }
      assert.equal(child.KEEP_ME, 'yes');
      assert.ok(child.NO_PROXY.includes('127.0.0.1'));
      assert.ok(child.NO_PROXY.includes('::1'));
    }

    const appliedWin = applyProxyEnvPatch({ ...inherited, All_Proxy: 'socks5://127.0.0.1:9999' }, patch, 'win32');
    assert.ok(!Object.keys(appliedWin).some((k) => ['http_proxy', 'https_proxy', 'all_proxy'].includes(k.toLowerCase())));
  }
});

// ─── Bug 4: Windows registry PATH refresh, %VAR% expansion, merge & cache ────

test('Bug 4: Windows registry PATH parsing, %VAR% expansion, deduplication, and fallback', () => {
  const regOut = `
HKEY_CURRENT_USER\\Environment
    Path    REG_EXPAND_SZ    %USERPROFILE%\\AppData\\Local\\Programs\\Tool\\bin;%LOCALAPPDATA%\\agy\\bin
`;
  assert.equal(
    parseWindowsRegPathOutput(regOut),
    '%USERPROFILE%\\AppData\\Local\\Programs\\Tool\\bin;%LOCALAPPDATA%\\agy\\bin'
  );
  assert.equal(parseWindowsRegPathOutput('ERROR: The system was unable to find the specified registry key'), null);

  const env = {
    SystemRoot: 'C:\\Windows',
    USERPROFILE: 'C:\\Users\\alice',
    LOCALAPPDATA: 'C:\\Users\\alice\\AppData\\Local',
    NESTED: '%USERPROFILE%\\tools'
  };
  assert.equal(
    expandWindowsEnvVars('%systemroot%\\system32;%NESTED%\\bin;%UNKNOWN_VAR%\\x', env),
    'C:\\Windows\\system32;C:\\Users\\alice\\tools\\bin;%UNKNOWN_VAR%\\x'
  );

  const merged = mergeWindowsPaths({
    machinePath: '%SystemRoot%\\system32;"C:\\Program Files\\Git\\cmd\\"',
    userPath: '%LOCALAPPDATA%\\agy\\bin;c:\\windows\\system32',
    processPath: 'C:\\Program Files\\Git\\cmd;C:\\session-only\\nvm\\v22',
    env
  });
  assert.deepEqual(merged.split(';'), [
    'C:\\Windows\\system32',
    'C:\\Program Files\\Git\\cmd\\',
    'C:\\Users\\alice\\AppData\\Local\\agy\\bin',
    'C:\\session-only\\nvm\\v22'
  ]);

  // windowsRefreshedPath combines HKLM + HKCU + processPath
  const queriedKeys = [];
  const refreshed = windowsRefreshedPath({
    env: { ...env, PATH: 'C:\\Windows\\system32;C:\\runtime-added\\bin' },
    queryReg: (key) => {
      queriedKeys.push(key);
      if (key.startsWith('HKLM\\')) return '%SystemRoot%\\system32';
      if (key.startsWith('HKCU\\')) return '%LOCALAPPDATA%\\newly-installed\\bin';
      return null;
    }
  });
  assert.equal(queriedKeys.length, 2);
  assert.ok(refreshed.includes('C:\\Users\\alice\\AppData\\Local\\newly-installed\\bin'));
  assert.ok(refreshed.includes('C:\\runtime-added\\bin'));

  // Safe fallback when both registry queries fail/throw
  const fallback = windowsRefreshedPath({
    env: { Path: 'C:\\fallback\\bin' },
    queryReg: () => { throw new Error('reg denied'); }
  });
  assert.equal(fallback, 'C:\\fallback\\bin');

  // Live Windows smoke test (when running on win32)
  if (process.platform === 'win32') {
    resetWindowsPathCache();
    const live = windowsRefreshedPath({ force: true });
    assert.ok(live.length > 0, 'Expected non-empty live Windows PATH');
    assert.ok(!live.toLowerCase().includes('%systemroot%'), 'Expected %SystemRoot% to be expanded');
  }
});

// ─── Item 5: electron-builder.yml extraResources parity with paths.ts ────────

test('Item 5: electron-builder.yml extraResources ships md-work.cjs, md-remote-worker.cjs, md-cli.cjs and all existing bundled helpers', () => {
  const root = path.resolve(__dirname, '..');
  const yml = fs.readFileSync(path.join(root, 'electron-builder.yml'), 'utf8');

  const requiredMappings = [
    ['resources/md-slack-reply.cjs', 'md-slack-reply.cjs'],
    ['resources/md-secret.cjs', 'md-secret.cjs'],
    ['resources/kg.cjs', 'kg.cjs'],
    ['src/main/kg-core.cjs', 'kg-core.cjs'],
    ['resources/skills', 'skills'],
    ['resources/md-work.cjs', 'md-work.cjs'],
    ['resources/md-remote-worker.cjs', 'md-remote-worker.cjs'],
    ['resources/md-cli.cjs', 'md-cli.cjs']
  ];

  for (const [from, to] of requiredMappings) {
    assert.ok(
      fs.existsSync(path.join(root, from)),
      `Expected extraResources source to exist on disk: ${from}`
    );
    const re = new RegExp(`-\\s+from:\\s*${from.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\r?\\n\\s+to:\\s*${to.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`);
    assert.match(yml, re, `electron-builder.yml extraResources missing mapping ${from} -> ${to}`);
  }
});
