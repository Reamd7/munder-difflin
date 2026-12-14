'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('./load-ts.cjs');

const { resolveRoutingPolicy } = loadTs('src/shared/responder.ts');
const { PersistStore } = loadTs('src/main/db.ts');
const { openNodeSqliteDriver } = loadTs('src/main/superagent/sqliteAdapter.ts');
const { SuperAgentRuntime } = loadTs('src/main/superagent/runtime.ts');

test('Stage D: resolveRoutingPolicy preserves backward compatibility with legacy responder values', () => {
  assert.deepEqual(resolveRoutingPolicy(undefined, undefined), { mode: 'router' });
  assert.deepEqual(resolveRoutingPolicy(undefined, ''), { mode: 'router' });
  assert.deepEqual(resolveRoutingPolicy(undefined, 'god'), { mode: 'router' });
  assert.deepEqual(resolveRoutingPolicy(undefined, 'observe'), { mode: 'observe' });
  assert.deepEqual(resolveRoutingPolicy(undefined, 'temp'), { mode: 'pinned', target: 'temp' });
  assert.deepEqual(resolveRoutingPolicy(undefined, 'temp:dwight'), { mode: 'pinned', target: 'temp:dwight' });
  assert.deepEqual(resolveRoutingPolicy(undefined, 'pam'), { mode: 'pinned', target: 'pam' });
  // Explicit configured policy overrides legacy responder
  assert.deepEqual(resolveRoutingPolicy({ mode: 'observe' }, 'pam'), { mode: 'observe' });
  assert.deepEqual(resolveRoutingPolicy({ mode: 'pinned', target: 'jim' }, 'god'), { mode: 'pinned', target: 'jim' });
});

test('Stage D: router / observe / pinned policies all flow through unified Ingress -> Ticket -> Outbox', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-policy-'));
  const store = new PersistStore(path.join(dir, 'harness.db'), openNodeSqliteDriver);
  store.open();

  const policies = {
    cli: { mode: 'router' },
    slack: { mode: 'observe' },
    feishu: { mode: 'pinned', target: 'pam' }
  };
  const dispatchedTargets = [];
  const runtime = new SuperAgentRuntime({
    getDb: () => store.driver,
    getRoutingPolicy: (ch) => policies[ch] ?? { mode: 'router' },
    dispatchWorker: (req) => {
      dispatchedTargets.push({ channel: req.ticket.channel, preferredTarget: req.preferredTarget });
      return { workerId: req.preferredTarget || `w-${req.ticket.id}`, engine: 'claude' };
    }
  });
  t.after(async () => {
    try { await runtime.stop(); } catch { /* ignore */ }
    try { store.close(); } catch { /* ignore */ }
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  // 1) router mode -> dispatches automatically
  const rCli = runtime.ingress.ingest({ channel: 'cli', externalRef: 'p1', text: 'Run checks', immediate: true });
  const fCli = await runtime.router.flushThread(rCli.thread.threadId);
  assert.equal(fCli.action, 'dispatched');

  // 2) observe mode -> holds ticket as queued awaiting approval
  const rSlack = runtime.ingress.ingest({ channel: 'slack', externalRef: 'C1:1', text: 'Send newsletter', immediate: true });
  const fSlack = await runtime.router.flushThread(rSlack.thread.threadId);
  assert.equal(fSlack.action, 'held_observe');
  assert.equal(runtime.router.getTicket(fSlack.ticketId).status, 'queued');

  // 3) pinned mode -> routes directly to pinned target 'pam'
  const rFeishu = runtime.ingress.ingest({ channel: 'feishu', externalRef: 'oc_1/om_9', text: 'Update design spec', immediate: true });
  const fFeishu = await runtime.router.flushThread(rFeishu.thread.threadId);
  assert.equal(fFeishu.action, 'dispatched');
  assert.ok(dispatchedTargets.some((d) => d.channel === 'feishu' && d.preferredTarget === 'pam'));
});
