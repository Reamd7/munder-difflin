/**
 * ThreadBatchRouter — Core Super-Agent Engine (`Engine · Router 按 Thread 批处理并评估`).
 *
 * Implements:
 * - Per-thread debounce batching (`batchWindowMs`) with atomic `pending → batched` claiming.
 * - Subscribed-thread direct delivery (`Router -->|已订阅的 Thread| Worker`) with
 *   ADR-007 multi-active-assignment disambiguation and `handback(eventId, reason)`.
 * - Automatic memory recall (`SuperAgentMemory.recall`) injected into Router evaluation & Worker briefs.
 * - Dual-layer Router evaluation (ADR-003): deterministic fast-path + Michael/God Agent
 *   structured evaluation bridge with idle gate & busy/offline timeout fallback.
 * - Observe routing policy (ADR-002): holds ticket/outbox for human approval in Attention.
 * - Atomic `onWorkerReport` (ADR-004, ADR-010): single transaction updating Assignment + Ticket
 *   (+ mirroring `hive/tasks.json`) + unsubscribing Thread + recording Episode memory + enqueuing Outbox.
 * - Global Pause & crash-restart `recover()`.
 *
 * Zero Electron imports.
 */
import { createHash, randomUUID } from 'node:crypto';
import type {
  AssignmentRow,
  AssignmentStatus,
  AttentionItem,
  IngressEventRow,
  RecallHit,
  RoutingPolicy,
  SuperAgentChannel,
  ThreadRow,
  ThreadSummaryView,
  TicketDeliverySnapshot,
  TicketDetailView,
  TicketRow,
  TicketStatus,
  TicketVerificationRow
} from '../../shared/superagent';
import { toEventRow, toThreadRow, type SuperAgentIngress } from './ingress';
import type { SuperAgentMemory } from './memory';
import type { SuperAgentOutbox } from './outbox';
import type { SqliteDatabase } from './sqliteAdapter';
import { toDeliverySnapshot, toVerificationRow } from './verifyDelivery';

interface RawTicketRow {
  id: string;
  thread_id: string | null;
  channel: string | null;
  title: string;
  body: string;
  status: string;
  priority: number;
  current_assignment_id: string | null;
  hive_task_id: string | null;
  max_retries: number;
  recalled_memory_json: string | null;
  result_summary: string | null;
  last_error: string | null;
  created_at: number;
  updated_at: number;
}

interface RawAssignmentRow {
  id: string;
  ticket_id: string;
  thread_id: string | null;
  worker_id: string;
  engine: string | null;
  attempt: number;
  status: string;
  objective: string;
  worktree_path: string | null;
  started_at: number;
  last_heartbeat_at: number;
  stall_nudges: number;
  max_nudges: number;
  timeout_ms: number;
  ended_at: number | null;
  result_summary: string | null;
  fail_reason: string | null;
}

export type RouterVerdict =
  | { action: 'ignore'; reason: string }
  | { action: 'reply_only'; reply: string; reason?: string }
  | { action: 'attach'; ticketId: string; note?: string }
  | { action: 'dispatch'; title: string; objective: string; workerId?: string; engine?: string; priority?: number };

export interface RouterEvalContext {
  batchId: string;
  thread: ThreadRow;
  events: IngressEventRow[];
  combinedText: string;
  recalledMemories: RecallHit[];
  activeTicketsOnThread: TicketRow[];
  policy: RoutingPolicy;
}

export interface WorkerDispatchRequest {
  ticket: TicketRow;
  assignment: AssignmentRow;
  thread: ThreadRow | null;
  recalledMemories: RecallHit[];
  preferredTarget?: string;
}

export interface WorkerDispatchResult {
  workerId: string;
  engine?: string;
  worktreePath?: string | null;
}

export interface WorkerReportInput {
  assignmentId?: string;
  ticketId?: string;
  workerId?: string;
  state: 'progress' | 'waiting' | 'ready' | 'blocked' | 'failed';
  summary: string;
  reply?: string;
  question?: string;
  memoryNote?: string;
  now?: number;
}

export interface RouterDeps {
  getDb: () => SqliteDatabase | null;
  memory: SuperAgentMemory;
  outbox: SuperAgentOutbox;
  getIngress?: () => SuperAgentIngress | null;
  isPaused?: () => boolean;
  getRoutingPolicy?: (channel: SuperAgentChannel) => RoutingPolicy;
  getBatchWindowMs?: () => number;
  getMaxRetries?: () => number;
  getEvalWaitTimeoutMs?: () => number;
  isWorkerAlive?: (workerId: string) => boolean;
  canAskGod?: () => boolean;
  askGod?: (ctx: RouterEvalContext) => Promise<RouterVerdict | null>;
  deliverToWorker?: (workerId: string, assignment: AssignmentRow, events: IngressEventRow[], thread: ThreadRow) => Promise<void> | void;
  dispatchWorker?: (req: WorkerDispatchRequest) => Promise<WorkerDispatchResult> | WorkerDispatchResult;
  mirrorHiveTask?: (ticket: TicketRow, opts?: { question?: string }) => string | null;
  onChanged?: () => void;
  now?: () => number;
}

export function toTicketRow(r: RawTicketRow): TicketRow {
  return {
    id: r.id,
    threadId: r.thread_id ?? null,
    channel: (r.channel as SuperAgentChannel | null) ?? null,
    title: r.title,
    body: r.body,
    status: r.status as TicketStatus,
    priority: Number(r.priority ?? 0),
    currentAssignmentId: r.current_assignment_id ?? null,
    hiveTaskId: r.hive_task_id ?? null,
    maxRetries: Number(r.max_retries ?? 1),
    recalledMemoryJson: r.recalled_memory_json ?? null,
    resultSummary: r.result_summary ?? null,
    lastError: r.last_error ?? null,
    createdAt: Number(r.created_at),
    updatedAt: Number(r.updated_at)
  };
}

export function toAssignmentRow(r: RawAssignmentRow): AssignmentRow {
  return {
    id: r.id,
    ticketId: r.ticket_id,
    threadId: r.thread_id ?? null,
    workerId: r.worker_id,
    engine: r.engine ?? null,
    attempt: Number(r.attempt ?? 1),
    status: r.status as AssignmentStatus,
    objective: r.objective,
    worktreePath: r.worktree_path ?? null,
    startedAt: Number(r.started_at),
    lastHeartbeatAt: Number(r.last_heartbeat_at),
    stallNudges: Number(r.stall_nudges ?? 0),
    maxNudges: Number(r.max_nudges ?? 3),
    timeoutMs: Number(r.timeout_ms ?? 900_000),
    endedAt: r.ended_at !== null && r.ended_at !== undefined ? Number(r.ended_at) : null,
    resultSummary: r.result_summary ?? null,
    failReason: r.fail_reason ?? null
  };
}

function defaultTitle(text: string): string {
  const first = text.split('\n').map((s) => s.trim()).find(Boolean) ?? 'New work item';
  return first.length > 72 ? first.slice(0, 72) + '…' : first;
}

export class ThreadBatchRouter {
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly inFlight = new Set<string>();
  private readonly now: () => number;

  constructor(private readonly deps: RouterDeps) {
    this.now = deps.now ?? (() => Date.now());
  }

  private requireDb(): SqliteDatabase {
    const db = this.deps.getDb();
    if (!db) throw new Error('ThreadBatchRouter: SQLite database is not open');
    return db;
  }

  get batchingThreadCount(): number {
    return this.timers.size + this.inFlight.size;
  }

  /** Schedule debounced batch evaluation for `threadId`. */
  scheduleThread(threadId: string, opts: { immediate?: boolean } = {}): void {
    if (this.deps.isPaused?.()) return;
    const existing = this.timers.get(threadId);
    if (existing) clearTimeout(existing);
    const delay = opts.immediate ? 0 : Math.max(0, this.deps.getBatchWindowMs?.() ?? 1500);
    const timer = setTimeout(() => {
      this.timers.delete(threadId);
      void this.flushThread(threadId);
    }, delay);
    if (typeof timer.unref === 'function') timer.unref();
    this.timers.set(threadId, timer);
  }

  /** Cancel all timers on shutdown. */
  stop(): void {
    for (const t of this.timers.values()) clearTimeout(t);
    this.timers.clear();
  }

  /** Crash recovery: reset orphan `batched` ingress events back to `pending` and re-schedule. */
  recover(): { requeuedEvents: number; threads: string[] } {
    const db = this.deps.getDb();
    if (!db) return { requeuedEvents: 0, threads: [] };
    const rows = db.prepare("SELECT DISTINCT thread_id FROM ingress_events WHERE status = 'batched'").all() as Array<{ thread_id: string }>;
    const res = db.prepare("UPDATE ingress_events SET status = 'pending', batch_id = NULL WHERE status = 'batched'").run();
    const pendingThreads = db.prepare("SELECT DISTINCT thread_id FROM ingress_events WHERE status = 'pending'").all() as Array<{ thread_id: string }>;
    const threadIds = [...new Set([...rows.map((r) => r.thread_id), ...pendingThreads.map((r) => r.thread_id)])];
    if (!this.deps.isPaused?.()) {
      for (const tid of threadIds) this.scheduleThread(tid, { immediate: true });
    }
    return { requeuedEvents: res.changes, threads: threadIds };
  }

  /** Flush all threads that currently hold pending ingress events (used on resume or tests). */
  async flushAll(): Promise<void> {
    const db = this.deps.getDb();
    if (!db || this.deps.isPaused?.()) return;
    for (const [tid, timer] of [...this.timers]) {
      clearTimeout(timer);
      this.timers.delete(tid);
      await this.flushThread(tid);
    }
    const rows = db.prepare("SELECT DISTINCT thread_id FROM ingress_events WHERE status = 'pending'").all() as Array<{ thread_id: string }>;
    for (const r of rows) {
      await this.flushThread(r.thread_id);
    }
  }

  /** Atomically claim pending events for one thread and run Router Branch 1 or Branch 2. */
  async flushThread(threadId: string): Promise<{ processed: number; action: string; ticketId?: string; assignmentId?: string }> {
    const db = this.deps.getDb();
    if (!db || this.deps.isPaused?.()) return { processed: 0, action: 'paused' };
    if (this.inFlight.has(threadId)) return { processed: 0, action: 'in_flight' };

    const pendingTimer = this.timers.get(threadId);
    if (pendingTimer) {
      clearTimeout(pendingTimer);
      this.timers.delete(threadId);
    }

    this.inFlight.add(threadId);
    try {
      const batchId = `batch-${randomUUID().slice(0, 12)}`;
      const claimed = db.transaction(() => {
        const thRaw = db.prepare('SELECT * FROM threads WHERE thread_id = ?').get(threadId) as any;
        if (!thRaw) return null;
        const eventsRaw = db.prepare(
          "SELECT * FROM ingress_events WHERE thread_id = ? AND status = 'pending' ORDER BY created_at ASC"
        ).all(threadId) as any[];
        if (eventsRaw.length === 0) return null;
        const ids = eventsRaw.map((e) => e.id as string);
        db.prepare(
          `UPDATE ingress_events SET status = 'batched', batch_id = ? WHERE id IN (${ids.map(() => '?').join(', ')})`
        ).run(batchId, ...ids);
        return {
          thread: toThreadRow(thRaw),
          events: eventsRaw.map(toEventRow)
        };
      })();

      if (!claimed) return { processed: 0, action: 'empty' };
      const { thread, events } = claimed;
      const ts = this.now();
      const eventIds = events.map((e) => e.id);
      const isHandbackBatch = events.some((e) => e.kind === 'handback');

      // Active assignments currently bound to this thread.
      const activeAssignments = (db.prepare(
        "SELECT * FROM assignments WHERE thread_id = ? AND status IN ('dispatched', 'running', 'stalled') ORDER BY started_at DESC"
      ).all(threadId) as RawAssignmentRow[]).map(toAssignmentRow);

      // Branch 1: Subscribed Thread Direct Delivery (only when unambiguous single active assignment and not a handback).
      if (
        !isHandbackBatch
        && activeAssignments.length === 1
        && thread.subscribedWorkerId
        && activeAssignments[0].workerId === thread.subscribedWorkerId
        && (this.deps.isWorkerAlive ? this.deps.isWorkerAlive(thread.subscribedWorkerId) : true)
      ) {
        const assignment = activeAssignments[0];
        await this.deps.deliverToWorker?.(assignment.workerId, assignment, events, thread);
        db.transaction(() => {
          db.prepare('UPDATE assignments SET last_heartbeat_at = ?, status = ? WHERE id = ?')
            .run(ts, assignment.status === 'stalled' ? 'running' : assignment.status, assignment.id);
          db.prepare(
            `UPDATE ingress_events SET status = 'processed', processed_at = ? WHERE id IN (${eventIds.map(() => '?').join(', ')})`
          ).run(ts, ...eventIds);
        })();
        this.deps.onChanged?.();
        return { processed: events.length, action: 'delivered_subscribed', ticketId: assignment.ticketId, assignmentId: assignment.id };
      }

      // Branch 2: Recall Memory + Policy + Dual-Layer Evaluate.
      const combinedText = events.map((e) => (e.sender ? `[${e.sender}] ${e.text}` : e.text)).join('\n');
      const recalledMemories = this.deps.memory.recall({
        query: combinedText,
        threadId,
        limit: 6
      });
      const policy = this.deps.getRoutingPolicy?.(thread.channel) ?? { mode: 'router' };
      const activeTicketsOnThread = (db.prepare(
        "SELECT * FROM tickets WHERE thread_id = ? AND status IN ('open', 'queued', 'assigned', 'blocked') ORDER BY updated_at DESC"
      ).all(threadId) as RawTicketRow[]).map(toTicketRow);

      const evalCtx: RouterEvalContext = {
        batchId,
        thread,
        events,
        combinedText,
        recalledMemories,
        activeTicketsOnThread,
        policy
      };

      // Observe mode (ADR-002): create a queued Ticket awaiting operator approval instead of auto-dispatching.
      if (policy.mode === 'observe') {
        const ticket = this.createObservedTicket(evalCtx, ts);
        db.prepare(
          `UPDATE ingress_events SET status = 'processed', processed_at = ? WHERE id IN (${eventIds.map(() => '?').join(', ')})`
        ).run(ts, ...eventIds);
        this.deps.onChanged?.();
        return { processed: events.length, action: 'held_observe', ticketId: ticket.id };
      }

      const verdict = await this.evaluateBatch(evalCtx);

      if (verdict.action === 'ignore') {
        db.prepare(
          `UPDATE ingress_events SET status = 'ignored', processed_at = ? WHERE id IN (${eventIds.map(() => '?').join(', ')})`
        ).run(ts, ...eventIds);
        this.deps.onChanged?.();
        return { processed: events.length, action: 'ignored' };
      }

      if (verdict.action === 'reply_only') {
        db.transaction(() => {
          this.deps.outbox.enqueue({
            channel: thread.channel,
            threadId: thread.threadId,
            externalRef: thread.externalRef,
            dedupeKey: `router-reply:${batchId}`,
            body: verdict.reply,
            now: ts
          });
          db.prepare(
            `UPDATE ingress_events SET status = 'processed', processed_at = ? WHERE id IN (${eventIds.map(() => '?').join(', ')})`
          ).run(ts, ...eventIds);
        })();
        void this.deps.outbox.drainDue();
        this.deps.onChanged?.();
        return { processed: events.length, action: 'reply_only' };
      }

      if (verdict.action === 'attach') {
        const target = db.prepare(
          "SELECT * FROM assignments WHERE ticket_id = ? AND status IN ('dispatched', 'running', 'stalled') ORDER BY attempt DESC LIMIT 1"
        ).get(verdict.ticketId) as RawAssignmentRow | undefined;
        if (target) {
          const assignment = toAssignmentRow(target);
          await this.deps.deliverToWorker?.(assignment.workerId, assignment, events, thread);
          db.transaction(() => {
            db.prepare('UPDATE assignments SET last_heartbeat_at = ? WHERE id = ?').run(ts, assignment.id);
            db.prepare(
              `UPDATE ingress_events SET status = 'processed', processed_at = ? WHERE id IN (${eventIds.map(() => '?').join(', ')})`
            ).run(ts, ...eventIds);
          })();
          this.deps.onChanged?.();
          return { processed: events.length, action: 'attached', ticketId: assignment.ticketId, assignmentId: assignment.id };
        }
        // Fallback to dispatch if target ticket has no active assignment.
      }

      const dispatchObj = verdict.action === 'dispatch'
        ? verdict
        : {
            action: 'dispatch' as const,
            title: defaultTitle(combinedText),
            objective: combinedText,
            workerId: policy.mode === 'pinned' ? policy.target : undefined
          };

      const { ticket, assignment } = await this.createAndDispatchTicket({
        thread,
        title: dispatchObj.title,
        body: combinedText,
        objective: dispatchObj.objective,
        recalledMemories,
        preferredTarget: dispatchObj.workerId ?? (policy.mode === 'pinned' ? policy.target : undefined),
        engine: dispatchObj.engine,
        priority: dispatchObj.priority ?? 0,
        eventIds,
        now: ts
      });

      this.deps.onChanged?.();
      return { processed: events.length, action: 'dispatched', ticketId: ticket.id, assignmentId: assignment.id };
    } finally {
      this.inFlight.delete(threadId);
    }
  }

  private async evaluateBatch(ctx: RouterEvalContext): Promise<RouterVerdict> {
    // Fast deterministic rules first.
    if (ctx.combinedText.trim().startsWith('/ignore')) {
      return { action: 'ignore', reason: 'explicit /ignore command' };
    }
    if (ctx.policy.mode === 'pinned' && ctx.policy.target) {
      return {
        action: 'dispatch',
        title: defaultTitle(ctx.combinedText),
        objective: ctx.combinedText,
        workerId: ctx.policy.target
      };
    }
    if (ctx.events.every((e) => e.kind === 'routine')) {
      return {
        action: 'dispatch',
        title: ctx.thread.title || defaultTitle(ctx.combinedText),
        objective: ctx.combinedText
      };
    }

    // Dual-layer LLM evaluation via Michael/God Agent (ADR-003) with idle gate & busy timeout fallback.
    if (this.deps.askGod && (!this.deps.canAskGod || this.deps.canAskGod())) {
      const timeoutMs = Math.max(20, this.deps.getEvalWaitTimeoutMs?.() ?? 20_000);
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const verdict = await Promise.race<RouterVerdict | null>([
          this.deps.askGod(ctx),
          new Promise<null>((resolve) => {
            timer = setTimeout(() => resolve(null), timeoutMs);
          })
        ]);
        if (verdict) return verdict;
      } catch {
        // Malformed / failed God evaluation degrades deterministically below.
      } finally {
        if (timer) clearTimeout(timer);
      }
    }

    // Deterministic busy/offline fallback: never drop or stall an inbound request.
    return {
      action: 'dispatch',
      title: defaultTitle(ctx.combinedText),
      objective: ctx.combinedText
    };
  }

  private createObservedTicket(ctx: RouterEvalContext, ts: number): TicketRow {
    const db = this.requireDb();
    const ticketId = `T-${randomUUID().slice(0, 8)}`;
    const memorySummary = JSON.stringify(
      ctx.recalledMemories.map((h) => ({ id: h.entry.id, scope: h.entry.scope, title: h.entry.title, excerpt: h.excerpt }))
    );
    db.prepare(`
      INSERT INTO tickets (
        id, thread_id, channel, title, body, status, priority,
        current_assignment_id, hive_task_id, max_retries, recalled_memory_json,
        result_summary, last_error, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, 'queued', 0, NULL, NULL, ?, ?, NULL, 'Awaiting operator approval (Observe mode)', ?, ?)
    `).run(
      ticketId,
      ctx.thread.threadId,
      ctx.thread.channel,
      defaultTitle(ctx.combinedText),
      ctx.combinedText,
      this.deps.getMaxRetries?.() ?? 1,
      memorySummary,
      ts,
      ts
    );
    const ticket = this.getTicket(ticketId)!;
    const hiveTaskId = this.deps.mirrorHiveTask?.(ticket) ?? null;
    if (hiveTaskId) {
      db.prepare('UPDATE tickets SET hive_task_id = ? WHERE id = ?').run(hiveTaskId, ticketId);
      return this.getTicket(ticketId)!;
    }
    return ticket;
  }

  /** Approve a held Observe-mode ticket and dispatch it to a Worker immediately. */
  async approveObservedTicket(ticketId: string, preferredTarget?: string): Promise<{ ticket: TicketRow; assignment: AssignmentRow } | null> {
    const db = this.requireDb();
    const ticket = this.getTicket(ticketId);
    if (!ticket || ticket.status !== 'queued') return null;
    const thread = ticket.threadId ? this.getThread(ticket.threadId) : null;
    const recalledMemories = this.deps.memory.recall({ query: ticket.body, threadId: ticket.threadId ?? undefined, limit: 6 });
    const ts = this.now();
    const assignment = await this.spawnAssignmentForTicket(ticket, thread, {
      objective: ticket.body,
      recalledMemories,
      preferredTarget,
      now: ts
    });
    this.deps.onChanged?.();
    return { ticket: this.getTicket(ticket.id)!, assignment };
  }

  /** Reject a held Observe-mode ticket cleanly. */
  rejectObservedTicket(ticketId: string, reason = 'Rejected by operator'): TicketRow | null {
    const db = this.requireDb();
    const ticket = this.getTicket(ticketId);
    if (!ticket) return null;
    db.prepare("UPDATE tickets SET status = 'cancelled', last_error = ?, updated_at = ? WHERE id = ?")
      .run(reason, this.now(), ticketId);
    const updated = this.getTicket(ticketId)!;
    this.deps.mirrorHiveTask?.(updated);
    this.deps.onChanged?.();
    return updated;
  }

  private async createAndDispatchTicket(args: {
    thread: ThreadRow;
    title: string;
    body: string;
    objective: string;
    recalledMemories: RecallHit[];
    preferredTarget?: string;
    engine?: string;
    priority: number;
    eventIds: string[];
    now: number;
  }): Promise<{ ticket: TicketRow; assignment: AssignmentRow }> {
    const db = this.requireDb();
    const ticketId = `T-${randomUUID().slice(0, 8)}`;
    const memorySummary = JSON.stringify(
      args.recalledMemories.map((h) => ({ id: h.entry.id, scope: h.entry.scope, title: h.entry.title, excerpt: h.excerpt }))
    );

    db.transaction(() => {
      db.prepare(`
        INSERT INTO tickets (
          id, thread_id, channel, title, body, status, priority,
          current_assignment_id, hive_task_id, max_retries, recalled_memory_json,
          result_summary, last_error, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, 'open', ?, NULL, NULL, ?, ?, NULL, NULL, ?, ?)
      `).run(
        ticketId,
        args.thread.threadId,
        args.thread.channel,
        args.title,
        args.body,
        args.priority,
        this.deps.getMaxRetries?.() ?? 1,
        memorySummary,
        args.now,
        args.now
      );
      if (args.eventIds.length > 0) {
        db.prepare(
          `UPDATE ingress_events SET status = 'processed', processed_at = ? WHERE id IN (${args.eventIds.map(() => '?').join(', ')})`
        ).run(args.now, ...args.eventIds);
      }
    })();

    const ticket = this.getTicket(ticketId)!;
    const assignment = await this.spawnAssignmentForTicket(ticket, args.thread, {
      objective: args.objective,
      recalledMemories: args.recalledMemories,
      preferredTarget: args.preferredTarget,
      engine: args.engine,
      now: args.now
    });
    return { ticket: this.getTicket(ticketId)!, assignment };
  }

  /** Create next Assignment attempt for a Ticket and dispatch it to the Worker harness. */
  async spawnAssignmentForTicket(
    ticket: TicketRow,
    thread: ThreadRow | null,
    opts: {
      objective: string;
      recalledMemories?: RecallHit[];
      preferredTarget?: string;
      engine?: string;
      attempt?: number;
      now?: number;
    }
  ): Promise<AssignmentRow> {
    const db = this.requireDb();
    const ts = opts.now ?? this.now();
    const prevRow = db.prepare('SELECT MAX(attempt) AS maxAttempt FROM assignments WHERE ticket_id = ?')
      .get(ticket.id) as { maxAttempt?: number | null } | undefined;
    const attempt = opts.attempt ?? (Number(prevRow?.maxAttempt ?? 0) + 1);
    const assignmentId = `asgn-${randomUUID().slice(0, 8)}`;
    const placeholderWorkerId = opts.preferredTarget?.trim() || `worker-${ticket.id.toLowerCase()}-a${attempt}`;

    const initialAssignment: AssignmentRow = {
      id: assignmentId,
      ticketId: ticket.id,
      threadId: ticket.threadId,
      workerId: placeholderWorkerId,
      engine: opts.engine ?? null,
      attempt,
      status: 'dispatched',
      objective: opts.objective,
      worktreePath: null,
      startedAt: ts,
      lastHeartbeatAt: ts,
      stallNudges: 0,
      maxNudges: 3,
      timeoutMs: 900_000,
      endedAt: null,
      resultSummary: null,
      failReason: null
    };

    const memories = opts.recalledMemories ?? [];
    const dispatchRes = this.deps.dispatchWorker
      ? await this.deps.dispatchWorker({
          ticket,
          assignment: initialAssignment,
          thread,
          recalledMemories: memories,
          preferredTarget: opts.preferredTarget
        })
      : { workerId: placeholderWorkerId, engine: opts.engine, worktreePath: null };

    db.transaction(() => {
      db.prepare(`
        INSERT INTO assignments (
          id, ticket_id, thread_id, worker_id, engine, attempt, status, objective,
          worktree_path, started_at, last_heartbeat_at, stall_nudges, max_nudges,
          timeout_ms, ended_at, result_summary, fail_reason
        ) VALUES (?, ?, ?, ?, ?, ?, 'running', ?, ?, ?, ?, 0, 3, 900000, NULL, NULL, NULL)
      `).run(
        assignmentId,
        ticket.id,
        ticket.threadId,
        dispatchRes.workerId,
        dispatchRes.engine ?? opts.engine ?? null,
        attempt,
        opts.objective,
        dispatchRes.worktreePath ?? null,
        ts,
        ts
      );

      db.prepare(
        "UPDATE tickets SET status = 'assigned', current_assignment_id = ?, last_error = NULL, updated_at = ? WHERE id = ?"
      ).run(assignmentId, ts, ticket.id);

      if (ticket.threadId) {
        db.prepare(`
          UPDATE threads
          SET subscribed_worker_id = ?, active_assignment_id = ?, subscribed_at = ?, updated_at = ?
          WHERE thread_id = ?
        `).run(dispatchRes.workerId, assignmentId, ts, ts, ticket.threadId);
      }
    })();

    const updatedTicket = this.getTicket(ticket.id)!;
    const hiveTaskId = this.deps.mirrorHiveTask?.(updatedTicket) ?? null;
    if (hiveTaskId && hiveTaskId !== updatedTicket.hiveTaskId) {
      db.prepare('UPDATE tickets SET hive_task_id = ? WHERE id = ?').run(hiveTaskId, ticket.id);
    }

    return this.getAssignment(assignmentId)!;
  }

  /** ADR-007: Worker hands back an out-of-scope event on its subscribed thread for fresh Router evaluation. */
  async handback(input: { eventId: string; workerId: string; reason: string; now?: number }): Promise<{ ok: boolean; newEventId?: string; ticketId?: string; error?: string }> {
    const db = this.requireDb();
    const rawEv = db.prepare('SELECT * FROM ingress_events WHERE id = ?').get(input.eventId) as any;
    if (!rawEv) return { ok: false, error: `Unknown event: ${input.eventId}` };
    const orig = toEventRow(rawEv);
    const ingress = this.deps.getIngress?.();
    if (!ingress) return { ok: false, error: 'Ingress is not attached to router' };

    const ts = input.now ?? this.now();
    const thread = this.getThread(orig.threadId);
    const reIngested = ingress.ingest({
      channel: orig.channel,
      externalRef: thread?.externalRef ?? orig.threadId,
      threadId: orig.threadId,
      sender: orig.sender,
      dedupeKey: `handback:${orig.id}:${input.workerId}`,
      kind: 'handback',
      text: orig.text,
      payload: { handbackFrom: input.workerId, reason: input.reason, originalEventId: orig.id },
      immediate: true,
      now: ts
    });
    if (!reIngested.accepted) {
      return { ok: false, error: `Handback rejected: ${reIngested.reason}` };
    }
    const flushed = await this.flushThread(orig.threadId);
    return { ok: true, newEventId: reIngested.event.id, ticketId: flushed.ticketId };
  }

  /** ADR-004 & ADR-010: Single atomic transaction settling Worker report + Episode memory + Outbox reply. */
  onWorkerReport(report: WorkerReportInput): {
    ok: boolean;
    ticket?: TicketRow;
    assignment?: AssignmentRow;
    outboxId?: string;
    episodeId?: string;
    error?: string;
  } {
    const db = this.requireDb();
    const ts = report.now ?? this.now();

    const assignment = this.resolveAssignmentForReport(report);
    if (!assignment) return { ok: false, error: 'No matching active assignment found' };
    const ticket = this.getTicket(assignment.ticketId);
    if (!ticket) return { ok: false, error: `Ticket not found: ${assignment.ticketId}` };
    const thread = ticket.threadId ? this.getThread(ticket.threadId) : null;
    const channel: SuperAgentChannel = thread?.channel ?? ticket.channel ?? 'cli';
    const externalRef = thread?.externalRef ?? ticket.id;
    const policy = this.deps.getRoutingPolicy?.(channel) ?? { mode: 'router' };

    let outboxId: string | undefined;
    let episodeId: string | undefined;

    db.transaction(() => {
      if (report.state === 'progress' || report.state === 'waiting') {
        db.prepare(
          "UPDATE assignments SET status = 'running', last_heartbeat_at = ?, result_summary = ? WHERE id = ?"
        ).run(ts, report.summary, assignment.id);
        db.prepare('UPDATE tickets SET updated_at = ? WHERE id = ?').run(ts, ticket.id);
        return;
      }

      if (report.state === 'ready') {
        db.prepare(
          "UPDATE assignments SET status = 'completed', last_heartbeat_at = ?, ended_at = ?, result_summary = ? WHERE id = ?"
        ).run(ts, ts, report.summary, assignment.id);
        db.prepare(
          "UPDATE tickets SET status = 'done', result_summary = ?, last_error = NULL, updated_at = ? WHERE id = ?"
        ).run(report.summary, ts, ticket.id);

        if (thread && thread.activeAssignmentId === assignment.id) {
          db.prepare(
            'UPDATE threads SET subscribed_worker_id = NULL, active_assignment_id = NULL, updated_at = ? WHERE thread_id = ?'
          ).run(ts, thread.threadId);
        }

        // Automatically record Episode memory.
        const epText = report.memoryNote?.trim()
          ? `${report.summary}\n\nNotes:\n${report.memoryNote.trim()}`
          : report.summary;
        const ep = this.deps.memory.recordEpisode({
          ticketId: ticket.id,
          threadId: ticket.threadId,
          agentId: assignment.workerId,
          channel,
          title: ticket.title,
          summary: epText,
          tainted: channel !== 'cli' && channel !== 'routine',
          now: ts
        });
        episodeId = ep.id;

        const replyBody = (report.reply ?? report.summary).trim();
        if (replyBody) {
          const enq = this.deps.outbox.enqueue({
            channel,
            threadId: ticket.threadId,
            externalRef,
            ticketId: ticket.id,
            assignmentId: assignment.id,
            dedupeKey: `ticket-result:${ticket.id}:${assignment.id}`,
            body: replyBody,
            awaitApproval: policy.mode === 'observe',
            now: ts
          });
          outboxId = enq.row.id;
        }
        return;
      }

      if (report.state === 'blocked') {
        const question = (report.question ?? report.summary).trim();
        db.prepare(
          "UPDATE assignments SET status = 'running', last_heartbeat_at = ?, result_summary = ? WHERE id = ?"
        ).run(ts, report.summary, assignment.id);
        db.prepare(
          "UPDATE tickets SET status = 'blocked', last_error = ?, updated_at = ? WHERE id = ?"
        ).run(question, ts, ticket.id);

        if (question) {
          const qHash = createHash('sha256').update(question).digest('hex').slice(0, 12);
          const enq = this.deps.outbox.enqueue({
            channel,
            threadId: ticket.threadId,
            externalRef,
            ticketId: ticket.id,
            assignmentId: assignment.id,
            dedupeKey: `ticket-ask:${ticket.id}:${assignment.id}:${qHash}`,
            body: question,
            awaitApproval: policy.mode === 'observe',
            now: ts
          });
          outboxId = enq.row.id;
        }
        return;
      }

      // state === 'failed'
      db.prepare(
        "UPDATE assignments SET status = 'failed', last_heartbeat_at = ?, ended_at = ?, fail_reason = ? WHERE id = ?"
      ).run(ts, ts, report.summary, assignment.id);
      db.prepare(
        "UPDATE tickets SET status = 'failed', last_error = ?, updated_at = ? WHERE id = ?"
      ).run(report.summary, ts, ticket.id);
      if (thread && thread.activeAssignmentId === assignment.id) {
        db.prepare(
          'UPDATE threads SET subscribed_worker_id = NULL, active_assignment_id = NULL, updated_at = ? WHERE thread_id = ?'
        ).run(ts, thread.threadId);
      }
      if (report.reply?.trim()) {
        const enq = this.deps.outbox.enqueue({
          channel,
          threadId: ticket.threadId,
          externalRef,
          ticketId: ticket.id,
          assignmentId: assignment.id,
          dedupeKey: `ticket-fail:${ticket.id}:${assignment.id}`,
          body: report.reply.trim(),
          now: ts
        });
        outboxId = enq.row.id;
      }
    })();

    const updatedTicket = this.getTicket(ticket.id)!;
    const updatedAssignment = this.getAssignment(assignment.id)!;
    this.deps.mirrorHiveTask?.(updatedTicket, report.state === 'blocked' ? { question: report.question ?? report.summary } : undefined);
    if (outboxId && !this.deps.isPaused?.()) {
      void this.deps.outbox.drainDue();
    }
    this.deps.onChanged?.();
    return { ok: true, ticket: updatedTicket, assignment: updatedAssignment, outboxId, episodeId };
  }

  /** Re-dispatch an existing failed/blocked/open ticket on operator request or Watchdog retry. */
  async redispatchTicket(
    ticketId: string,
    opts: { reason?: string; preferredTarget?: string; engine?: string; previousBranch?: string | null; now?: number } = {}
  ): Promise<{ ok: boolean; ticket?: TicketRow; assignment?: AssignmentRow; error?: string }> {
    const ticket = this.getTicket(ticketId);
    if (!ticket) return { ok: false, error: `Unknown ticket: ${ticketId}` };
    const thread = ticket.threadId ? this.getThread(ticket.threadId) : null;
    const recalledMemories = this.deps.memory.recall({ query: ticket.body, threadId: ticket.threadId ?? undefined, limit: 6 });
    const prevHeader = opts.reason
      ? `[PREVIOUS ATTEMPT FAILED: ${opts.reason}${opts.previousBranch ? ` | previous branch: ${opts.previousBranch}` : ''}]\n\n`
      : '';
    const assignment = await this.spawnAssignmentForTicket(ticket, thread, {
      objective: `${prevHeader}${ticket.body}`,
      recalledMemories,
      preferredTarget: opts.preferredTarget,
      engine: opts.engine,
      now: opts.now
    });
    this.deps.onChanged?.();
    return { ok: true, ticket: this.getTicket(ticket.id)!, assignment };
  }

  private resolveAssignmentForReport(report: WorkerReportInput): AssignmentRow | null {
    const db = this.requireDb();
    if (report.assignmentId) {
      return this.getAssignment(report.assignmentId);
    }
    if (report.ticketId) {
      const row = db.prepare(
        'SELECT * FROM assignments WHERE ticket_id = ? ORDER BY attempt DESC LIMIT 1'
      ).get(report.ticketId) as RawAssignmentRow | undefined;
      return row ? toAssignmentRow(row) : null;
    }
    if (report.workerId) {
      const row = db.prepare(
        "SELECT * FROM assignments WHERE worker_id = ? AND status IN ('dispatched', 'running', 'stalled') ORDER BY started_at DESC LIMIT 1"
      ).get(report.workerId) as RawAssignmentRow | undefined;
      return row ? toAssignmentRow(row) : null;
    }
    return null;
  }

  // ─── Read projections for UI & Watchdog ────────────────────────────────────

  getThread(threadId: string): ThreadRow | null {
    const db = this.deps.getDb();
    if (!db) return null;
    const row = db.prepare('SELECT * FROM threads WHERE thread_id = ?').get(threadId) as any;
    return row ? toThreadRow(row) : null;
  }

  getTicket(ticketId: string): TicketRow | null {
    const db = this.deps.getDb();
    if (!db) return null;
    const row = db.prepare('SELECT * FROM tickets WHERE id = ?').get(ticketId) as RawTicketRow | undefined;
    return row ? toTicketRow(row) : null;
  }

  getAssignment(assignmentId: string): AssignmentRow | null {
    const db = this.deps.getDb();
    if (!db) return null;
    const row = db.prepare('SELECT * FROM assignments WHERE id = ?').get(assignmentId) as RawAssignmentRow | undefined;
    return row ? toAssignmentRow(row) : null;
  }

  listActiveAssignments(): AssignmentRow[] {
    const db = this.deps.getDb();
    if (!db) return [];
    const rows = db.prepare(
      "SELECT * FROM assignments WHERE status IN ('dispatched', 'running', 'stalled') ORDER BY started_at ASC"
    ).all() as RawAssignmentRow[];
    return rows.map(toAssignmentRow);
  }

  listTickets(opts: { status?: TicketStatus[]; channel?: SuperAgentChannel; limit?: number } = {}): TicketRow[] {
    const db = this.deps.getDb();
    if (!db) return [];
    const w: string[] = [];
    const p: unknown[] = [];
    if (opts.status?.length) {
      w.push(`status IN (${opts.status.map(() => '?').join(', ')})`);
      p.push(...opts.status);
    }
    if (opts.channel) { w.push('channel = ?'); p.push(opts.channel); }
    const lim = Math.min(300, Math.max(1, Math.floor(opts.limit ?? 100)));
    const clause = w.length ? `WHERE ${w.join(' AND ')}` : '';
    const rows = db.prepare(`SELECT * FROM tickets ${clause} ORDER BY updated_at DESC LIMIT ?`).all(...p, lim) as RawTicketRow[];
    return rows.map(toTicketRow);
  }

  listThreads(opts: { channel?: SuperAgentChannel; limit?: number } = {}): ThreadSummaryView[] {
    const db = this.deps.getDb();
    if (!db) return [];
    const lim = Math.min(200, Math.max(1, Math.floor(opts.limit ?? 50)));
    const rows = opts.channel
      ? (db.prepare('SELECT * FROM threads WHERE channel = ? ORDER BY last_event_at DESC LIMIT ?').all(opts.channel, lim) as any[])
      : (db.prepare('SELECT * FROM threads ORDER BY last_event_at DESC LIMIT ?').all(lim) as any[]);

    return rows.map((raw) => {
      const thread = toThreadRow(raw);
      const pending = db.prepare("SELECT COUNT(*) AS cnt FROM ingress_events WHERE thread_id = ? AND status IN ('pending', 'batched')")
        .get(thread.threadId) as { cnt?: number } | undefined;
      const recentEvents = (db.prepare(
        'SELECT * FROM ingress_events WHERE thread_id = ? ORDER BY created_at DESC LIMIT 10'
      ).all(thread.threadId) as any[]).map(toEventRow).reverse();
      const tickets = (db.prepare(
        'SELECT * FROM tickets WHERE thread_id = ? ORDER BY updated_at DESC LIMIT 10'
      ).all(thread.threadId) as RawTicketRow[]).map(toTicketRow);
      const outbox = this.deps.outbox.list({ threadId: thread.threadId, limit: 10 });
      return {
        thread,
        pendingCount: Number(pending?.cnt ?? 0),
        recentEvents,
        tickets,
        outbox
      };
    });
  }

  getTicketDetail(ticketIdOrHiveTaskId: string): TicketDetailView | null {
    const db = this.deps.getDb();
    if (!db) return null;
    const rawTicket = (db.prepare('SELECT * FROM tickets WHERE id = ? OR hive_task_id = ? LIMIT 1')
      .get(ticketIdOrHiveTaskId, ticketIdOrHiveTaskId) as RawTicketRow | undefined);
    if (!rawTicket) return null;
    const ticket = toTicketRow(rawTicket);
    const thread = ticket.threadId ? this.getThread(ticket.threadId) : null;
    const events = ticket.threadId
      ? (db.prepare('SELECT * FROM ingress_events WHERE thread_id = ? ORDER BY created_at ASC LIMIT 50').all(ticket.threadId) as any[]).map(toEventRow)
      : [];
    const assignments = (db.prepare('SELECT * FROM assignments WHERE ticket_id = ? ORDER BY attempt ASC').all(ticket.id) as RawAssignmentRow[]).map(toAssignmentRow);
    const outbox = this.deps.outbox.list({ ticketId: ticket.id, limit: 20 });
    let recalledMemories: Array<{ id: string; scope: string; title: string; excerpt: string }> = [];
    if (ticket.recalledMemoryJson) {
      try { recalledMemories = JSON.parse(ticket.recalledMemoryJson); } catch { recalledMemories = []; }
    }
    let verifications: TicketVerificationRow[] = [];
    let delivery: TicketDeliverySnapshot | null = null;
    try {
      const vRows = db.prepare(
        'SELECT * FROM ticket_verifications WHERE ticket_id = ? ORDER BY created_at DESC LIMIT 15'
      ).all(ticket.id) as any[];
      verifications = vRows.map(toVerificationRow);
      const dRow = db.prepare('SELECT * FROM ticket_deliveries WHERE ticket_id = ?').get(ticket.id) as any;
      delivery = dRow ? toDeliverySnapshot(dRow) : null;
    } catch { /* pre-v4 test DB fallback */ }
    return { ticket, thread, events, assignments, outbox, recalledMemories, verifications, delivery };
  }

  /** Unified Attention feed: Observe approvals + Watchdog failed tickets + Outbox dead letters. */
  listAttention(): AttentionItem[] {
    const db = this.deps.getDb();
    if (!db) return [];
    const items: AttentionItem[] = [];

    // 1) Held Observe-mode outbox replies
    for (const o of this.deps.outbox.list({ status: ['awaiting_approval'], limit: 50 })) {
      items.push({
        id: `att-outbox-approve-${o.id}`,
        kind: 'observe_outbox',
        title: `Approve reply (${o.channel})`,
        body: o.body,
        channel: o.channel,
        threadId: o.threadId,
        ticketId: o.ticketId,
        assignmentId: o.assignmentId,
        outboxId: o.id,
        createdAt: o.createdAt
      });
    }

    // 2) Held Observe-mode queued tickets
    for (const t of this.listTickets({ status: ['queued'], limit: 50 })) {
      items.push({
        id: `att-ticket-approve-${t.id}`,
        kind: 'observe_ticket',
        title: t.title,
        body: t.body,
        channel: t.channel,
        threadId: t.threadId,
        ticketId: t.id,
        assignmentId: t.currentAssignmentId,
        outboxId: null,
        createdAt: t.updatedAt
      });
    }

    // 3) Failed tickets (Watchdog exhausted / worker failure)
    for (const t of this.listTickets({ status: ['failed'], limit: 50 })) {
      items.push({
        id: `att-ticket-fail-${t.id}`,
        kind: 'watchdog_failed',
        title: t.title,
        body: t.lastError || 'Ticket failed after retries',
        channel: t.channel,
        threadId: t.threadId,
        ticketId: t.id,
        assignmentId: t.currentAssignmentId,
        outboxId: null,
        createdAt: t.updatedAt
      });
    }

    // 3b) Blocked tickets escalated by Verify-on-Stop gate
    for (const t of this.listTickets({ status: ['blocked'], limit: 50 })) {
      if (t.lastError && t.lastError.startsWith('[Verify-on-Stop')) {
        items.push({
          id: `att-ticket-verify-${t.id}`,
          kind: 'verify_failed',
          title: t.title,
          body: t.lastError,
          channel: t.channel,
          threadId: t.threadId,
          ticketId: t.id,
          assignmentId: t.currentAssignmentId,
          outboxId: null,
          createdAt: t.updatedAt
        });
      }
    }

    // 4) Outbox dead letters
    for (const o of this.deps.outbox.list({ status: ['dead_letter'], limit: 50 })) {
      items.push({
        id: `att-outbox-dl-${o.id}`,
        kind: 'outbox_dead_letter',
        title: `Delivery failed (${o.channel})`,
        body: `${o.lastError ?? 'Unknown error'}\n\n${o.body}`,
        channel: o.channel,
        threadId: o.threadId,
        ticketId: o.ticketId,
        assignmentId: o.assignmentId,
        outboxId: o.id,
        createdAt: o.createdAt
      });
    }

    // 5) Pending managed skill proposals awaiting HITL/god approval
    try {
      const proposals = db.prepare(`
        SELECT id, name, description, body, proposer_id, ticket_id, thread_id, created_at
        FROM managed_skill_proposals
        WHERE status = 'pending'
        ORDER BY created_at DESC
        LIMIT 50
      `).all() as Array<{
        id: string;
        name: string;
        description: string;
        body: string;
        proposer_id: string;
        ticket_id: string | null;
        thread_id: string | null;
        created_at: number;
      }>;
      for (const p of proposals) {
        const preview = p.body.length > 360 ? `${p.body.slice(0, 360)}…` : p.body;
        items.push({
          id: `att-skill-prop-${p.id}`,
          kind: 'skill_proposal',
          title: `Skill proposal: ${p.name}`,
          body: `${p.description}\n\nProposed by: ${p.proposer_id}\n\n${preview}`,
          channel: null,
          threadId: p.thread_id ?? null,
          ticketId: p.ticket_id ?? null,
          assignmentId: null,
          outboxId: null,
          createdAt: Number(p.created_at),
          meta: { proposalId: p.id, skillName: p.name, proposerId: p.proposer_id }
        });
      }
    } catch { /* pre-v5 test DB fallback */ }

    items.sort((a, b) => b.createdAt - a.createdAt);
    return items;
  }
}
