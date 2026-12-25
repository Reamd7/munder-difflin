'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('./load-ts.cjs');

const { PersistStore } = loadTs('src/main/db.ts');
const { openNodeSqliteDriver } = loadTs('src/main/superagent/sqliteAdapter.ts');

function tempDb(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-sa-db-'));
  const stores = [];
  t.after(() => {
    for (const s of stores) { try { s.close(); } catch {} }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { dbPath: path.join(dir, 'harness.db'), track: (s) => { stores.push(s); return s; } };
}

test('migrates seamlessly from v1 schema to v2 without losing kv or command_history', (t) => {
  const { dbPath, track } = tempDb(t);

  // Seed a v1 database manually before opening PersistStore.
  const raw = openNodeSqliteDriver(dbPath);
  raw.exec(`
    CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL);
    CREATE TABLE command_history (id INTEGER PRIMARY KEY AUTOINCREMENT, agent_id TEXT NOT NULL, cwd TEXT, text TEXT NOT NULL, ts INTEGER NOT NULL);
    INSERT INTO kv VALUES ('window.bounds', '{"width":1200}', 1000);
    INSERT INTO command_history (agent_id, cwd, text, ts) VALUES ('coder', '/repo', 'run tests', 1001);
  `);
  raw.pragma('user_version = 1');
  raw.close();

  const store = track(new PersistStore(dbPath, openNodeSqliteDriver));
  store.open();

  assert.equal(store.isOpen, true);
  assert.deepEqual(store.getKv('window.bounds'), { width: 1200 });
  const hist = store.listHistory('coder');
  assert.equal(hist.length, 1);
  assert.equal(hist[0].text, 'run tests');

  const db = store.driver;
  assert.ok(db);
  assert.equal(Number(db.pragma('user_version', { simple: true })), 6);

  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type IN ('table','trigger')").all().map((r) => r.name);
  for (const name of [
    'threads', 'ingress_events', 'tickets', 'assignments', 'outbox', 'memory_entries', 'memory_fts',
    'memory_entries_ai', 'memory_entries_ad', 'memory_entries_au', 'remote_machines',
    'ticket_verifications', 'ticket_deliveries', 'managed_skill_proposals',
    'rsi_worktrees', 'rsi_workers', 'rsi_episodes', 'rsi_trace_events',
    'rsi_bundles', 'rsi_sim_ledger', 'rsi_bandit_arms', 'rsi_org_proposals'
  ]) {
    assert.ok(tables.includes(name), `missing schema object: ${name}`);
  }
  const memCols = db.prepare('PRAGMA table_info(memory_entries)').all().map((c) => c.name);
  for (const col of ['source_type', 'confidence', 'mention_count']) {
    assert.ok(memCols.includes(col), `missing memory_entries column: ${col}`);
  }

  assert.equal(db.pragma('integrity_check', { simple: true }), 'ok');
  assert.deepEqual(db.pragma('foreign_key_check'), []);
});

test('enforces foreign keys and unique constraints across Super-Agent tables', (t) => {
  const { dbPath, track } = tempDb(t);
  const store = track(new PersistStore(dbPath, openNodeSqliteDriver));
  store.open();
  const db = store.driver;

  // Reject ingress event pointing to non-existent thread.
  assert.throws(() => {
    db.prepare(`
      INSERT INTO ingress_events (id, channel, thread_id, kind, text, status, created_at)
      VALUES ('e1', 'cli', 'missing-thread', 'message', 'hi', 'pending', 1)
    `).run();
  }, /FOREIGN KEY/i);

  // Insert thread + unique dedupe check.
  db.prepare(`
    INSERT INTO threads (thread_id, channel, external_ref, status, last_event_at, created_at, updated_at)
    VALUES ('cli:t1', 'cli', 't1', 'open', 1, 1, 1)
  `).run();

  db.prepare(`
    INSERT INTO ingress_events (id, channel, thread_id, dedupe_key, kind, text, status, created_at)
    VALUES ('e1', 'cli', 'cli:t1', 'dk-1', 'message', 'hello', 'pending', 1)
  `).run();

  assert.throws(() => {
    db.prepare(`
      INSERT INTO ingress_events (id, channel, thread_id, dedupe_key, kind, text, status, created_at)
      VALUES ('e2', 'cli', 'cli:t1', 'dk-1', 'message', 'dup', 'pending', 2)
    `).run();
  }, /UNIQUE/i);

  assert.equal(db.pragma('integrity_check', { simple: true }), 'ok');
  assert.deepEqual(db.pragma('foreign_key_check'), []);
});
