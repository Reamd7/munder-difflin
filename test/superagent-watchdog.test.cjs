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

function setup(t, opts = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-wd-'));
  const store = new PersistStore(path.join(dir, 'harness.db'), openNodeSqliteDriver);
  store.open();

  let clock = 1_700_000_000_000;
  let signals = { ptyAlive: true, lastOutputAt: clock, openTurn: false, waitsOnPerson: false, onHold: false, paused: false, breakerState: 'running' };
  const reminders = [];
  const kills = [];
  const dispatches = [];
  const alerts = [];
  let seq = 0;

  const runtime = new SuperAgentRuntime({
    getDb: () => store.driver,
    getKv: (k) => store.getKv(k),
    setKv: (k, v) => store.setKv(k, v),
    now: () => clock,
    getStallThresholdMs: () => 180_000,
    getBootGraceMs: () => 10_000,
    getMaxRetries: () => 1,
    inspectWorker: () => ({ ...signals }),
    remindWorker: (a, n, max) => { reminders.push({ assignmentId: a.id, workerId: a.workerId, n, max }); },
    killWorkerTree: (workerId, a) => { kills.push({ workerId, assignmentId: a.id }); },
    onWatchdogAlert: (alert) => { alerts.push(alert); },
    dispatchWorker: (req) => {
      seq += 1;
      dispatches.push(req);
      return {
        workerId: `worker-a${req.assignment.attempt}-${seq}`,
        engine: req.assignment.engine || 'claude',
        worktreePath: `/wt/${req.ticket.id}-attempt-${req.assignment.attempt}`
      };
    },
    ...opts
  });

  t.after(async () => {
    try { await runtime.stop(); } catch { /* ignore */ }
    try { store.close(); } catch { /* ignore */ }
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  return {
    runtime,
    reminders,
    kills,
    dispatches,
    alerts,
    getClock: () => clock,
    advance: (ms) => { clock += ms; return clock; },
    setSignals: (patch) => { signals = { ...signals, ...patch }; }
  };
}

test('Stage C: Watchdog respects healthy heartbeat and HITL / onHold / paused / openTurn exemptions', async (t) => {
  const ctx = setup(t);
  const ing = ctx.runtime.ingress.ingest({ channel: 'cli', externalRef: 'wd-exempt', text: 'Long running task', immediate: true, now: ctx.getClock() });
  await ctx.runtime.router.flushThread(ing.thread.threadId);

  // Advance 100s (< 180s threshold) -> healthy
  ctx.advance(100_000);
  const t1 = await ctx.runtime.watchdog.tick();
  assert.equal(t1.healthy, 1);
  assert.equal(ctx.reminders.length, 0);

  // Advance another 200s while waitsOnPerson=true -> exempt, zero nudges
  ctx.setSignals({ waitsOnPerson: true });
  ctx.advance(200_000);
  const t2 = await ctx.runtime.watchdog.tick();
  assert.equal(t2.exempt, 1);
  assert.equal(ctx.reminders.length, 0);
  assert.equal(ctx.runtime.watchdog.snapshot()[0].exemptReason, 'waiting_human');

  // Same for onHold, paused, openTurn
  for (const [patch, expected] of [
    [{ waitsOnPerson: false, onHold: true }, 'on_hold'],
    [{ onHold: false, paused: true }, 'paused'],
    [{ paused: false, openTurn: true }, 'active_turn']
  ]) {
    ctx.setSignals(patch);
    ctx.advance(200_000);
    const res = await ctx.runtime.watchdog.tick();
    assert.equal(res.exempt, 1);
    assert.equal(ctx.runtime.watchdog.snapshot()[0].exemptReason, expected);
    assert.equal(ctx.reminders.length, 0);
  }
});

test('Stage C: ADR-005 stall ladder 1/3 -> 2/3 -> 3/3 -> killWorkerTree -> auto-retry Attempt #2 -> exhausted fails Ticket & enqueues Outbox', async (t) => {
  const ctx = setup(t);
  const ing = ctx.runtime.ingress.ingest({ channel: 'cli', externalRef: 'wd-ladder', text: 'Implement retry flow', immediate: true, now: ctx.getClock() });
  const fl = await ctx.runtime.router.flushThread(ing.thread.threadId);
  const ticketId = fl.ticketId;

  // Attempt #1 stalls 3 times -> 3 reminders
  for (let i = 1; i <= 3; i += 1) {
    ctx.advance(185_000);
    const res = await ctx.runtime.watchdog.tick();
    assert.equal(res.reminded, 1, `expected reminder ${i}/3`);
    assert.equal(ctx.reminders.length, i);
    assert.equal(ctx.reminders[i - 1].n, i);
  }

  // 4th stall past 3/3 -> kills worker tree & auto-spawns Attempt #2 with previous worktree context
  ctx.advance(185_000);
  const retryTick = await ctx.runtime.watchdog.tick();
  assert.equal(retryTick.retried, 1);
  assert.equal(ctx.kills.length, 1);
  assert.equal(ctx.dispatches.length, 2);
  assert.equal(ctx.dispatches[1].assignment.attempt, 2);
  assert.ok(ctx.dispatches[1].assignment.objective.includes('PREVIOUS ATTEMPT FAILED'));
  assert.ok(ctx.dispatches[1].assignment.objective.includes(`/wt/${ticketId}-attempt-1`));
  assert.equal(ctx.runtime.router.getTicket(ticketId).status, 'assigned');

  // Attempt #2 also stalls through 3/3 + fails -> max_retries=1 exhausted -> Ticket = failed + Attention + Outbox
  for (let i = 1; i <= 3; i += 1) {
    ctx.advance(185_000);
    const res = await ctx.runtime.watchdog.tick();
    assert.equal(res.reminded, 1);
  }
  ctx.advance(185_000);
  const failTick = await ctx.runtime.watchdog.tick();
  assert.equal(failTick.failed, 1);
  assert.equal(ctx.kills.length, 2);

  const ticket = ctx.runtime.router.getTicket(ticketId);
  assert.equal(ticket.status, 'failed');
  assert.ok(ctx.runtime.router.listAttention().some((a) => a.kind === 'watchdog_failed' && a.ticketId === ticketId));

  const outboxRows = ctx.runtime.outbox.list({ ticketId });
  assert.equal(outboxRows.length, 1);
  assert.ok(outboxRows[0].body.includes('failed after 2 attempt(s)'));
});

test('Stage C: immediate failure on PTY crash (!ptyAlive) and circuit breaker stop', async (t) => {
  const ctx = setup(t);
  const ing = ctx.runtime.ingress.ingest({ channel: 'cli', externalRef: 'wd-crash', text: 'Crash test', immediate: true, now: ctx.getClock() });
  const fl = await ctx.runtime.router.flushThread(ing.thread.threadId);

  // Past 10s boot grace, PTY exits -> immediately fails Attempt #1 and auto-retries Attempt #2
  ctx.advance(15_000);
  ctx.setSignals({ ptyAlive: false });
  const r1 = await ctx.runtime.watchdog.tick();
  assert.equal(r1.retried, 1);
  assert.equal(ctx.dispatches.length, 2);

  // Attempt #2 alive, then circuit breaker stops it -> immediate fail (retries exhausted)
  ctx.setSignals({ ptyAlive: true, breakerState: 'stopped' });
  ctx.advance(15_000);
  const r2 = await ctx.runtime.watchdog.tick();
  assert.equal(r2.failed, 1);
  assert.equal(ctx.runtime.router.getTicket(fl.ticketId).status, 'failed');
});
