/**
 * SuperAgentIngress — Unified event normalization, deduplication, filtering,
 * and lifecycle-fact separation (`Sources / Routines → Ingress → Router`).
 *
 * ADR-008: Distinguishes `message` events (routed to ThreadBatchRouter) from
 * `lifecycle_fact` events (`thread-closed` from PR merge / issue close), which
 * atomically settle the corresponding Ticket & Thread without triggering a new
 * Router evaluation.
 *
 * Zero Electron imports.
 */
import { randomUUID } from 'node:crypto';
import type {
  IngressEventKind,
  IngressEventRow,
  IngressEventStatus,
  SuperAgentChannel,
  ThreadRow,
  ThreadStatus
} from '../../shared/superagent';
import type { SqliteDatabase } from './sqliteAdapter';

export const INGRESS_RETENTION_LIMIT = 5_000;

interface RawThreadRow {
  thread_id: string;
  channel: string;
  external_ref: string;
  title: string | null;
  subscribed_worker_id: string | null;
  active_assignment_id: string | null;
  subscribed_at: number | null;
  status: string;
  last_event_at: number;
  created_at: number;
  updated_at: number;
}

interface RawEventRow {
  id: string;
  channel: string;
  thread_id: string;
  sender: string | null;
  dedupe_key: string | null;
  kind: string;
  text: string;
  payload_json: string | null;
  status: string;
  batch_id: string | null;
  created_at: number;
  processed_at: number | null;
}

export interface IngestInput {
  channel: SuperAgentChannel;
  externalRef: string;
  threadId?: string;
  title?: string;
  sender?: string | null;
  isSelfBot?: boolean;
  dedupeKey?: string | null;
  kind?: IngressEventKind;
  text: string;
  payload?: Record<string, unknown> | null;
  /** Lifecycle fact outcome when kind === 'lifecycle_fact'. */
  lifecycleOutcome?: 'merged' | 'closed';
  /** Skip debounce batching window (e.g. scheduled routines or unit tests). */
  immediate?: boolean;
  now?: number;
}

export type IngestResult =
  | { accepted: false; reason: 'duplicate' | 'empty' | 'self_echo' | 'db_closed'; eventId?: string; threadId?: string }
  | { accepted: true; lifecycleClosed: true; event: IngressEventRow; thread: ThreadRow; closedTicketIds: string[] }
  | { accepted: true; lifecycleClosed: false; event: IngressEventRow; thread: ThreadRow };

export function toThreadRow(r: RawThreadRow): ThreadRow {
  return {
    threadId: r.thread_id,
    channel: r.channel as SuperAgentChannel,
    externalRef: r.external_ref,
    title: r.title ?? null,
    subscribedWorkerId: r.subscribed_worker_id ?? null,
    activeAssignmentId: r.active_assignment_id ?? null,
    subscribedAt: r.subscribed_at !== null && r.subscribed_at !== undefined ? Number(r.subscribed_at) : null,
    status: r.status as ThreadStatus,
    lastEventAt: Number(r.last_event_at),
    createdAt: Number(r.created_at),
    updatedAt: Number(r.updated_at)
  };
}

export function toEventRow(r: RawEventRow): IngressEventRow {
  return {
    id: r.id,
    channel: r.channel as SuperAgentChannel,
    threadId: r.thread_id,
    sender: r.sender ?? null,
    dedupeKey: r.dedupe_key ?? null,
    kind: r.kind as IngressEventKind,
    text: r.text,
    payloadJson: r.payload_json ?? null,
    status: r.status as IngressEventStatus,
    batchId: r.batch_id ?? null,
    createdAt: Number(r.created_at),
    processedAt: r.processed_at !== null && r.processed_at !== undefined ? Number(r.processed_at) : null
  };
}

export class SuperAgentIngress {
  constructor(
    private readonly getDb: () => SqliteDatabase | null,
    private readonly hooks: {
      onThreadPending?: (threadId: string, opts: { immediate?: boolean }) => void;
      onTicketsClosedByLifecycle?: (ticketIds: string[], threadId: string, outcome: 'merged' | 'closed') => void;
      onChanged?: () => void;
    } = {},
    private readonly now: () => number = () => Date.now()
  ) {}

  ingest(input: IngestInput): IngestResult {
    const db = this.getDb();
    if (!db) return { accepted: false, reason: 'db_closed' };
    if (input.isSelfBot) return { accepted: false, reason: 'self_echo' };

    const kind: IngressEventKind = input.kind ?? 'message';
    const text = String(input.text ?? '').trim();
    if (!text && kind !== 'lifecycle_fact') return { accepted: false, reason: 'empty' };

    const ts = input.now ?? this.now();
    const externalRef = String(input.externalRef ?? '').trim() || 'default';
    const threadId = input.threadId?.trim() || `${input.channel}:${externalRef}`;

    if (input.dedupeKey) {
      const existing = db.prepare('SELECT id, thread_id FROM ingress_events WHERE dedupe_key = ?')
        .get(input.dedupeKey) as { id: string; thread_id: string } | undefined;
      if (existing) {
        return { accepted: false, reason: 'duplicate', eventId: existing.id, threadId: existing.thread_id };
      }
    }

    const eventId = `ev-${randomUUID()}`;
    const title = input.title?.trim() || (text ? text.split('\n')[0].slice(0, 80) : externalRef);

    if (kind === 'lifecycle_fact') {
      const outcome: 'merged' | 'closed' = input.lifecycleOutcome ?? 'closed';
      const closedTicketIds: string[] = [];

      const { event, thread } = db.transaction(() => {
        // Ensure thread exists and mark it closed + unsubscribed.
        db.prepare(`
          INSERT INTO threads (thread_id, channel, external_ref, title, status, last_event_at, created_at, updated_at)
          VALUES (?, ?, ?, ?, 'closed', ?, ?, ?)
          ON CONFLICT(thread_id) DO UPDATE SET
            status = 'closed',
            subscribed_worker_id = NULL,
            active_assignment_id = NULL,
            last_event_at = excluded.last_event_at,
            updated_at = excluded.updated_at
        `).run(threadId, input.channel, externalRef, title, ts, ts, ts);

        db.prepare(`
          INSERT INTO ingress_events (
            id, channel, thread_id, sender, dedupe_key, kind, text, payload_json, status, batch_id, created_at, processed_at
          ) VALUES (?, ?, ?, ?, ?, 'lifecycle_fact', ?, ?, 'processed', NULL, ?, ?)
        `).run(
          eventId,
          input.channel,
          threadId,
          input.sender ?? null,
          input.dedupeKey ?? null,
          text || `Thread ${outcome}`,
          input.payload ? JSON.stringify({ ...input.payload, outcome }) : JSON.stringify({ outcome }),
          ts,
          ts
        );

        // Close open/assigned/blocked tickets on this thread without overwriting an existing ready summary.
        const openTickets = db.prepare(
          "SELECT id, result_summary FROM tickets WHERE thread_id = ? AND status IN ('open', 'queued', 'assigned', 'blocked')"
        ).all(threadId) as Array<{ id: string; result_summary: string | null }>;

        for (const t of openTickets) {
          closedTicketIds.push(t.id);
          const summary = t.result_summary?.trim()
            ? t.result_summary
            : `Closed by remote lifecycle fact (${outcome})`;
          db.prepare(
            "UPDATE tickets SET status = 'done', result_summary = ?, updated_at = ? WHERE id = ?"
          ).run(summary, ts, t.id);
          db.prepare(
            "UPDATE assignments SET status = 'completed', ended_at = COALESCE(ended_at, ?), result_summary = COALESCE(result_summary, ?) WHERE ticket_id = ? AND status IN ('dispatched', 'running', 'stalled')"
          ).run(ts, summary, t.id);
        }

        const evRow = db.prepare('SELECT * FROM ingress_events WHERE id = ?').get(eventId) as RawEventRow;
        const thRow = db.prepare('SELECT * FROM threads WHERE thread_id = ?').get(threadId) as RawThreadRow;
        return { event: toEventRow(evRow), thread: toThreadRow(thRow) };
      })();

      this.trimCompleted();
      if (closedTicketIds.length > 0) {
        this.hooks.onTicketsClosedByLifecycle?.(closedTicketIds, threadId, outcome);
      }
      this.hooks.onChanged?.();
      return { accepted: true, lifecycleClosed: true, event, thread, closedTicketIds };
    }

    // Normal message / mention / comment / routine / a2a / handback event
    const { event, thread } = db.transaction(() => {
      db.prepare(`
        INSERT INTO threads (thread_id, channel, external_ref, title, status, last_event_at, created_at, updated_at)
        VALUES (?, ?, ?, ?, 'open', ?, ?, ?)
        ON CONFLICT(thread_id) DO UPDATE SET
          status = 'open',
          title = COALESCE(threads.title, excluded.title),
          last_event_at = excluded.last_event_at,
          updated_at = excluded.updated_at
      `).run(threadId, input.channel, externalRef, title, ts, ts, ts);

      db.prepare(`
        INSERT INTO ingress_events (
          id, channel, thread_id, sender, dedupe_key, kind, text, payload_json, status, batch_id, created_at, processed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', NULL, ?, NULL)
      `).run(
        eventId,
        input.channel,
        threadId,
        input.sender ?? null,
        input.dedupeKey ?? null,
        kind,
        text,
        input.payload ? JSON.stringify(input.payload) : null,
        ts
      );

      const evRow = db.prepare('SELECT * FROM ingress_events WHERE id = ?').get(eventId) as RawEventRow;
      const thRow = db.prepare('SELECT * FROM threads WHERE thread_id = ?').get(threadId) as RawThreadRow;
      return { event: toEventRow(evRow), thread: toThreadRow(thRow) };
    })();

    this.trimCompleted();
    this.hooks.onChanged?.();
    this.hooks.onThreadPending?.(threadId, { immediate: input.immediate === true || kind === 'routine' || kind === 'handback' });
    return { accepted: true, lifecycleClosed: false, event, thread };
  }

  /** Retain only the newest INGRESS_RETENTION_LIMIT terminal rows; never delete active rows. */
  trimCompleted(limit = INGRESS_RETENTION_LIMIT): number {
    const db = this.getDb();
    if (!db) return 0;
    const res = db.prepare(`
      DELETE FROM ingress_events
      WHERE status IN ('processed', 'ignored')
        AND rowid <= (
          SELECT rowid FROM ingress_events
          WHERE status IN ('processed', 'ignored')
          ORDER BY rowid DESC
          LIMIT 1 OFFSET ?
        )
    `).run(limit);
    return res.changes;
  }
}
