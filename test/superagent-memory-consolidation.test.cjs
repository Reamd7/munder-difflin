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

function setup(t, initialClock = 1_800_000_000_000) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-sa-cons-'));
  const dbPath = path.join(dir, 'harness.db');
  const hiveRoot = path.join(dir, 'hive');
  fs.mkdirSync(hiveRoot, { recursive: true });
  const store = new PersistStore(dbPath, openNodeSqliteDriver);
  store.open();
  let clock = initialClock;
  const runtime = new SuperAgentRuntime({
    getDb: () => store.driver,
    getHiveRoot: () => hiveRoot,
    getKv: (k) => store.getKv(k),
    setKv: (k, v) => store.setKv(k, v),
    consolidationIntervalMs: 30 * 60_000,
    now: () => clock
  });
  t.after(async () => {
    try { await runtime.stop(); } catch {}
    try { store.close(); } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return {
    store,
    runtime,
    memory: runtime.memory,
    now: () => clock,
    advance: (ms) => { clock += ms; }
  };
}

test('deduplicates exact & near-duplicate memories, merges tags & mention_count, and preserves taint isolation', (t) => {
  const { store, memory, advance } = setup(t);

  // Two exact duplicates + one near-duplicate in same (shared, clean) partition
  const a = memory.remember({
    id: 'dup-1',
    scope: 'shared',
    title: 'Windows shell rule',
    content: 'Never pass shell true to Node spawn on Windows because cmd quoting corrupts args',
    tags: ['windows'],
    sourceType: 'worker-stated',
    confidence: 0.85
  });
  advance(1000);
  const b = memory.remember({
    id: 'dup-2',
    scope: 'shared',
    title: 'Windows shell rule copy',
    content: 'Never pass shell true to Node spawn on Windows because cmd quoting corrupts args.',
    tags: ['spawn'],
    sourceType: 'worker-stated',
    confidence: 0.8
  });
  advance(1000);
  const c = memory.remember({
    id: 'dup-3',
    scope: 'shared',
    title: 'Windows shell near-dup',
    content: 'Never pass shell true to Node spawn on Windows because cmd quoting corrupts args safely',
    tags: ['security'],
    sourceType: 'inferred',
    confidence: 0.7
  });

  // Same text but TAINTED -> must NEVER merge into clean winner
  const taintedDup = memory.remember({
    id: 'dup-tainted',
    scope: 'shared',
    title: 'Tainted copy',
    content: 'Never pass shell true to Node spawn on Windows because cmd quoting corrupts args',
    tags: ['external'],
    sourceType: 'imported',
    confidence: 0.6,
    tainted: true
  });

  // Rule entry with identical content -> must NEVER be touched by consolidation
  const ruleEntry = memory.remember({
    id: 'rule-keep',
    scope: 'rule',
    title: 'Hard rule',
    content: 'Never pass shell true to Node spawn on Windows because cmd quoting corrupts args'
  });

  const res = memory.consolidate();
  assert.equal(res.ran, true);
  assert.equal(res.duplicatesMerged, 2);

  const winner = memory.get(a.id);
  assert.equal(winner.supersededBy, null);
  assert.equal(winner.mentionCount, 3);
  assert.ok(winner.confidence > 0.85);
  assert.match(winner.tags, /windows/);
  assert.match(winner.tags, /spawn/);
  assert.match(winner.tags, /security/);

  assert.equal(memory.get(b.id).supersededBy, a.id);
  assert.equal(memory.get(c.id).supersededBy, a.id);
  // Tainted entry stays isolated and unmerged
  assert.equal(memory.get(taintedDup.id).supersededBy, null);
  assert.equal(memory.get(taintedDup.id).tainted, true);
  // Rule untouched
  assert.equal(memory.get(ruleEntry.id).supersededBy, null);

  assert.equal(store.driver.pragma('integrity_check', { simple: true }), 'ok');
});

test('supersedes stale low-signal episodes and threads into compact consolidated digests while preserving pinned/recent entries', (t) => {
  const { store, memory, now } = setup(t);
  const DAY = 86_400_000;

  const oldEp1 = memory.recordEpisode({
    ticketId: 'T-1',
    title: 'Old deploy glitch 1',
    summary: 'Fixed transient proxy glitch on staging',
    now: now() - 60 * DAY
  });
  const oldEp2 = memory.recordEpisode({
    ticketId: 'T-2',
    title: 'Old deploy glitch 2',
    summary: 'Restarted staging worker after timeout',
    now: now() - 55 * DAY
  });
  const pinnedOldEp = memory.remember({
    id: 'ep-pinned-old',
    scope: 'episode',
    kind: 'episode',
    title: 'Critical architecture lesson',
    content: 'Always pin critical incident lessons so consolidation keeps them',
    sourceType: 'inferred',
    confidence: 0.7,
    pinned: true,
    now: now() - 90 * DAY
  });
  const freshEp = memory.recordEpisode({
    ticketId: 'T-3',
    title: 'Recent fix',
    summary: 'Recent incident still fresh',
    now: now() - 2 * DAY
  });
  const oldThread = memory.remember({
    id: 'th-old',
    scope: 'thread',
    threadId: 'cli:old',
    title: 'Old thread note',
    content: 'Temporary scratchpad note from last quarter',
    now: now() - 40 * DAY
  });

  const res = memory.consolidate();
  assert.equal(res.ran, true);
  assert.equal(res.staleSuperseded, 3); // oldEp1, oldEp2, oldThread
  assert.equal(res.digestsCreated, 2);  // episode digest + thread digest

  const ep1After = memory.get(oldEp1.id);
  const ep2After = memory.get(oldEp2.id);
  assert.ok(ep1After.supersededBy);
  assert.equal(ep1After.supersededBy, ep2After.supersededBy);

  const digest = memory.get(ep1After.supersededBy);
  assert.equal(digest.sourceType, 'consolidated');
  assert.equal(digest.kind, 'summary');
  assert.equal(digest.mentionCount, 2);
  assert.match(digest.content, /Old deploy glitch 1/);
  assert.match(digest.content, /Old deploy glitch 2/);

  // Pinned & fresh episodes survive untouched
  assert.equal(memory.get(pinnedOldEp.id).supersededBy, null);
  assert.equal(memory.get(freshEp.id).supersededBy, null);
  // Stale thread superseded
  assert.ok(memory.get(oldThread.id).supersededBy);
  assert.equal(store.driver.pragma('integrity_check', { simple: true }), 'ok');
});

test('SuperAgentRuntime.maybeRunIdleConsolidation gates on idle state (no active assignments) and cooldown', (t) => {
  const { store, runtime, advance } = setup(t);
  const db = store.driver;

  // Insert an active running assignment -> consolidation must skip as busy
  db.prepare(`
    INSERT INTO threads (thread_id, channel, external_ref, status, last_event_at, created_at, updated_at)
    VALUES ('cli:busy', 'cli', 'busy', 'open', 1, 1, 1)
  `).run();
  db.prepare(`
    INSERT INTO tickets (id, thread_id, channel, title, body, status, created_at, updated_at)
    VALUES ('T-BUSY', 'cli:busy', 'cli', 'Busy task', 'running', 'assigned', 1, 1)
  `).run();
  db.prepare(`
    INSERT INTO assignments (id, ticket_id, thread_id, worker_id, attempt, status, objective, started_at, last_heartbeat_at, max_nudges, timeout_ms)
    VALUES ('A-BUSY', 'T-BUSY', 'cli:busy', 'coder-1', 1, 'running', 'work', 1, 1, 3, 60000)
  `).run();

  const busyRes = runtime.maybeRunIdleConsolidation();
  assert.equal(busyRes.ran, false);
  assert.equal(busyRes.skippedReason, 'busy');

  // Complete assignment -> now floor is idle -> runs!
  db.prepare("UPDATE assignments SET status = 'completed' WHERE id = 'A-BUSY'").run();
  const firstRun = runtime.maybeRunIdleConsolidation();
  assert.equal(firstRun.ran, true);

  // Immediately calling again skips due to cooldown
  const cooldownRes = runtime.maybeRunIdleConsolidation();
  assert.equal(cooldownRes.ran, false);
  assert.equal(cooldownRes.skippedReason, 'cooldown');

  // After 31 minutes, runs again
  advance(31 * 60_000);
  const secondRun = runtime.maybeRunIdleConsolidation();
  assert.equal(secondRun.ran, true);
});
