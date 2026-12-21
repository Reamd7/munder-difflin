'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('./load-ts.cjs');

const { PersistStore } = loadTs('src/main/db.ts');
const { openNodeSqliteDriver } = loadTs('src/main/superagent/sqliteAdapter.ts');
const { SuperAgentRuntime } = loadTs('src/main/superagent/runtime.ts');
const {
  HifoxChannelAdapter,
  buildHifoxEnv,
  buildHifoxInboundText,
  hifoxOutboxKey,
  parseJsonLoose,
  resolveHifoxReplyTarget,
  scrubHifoxSecrets
} = loadTs('src/main/superagent/channels/hifox.ts');

function setupRuntime(t, hifoxConfig) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-hifox-'));
  const persist = new PersistStore(path.join(dir, 'munder.db'), openNodeSqliteDriver);
  persist.open();
  t.after(() => {
    persist.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const calls = [];
  let settleFirstSend = false;
  let forceUnauthorized = false;

  const execFn = async (cmd, args, opts = {}) => {
    calls.push({ cmd, args, input: opts.input, env: opts.env });
    if (args[0] === 'version') {
      return { code: 0, stdout: 'hifox 0.4.601\r\n', stderr: '' };
    }
    if (args[0] === 'agent' && args[1] === 'profiles') {
      return {
        code: 0,
        stdout: JSON.stringify([{ profile: 'work-bot', agentName: 'Work Bot', agentId: 'ag-1', serverUrl: 'https://x.example' }]),
        stderr: ''
      };
    }
    if (args[0] === 'agent' && args[1] === 'login') {
      return { code: 0, stdout: JSON.stringify({ ok: true }), stderr: '' };
    }
    if (args.includes('agent') && args.includes('status') && !args.includes('--state')) {
      if (forceUnauthorized) {
        return { code: 401, stdout: '', stderr: 'UNAUTHORIZED: credential revoked hfa_secret123456' };
      }
      return {
        code: 0,
        stdout: JSON.stringify({ id: 'ag-1', name: 'Work Bot', externalSetupState: 'ready', roleCeiling: 'member' }),
        stderr: ''
      };
    }
    if (args.includes('agent') && args.includes('status') && args.includes('--state')) {
      return { code: 0, stdout: '{}', stderr: '' };
    }
    if (args.includes('chat') && args.includes('send')) {
      if (forceUnauthorized) {
        return { code: 401, stdout: '', stderr: 'UNAUTHORIZED: token revoked' };
      }
      if (settleFirstSend && args.includes('--inbox-item-id')) {
        return { code: 1, stdout: '', stderr: 'inbox item is invalid, settled, or superseded' };
      }
      return { code: 0, stdout: JSON.stringify({ ok: true }), stderr: '' };
    }
    if (args.includes('task') && args.includes('comment')) {
      if (settleFirstSend && args.includes('--inbox-item-id')) {
        return { code: 1, stdout: '', stderr: 'inbox item is invalid, settled, or superseded' };
      }
      return { code: 0, stdout: JSON.stringify({ ok: true }), stderr: '' };
    }
    if (args.includes('inbox') && (args.includes('ack') || args.includes('release'))) {
      return { code: 0, stdout: JSON.stringify({ ok: true }), stderr: '' };
    }
    return { code: 0, stdout: '{}', stderr: '' };
  };

  let cfg = { enabled: true, profile: 'work-bot', ...hifoxConfig };
  const runtime = new SuperAgentRuntime({
    getDb: () => persist.driver,
    getHifoxConfig: () => cfg,
    getBatchWindowMs: () => 5,
    dispatchWorker: () => ({ workerId: 'w-hifox-1', engine: 'claude' })
  });
  const adapter = new HifoxChannelAdapter({
    getConfig: () => cfg,
    getIngress: () => runtime.ingress,
    getDb: () => persist.driver,
    execFn,
    existsFn: () => true
  });
  runtime.registerChannel(adapter);

  return {
    runtime,
    adapter,
    calls,
    setConfig: (next) => { cfg = next; },
    setSettleFirstSend: (v) => { settleFirstSend = v; },
    setForceUnauthorized: (v) => { forceUnauthorized = v; }
  };
}

test('hifox helpers scrub secrets, strip managed-run env, parse loose JSON, and build targets/text', () => {
  assert.equal(scrubHifoxSecrets('bad hfa_abc123 hfx_def456 xwa_789 sk_test'), 'bad <redacted> <redacted> <redacted> <redacted>');

  const env = buildHifoxEnv('my-prof', 'https://hifox.example', {
    PATH: '/bin',
    AGENT_ID: '1',
    RUN_ID: '2',
    APP_AGENT_ID: '3',
    APP_RUN_ID: '4',
    HIFOX_AGENT_ID: '5',
    HIFOX_RUN_ID: '6'
  });
  assert.equal(env.HIFOX_AGENT_PROFILE, 'my-prof');
  assert.equal(env.HIFOX_SERVER_URL, 'https://hifox.example');
  for (const k of ['AGENT_ID', 'RUN_ID', 'APP_AGENT_ID', 'APP_RUN_ID', 'HIFOX_AGENT_ID', 'HIFOX_RUN_ID']) {
    assert.equal(env[k], undefined);
  }

  assert.deepEqual(parseJsonLoose('notice line\r\n{"ok":true,"n":1}\r\ntrailing'), { ok: true, n: 1 });
  assert.equal(hifoxOutboxKey('out-1'), hifoxOutboxKey('out-1'));
  assert.notEqual(hifoxOutboxKey('out-1'), hifoxOutboxKey('out-2'));

  assert.deepEqual(
    resolveHifoxReplyTarget({ id: 'i1', eventType: 'task_comment', taskId: 't-1', conversationId: 'c-1' }),
    { mode: 'task_comment', taskId: 't-1', conversationId: 'c-1', externalRef: 'task:t-1' }
  );
  assert.deepEqual(
    resolveHifoxReplyTarget({ id: 'i2', eventType: 'chat_message', conversationId: 'c-2' }),
    { mode: 'chat', taskId: null, conversationId: 'c-2', externalRef: 'conv:c-2' }
  );
  assert.equal(resolveHifoxReplyTarget({ id: 'i3', eventType: 'unknown' }), null);

  const taskText = buildHifoxInboundText({
    id: 'i4',
    eventType: 'task_assigned',
    payload: { taskIdentifier: 'ENG-7', title: 'Fix bug', descriptionSummary: 'Details here', taskId: 't-7' }
  });
  assert.match(taskText, /\[hifox task_assigned\] ENG-7: Fix bug/);
  assert.match(taskText, /Details here/);
});

test('HifoxChannelAdapter detects CLI, lists profiles, and pipes login token strictly via stdin', async (t) => {
  const { adapter, calls } = setupRuntime(t);
  const cli = await adapter.detectCli();
  assert.equal(cli.found, true);
  assert.equal(cli.version, 'hifox 0.4.601');

  const profs = await adapter.listProfiles();
  assert.equal(profs.ok, true);
  assert.equal(profs.profiles.length, 1);
  assert.equal(profs.profiles[0].profile, 'work-bot');

  const login = await adapter.loginProfile({ profile: 'new-bot', serverUrl: 'https://x.example', token: 'hfa_supersecret' });
  assert.equal(login.ok, true);
  assert.equal(login.agentName, 'Work Bot');
  const loginCall = calls.find((c) => c.args.includes('login'));
  assert.ok(loginCall);
  assert.ok(loginCall.args.includes('--token-stdin'));
  assert.equal(loginCall.args.some((a) => a.includes('hfa_supersecret')), false, 'token must never be in argv');
  assert.equal(loginCall.input, 'hfa_supersecret\n');
});

test('HifoxChannelAdapter routes chat ingress -> outbox send with idempotency key + ack, and handles settled fallback', async (t) => {
  const { runtime, adapter, calls, setSettleFirstSend } = setupRuntime(t);

  const ing = await adapter.handleInboxItem({
    id: 'in-1',
    eventType: 'chat_message',
    claimToken: 'clm-1',
    conversationId: 'conv-42',
    payload: { senderName: 'Alice', content: 'Please check build' }
  });
  assert.equal(ing.accepted, true);
  assert.equal(ing.threadId, 'hifox:conv:conv-42');

  const flushed = await runtime.router.flushThread(ing.threadId);
  assert.ok(flushed.ticketId);
  assert.ok(flushed.assignmentId);

  const rep = runtime.router.onWorkerReport({
    assignmentId: flushed.assignmentId,
    state: 'ready',
    summary: 'Build is green',
    reply: 'Build is green now.'
  });
  assert.ok(rep.outboxId);

  const drained = await runtime.outbox.drainDue();
  assert.equal(drained.sent, 1);

  const sendCall = calls.find((c) => c.args.includes('chat') && c.args.includes('send'));
  assert.ok(sendCall);
  assert.ok(sendCall.args.includes('--inbox-item-id'));
  assert.ok(sendCall.args.includes('in-1'));
  assert.ok(sendCall.args.includes(hifoxOutboxKey(rep.outboxId)));
  assert.equal(sendCall.input, 'Build is green now.');

  const ackCall = calls.find((c) => c.args.includes('inbox') && c.args.includes('ack'));
  assert.ok(ackCall);
  assert.ok(ackCall.args.includes('in-1'));
  assert.ok(ackCall.args.includes('clm-1'));

  // Settled inbox item fallback on task_comment
  calls.length = 0;
  setSettleFirstSend(true);
  const ing2 = await adapter.handleInboxItem({
    id: 'in-2',
    eventType: 'task_comment',
    claimToken: 'clm-2',
    taskId: 'task-99',
    payload: { taskIdentifier: 'X-99', task: { title: 'Test' }, comment: { authorType: 'user', content: 'Status?' } }
  });
  assert.equal(ing2.accepted, true);
  assert.equal(ing2.threadId, 'hifox:task:task-99');

  const out2 = runtime.outbox.enqueue({
    channel: 'hifox',
    threadId: ing2.threadId,
    externalRef: 'task:task-99',
    body: 'Done!'
  });
  const drained2 = await runtime.outbox.drainDue();
  assert.equal(drained2.sent, 1);
  const commentCalls = calls.filter((c) => c.args.includes('task') && c.args.includes('comment'));
  assert.equal(commentCalls.length, 2);
  assert.equal(commentCalls[0].args.includes('--inbox-item-id'), true);
  assert.equal(commentCalls[1].args.includes('--inbox-item-id'), false);
  assert.equal(commentCalls[1].args.includes(hifoxOutboxKey(out2.row.id)), true);
});

test('HifoxChannelAdapter filters disabled event types and handles auth_error cleanly', async (t) => {
  const { runtime, adapter, calls, setConfig, setForceUnauthorized } = setupRuntime(t, {
    events: ['task_assigned']
  });

  const skipped = await adapter.handleInboxItem({
    id: 'in-skip',
    eventType: 'chat_message',
    claimToken: 'clm-skip',
    conversationId: 'conv-1',
    payload: { content: 'hi' }
  });
  assert.equal(skipped.accepted, false);
  assert.equal(skipped.reason, 'event_filtered');
  assert.ok(calls.some((c) => c.args.includes('release') && c.args.includes('in-skip')));

  setConfig({ enabled: true, profile: 'work-bot' });
  setForceUnauthorized(true);
  const enq = runtime.outbox.enqueue({
    channel: 'hifox',
    externalRef: 'conv:conv-auth',
    body: 'hello'
  });
  const outcome = await adapter.send(enq.row);
  assert.equal(outcome.status, 'failed');
  assert.equal(adapter.status().state, 'auth_error');
});
