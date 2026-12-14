'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const loadTs = require('./load-ts.cjs');

const execFileAsync = promisify(execFile);

const { PersistStore } = loadTs('src/main/db.ts');
const { openNodeSqliteDriver } = loadTs('src/main/superagent/sqliteAdapter.ts');
const { SuperAgentRuntime } = loadTs('src/main/superagent/runtime.ts');
const { feishuOutboxUuid } = loadTs('src/main/superagent/channels/feishu.ts');

function encryptFeishuPayload(plainObj, encryptKey) {
  const key = crypto.createHash('sha256').update(encryptKey, 'utf8').digest();
  const iv = crypto.randomBytes(16);
  const cipher = crypto.createCipheriv('aes-256-cbc', key, iv);
  const encrypted = Buffer.concat([cipher.update(JSON.stringify(plainObj), 'utf8'), cipher.final()]);
  return Buffer.concat([iv, encrypted]).toString('base64');
}

function signFeishu(timestamp, nonce, encryptKey, rawBody) {
  return crypto.createHash('sha256').update(`${timestamp}${nonce}${encryptKey}${rawBody}`, 'utf8').digest('hex');
}

async function startWireMock(t) {
  const calls = [];
  let replyMode = 'ok';
  const srv = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const bodyText = Buffer.concat(chunks).toString('utf8');
      let json = null;
      try { json = bodyText ? JSON.parse(bodyText) : null; } catch { /* raw */ }
      calls.push({ method: req.method, url: req.url, headers: req.headers, body: json });

      const send = (status, obj) => {
        const buf = Buffer.from(JSON.stringify(obj), 'utf8');
        res.writeHead(status, { 'content-type': 'application/json', 'content-length': String(buf.length) });
        res.end(buf);
      };

      if (req.url === '/open-apis/auth/v3/tenant_access_token/internal') {
        return send(200, { code: 0, tenant_access_token: 'mock-tenant-token', expire: 7200 });
      }
      if (req.url === '/open-apis/bot/v3/info') {
        return send(200, { code: 0, bot: { app_name: 'MockSuperBot', open_id: 'ou_bot_1' } });
      }
      if (req.url && req.url.startsWith('/open-apis/im/v1/messages/') && req.url.endsWith('/reply')) {
        if (replyMode === 'gone') {
          return send(200, { code: 230011, msg: 'message has been withdrawn' });
        }
        return send(200, { code: 0, data: { message_id: 'om_reply_1' } });
      }
      if (req.url && req.url.startsWith('/repos/') && req.url.endsWith('/comments')) {
        return send(201, { id: 9991 });
      }
      return send(404, { code: 404, msg: 'not found' });
    });
  });

  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const port = srv.address().port;
  t.after(async () => {
    await new Promise((resolve) => srv.close(() => resolve()));
  });
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    calls,
    setReplyMode: (m) => { replyMode = m; }
  };
}

test('Stage D: Feishu ADR-009 Wire Mock — challenge, signature, AES-256-CBC decrypt, scope, thread key, uuid idempotency, 230011 -> gone', async (t) => {
  const mock = await startWireMock(t);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-feishu-'));
  const store = new PersistStore(path.join(dir, 'harness.db'), openNodeSqliteDriver);
  store.open();

  const encryptKey = 'feishu-secret-encrypt-key';
  const runtime = new SuperAgentRuntime({
    getDb: () => store.driver,
    getKv: (k) => store.getKv(k),
    setKv: (k, v) => store.setKv(k, v),
    dispatchWorker: () => ({ workerId: 'w-feishu-1', engine: 'claude' }),
    getFeishuConfig: () => ({
      enabled: true,
      appId: 'cli_mock_app',
      appSecret: 'sec_mock_secret',
      botOpenId: 'ou_bot_1',
      encryptKey,
      verificationToken: 'verify-tok-1',
      apiBase: `${mock.baseUrl}/open-apis`,
      directMessages: true,
      chats: [{ chatId: 'oc_all_chat', listen: 'all' }, { chatId: 'oc_mention_chat', listen: 'mentions' }],
      otherChats: 'none'
    })
  });
  t.after(async () => {
    try { await runtime.stop(); } catch { /* ignore */ }
    try { store.close(); } catch { /* ignore */ }
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  });
  const { endpoint } = await runtime.start(0);

  // 1) checkConnection via Wire Mock
  const conn = await runtime.feishuAdapter.checkConnection();
  assert.equal(conn.ok, true);
  assert.equal(conn.botName, 'MockSuperBot');

  // 2) url_verification challenge
  const chalRes = await fetch(`${endpoint}/feishu/webhook`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ type: 'url_verification', challenge: 'chal-xyz', token: 'verify-tok-1' })
  });
  assert.equal(chalRes.status, 200);
  assert.deepEqual(await chalRes.json(), { challenge: 'chal-xyz' });

  // 3) Bad signature -> 403
  const badSigRes = await fetch(`${endpoint}/feishu/webhook`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-lark-request-timestamp': '1700000000',
      'x-lark-request-nonce': 'nonce-1',
      'x-lark-signature': '0000000000000000000000000000000000000000000000000000000000000000'
    },
    body: JSON.stringify({ type: 'url_verification', challenge: 'nope' })
  });
  assert.equal(badSigRes.status, 403);

  // 4) Encrypted im.message.receive_v1 with valid signature in `oc_all_chat` -> accepted with threadKey `oc_all_chat/om_root_1`
  const plainEvent = {
    schema: '2.0',
    header: { event_type: 'im.message.receive_v1', token: 'verify-tok-1' },
    event: {
      sender: { sender_type: 'user', sender_id: { open_id: 'ou_alice' } },
      message: {
        chat_id: 'oc_all_chat',
        chat_type: 'group',
        message_id: 'om_msg_2',
        root_id: 'om_root_1',
        content: JSON.stringify({ text: 'Please summarize today release notes' })
      }
    }
  };
  const encRaw = JSON.stringify({ encrypt: encryptFeishuPayload(plainEvent, encryptKey) });
  const ts = '1700000100';
  const nonce = 'n-123';
  const sig = signFeishu(ts, nonce, encryptKey, encRaw);
  const encRes = await fetch(`${endpoint}/feishu/webhook`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-lark-request-timestamp': ts,
      'x-lark-request-nonce': nonce,
      'x-lark-signature': sig
    },
    body: encRaw
  });
  assert.equal(encRes.status, 200);
  const encJson = await encRes.json();
  assert.equal(encJson.accepted, true);
  assert.equal(encJson.threadId, 'feishu:oc_all_chat/om_root_1');

  // 5) Scope enforcement: `oc_mention_chat` without @bot mention is ignored
  const ignoredRes = await fetch(`${endpoint}/feishu/webhook`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      header: { event_type: 'im.message.receive_v1', token: 'verify-tok-1' },
      event: {
        sender: { sender_type: 'user', sender_id: { open_id: 'ou_bob' } },
        message: { chat_id: 'oc_mention_chat', chat_type: 'group', message_id: 'om_m_skip', content: JSON.stringify({ text: 'casual chatter' }) }
      }
    })
  });
  const ignoredJson = await ignoredRes.json();
  assert.equal(ignoredJson.ignored, true);
  assert.equal(ignoredJson.reason, 'mention_required');

  // 6) Flush thread -> Worker reports ready -> Outbox delivers to Feishu `/im/v1/messages/om_root_1/reply` with deterministic uuid
  const fl = await runtime.router.flushThread('feishu:oc_all_chat/om_root_1');
  const rep = runtime.router.onWorkerReport({ assignmentId: fl.assignmentId, state: 'ready', summary: 'Done', reply: 'Release notes ready!' });
  await runtime.outbox.drainDue();
  assert.equal(runtime.outbox.get(rep.outboxId).status, 'sent');
  const replyCall = mock.calls.find((c) => c.url === '/open-apis/im/v1/messages/om_root_1/reply');
  assert.ok(replyCall);
  assert.equal(replyCall.body.uuid, feishuOutboxUuid(rep.outboxId));
  assert.equal(JSON.parse(replyCall.body.content).text, 'Release notes ready!');

  // 7) code === 230011 (message withdrawn) -> terminal `gone` (never retried)
  mock.setReplyMode('gone');
  const { row: goneOut } = runtime.outbox.enqueue({ channel: 'feishu', externalRef: 'oc_all_chat/om_deleted', body: 'Late reply' });
  const drainGone = await runtime.outbox.drainDue();
  assert.equal(drainGone.gone, 1);
  assert.equal(runtime.outbox.get(goneOut.id).status, 'gone');
});

test('Stage D: GitHub ADR-008 webhook lifecycle_fact + A2A JSON-RPC 2.0 + resources/md-cli.cjs', async (t) => {
  const mock = await startWireMock(t);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-a2a-'));
  const store = new PersistStore(path.join(dir, 'harness.db'), openNodeSqliteDriver);
  store.open();

  let routerEvals = 0;
  const runtime = new SuperAgentRuntime({
    getDb: () => store.driver,
    getKv: (k) => store.getKv(k),
    setKv: (k, v) => store.setKv(k, v),
    askGod: async (ctx) => {
      routerEvals += 1;
      return { action: 'dispatch', title: ctx.combinedText.slice(0, 40), objective: ctx.combinedText };
    },
    dispatchWorker: (req) => ({ workerId: `w-${req.ticket.id}`, engine: 'codex' }),
    getGitHubConfig: () => ({ enabled: true, token: 'ghp_mock', apiBase: mock.baseUrl }),
    getA2AConfig: () => ({ enabled: true, agentName: 'Munder Difflin Test Agent' })
  });
  t.after(async () => {
    try { await runtime.stop(); } catch { /* ignore */ }
    try { store.close(); } catch { /* ignore */ }
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  });
  const { endpoint } = await runtime.start(0);

  // 1) GitHub PR opened -> flushed -> PR merged lifecycle_fact closes ticket WITHOUT extra Router eval
  const prOpen = await fetch(`${endpoint}/github/webhook`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-github-event': 'pull_request' },
    body: JSON.stringify({ action: 'opened', repository: { full_name: 'Reamd7/munder-difflin' }, sender: { login: 'reamd' }, pull_request: { number: 7, title: 'Add superagent', body: 'Please review' } })
  });
  assert.equal(prOpen.status, 200);
  await runtime.router.flushThread('github:Reamd7/munder-difflin#7');
  assert.equal(routerEvals, 1);

  const prMerged = await fetch(`${endpoint}/github/webhook`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-github-event': 'pull_request' },
    body: JSON.stringify({ action: 'closed', repository: { full_name: 'Reamd7/munder-difflin' }, sender: { login: 'reamd' }, pull_request: { number: 7, merged: true, title: 'Add superagent', updated_at: '2026-12-13T12:00:00Z' } })
  });
  assert.equal(prMerged.status, 200);
  assert.equal(routerEvals, 1, 'PR merged lifecycle_fact must NOT invoke Router');
  const ghTickets = runtime.router.listTickets({ channel: 'github' });
  assert.equal(ghTickets[0].status, 'done');

  // 2) A2A Agent Card + tasks/send + worker report + tasks/get
  const cardRes = await fetch(`${endpoint}/.well-known/agent.json`);
  assert.equal(cardRes.status, 200);
  const card = await cardRes.json();
  assert.equal(card.name, 'Munder Difflin Test Agent');

  const sendRes = await fetch(`${endpoint}/a2a`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tasks/send',
      params: { id: 'task-a2a-1', message: { parts: [{ type: 'text', text: 'Compute checksum' }] } }
    })
  });
  const sendJson = await sendRes.json();
  assert.equal(sendJson.result.status.state, 'working');
  const a2aTicketId = sendJson.result.metadata.ticketId;
  runtime.router.onWorkerReport({ ticketId: a2aTicketId, state: 'ready', summary: 'SHA256 verified', reply: 'Checksum OK: abcd1234' });
  await runtime.outbox.drainDue();

  const getRes = await fetch(`${endpoint}/a2a`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tasks/get', params: { id: 'task-a2a-1' } })
  });
  const getJson = await getRes.json();
  assert.equal(getJson.result.status.state, 'completed');
  assert.equal(getJson.result.artifacts[0].parts[0].text, 'Checksum OK: abcd1234');

  // 3) resources/md-cli.cjs round-trip (send + thread + status)
  const mdCliPath = path.resolve(__dirname, '../resources/md-cli.cjs');
  const cliEnv = { ...process.env, MD_WORK_ENDPOINT: endpoint, MD_WORK_TOKEN: runtime.token };
  const cliSend = await execFileAsync(process.execPath, [mdCliPath, 'send', '--thread', 'smoke-cli', 'Hello from md-cli'], { env: cliEnv });
  assert.equal(JSON.parse(cliSend.stdout).accepted, true);
  const cliThread = await execFileAsync(process.execPath, [mdCliPath, 'thread', '--thread', 'smoke-cli'], { env: cliEnv });
  assert.equal(JSON.parse(cliThread.stdout).tickets.length, 1);
  const cliStatus = await execFileAsync(process.execPath, [mdCliPath, 'status'], { env: cliEnv });
  assert.equal(JSON.parse(cliStatus.stdout).status.ready, true);
});
