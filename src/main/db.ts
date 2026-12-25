/**
 * PersistStore — durable harness state in SQLite (better-sqlite3, synchronous).
 *
 * Phase A scope (the rest of the renderer state stays in localStorage for now):
 *   - kv:               scalar app state. Today: the main window's bounds.
 *   - command_history:  NET-NEW — every prompt the user submits to an agent,
 *                       capped at COMMAND_HISTORY_LIMIT rows the same way
 *                       slackHistory.ts and workerHistory.ts cap theirs.
 *
 * Lives in the Electron MAIN process (better-sqlite3 is native + synchronous);
 * the renderer reaches it over IPC. The DB file sits next to config.json under
 * officePaths().userData(). WAL mode so reads never block the single writer.
 *
 * Schema evolves via PRAGMA user_version migrations: an ordered array where
 * migration N runs when user_version < N+1, then bumps it. NEVER edit a shipped
 * migration — only append. Phases B/C (agents + message_queue mirror) and the
 * cross-lane cost_ledger are reserved as future additive migrations (see below);
 * they are deliberately NOT built in v1.
 */
import { officePaths } from '../core/paths';
import { join } from 'node:path';
import { COMMAND_HISTORY_LIMIT } from '../shared/retention';
import { openBetterSqliteDriver, type SqliteDatabase, type SqliteDriverFactory } from './superagent/sqliteAdapter';
export type { SqliteDatabase, SqliteDriverFactory };

/** A captured user prompt, as returned to the renderer (camelCase columns). */
export interface CommandHistoryRow {
  id: number;
  agentId: string;
  cwd: string | null;
  text: string;
  ts: number;
}

/**
 * Ordered, append-only migrations. Index N takes the DB from user_version N to
 * N+1. To evolve the schema, APPEND a new function — never edit an existing one
 * (shipped DBs have already run it).
 */
const MIGRATIONS: Array<(db: SqliteDatabase) => void> = [
  // → user_version 1 (Phase A): scalar kv + net-new command history.
  (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS kv (
        key        TEXT PRIMARY KEY,
        value      TEXT NOT NULL,     -- JSON-encoded
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS command_history (
        id       INTEGER PRIMARY KEY AUTOINCREMENT,
        agent_id TEXT NOT NULL,
        cwd      TEXT,
        text     TEXT NOT NULL,
        ts       INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_ch_agent_ts ON command_history(agent_id, ts DESC);
    `);
  },
  // → user_version 2 (Super-Agent alignment): threads, ingress_events, tickets,
  //   assignments, outbox, unified memory_entries + FTS5 external-content index.
  (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS threads (
        thread_id            TEXT PRIMARY KEY,
        channel              TEXT NOT NULL,
        external_ref         TEXT NOT NULL,
        title                TEXT,
        subscribed_worker_id TEXT,
        active_assignment_id TEXT,
        subscribed_at        INTEGER,
        status               TEXT NOT NULL DEFAULT 'open',
        last_event_at        INTEGER NOT NULL,
        created_at           INTEGER NOT NULL,
        updated_at           INTEGER NOT NULL,
        UNIQUE(channel, external_ref)
      );
      CREATE INDEX IF NOT EXISTS idx_threads_sub_worker ON threads(subscribed_worker_id);

      CREATE TABLE IF NOT EXISTS ingress_events (
        id           TEXT PRIMARY KEY,
        channel      TEXT NOT NULL,
        thread_id    TEXT NOT NULL REFERENCES threads(thread_id),
        sender       TEXT,
        dedupe_key   TEXT UNIQUE,
        kind         TEXT NOT NULL,
        text         TEXT NOT NULL,
        payload_json TEXT,
        status       TEXT NOT NULL DEFAULT 'pending',
        batch_id     TEXT,
        created_at   INTEGER NOT NULL,
        processed_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_ingress_thread_status ON ingress_events(thread_id, status, created_at);

      CREATE TABLE IF NOT EXISTS tickets (
        id                    TEXT PRIMARY KEY,
        thread_id             TEXT REFERENCES threads(thread_id),
        channel               TEXT,
        title                 TEXT NOT NULL,
        body                  TEXT NOT NULL,
        status                TEXT NOT NULL DEFAULT 'open',
        priority              INTEGER NOT NULL DEFAULT 0,
        current_assignment_id TEXT,
        hive_task_id          TEXT,
        max_retries           INTEGER NOT NULL DEFAULT 1,
        recalled_memory_json  TEXT,
        result_summary        TEXT,
        last_error            TEXT,
        created_at            INTEGER NOT NULL,
        updated_at            INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_tickets_thread_status ON tickets(thread_id, status, updated_at DESC);

      CREATE TABLE IF NOT EXISTS assignments (
        id                TEXT PRIMARY KEY,
        ticket_id         TEXT NOT NULL REFERENCES tickets(id),
        thread_id         TEXT REFERENCES threads(thread_id),
        worker_id         TEXT NOT NULL,
        engine            TEXT,
        attempt           INTEGER NOT NULL DEFAULT 1,
        status            TEXT NOT NULL DEFAULT 'dispatched',
        objective         TEXT NOT NULL,
        worktree_path     TEXT,
        started_at        INTEGER NOT NULL,
        last_heartbeat_at INTEGER NOT NULL,
        stall_nudges      INTEGER NOT NULL DEFAULT 0,
        max_nudges        INTEGER NOT NULL DEFAULT 3,
        timeout_ms        INTEGER NOT NULL DEFAULT 900000,
        ended_at          INTEGER,
        result_summary    TEXT,
        fail_reason       TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_assignments_active ON assignments(status, last_heartbeat_at);
      CREATE INDEX IF NOT EXISTS idx_assignments_worker ON assignments(worker_id, status);
      CREATE INDEX IF NOT EXISTS idx_assignments_ticket ON assignments(ticket_id, attempt);

      CREATE TABLE IF NOT EXISTS outbox (
        id              TEXT PRIMARY KEY,
        channel         TEXT NOT NULL,
        thread_id       TEXT REFERENCES threads(thread_id),
        external_ref    TEXT NOT NULL,
        ticket_id       TEXT,
        assignment_id   TEXT,
        dedupe_key      TEXT UNIQUE,
        body            TEXT NOT NULL,
        payload_json    TEXT,
        status          TEXT NOT NULL DEFAULT 'pending',
        attempts        INTEGER NOT NULL DEFAULT 0,
        max_attempts    INTEGER NOT NULL DEFAULT 5,
        next_attempt_at INTEGER NOT NULL,
        last_error      TEXT,
        created_at      INTEGER NOT NULL,
        sent_at         INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_outbox_due ON outbox(status, next_attempt_at);

      CREATE TABLE IF NOT EXISTS memory_entries (
        id            TEXT PRIMARY KEY,
        scope         TEXT NOT NULL,
        agent_id      TEXT,
        thread_id     TEXT,
        ticket_id     TEXT,
        kind          TEXT NOT NULL,
        title         TEXT NOT NULL DEFAULT '',
        content       TEXT NOT NULL,
        tags          TEXT NOT NULL DEFAULT '',
        source_path   TEXT,
        source_hash   TEXT,
        pinned        INTEGER NOT NULL DEFAULT 0,
        tainted       INTEGER NOT NULL DEFAULT 0,
        superseded_by TEXT,
        created_at    INTEGER NOT NULL,
        updated_at    INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_memory_scope_updated ON memory_entries(scope, superseded_by, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_memory_source ON memory_entries(source_path);

      CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(
        title, content, tags,
        content='memory_entries',
        content_rowid='rowid'
      );

      CREATE TRIGGER IF NOT EXISTS memory_entries_ai AFTER INSERT ON memory_entries BEGIN
        INSERT INTO memory_fts(rowid, title, content, tags)
        VALUES (new.rowid, new.title, new.content, new.tags);
      END;

      CREATE TRIGGER IF NOT EXISTS memory_entries_ad AFTER DELETE ON memory_entries BEGIN
        INSERT INTO memory_fts(memory_fts, rowid, title, content, tags)
        VALUES ('delete', old.rowid, old.title, old.content, old.tags);
      END;

      CREATE TRIGGER IF NOT EXISTS memory_entries_au AFTER UPDATE ON memory_entries BEGIN
        INSERT INTO memory_fts(memory_fts, rowid, title, content, tags)
        VALUES ('delete', old.rowid, old.title, old.content, old.tags);
        INSERT INTO memory_fts(rowid, title, content, tags)
        VALUES (new.rowid, new.title, new.content, new.tags);
      END;
    `);
  },
  // → user_version 3 (Remote Machines: Scheme A SSH Direct + Scheme B Outbound Agent Daemon).
  (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS remote_machines (
        id                 TEXT PRIMARY KEY,
        name               TEXT NOT NULL,
        mode               TEXT NOT NULL,
        enabled            INTEGER NOT NULL DEFAULT 1,
        ssh_host           TEXT,
        ssh_port           INTEGER NOT NULL DEFAULT 22,
        ssh_identity_file  TEXT,
        ssh_extra_args     TEXT,
        keepalive_mode     TEXT NOT NULL DEFAULT 'none',
        token_hash         TEXT,
        default_cwd        TEXT NOT NULL DEFAULT '~',
        tags_json          TEXT NOT NULL DEFAULT '[]',
        platform           TEXT,
        arch               TEXT,
        hostname           TEXT,
        detected_clis_json TEXT NOT NULL DEFAULT '[]',
        last_seen_at       INTEGER,
        last_error         TEXT,
        created_at         INTEGER NOT NULL,
        updated_at         INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_remote_machines_mode ON remote_machines(mode, enabled);
    `);
  },
  // → user_version 4 (Delivery Credibility: Verify-on-Stop runs + Ticket delivery diff/PR/merge snapshots).
  (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS ticket_verifications (
        id                TEXT PRIMARY KEY,
        ticket_id         TEXT NOT NULL REFERENCES tickets(id),
        assignment_id     TEXT,
        worker_id         TEXT,
        workspace_cwd     TEXT,
        remote_machine_id TEXT,
        passed            INTEGER NOT NULL DEFAULT 0,
        summary           TEXT NOT NULL DEFAULT '',
        results_json      TEXT NOT NULL DEFAULT '[]',
        bounce_count      INTEGER NOT NULL DEFAULT 0,
        created_at        INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_ticket_verifications_ticket ON ticket_verifications(ticket_id, created_at DESC);

      CREATE TABLE IF NOT EXISTS ticket_deliveries (
        ticket_id         TEXT PRIMARY KEY REFERENCES tickets(id),
        assignment_id     TEXT,
        workspace_cwd     TEXT,
        remote_machine_id TEXT,
        branch            TEXT,
        base_branch       TEXT,
        head_sha          TEXT,
        is_worktree       INTEGER NOT NULL DEFAULT 0,
        main_repo_root    TEXT,
        dirty             INTEGER NOT NULL DEFAULT 0,
        ahead_count       INTEGER NOT NULL DEFAULT 0,
        files_json        TEXT NOT NULL DEFAULT '[]',
        total_additions   INTEGER NOT NULL DEFAULT 0,
        total_deletions   INTEGER NOT NULL DEFAULT 0,
        truncated         INTEGER NOT NULL DEFAULT 0,
        pr_url            TEXT,
        merged_at         INTEGER,
        merge_commit      TEXT,
        updated_at        INTEGER NOT NULL
      );
    `);
  },
  // → user_version 5 (Memory veracity/consolidation columns + Managed Skills proposals).
  (db) => {
    db.exec(`
      ALTER TABLE memory_entries ADD COLUMN source_type TEXT NOT NULL DEFAULT 'stated';
      ALTER TABLE memory_entries ADD COLUMN confidence REAL NOT NULL DEFAULT 1.0;
      ALTER TABLE memory_entries ADD COLUMN mention_count INTEGER NOT NULL DEFAULT 1;
      CREATE INDEX IF NOT EXISTS idx_memory_source_type ON memory_entries(source_type, superseded_by);

      CREATE TABLE IF NOT EXISTS managed_skill_proposals (
        id              TEXT PRIMARY KEY,
        name            TEXT NOT NULL,
        description     TEXT NOT NULL,
        body            TEXT NOT NULL,
        proposer_id     TEXT NOT NULL,
        ticket_id       TEXT,
        thread_id       TEXT,
        status          TEXT NOT NULL DEFAULT 'pending',
        reviewed_by     TEXT,
        review_note     TEXT,
        written_path    TEXT,
        created_at      INTEGER NOT NULL,
        updated_at      INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_skill_proposals_status ON managed_skill_proposals(status, created_at DESC);
    `);
  },
  // → user_version 6 (department_rsi_canary isolated tables + nullable trajectory columns).
  (db) => {
    db.exec(`
      ALTER TABLE assignments ADD COLUMN session_id TEXT;
      ALTER TABLE assignments ADD COLUMN transcript_path TEXT;
      ALTER TABLE assignments ADD COLUMN transcript_start_offset INTEGER;
      ALTER TABLE assignments ADD COLUMN transcript_end_offset INTEGER;
      ALTER TABLE assignments ADD COLUMN model_id TEXT;
      ALTER TABLE assignments ADD COLUMN cli_version TEXT;
      ALTER TABLE assignments ADD COLUMN rsi_bundle_sha TEXT;
      ALTER TABLE assignments ADD COLUMN archetype_id TEXT;

      ALTER TABLE ticket_deliveries ADD COLUMN human_edit_diff_lines INTEGER;
      ALTER TABLE ticket_deliveries ADD COLUMN delivery_disposition TEXT;

      CREATE TABLE IF NOT EXISTS rsi_worktrees (
        id                TEXT PRIMARY KEY,
        department_id     TEXT NOT NULL,
        repo_id           TEXT NOT NULL,
        node_id           TEXT NOT NULL,
        physical_path     TEXT NOT NULL,
        branch            TEXT NOT NULL,
        base_sha          TEXT NOT NULL,
        writer_worker_id  TEXT,
        reader_worker_ids TEXT NOT NULL DEFAULT '[]',
        status            TEXT NOT NULL DEFAULT 'active',
        created_at        INTEGER NOT NULL,
        updated_at        INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_rsi_worktrees_dept ON rsi_worktrees(department_id, status);

      CREATE TABLE IF NOT EXISTS rsi_workers (
        id                TEXT PRIMARY KEY,
        department_id     TEXT NOT NULL,
        visibility        TEXT NOT NULL DEFAULT 'dept_private',
        archetype_id      TEXT NOT NULL,
        display_name      TEXT NOT NULL,
        replica_of        TEXT,
        node_id           TEXT NOT NULL,
        provider          TEXT NOT NULL,
        model             TEXT,
        mounts_json       TEXT NOT NULL DEFAULT '[]',
        rsi_bundle_sha    TEXT NOT NULL DEFAULT 'genesis',
        affinity_json     TEXT NOT NULL DEFAULT '{}',
        status            TEXT NOT NULL DEFAULT 'idle',
        created_at        INTEGER NOT NULL,
        updated_at        INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_rsi_workers_dept ON rsi_workers(department_id, status);
      CREATE INDEX IF NOT EXISTS idx_rsi_workers_arch ON rsi_workers(department_id, archetype_id);

      CREATE TABLE IF NOT EXISTS rsi_episodes (
        id                 TEXT PRIMARY KEY,
        department_id      TEXT NOT NULL,
        worker_id          TEXT NOT NULL,
        archetype_id       TEXT NOT NULL,
        task_id            TEXT NOT NULL,
        task_title         TEXT NOT NULL DEFAULT '',
        problem_tags_json  TEXT NOT NULL DEFAULT '[]',
        determinism        TEXT NOT NULL DEFAULT 'open_interactive',
        split              TEXT NOT NULL DEFAULT 'dev',
        provider           TEXT NOT NULL,
        model              TEXT NOT NULL DEFAULT '',
        cli_version        TEXT NOT NULL DEFAULT '',
        rsi_bundle_sha     TEXT NOT NULL DEFAULT 'genesis',
        base_sha_json      TEXT NOT NULL DEFAULT '{}',
        provenance         TEXT NOT NULL DEFAULT 'trusted_human',
        trace_dir          TEXT NOT NULL,
        fitness_json       TEXT NOT NULL DEFAULT '{}',
        created_at         INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_rsi_episodes_dept ON rsi_episodes(department_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_rsi_episodes_arch ON rsi_episodes(archetype_id, split);

      CREATE TABLE IF NOT EXISTS rsi_trace_events (
        id              INTEGER PRIMARY KEY AUTOINCREMENT,
        episode_id      TEXT NOT NULL REFERENCES rsi_episodes(id) ON DELETE CASCADE,
        ts              INTEGER NOT NULL,
        origin          TEXT NOT NULL,
        trust           TEXT NOT NULL,
        kind            TEXT NOT NULL,
        tool_name       TEXT,
        text            TEXT,
        metadata_json   TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_rsi_trace_events_ep ON rsi_trace_events(episode_id, ts ASC);

      CREATE TABLE IF NOT EXISTS rsi_bundles (
        sha                 TEXT PRIMARY KEY,
        parent_shas_json    TEXT NOT NULL DEFAULT '[]',
        department_id       TEXT,
        pareto_rank         INTEGER NOT NULL DEFAULT 0,
        children_count      INTEGER NOT NULL DEFAULT 0,
        novelty_score       REAL NOT NULL DEFAULT 1.0,
        fitness_json        TEXT NOT NULL DEFAULT '{}',
        shortcuts_json      TEXT NOT NULL DEFAULT '[]',
        tools_json          TEXT NOT NULL DEFAULT '[]',
        overlays_json       TEXT NOT NULL DEFAULT '[]',
        archetypes_json     TEXT NOT NULL DEFAULT '[]',
        diff_fingerprint    TEXT NOT NULL DEFAULT '',
        status              TEXT NOT NULL DEFAULT 'active',
        summary             TEXT NOT NULL DEFAULT '',
        created_at          INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_rsi_bundles_status ON rsi_bundles(status, pareto_rank ASC, created_at DESC);

      CREATE TABLE IF NOT EXISTS rsi_sim_ledger (
        id                    TEXT PRIMARY KEY,
        ts                    INTEGER NOT NULL,
        parent_bundle_sha     TEXT NOT NULL,
        candidate_bundle_sha  TEXT,
        hypothesis            TEXT NOT NULL,
        failure_cluster       TEXT NOT NULL DEFAULT '',
        diff_fingerprint      TEXT NOT NULL DEFAULT '',
        asset_changes_json    TEXT NOT NULL DEFAULT '[]',
        dev_delta_json        TEXT NOT NULL DEFAULT '{}',
        holdout_delta_json    TEXT,
        verdict               TEXT NOT NULL,
        reason                TEXT NOT NULL DEFAULT '',
        source_episodes_json  TEXT NOT NULL DEFAULT '[]'
      );
      CREATE INDEX IF NOT EXISTS idx_rsi_sim_ledger_ts ON rsi_sim_ledger(ts DESC);

      CREATE TABLE IF NOT EXISTS rsi_bandit_arms (
        arm_key          TEXT PRIMARY KEY,
        context_key      TEXT NOT NULL,
        worker_id        TEXT NOT NULL,
        archetype_id     TEXT NOT NULL,
        provider         TEXT NOT NULL,
        model            TEXT NOT NULL DEFAULT '',
        bundle_sha       TEXT NOT NULL,
        pulls            INTEGER NOT NULL DEFAULT 0,
        reward_sum       REAL NOT NULL DEFAULT 0.0,
        cost_sum         REAL NOT NULL DEFAULT 0.0,
        last_updated_at  INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_rsi_bandit_ctx ON rsi_bandit_arms(context_key);

      CREATE TABLE IF NOT EXISTS rsi_org_proposals (
        id                    TEXT PRIMARY KEY,
        department_id         TEXT NOT NULL,
        kind                  TEXT NOT NULL,
        target_worker_id      TEXT NOT NULL,
        secondary_worker_id   TEXT,
        proposed_archetypes   TEXT NOT NULL DEFAULT '[]',
        proposed_node_id      TEXT,
        evidence_json         TEXT NOT NULL DEFAULT '{}',
        rationale             TEXT NOT NULL DEFAULT '',
        status                TEXT NOT NULL DEFAULT 'pending',
        created_at            INTEGER NOT NULL,
        resolved_at           INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_rsi_org_proposals_dept ON rsi_org_proposals(department_id, status, created_at DESC);
    `);
  }
];

export class PersistStore {
  private db: SqliteDatabase | null = null;

  /** @param dbPath  Override the DB location (tests). Defaults to userData/harness.db.
   *  @param driverFactory  Optional SQLite driver factory (tests pass openNodeSqliteDriver). */
  constructor(
    private dbPath?: string,
    private driverFactory: SqliteDriverFactory = openBetterSqliteDriver
  ) {}

  /** Open (creating if needed) and migrate the DB. Idempotent — a second call is
   *  a no-op. Throws if the native module fails to load or the file is unusable;
   *  callers should guard so a DB failure can't crash app startup. */
  open(): void {
    if (this.db) return;
    const path = this.dbPath ?? join(officePaths().userData(), 'harness.db');
    const db = this.driverFactory(path);
    db.pragma('journal_mode = WAL');
    db.pragma('synchronous = NORMAL');
    db.pragma('busy_timeout = 5000');
    db.pragma('foreign_keys = ON');
    this.migrate(db);
    this.db = db;
    // A DB that predates the cap opens with however many rows it accumulated,
    // and addHistory only ever removes one row per insert, so the one place a
    // backlog can actually be cleared is here.
    this.trimHistory();
  }

  /** Expose the underlying driver for Super-Agent repositories sharing this DB. */
  get driver(): SqliteDatabase | null {
    return this.db;
  }

  /** Run a synchronous transaction on the open DB. */
  transaction<T>(fn: () => T): T {
    if (!this.db) throw new Error('PersistStore is not open');
    return this.db.transaction(fn)();
  }

  /**
   * Drop everything past the newest COMMAND_HISTORY_LIMIT rows.
   *
   * By `id`, not by `ts`: id is AUTOINCREMENT and therefore monotonic whatever
   * the clock does, and a machine whose clock stepped backwards must not lose
   * the rows it wrote after the step. The subquery is one seek down the primary
   * key index and returns NULL when the table is under the cap, in which case
   * `id <= NULL` matches nothing and the statement costs nothing.
   */
  private trimHistory(): void {
    if (!this.db) return;
    try {
      this.db.prepare(
        `DELETE FROM command_history
          WHERE id <= (SELECT id FROM command_history ORDER BY id DESC LIMIT 1 OFFSET ?)`
      ).run(COMMAND_HISTORY_LIMIT);
    } catch { /* a cap that cannot run must never fail the prompt it caps */ }
  }

  private migrate(db: SqliteDatabase): void {
    const version = Number(db.pragma('user_version', { simple: true }) ?? 0);
    for (let i = version; i < MIGRATIONS.length; i++) {
      // Each migration + its version bump run in one transaction so a crash
      // mid-migration never leaves a half-applied schema at the wrong version.
      const run = db.transaction(() => {
        MIGRATIONS[i](db);
        db.pragma(`user_version = ${i + 1}`);
      });
      run();
    }
  }

  /** Close the handle (checkpoints WAL). Safe to call when already closed. */
  close(): void {
    try { this.db?.close(); } catch { /* best-effort on shutdown */ }
    this.db = null;
  }

  get isOpen(): boolean { return this.db !== null; }

  // ─── kv (scalar app state) ─────────────────────────────────────────────────

  /** Read a JSON-decoded scalar, or undefined if absent/unparseable. */
  getKv<T = unknown>(key: string): T | undefined {
    if (!this.db) return undefined;
    const row = this.db.prepare('SELECT value FROM kv WHERE key = ?').get(key) as { value: string } | undefined;
    if (!row) return undefined;
    try { return JSON.parse(row.value) as T; } catch { return undefined; }
  }

  /** Upsert a JSON-encoded scalar. */
  setKv(key: string, value: unknown): void {
    if (!this.db) return;
    this.db.prepare(
      `INSERT INTO kv (key, value, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
    ).run(key, JSON.stringify(value), Date.now());
  }

  // ─── command history (net-new) ─────────────────────────────────────────────

  /** Record one submitted prompt, then re-apply the cap. Empty text or missing
   *  agent id are ignored. Capping on insert rather than on a sweep is how the
   *  other two ledgers do it (SLACK_HISTORY_LIMIT, WORKER_HISTORY_LIMIT): the
   *  table can then never be over its bound between sweeps, and there is one
   *  code path to reason about instead of two. */
  addHistory(entry: { agentId: string; cwd?: string | null; text: string }): void {
    if (!this.db) return;
    const text = (entry.text ?? '').trim();
    if (!text || !entry.agentId) return;
    this.db.prepare('INSERT INTO command_history (agent_id, cwd, text, ts) VALUES (?, ?, ?, ?)')
      .run(entry.agentId, entry.cwd ?? null, text, Date.now());
    this.trimHistory();
  }

  /** Most-recent-first history, optionally scoped to one agent. */
  listHistory(agentId?: string, limit = 100): CommandHistoryRow[] {
    if (!this.db) return [];
    const lim = clampLimit(limit, 100);
    const rows = agentId
      ? this.db.prepare(
          'SELECT id, agent_id AS agentId, cwd, text, ts FROM command_history WHERE agent_id = ? ORDER BY ts DESC, id DESC LIMIT ?'
        ).all(agentId, lim)
      : this.db.prepare(
          'SELECT id, agent_id AS agentId, cwd, text, ts FROM command_history ORDER BY ts DESC, id DESC LIMIT ?'
        ).all(lim);
    return rows as CommandHistoryRow[];
  }

  /** Substring search over prompt text, most-recent-first. */
  searchHistory(query: string, limit = 50): CommandHistoryRow[] {
    if (!this.db) return [];
    const q = (query ?? '').trim();
    if (!q) return [];
    const lim = clampLimit(limit, 50);
    // Escape LIKE wildcards so a literal % or _ in the query isn't a metachar.
    const needle = `%${q.replace(/[\\%_]/g, '\\$&')}%`;
    return this.db.prepare(
      "SELECT id, agent_id AS agentId, cwd, text, ts FROM command_history WHERE text LIKE ? ESCAPE '\\' ORDER BY ts DESC, id DESC LIMIT ?"
    ).all(needle, lim) as CommandHistoryRow[];
  }
}

/** Coerce an untrusted limit into [1, 1000] with a sane fallback. */
function clampLimit(n: number, fallback: number): number {
  const v = Math.floor(Number(n));
  if (!Number.isFinite(v) || v <= 0) return fallback;
  return Math.min(1000, v);
}
