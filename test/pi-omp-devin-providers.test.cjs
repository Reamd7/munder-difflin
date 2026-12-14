'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { spawn, spawnSync } = require('node:child_process');
const loadTs = require('./load-ts.cjs');

const { HiveManager, PI_EXTENSION, DEVIN_HOOK_SHIM } = loadTs('src/main/hive.ts');
const {
  inferAgentProvider,
  isAgentProvider,
  providerPreset,
  bridgeOf
} = loadTs('src/shared/agentProvider.ts');
const { buildSpawnCommand, modelsForProvider } = loadTs('src/renderer/src/store/config.ts');
const { ENGINE_NAME, ENGINE_MONOGRAM } = loadTs('src/shared/engine.ts');
const { windowsFallbackCandidates } = loadTs('src/main/shellEnv.ts');

function withFakeHome(t) {
  const hiveHome = fs.mkdtempSync(path.join(os.tmpdir(), 'md-prov-hive-'));
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'md-prov-user-'));
  const realHome = process.env.HOME;
  const realProfile = process.env.USERPROFILE;
  process.env.HOME = fakeHome;
  process.env.USERPROFILE = fakeHome;
  t.after(() => {
    if (realHome === undefined) delete process.env.HOME; else process.env.HOME = realHome;
    if (realProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = realProfile;
    fs.rmSync(hiveHome, { recursive: true, force: true });
    fs.rmSync(fakeHome, { recursive: true, force: true });
  });
  assert.equal(os.homedir(), fakeHome, 'home redirect failed');
  return { hiveHome, fakeHome };
}

function makeSockPath(label) {
  const rand = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  if (process.platform === 'win32') return `\\\\.\\pipe\\md-${label}-${rand}`;
  return path.join(os.tmpdir(), `md-${label}-${rand}.sock`);
}

function startMockHookServer(sockPath, replyFn) {
  const received = [];
  const server = net.createServer((socket) => {
    let buf = '';
    socket.setEncoding('utf8');
    socket.on('data', (chunk) => {
      buf += chunk;
      const idx = buf.indexOf('\n');
      if (idx >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (line) {
          try {
            const frame = JSON.parse(line);
            received.push(frame);
            const reply = replyFn ? replyFn(frame) : null;
            if (reply) socket.write(JSON.stringify(reply) + '\n');
          } catch (_) { /* ignore */ }
        }
        socket.end();
      }
    });
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(sockPath, () => resolve({ server, received }));
  });
}

test('installPiHooks copies auth.json and config files from ~/.pi/agent without clobbering extensions.json or copying sessions/', async (t) => {
  const { hiveHome, fakeHome } = withFakeHome(t);
  const userPiDir = path.join(fakeHome, '.pi', 'agent');
  fs.mkdirSync(path.join(userPiDir, 'sessions'), { recursive: true });
  fs.writeFileSync(path.join(userPiDir, 'auth.json'), JSON.stringify({ anthropic: { token: 'sk-test' } }), 'utf8');
  fs.writeFileSync(path.join(userPiDir, 'settings.json'), JSON.stringify({ theme: 'dark' }), 'utf8');
  fs.writeFileSync(path.join(userPiDir, 'models.json'), JSON.stringify({ default: 'anthropic/claude-sonnet-4-5' }), 'utf8');
  fs.writeFileSync(path.join(userPiDir, 'models-store.json'), JSON.stringify({ version: 2 }), 'utf8');
  fs.writeFileSync(path.join(userPiDir, 'config.yml'), 'defaultModel: opus\n', 'utf8');
  fs.writeFileSync(path.join(userPiDir, 'extensions.json'), JSON.stringify({ name: 'user-override' }), 'utf8');
  fs.writeFileSync(path.join(userPiDir, 'sessions', 'old.jsonl'), '{}\n', 'utf8');

  const hive = new HiveManager(() => hiveHome);
  const injection = await hive.ensureAgent({ id: 'pi-auth-test', name: 'Pi Auth', provider: 'pi', cwd: hiveHome });
  const piDir = injection.env.PI_CODING_AGENT_DIR;
  assert.ok(piDir, 'PI_CODING_AGENT_DIR should be set');

  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(piDir, 'auth.json'), 'utf8')), { anthropic: { token: 'sk-test' } });
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(piDir, 'settings.json'), 'utf8')), { theme: 'dark' });
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(piDir, 'models.json'), 'utf8')), { default: 'anthropic/claude-sonnet-4-5' });
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(piDir, 'models-store.json'), 'utf8')), { version: 2 });
  assert.equal(fs.readFileSync(path.join(piDir, 'config.yml'), 'utf8'), 'defaultModel: opus\n');
  assert.equal(JSON.parse(fs.readFileSync(path.join(piDir, 'extensions.json'), 'utf8')).name, 'munder-hive-bridge');
  assert.equal(fs.existsSync(path.join(piDir, 'sessions')), false, 'sessions/ must not be copied');
});

test('PI_EXTENSION emits SessionStart and deduped UserPromptSubmit per turn', async () => {
  const frames = [];
  const handlers = new Map();
  const mockNet = {
    createConnection(_sock, onConnect) {
      const sock = {
        end(data) { frames.push(JSON.parse(String(data).trim())); },
        on() { return this; }
      };
      process.nextTick(onConnect);
      return sock;
    }
  };
  const pi = { on(event, fn) { handlers.set(event, fn); } };
  const mod = { exports: {} };
  vm.runInNewContext(PI_EXTENSION, {
    module: mod,
    exports: mod.exports,
    require(req) { if (req === 'node:net') return mockNet; throw new Error(req); },
    process: { env: { AGENT_ID: 'pi-u1', HIVE_SOCK: '\\\\.\\pipe\\pi-u1' } },
    globalThis: { pi }
  }, { filename: 'hive-bridge.js', timeout: 1000 });

  handlers.get('session_start')({ sessionId: 'sess-123' });
  handlers.get('input')({ text: 'hello from inbox' });
  // Duplicate before_agent_start in same turn should be deduped
  handlers.get('before_agent_start')({ prompt: 'hello from inbox' });
  handlers.get('tool_call')({ toolName: 'bash', input: { command: 'ls' } });
  handlers.get('tool_result')({ toolName: 'bash', input: { command: 'ls' } });
  handlers.get('agent_end')();
  // Next turn without input event should fire via before_agent_start
  handlers.get('before_agent_start')({ prompt: 'second turn prompt' });
  await new Promise((r) => setImmediate(r));

  assert.deepEqual(
    frames.map((f) => [f.hook_event_name, f.session_id ?? f.prompt ?? f.tool_name ?? null]),
    [
      ['SessionStart', 'sess-123'],
      ['UserPromptSubmit', 'hello from inbox'],
      ['PreToolUse', 'bash'],
      ['PostToolUse', 'bash'],
      ['Stop', null],
      ['UserPromptSubmit', 'second turn prompt']
    ]
  );
});

test('omp is a first-class provider that loads -e bridge + --append-system-prompt without overriding PI_CODING_AGENT_DIR', async (t) => {
  const { hiveHome } = withFakeHome(t);
  assert.equal(isAgentProvider('omp'), true);
  assert.equal(inferAgentProvider('omp --model opus'), 'omp');
  assert.equal(inferAgentProvider('oh-my-pi --auto-approve'), 'omp');
  assert.equal(ENGINE_NAME.omp, 'Oh My Pi');
  assert.equal(ENGINE_MONOGRAM.omp, 'Om');

  const preset = providerPreset('omp');
  assert.equal(preset.defaultCommand, 'omp');
  assert.equal(preset.autoModeFlag, '--auto-approve');
  assert.equal(preset.initialPromptFlag, '--append-system-prompt');
  assert.equal(preset.resumeFlag, '--resume');
  assert.deepEqual(bridgeOf('omp'), { kind: 'hooks', shim: 'omp' });
  assert.equal(
    buildSpawnCommand({ defaultCommand: 'claude', autoMode: true }, 'opus', 'omp'),
    'omp --model opus --auto-approve'
  );
  assert.ok(modelsForProvider('omp').some((m) => m.id === 'opus'));

  const winCandidates = windowsFallbackCandidates('omp', {
    APPDATA: 'C:\\Users\\test\\AppData\\Roaming',
    LOCALAPPDATA: 'C:\\Users\\test\\AppData\\Local',
    USERPROFILE: 'C:\\Users\\test'
  });
  assert.ok(winCandidates.includes('C:\\Users\\test\\AppData\\Local\\Tern\\omp\\bin\\omp.exe'));
  assert.ok(winCandidates.includes('C:\\Users\\test\\.bun\\bin\\omp.exe'));

  const hive = new HiveManager(() => hiveHome);
  const injection = await hive.ensureAgent({ id: 'omp-agent-1', name: 'Omp Worker', provider: 'omp', cwd: hiveHome });
  assert.equal(injection.env.PI_CODING_AGENT_DIR, undefined, 'omp must NOT override PI_CODING_AGENT_DIR');
  assert.equal(injection.seedPrompt, undefined);
  assert.equal(injection.args.length, 4);
  assert.equal(injection.args[0], '-e');
  assert.ok(injection.args[1].endsWith('omp-hive-bridge.mjs'));
  assert.ok(fs.existsSync(injection.args[1]));
  assert.equal(injection.args[2], '--append-system-prompt');
  assert.match(injection.args[3], /HIVE PROTOCOL/);
});

test('live local omp binary loads generated omp-hive-bridge.mjs and emits SessionStart over HIVE_SOCK', async (t) => {
  const probe = spawnSync('omp', ['--version'], { encoding: 'utf8', timeout: 5000, windowsHide: true });
  if (probe.status !== 0) {
    t.skip('omp binary not installed on PATH');
    return;
  }

  const hiveHome = fs.mkdtempSync(path.join(os.tmpdir(), 'md-omp-live-'));
  const sessionDir = path.join(hiveHome, 'omp-sessions');
  fs.mkdirSync(sessionDir, { recursive: true });

  const sockPath = makeSockPath('omp-live');
  const { server, received } = await startMockHookServer(sockPath);

  const hive = new HiveManager(() => hiveHome);
  const injection = await hive.ensureAgent({ id: 'omp-live-1', name: 'Omp Live', provider: 'omp', cwd: hiveHome });
  const extPath = injection.args[1];

  const child = spawn(
    'omp',
    [
      '--mode=rpc',
      '--no-ui',
      '--session-dir=' + sessionDir,
      '--no-extensions',
      '--no-skills',
      '--no-rules',
      '--no-context-files',
      '--no-lsp',
      '--no-pty',
      '--no-title',
      '-e',
      extPath
    ],
    {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, AGENT_ID: 'omp-live-1', HIVE_SOCK: sockPath }
    }
  );
  t.after(async () => {
    try { child.stdin.end(); } catch (_) { /* ignore */ }
    if (child.exitCode === null && child.pid) {
      if (process.platform === 'win32') {
        spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: 5000 });
      } else {
        try { child.kill('SIGKILL'); } catch (_) { /* ignore */ }
      }
      await new Promise((resolve) => {
        if (child.exitCode !== null) { resolve(); return; }
        const timer = setTimeout(resolve, 2000);
        child.once('exit', () => { clearTimeout(timer); resolve(); });
      });
    }
    await new Promise((r) => server.close(() => r()));
    await hive.dropCommits?.().catch?.(() => {});
    try { fs.rmSync(hiveHome, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* Windows temp dir handle */ }
  });

  const rpcLines = [];
  const stderrLines = [];
  let buf = '';
  const listeners = new Set();
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buf += chunk;
    const parts = buf.split('\n');
    buf = parts.pop() || '';
    for (const line of parts) {
      if (!line.trim()) continue;
      try {
        const msg = JSON.parse(line);
        rpcLines.push(msg);
        for (const fn of listeners) fn(msg);
      } catch (_) { /* ignore */ }
    }
  });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => { stderrLines.push(chunk.trim()); });

  const waitForRpc = (pred, timeoutMs, label) => {
    const existing = rpcLines.find(pred);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        listeners.delete(onMsg);
        reject(new Error(`Timeout waiting for ${label}; stderr=${stderrLines.slice(-5).join(' | ')}`));
      }, timeoutMs);
      function onMsg(msg) {
        if (pred(msg)) {
          clearTimeout(timer);
          listeners.delete(onMsg);
          resolve(msg);
        }
      }
      listeners.add(onMsg);
    });
  };

  await waitForRpc((m) => m.type === 'ready', 15000, 'ready');
  child.stdin.write(JSON.stringify({ id: '1', type: 'get_state' }) + '\n');
  const stateResp = await waitForRpc((m) => m.type === 'response' && m.id === '1', 10000, 'get_state');
  assert.equal(stateResp.success, true, 'omp get_state should succeed with bridge extension loaded');

  // Wait up to 3s for SessionStart frame over HIVE_SOCK
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline && !received.some((f) => f.hook_event_name === 'SessionStart')) {
    await new Promise((r) => setTimeout(r, 50));
  }
  const startFrame = received.find((f) => f.hook_event_name === 'SessionStart');
  assert.ok(startFrame, `Expected SessionStart over HIVE_SOCK; received=${JSON.stringify(received)}`);
  assert.equal(startFrame.agent_id, 'omp-live-1');
});

test('devin is a first-class provider with type-into-tui seed, non-polluting user hooks, and AGENT_ID-scoped shim', async (t) => {
  const { hiveHome, fakeHome } = withFakeHome(t);
  const cleanRepoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-devin-repo-'));
  t.after(() => fs.rmSync(cleanRepoDir, { recursive: true, force: true }));

  assert.equal(isAgentProvider('devin'), true);
  assert.equal(inferAgentProvider('devin --model swe'), 'devin');
  assert.equal(ENGINE_NAME.devin, 'Devin CLI');
  assert.equal(ENGINE_MONOGRAM.devin, 'Dv');

  const preset = providerPreset('devin');
  assert.equal(preset.defaultCommand, 'devin');
  assert.equal(preset.autoModeFlag, '--permission-mode bypass');
  assert.equal(preset.seedDelivery, 'type-into-tui');
  assert.equal(preset.resumeFlag, '--resume');
  assert.deepEqual(bridgeOf('devin'), { kind: 'hooks', shim: 'devin' });
  assert.equal(
    buildSpawnCommand({ defaultCommand: 'claude', autoMode: true }, 'swe', 'devin'),
    'devin --model swe --permission-mode bypass'
  );
  assert.ok(modelsForProvider('devin').some((m) => m.id === 'swe'));

  // Seed pre-existing user hook in ~/.devin/hooks.v1.json to verify non-destructive merge
  const devinUserDir = path.join(fakeHome, '.devin');
  fs.mkdirSync(devinUserDir, { recursive: true });
  fs.writeFileSync(
    path.join(devinUserDir, 'hooks.v1.json'),
    JSON.stringify({
      customTopKey: 'keep-me',
      hooks: {
        PreToolUse: [{ matcher: 'bash', hooks: [{ type: 'command', command: 'echo user-hook' }] }]
      }
    }, null, 2),
    'utf8'
  );

  const hive = new HiveManager(() => hiveHome);
  const injection = await hive.ensureAgent({ id: 'devin-1', name: 'Devin Worker', provider: 'devin', cwd: cleanRepoDir });
  // Run a second time to verify idempotency (no duplicate _munderHive entries)
  await hive.ensureAgent({ id: 'devin-1', name: 'Devin Worker', provider: 'devin', cwd: cleanRepoDir });

  assert.deepEqual(injection.args, []);
  assert.match(injection.seedPrompt ?? '', /HIVE PROTOCOL/);
  assert.deepEqual(fs.readdirSync(cleanRepoDir), [], 'cleanRepoDir must stay untouched (zero repo pollution)');

  for (const cfgPath of [
    path.join(fakeHome, '.devin', 'hooks.v1.json'),
    path.join(fakeHome, '.config', 'devin', 'hooks.v1.json')
  ]) {
    const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    assert.ok(parsed.hooks && Array.isArray(parsed.hooks.PreToolUse), `${cfgPath} should have PreToolUse`);
    const ours = parsed.hooks.PreToolUse.filter((e) => e && e._munderHive === true);
    assert.equal(ours.length, 1, `${cfgPath} must be idempotent with exactly 1 _munderHive PreToolUse entry`);
  }
  const userMerged = JSON.parse(fs.readFileSync(path.join(fakeHome, '.devin', 'hooks.v1.json'), 'utf8'));
  assert.equal(userMerged.customTopKey, 'keep-me');
  assert.equal(userMerged.hooks.PreToolUse.length, 2, 'pre-existing user hook must be preserved alongside ours');

  // Execute DEVIN_HOOK_SHIM as a real Node child process
  const shimFile = path.join(hiveHome, 'hive', 'bin', 'devin-hook.cjs');
  assert.ok(fs.existsSync(shimFile), 'devin-hook.cjs should be written');

  const sockPath = makeSockPath('devin-shim');
  const { server, received } = await startMockHookServer(sockPath, (frame) => {
    if (frame.hook_event_name === 'PreToolUse') {
      return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow' } };
    }
    return null;
  });
  t.after(() => new Promise((r) => server.close(() => r())));

  const runShim = (stdinText, env) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [shimFile, 'PreToolUse'], {
      env,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe']
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.once('error', reject);
    child.once('close', (status) => resolve({ status, stdout, stderr }));
    child.stdin.end(stdinText);
  });

  // 1) Without AGENT_ID → immediate no-op, zero socket traffic
  const noopRes = await runShim(
    JSON.stringify({ toolName: 'bash', toolInput: { command: 'echo hi' } }),
    { ...process.env, AGENT_ID: '', HIVE_SOCK: sockPath }
  );
  assert.equal(noopRes.status, 0);
  assert.equal(received.length, 0, 'personal Devin session without AGENT_ID must send zero frames');

  // 2) With AGENT_ID + HIVE_SOCK → forwards normalized frame and echoes JSON reply
  const activeRes = await runShim(
    JSON.stringify({ hookEventName: 'PreToolUse', toolName: 'bash', toolInput: { command: 'npm test' }, sessionId: 'dev-sess-9' }),
    { ...process.env, AGENT_ID: 'devin-1', HIVE_SOCK: sockPath }
  );
  assert.equal(activeRes.status, 0);
  assert.equal(received.length, 1);
  assert.equal(received[0].hook_event_name, 'PreToolUse');
  assert.equal(received[0].agent_id, 'devin-1');
  assert.equal(received[0].tool_name, 'bash');
  assert.deepEqual(received[0].tool_input, { command: 'npm test' });
  assert.equal(received[0].session_id, 'dev-sess-9');
  assert.deepEqual(JSON.parse(activeRes.stdout), {
    hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow' }
  });
});
