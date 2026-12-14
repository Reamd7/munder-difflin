'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const loadTs = require('./load-ts.cjs');

const execFileAsync = promisify(execFile);

const { PersistStore } = loadTs('src/main/db.ts');
const { openNodeSqliteDriver } = loadTs('src/main/superagent/sqliteAdapter.ts');
const { SuperAgentRuntime } = loadTs('src/main/superagent/runtime.ts');

function makeRuntime(t, extraOpts = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-router-'));
  const store = new PersistStore(path.join(dir, 'harness.db'), openNodeSqliteDriver);
  store.open();
  const runtime = new SuperAgentRuntime({
    getDb: () => store.driver,
    getHiveRoot: () => null,
    getKv: (k) => store.getKv(k),
    setKv: (k, v) => store.setKv(k, v),
    getBatchWindowMs: () => 50,
    ...extraOpts
  });
  t.after(async () => {
    try { await runtime.stop(); } catch { /* ignore */ }
    try { store.close(); } catch { /* ignore */ }
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  });
  return { dir, store, runtime };
}

test('Stage B: 3 messages on same Thread debounce into 1 Router evaluation + dedupeKey is idempotent', async (t) => {
  const evalCalls = [];
  const dispatched = [];
  const { runtime } = makeRuntime(t, {
    getBatchWindowMs: () => 80,
    askGod: async (ctx) => {
      evalCalls.push(ctx);
      return { action: 'dispatch', title: 'Fix login bug', objective: ctx.combinedText };
    },
    dispatchWorker: (req) => {
      dispatched.push(req);
      return { workerId: 'worker-alpha', engine: 'claude' };
    }
  });

  // Seed a memory rule so we also verify automatic memory recall injection
  runtime.memory.remember({
    scope: 'rule',
    title: 'Login rule',
    content: 'All login fixes must keep OAuth state validation strict.',
    pinned: true,
    verifiedByHuman: true
  });

  const r1 = runtime.ingress.ingest({ channel: 'slack', externalRef: 'C1:100.1', sender: 'alice', dedupeKey: 'm1', text: 'Login page throws 500' });
  const r2 = runtime.ingress.ingest({ channel: 'slack', externalRef: 'C1:100.1', sender: 'alice', dedupeKey: 'm1', text: 'Duplicate should drop' });
  const r3 = runtime.ingress.ingest({ channel: 'slack', externalRef: 'C1:100.1', sender: 'alice', dedupeKey: 'm2', text: 'Specifically on OAuth callback' });
  const r4 = runtime.ingress.ingest({ channel: 'slack', externalRef: 'C1:100.1', sender: 'bob', dedupeKey: 'm3', text: 'Stack trace attached' });

  assert.equal(r1.accepted, true);
  assert.equal(r2.accepted, false);
  assert.equal(r2.reason, 'duplicate');
  assert.equal(r3.accepted, true);
  assert.equal(r4.accepted, true);

  // Wait for debounce window to flush once
  await new Promise((r) => setTimeout(r, 180));

  assert.equal(evalCalls.length, 1);
  assert.equal(evalCalls[0].events.length, 3);
  assert.ok(evalCalls[0].combinedText.includes('OAuth callback'));
  assert.ok(evalCalls[0].recalledMemories.length >= 1);
  assert.equal(dispatched.length, 1);

  const thread = runtime.router.getThread('slack:C1:100.1');
  assert.equal(thread.subscribedWorkerId, 'worker-alpha');
});

test('Stage B: subscribed Thread delivers follow-up directly without Router evaluation; handback spawns Ticket #2 and disambiguates', async (t) => {
  const evalCalls = [];
  const delivered = [];
  let workerSeq = 0;

  const { runtime } = makeRuntime(t, {
    getBatchWindowMs: () => 10,
    askGod: async (ctx) => {
      evalCalls.push(ctx);
      return { action: 'dispatch', title: `Ticket ${evalCalls.length}`, objective: ctx.combinedText };
    },
    dispatchWorker: () => {
      workerSeq += 1;
      return { workerId: `worker-${workerSeq}`, engine: 'codex' };
    },
    deliverToWorker: (workerId, assignment, events) => {
      delivered.push({ workerId, assignmentId: assignment.id, eventIds: events.map((e) => e.id) });
    }
  });

  // First message -> Router evaluates & subscribes worker-1
  const e1 = runtime.ingress.ingest({ channel: 'feishu', externalRef: 'oc_1/om_1', sender: 'u1', text: 'Fix CSS padding', immediate: true });
  await runtime.router.flushThread(e1.thread.threadId);
  assert.equal(evalCalls.length, 1);
  assert.equal(delivered.length, 0);

  // Follow-up on same subscribed thread -> direct delivery to worker-1, Router NOT invoked
  const e2 = runtime.ingress.ingest({ channel: 'feishu', externalRef: 'oc_1/om_1', sender: 'u1', text: 'Also please fix billing export', immediate: true });
  await runtime.router.flushThread(e2.thread.threadId);
  assert.equal(evalCalls.length, 1, 'Router should NOT re-evaluate subscribed thread');
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].workerId, 'worker-1');

  // ADR-007: worker-1 hands back e2 as out-of-scope -> spawns Ticket #2 on worker-2
  const hb = await runtime.router.handback({ eventId: e2.event.id, workerId: 'worker-1', reason: 'Unrelated billing task' });
  assert.equal(hb.ok, true);
  assert.equal(evalCalls.length, 2, 'Handback must trigger fresh Router evaluation');
  assert.ok(hb.ticketId);

  // Now thread has 2 active assignments -> next message must go through Router disambiguation (NOT blind direct delivery)
  const e3 = runtime.ingress.ingest({ channel: 'feishu', externalRef: 'oc_1/om_1', sender: 'u1', text: 'Any update on CSS?', immediate: true });
  await runtime.router.flushThread(e3.thread.threadId);
  assert.equal(evalCalls.length, 3, 'Multi-active-assignment thread must route through Router disambiguation');
});

test('Stage B: ADR-008 lifecycle_fact (PR merged) closes Ticket without Router evaluation', async (t) => {
  const evalCalls = [];
  const { runtime } = makeRuntime(t, {
    askGod: async (ctx) => {
      evalCalls.push(ctx);
      return { action: 'dispatch', title: 'Review PR #42', objective: ctx.combinedText };
    },
    dispatchWorker: () => ({ workerId: 'worker-pr', engine: 'claude' })
  });

  const e1 = runtime.ingress.ingest({ channel: 'github', externalRef: 'org/repo#42', sender: 'dev', text: 'Please review PR #42', immediate: true });
  await runtime.router.flushThread(e1.thread.threadId);
  assert.equal(evalCalls.length, 1);
  const ticketsBefore = runtime.router.listTickets({ channel: 'github' });
  assert.equal(ticketsBefore.length, 1);
  assert.equal(ticketsBefore[0].status, 'assigned');

  // Lifecycle fact arrives: PR merged -> closes ticket and thread without invoking Router
  const lf = runtime.ingress.ingest({
    channel: 'github',
    externalRef: 'org/repo#42',
    kind: 'lifecycle_fact',
    lifecycleOutcome: 'merged',
    text: 'PR #42 merged'
  });
  assert.equal(lf.accepted, true);
  assert.equal(lf.lifecycleClosed, true);
  assert.deepEqual(lf.closedTicketIds, [ticketsBefore[0].id]);
  assert.equal(evalCalls.length, 1, 'lifecycle_fact must NOT invoke Router');

  const closedTicket = runtime.router.getTicket(ticketsBefore[0].id);
  assert.equal(closedTicket.status, 'done');
  const closedThread = runtime.router.getThread('github:org/repo#42');
  assert.equal(closedThread.status, 'closed');
  assert.equal(closedThread.subscribedWorkerId, null);
});

test('Stage B: Michael busy/offline timeout degrades deterministically + Observe mode holds & approves', async (t) => {
  const { runtime } = makeRuntime(t, {
    getEvalWaitTimeoutMs: () => 40,
    askGod: () => new Promise(() => { /* intentionally hung to simulate busy Michael */ }),
    dispatchWorker: () => ({ workerId: 'worker-fallback', engine: 'claude' })
  });

  const e1 = runtime.ingress.ingest({ channel: 'cli', externalRef: 'busy-test', text: 'Run smoke check', immediate: true });
  const res = await runtime.router.flushThread(e1.thread.threadId);
  assert.equal(res.action, 'dispatched');
  assert.ok(res.ticketId);

  // Observe mode test
  let mode = 'observe';
  const { runtime: obsRuntime } = makeRuntime(t, {
    getRoutingPolicy: () => ({ mode }),
    dispatchWorker: () => ({ workerId: 'worker-obs', engine: 'claude' })
  });
  const oe = obsRuntime.ingress.ingest({ channel: 'slack', externalRef: 'C2:200.1', text: 'Deploy staging', immediate: true });
  const obsFlush = await obsRuntime.router.flushThread(oe.thread.threadId);
  assert.equal(obsFlush.action, 'held_observe');
  assert.equal(obsRuntime.router.getTicket(obsFlush.ticketId).status, 'queued');
  assert.equal(obsRuntime.router.listAttention().some((a) => a.kind === 'observe_ticket' && a.ticketId === obsFlush.ticketId), true);

  const approved = await obsRuntime.router.approveObservedTicket(obsFlush.ticketId);
  assert.ok(approved);
  assert.equal(approved.ticket.status, 'assigned');
});

test('Stage B: resources/md-work.cjs CLI talks to live SuperAgentRuntime loopback server (report, handback, memory search)', async (t) => {
  const { runtime } = makeRuntime(t, {
    dispatchWorker: () => ({ workerId: 'worker-cli-1', engine: 'claude' })
  });
  const { endpoint } = await runtime.start(0);

  runtime.memory.remember({
    scope: 'shared',
    title: 'Port convention',
    content: 'Staging Redis runs on port 6380 with TLS enabled.',
    verifiedByHuman: true
  });

  const e1 = runtime.ingress.ingest({ channel: 'cli', externalRef: 'demo-1', text: 'Check staging redis', immediate: true });
  const fl = await runtime.router.flushThread(e1.thread.threadId);
  const mdWorkPath = path.resolve(__dirname, '../resources/md-work.cjs');
  const env = {
    ...process.env,
    ...runtime.workerEnv({
      workerId: 'worker-cli-1',
      ticketId: fl.ticketId,
      assignmentId: fl.assignmentId,
      threadId: e1.thread.threadId
    })
  };

  // 1) memory search
  const searchOut = await execFileAsync(process.execPath, [mdWorkPath, 'memory', 'search', 'Redis'], { env });
  const searchJson = JSON.parse(searchOut.stdout);
  assert.equal(searchJson.ok, true);
  assert.ok(searchJson.hits.length >= 1);

  // 2) report ready
  const repOut = await execFileAsync(process.execPath, [
    mdWorkPath, 'report',
    '--state', 'ready',
    '--summary', 'Verified Redis TLS on 6380',
    '--reply', 'Staging Redis is healthy on port 6380.'
  ], { env });
  const repJson = JSON.parse(repOut.stdout);
  assert.equal(repJson.ok, true);
  assert.equal(repJson.ticket.status, 'done');
  assert.ok(repJson.episodeId);
  assert.ok(repJson.outboxId);

  // Outbox should deliver via LocalCliChannelAdapter
  await runtime.outbox.drainDue();
  assert.equal(runtime.cliAdapter.delivered.length, 1);
  assert.equal(runtime.cliAdapter.delivered[0].body, 'Staging Redis is healthy on port 6380.');
  assert.ok(endpoint.startsWith('http://127.0.0.1:'));
});
