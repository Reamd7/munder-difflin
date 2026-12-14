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

function makeEnv(t, opts = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-outbox-'));
  const store = new PersistStore(path.join(dir, 'harness.db'), openNodeSqliteDriver);
  store.open();
  const runtime = new SuperAgentRuntime({
    getDb: () => store.driver,
    getHiveRoot: () => null,
    getKv: (k) => store.getKv(k),
    setKv: (k, v) => store.setKv(k, v),
    ...opts
  });
  t.after(async () => {
    try { await runtime.stop(); } catch { /* ignore */ }
    try { store.close(); } catch { /* ignore */ }
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  });
  return { dir, store, runtime };
}

test('Stage B: atomic onWorkerReport settles Assignment + Ticket + Episode + Outbox and is idempotent', async (t) => {
  const { runtime } = makeEnv(t, {
    dispatchWorker: () => ({ workerId: 'w-atomic', engine: 'claude' })
  });

  const ing = runtime.ingress.ingest({ channel: 'cli', externalRef: 'atomic-1', text: 'Build report', immediate: true });
  const fl = await runtime.router.flushThread(ing.thread.threadId);

  const rep = runtime.router.onWorkerReport({
    assignmentId: fl.assignmentId,
    state: 'ready',
    summary: 'Built quarterly report',
    reply: 'Quarterly report is ready.',
    memoryNote: 'Use fiscal calendar Q4.'
  });
  assert.equal(rep.ok, true);
  assert.equal(rep.assignment.status, 'completed');
  assert.equal(rep.ticket.status, 'done');
  assert.ok(rep.episodeId);
  assert.ok(rep.outboxId);

  // Dedupe check: re-enqueuing same key returns existing row without duplicate
  const dup = runtime.outbox.enqueue({
    channel: 'cli',
    threadId: ing.thread.threadId,
    externalRef: 'atomic-1',
    dedupeKey: `ticket-result:${fl.ticketId}:${fl.assignmentId}`,
    body: 'Duplicate attempt'
  });
  assert.equal(dup.inserted, false);
  assert.equal(dup.row.id, rep.outboxId);

  // Episode memory is immediately searchable
  const hits = runtime.memory.recall({ query: 'fiscal calendar' });
  assert.ok(hits.some((h) => h.entry.scope === 'episode'));
});

test('Stage B: Outbox retry backoff -> dead_letter -> retryDeadLetter and gone terminal', async (t) => {
  let fakeNow = 1_000_000;
  let attempts = 0;
  let mode = 'retry';

  const { runtime } = makeEnv(t, { now: () => fakeNow });
  runtime.registerChannel({
    channel: 'webhook',
    label: 'FlakyWebhook',
    isConfigured: () => true,
    send: async () => {
      attempts += 1;
      if (mode === 'retry') return { status: 'retry', error: '503 upstream' };
      if (mode === 'gone') return { status: 'gone', error: 'deleted thread' };
      return { status: 'sent', externalId: 'ok-1' };
    }
  });

  const { row } = runtime.outbox.enqueue({
    channel: 'webhook',
    externalRef: 'wh-1',
    body: 'Hello webhook',
    maxAttempts: 2,
    now: fakeNow
  });

  // Attempt 1 -> retry with backoff
  const d1 = await runtime.outbox.drainDue(fakeNow);
  assert.equal(d1.retried, 1);
  const after1 = runtime.outbox.get(row.id);
  assert.equal(after1.status, 'pending');
  assert.equal(after1.attempts, 1);
  assert.ok(after1.nextAttemptAt > fakeNow);

  // Advance clock past backoff -> Attempt 2 -> dead_letter
  fakeNow = after1.nextAttemptAt + 10;
  const d2 = await runtime.outbox.drainDue(fakeNow);
  assert.equal(d2.deadLettered, 1);
  assert.equal(runtime.outbox.get(row.id).status, 'dead_letter');
  assert.equal(runtime.router.listAttention().some((a) => a.kind === 'outbox_dead_letter' && a.outboxId === row.id), true);

  // Recover adapter and click retryDeadLetter -> sent
  mode = 'sent';
  runtime.outbox.retryDeadLetter(row.id);
  const d3 = await runtime.outbox.drainDue(fakeNow + 100);
  assert.equal(d3.sent, 1);
  assert.equal(runtime.outbox.get(row.id).status, 'sent');

  // Terminal `gone` must never retry
  mode = 'gone';
  const beforeGoneAttempts = attempts;
  const { row: goneRow } = runtime.outbox.enqueue({ channel: 'webhook', externalRef: 'wh-gone', body: 'Bye', now: fakeNow });
  const d4 = await runtime.outbox.drainDue(fakeNow + 200);
  assert.equal(d4.gone, 1);
  assert.equal(runtime.outbox.get(goneRow.id).status, 'gone');
  await runtime.outbox.drainDue(fakeNow + 500_000);
  assert.equal(attempts, beforeGoneAttempts + 1, 'gone row must not be retried');
});

test('Stage B: ADR-010 global Pause holds Router + Outbox, Resume drains both; crash restart recover() resets batched & sending', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-crash-'));
  let store1 = new PersistStore(path.join(dir, 'harness.db'), openNodeSqliteDriver);
  store1.open();
  let rt1 = new SuperAgentRuntime({
    getDb: () => store1.driver,
    getKv: (k) => store1.getKv(k),
    setKv: (k, v) => store1.setKv(k, v),
    dispatchWorker: () => ({ workerId: 'w-crash', engine: 'claude' })
  });

  // Pause globally
  rt1.setPaused(true);
  assert.equal(store1.getKv('superagent.paused'), true);

  // Ingest and enqueue while paused -> nothing flushes or sends
  const ing = rt1.ingress.ingest({ channel: 'cli', externalRef: 'pause-1', text: 'Wait until resume', immediate: true });
  const ob = rt1.outbox.enqueue({ channel: 'cli', externalRef: 'pause-1', body: 'Deferred reply' });
  const flPaused = await rt1.router.flushThread(ing.thread.threadId);
  const drPaused = await rt1.outbox.drainDue();
  assert.equal(flPaused.action, 'paused');
  assert.equal(drPaused.attempted, 0);

  // Simulate crash mid-flight: force rows into `batched` and `sending` and close DB
  store1.driver.prepare("UPDATE ingress_events SET status = 'batched', batch_id = 'crash-b1' WHERE id = ?").run(ing.event.id);
  store1.driver.prepare("UPDATE outbox SET status = 'sending' WHERE id = ?").run(ob.row.id);
  await rt1.stop();
  store1.close();

  // Reopen fresh instance (simulates process restart)
  const store2 = new PersistStore(path.join(dir, 'harness.db'), openNodeSqliteDriver);
  store2.open();
  const rt2 = new SuperAgentRuntime({
    getDb: () => store2.driver,
    getKv: (k) => store2.getKv(k),
    setKv: (k, v) => store2.setKv(k, v),
    dispatchWorker: () => ({ workerId: 'w-recovered', engine: 'claude' })
  });
  t.after(async () => {
    try { await rt2.stop(); } catch { /* ignore */ }
    try { store2.close(); } catch { /* ignore */ }
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  await rt2.start(0);
  // Persisted pause state survived restart!
  assert.equal(rt2.isPaused(), true);
  // Crash recovery reset batched -> pending and sending -> pending (attempts = 1)
  const evAfter = store2.driver.prepare('SELECT status FROM ingress_events WHERE id = ?').get(ing.event.id);
  const obAfter = rt2.outbox.get(ob.row.id);
  assert.equal(evAfter.status, 'pending');
  assert.equal(obAfter.status, 'pending');
  assert.equal(obAfter.attempts, 1);

  // Resume -> drains both recovered ingress and recovered outbox
  rt2.setPaused(false);
  await rt2.router.flushAll();
  await rt2.outbox.drainDue();
  assert.equal(rt2.outbox.get(ob.row.id).status, 'sent');
  assert.equal(rt2.router.listTickets({ channel: 'cli' }).length, 1);
});
