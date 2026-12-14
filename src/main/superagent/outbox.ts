/**
 * SuperAgentOutbox — Single durable outbound delivery gate (`Router → Outbox → Channel`).
 *
 * - Idempotent `enqueue` by `dedupeKey`.
 * - Supports `awaiting_approval` for Observe mode (`decideApproval`).
 * - Honors global Pause (`isPaused()`): queued messages stay durably pending until resumed.
 * - Handles `sent`, `gone` (terminal, no retries), exponential backoff `retry`, and `dead_letter`.
 * - Startup `recover()` resets interrupted `sending` rows safely.
 * - Bounded retention trims terminal rows beyond `OUTBOX_RETENTION_LIMIT`.
 *
 * Zero Electron imports.
 */
import { randomUUID } from 'node:crypto';
import type { OutboxRow, OutboxStatus, SuperAgentChannel } from '../../shared/superagent';
import type { ChannelRegistry } from './channels';
import type { SqliteDatabase } from './sqliteAdapter';

export const OUTBOX_RETENTION_LIMIT = 5_000;

interface RawOutboxRow {
  id: string;
  channel: string;
  thread_id: string | null;
  external_ref: string;
  ticket_id: string | null;
  assignment_id: string | null;
  dedupe_key: string | null;
  body: string;
  payload_json: string | null;
  status: string;
  attempts: number;
  max_attempts: number;
  next_attempt_at: number;
  last_error: string | null;
  created_at: number;
  sent_at: number | null;
}

export interface EnqueueOutboxInput {
  channel: SuperAgentChannel;
  threadId?: string | null;
  externalRef: string;
  ticketId?: string | null;
  assignmentId?: string | null;
  dedupeKey?: string | null;
  body: string;
  payload?: Record<string, unknown> | null;
  awaitApproval?: boolean;
  maxAttempts?: number;
  now?: number;
}

function toRow(r: RawOutboxRow): OutboxRow {
  return {
    id: r.id,
    channel: r.channel as SuperAgentChannel,
    threadId: r.thread_id ?? null,
    externalRef: r.external_ref,
    ticketId: r.ticket_id ?? null,
    assignmentId: r.assignment_id ?? null,
    dedupeKey: r.dedupe_key ?? null,
    body: r.body,
    payloadJson: r.payload_json ?? null,
    status: r.status as OutboxStatus,
    attempts: Number(r.attempts ?? 0),
    maxAttempts: Number(r.max_attempts ?? 5),
    nextAttemptAt: Number(r.next_attempt_at),
    lastError: r.last_error ?? null,
    createdAt: Number(r.created_at),
    sentAt: r.sent_at !== null && r.sent_at !== undefined ? Number(r.sent_at) : null
  };
}

export class SuperAgentOutbox {
  private drainPromise: Promise<{ attempted: number; sent: number; retried: number; deadLettered: number; gone: number }> | null = null;

  constructor(
    private readonly getDb: () => SqliteDatabase | null,
    private readonly channels: ChannelRegistry,
    private readonly isPaused: () => boolean = () => false,
    private readonly now: () => number = () => Date.now(),
    private readonly onChanged?: () => void
  ) {}

  private requireDb(): SqliteDatabase {
    const db = this.getDb();
    if (!db) throw new Error('SuperAgentOutbox: SQLite database is not open');
    return db;
  }

  enqueue(input: EnqueueOutboxInput): { row: OutboxRow; inserted: boolean } {
    const db = this.requireDb();
    const ts = input.now ?? this.now();
    const body = String(input.body ?? '').trim();
    if (!body) throw new Error('Outbox body cannot be empty');

    if (input.dedupeKey) {
      const existing = db.prepare('SELECT * FROM outbox WHERE dedupe_key = ?').get(input.dedupeKey) as RawOutboxRow | undefined;
      if (existing) return { row: toRow(existing), inserted: false };
    }

    const id = `out-${randomUUID()}`;
    const status: OutboxStatus = input.awaitApproval ? 'awaiting_approval' : 'pending';
    const res = db.prepare(`
      INSERT INTO outbox (
        id, channel, thread_id, external_ref, ticket_id, assignment_id, dedupe_key,
        body, payload_json, status, attempts, max_attempts, next_attempt_at, last_error, created_at, sent_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, NULL, ?, NULL)
      ON CONFLICT(dedupe_key) DO NOTHING
    `).run(
      id,
      input.channel,
      input.threadId ?? null,
      input.externalRef,
      input.ticketId ?? null,
      input.assignmentId ?? null,
      input.dedupeKey ?? null,
      body,
      input.payload ? JSON.stringify(input.payload) : null,
      status,
      Math.max(1, input.maxAttempts ?? 5),
      ts,
      ts
    );

    if (res.changes === 0 && input.dedupeKey) {
      const existing = db.prepare('SELECT * FROM outbox WHERE dedupe_key = ?').get(input.dedupeKey) as RawOutboxRow;
      return { row: toRow(existing), inserted: false };
    }

    this.onChanged?.();
    return { row: this.get(id)!, inserted: true };
  }

  get(id: string): OutboxRow | null {
    const db = this.getDb();
    if (!db) return null;
    const row = db.prepare('SELECT * FROM outbox WHERE id = ?').get(id) as RawOutboxRow | undefined;
    return row ? toRow(row) : null;
  }

  list(opts: { status?: OutboxStatus[]; channel?: SuperAgentChannel; threadId?: string; ticketId?: string; limit?: number } = {}): OutboxRow[] {
    const db = this.getDb();
    if (!db) return [];
    const w: string[] = [];
    const p: unknown[] = [];
    if (opts.status?.length) {
      w.push(`status IN (${opts.status.map(() => '?').join(', ')})`);
      p.push(...opts.status);
    }
    if (opts.channel) { w.push('channel = ?'); p.push(opts.channel); }
    if (opts.threadId) { w.push('thread_id = ?'); p.push(opts.threadId); }
    if (opts.ticketId) { w.push('ticket_id = ?'); p.push(opts.ticketId); }
    const lim = Math.min(500, Math.max(1, Math.floor(opts.limit ?? 100)));
    const clause = w.length ? `WHERE ${w.join(' AND ')}` : '';
    const rows = db.prepare(`SELECT * FROM outbox ${clause} ORDER BY created_at DESC LIMIT ?`).all(...p, lim) as RawOutboxRow[];
    return rows.map(toRow);
  }

  /** Approve or reject an Observe-mode held outbox draft. */
  decideApproval(id: string, decision: 'approve' | 'reject', editedBody?: string): OutboxRow | null {
    const db = this.requireDb();
    const row = this.get(id);
    if (!row || row.status !== 'awaiting_approval') return row;
    const ts = this.now();
    if (decision === 'reject') {
      db.prepare("UPDATE outbox SET status = 'cancelled', last_error = 'rejected by operator' WHERE id = ?").run(id);
    } else {
      const nextBody = typeof editedBody === 'string' && editedBody.trim() ? editedBody.trim() : row.body;
      db.prepare("UPDATE outbox SET body = ?, status = 'pending', next_attempt_at = ? WHERE id = ?").run(nextBody, ts, id);
    }
    this.onChanged?.();
    return this.get(id);
  }

  /** Re-queue a dead_letter item for immediate retry. */
  retryDeadLetter(id: string): OutboxRow | null {
    const db = this.requireDb();
    const row = this.get(id);
    if (!row || (row.status !== 'dead_letter' && row.status !== 'cancelled')) return row;
    db.prepare("UPDATE outbox SET status = 'pending', attempts = 0, next_attempt_at = ?, last_error = NULL WHERE id = ?")
      .run(this.now(), id);
    this.onChanged?.();
    return this.get(id);
  }

  /** Crash recovery: reset interrupted `sending` rows on startup. */
  recover(): { requeued: number; deadLettered: number } {
    const db = this.getDb();
    if (!db) return { requeued: 0, deadLettered: 0 };
    const ts = this.now();
    let requeued = 0;
    let deadLettered = 0;
    db.transaction(() => {
      const rows = db.prepare("SELECT * FROM outbox WHERE status = 'sending'").all() as RawOutboxRow[];
      for (const r of rows) {
        const nextAttempts = Number(r.attempts ?? 0) + 1;
        if (nextAttempts >= Number(r.max_attempts ?? 5)) {
          db.prepare("UPDATE outbox SET status = 'dead_letter', attempts = ?, last_error = 'interrupted during crash' WHERE id = ?")
            .run(nextAttempts, r.id);
          deadLettered += 1;
        } else {
          db.prepare("UPDATE outbox SET status = 'pending', attempts = ?, next_attempt_at = ? WHERE id = ?")
            .run(nextAttempts, ts, r.id);
          requeued += 1;
        }
      }
    })();
    if (requeued || deadLettered) this.onChanged?.();
    return { requeued, deadLettered };
  }

  /** Wait for any in-flight drain loop to finish before shutting down DB. */
  async waitForIdle(): Promise<void> {
    if (this.drainPromise) {
      try { await this.drainPromise; } catch { /* ignore */ }
    }
  }

  /** Deliver all due pending outbox rows unless globally paused. */
  async drainDue(overrideNow?: number): Promise<{ attempted: number; sent: number; retried: number; deadLettered: number; gone: number }> {
    if (this.drainPromise) {
      return this.drainPromise;
    }
    const db = this.getDb();
    if (!db || this.isPaused()) return { attempted: 0, sent: 0, retried: 0, deadLettered: 0, gone: 0 };

    const run = this.runDrain(overrideNow);
    this.drainPromise = run;
    try {
      return await run;
    } finally {
      if (this.drainPromise === run) this.drainPromise = null;
    }
  }

  private async runDrain(overrideNow?: number): Promise<{ attempted: number; sent: number; retried: number; deadLettered: number; gone: number }> {
    const summary = { attempted: 0, sent: 0, retried: 0, deadLettered: 0, gone: 0 };
    const db = this.getDb();
    if (!db || this.isPaused()) return summary;

    const ts = overrideNow ?? this.now();
    const due = db.prepare(
      "SELECT * FROM outbox WHERE status = 'pending' AND next_attempt_at <= ? ORDER BY created_at ASC LIMIT 25"
    ).all(ts) as RawOutboxRow[];

    for (const raw of due) {
      if (this.isPaused()) break;
      const curDb = this.getDb();
      if (!curDb) break;
      const claimed = curDb.prepare(
        "UPDATE outbox SET status = 'sending' WHERE id = ? AND status = 'pending'"
      ).run(raw.id);
      if (claimed.changes === 0) continue;

      summary.attempted += 1;
      const item = toRow({ ...raw, status: 'sending' });
      const adapter = this.channels.get(item.channel);
      if (!adapter) {
        curDb.prepare("UPDATE outbox SET status = 'dead_letter', attempts = attempts + 1, last_error = ? WHERE id = ?")
          .run(`No adapter registered for channel ${item.channel}`, item.id);
        summary.deadLettered += 1;
        continue;
      }

      let outcome;
      try {
        outcome = await adapter.send(item);
      } catch (err) {
        outcome = { status: 'retry' as const, error: err instanceof Error ? err.message : String(err) };
      }

      const postDb = this.getDb();
      if (!postDb) break;
      const nowMs = overrideNow ?? this.now();
      if (outcome.status === 'sent') {
        postDb.prepare("UPDATE outbox SET status = 'sent', sent_at = ?, last_error = NULL WHERE id = ?")
          .run(nowMs, item.id);
        summary.sent += 1;
      } else if (outcome.status === 'gone') {
        postDb.prepare("UPDATE outbox SET status = 'gone', last_error = ? WHERE id = ?")
          .run(outcome.error ?? 'target gone', item.id);
        summary.gone += 1;
      } else if (outcome.status === 'retry') {
        const nextAttempts = item.attempts + 1;
        if (nextAttempts >= item.maxAttempts) {
          postDb.prepare("UPDATE outbox SET status = 'dead_letter', attempts = ?, last_error = ? WHERE id = ?")
            .run(nextAttempts, outcome.error, item.id);
          summary.deadLettered += 1;
        } else {
          const backoffMs = Math.min(300_000, 1000 * (2 ** (nextAttempts - 1)));
          postDb.prepare("UPDATE outbox SET status = 'pending', attempts = ?, next_attempt_at = ?, last_error = ? WHERE id = ?")
            .run(nextAttempts, nowMs + backoffMs, outcome.error, item.id);
          summary.retried += 1;
        }
      } else {
        postDb.prepare("UPDATE outbox SET status = 'dead_letter', attempts = attempts + 1, last_error = ? WHERE id = ?")
          .run(outcome.error, item.id);
        summary.deadLettered += 1;
      }
    }

    if (summary.attempted > 0) {
      this.trimCompleted();
      this.onChanged?.();
    }
    return summary;
  }

  /** Retain only the newest OUTBOX_RETENTION_LIMIT terminal rows; never delete active rows. */
  trimCompleted(limit = OUTBOX_RETENTION_LIMIT): number {
    const db = this.getDb();
    if (!db) return 0;
    const res = db.prepare(`
      DELETE FROM outbox
      WHERE status IN ('sent', 'gone', 'cancelled')
        AND rowid <= (
          SELECT rowid FROM outbox
          WHERE status IN ('sent', 'gone', 'cancelled')
          ORDER BY rowid DESC
          LIMIT 1 OFFSET ?
        )
    `).run(limit);
    return res.changes;
  }
}
