/**
 * AssignmentWatchdog — Assignment-level stalled/crashed detection & auto-retry loop.
 *
 * Implements ADR-005:
 * - Rule 1 (Activity & Exemptions):
 *   - PTY output refreshes `last_heartbeat_at` and clears `stalled -> running`.
 *   - `waitsOnPerson | onHold | paused | openTurn` marks an explicit exempt reason and never penalizes.
 * - Rule 2 (Hard Failure):
 *   - `!ptyAlive` (past `bootGraceMs`), `breakerState === 'stopped'`, or `elapsed > timeoutMs` -> fail immediately.
 * - Rule 3 (Stall Ladder & Auto-Retry):
 *   - Silent past `stallThresholdMs`:
 *     - `stallNudges < maxNudges` -> mark `stalled`, increment `stall_nudges`, send reminder.
 *     - Else fail: kill full worker process tree (`killWorkerTree`), preserve worktree read-only,
 *       if `attempt <= ticket.maxRetries` auto-spawn `Attempt #N+1` via `router.redispatchTicket(...)`,
 *       else mark `Ticket = 'failed'`, clear thread subscription, enqueue failure Outbox notice, emit alert.
 *
 * Zero Electron imports.
 */
import type {
  AssignmentRow,
  SuperAgentChannel,
  WatchdogAssignmentView,
  WatchdogExemptReason,
  WatchdogHealth
} from '../../shared/superagent';
import type { SuperAgentOutbox } from './outbox';
import type { ThreadBatchRouter } from './router';
import type { SqliteDatabase } from './sqliteAdapter';

export interface WorkerRuntimeSignals {
  ptyAlive: boolean;
  lastOutputAt?: number | null;
  openTurn?: boolean;
  waitsOnPerson?: boolean;
  onHold?: boolean;
  paused?: boolean;
  breakerState?: 'running' | 'paused' | 'stopped';
}

export interface WatchdogAlert {
  kind: 'reminded' | 'auto_retried' | 'failed';
  ticketId: string;
  assignmentId: string;
  workerId: string;
  attempt: number;
  reason: string;
  nudges?: number;
  maxNudges?: number;
  nextAssignmentId?: string;
}

export interface WatchdogDeps {
  getDb: () => SqliteDatabase | null;
  router: ThreadBatchRouter;
  outbox: SuperAgentOutbox;
  isPaused?: () => boolean;
  getStallThresholdMs?: () => number;
  getBootGraceMs?: () => number;
  inspectWorker: (workerId: string, assignment: AssignmentRow) => WorkerRuntimeSignals;
  remindWorker?: (assignment: AssignmentRow, nudgeCount: number, maxNudges: number) => Promise<void> | void;
  killWorkerTree?: (workerId: string, assignment: AssignmentRow) => Promise<void> | void;
  onAlert?: (alert: WatchdogAlert) => void;
  onChanged?: () => void;
  now?: () => number;
}

export interface WatchdogTickSummary {
  checked: number;
  healthy: number;
  exempt: number;
  reminded: number;
  retried: number;
  failed: number;
  stalled: number;
}

export class AssignmentWatchdog {
  private readonly now: () => number;
  private readonly lastViews = new Map<string, WatchdogAssignmentView>();
  private lastTickAt: number | null = null;
  private ticking = false;

  constructor(private readonly deps: WatchdogDeps) {
    this.now = deps.now ?? (() => Date.now());
  }

  get lastTick(): number | null {
    return this.lastTickAt;
  }

  private resolveExemptReason(sig: WorkerRuntimeSignals): WatchdogExemptReason | null {
    if (sig.waitsOnPerson) return 'waiting_human';
    if (sig.onHold) return 'on_hold';
    if (sig.paused) return 'paused';
    if (sig.openTurn) return 'active_turn';
    return null;
  }

  private buildView(
    a: AssignmentRow,
    ticketTitle: string,
    channel: SuperAgentChannel | null,
    sig: WorkerRuntimeSignals,
    ts: number
  ): WatchdogAssignmentView {
    const exemptReason = this.resolveExemptReason(sig);
    const effectiveLast = Math.max(a.lastHeartbeatAt, sig.lastOutputAt ?? 0);
    const silentMs = Math.max(0, ts - effectiveLast);
    let health: WatchdogHealth = 'healthy';
    if (a.status === 'failed' || a.status === 'timed_out' || a.status === 'killed') health = 'failed';
    else if (exemptReason) health = 'exempt';
    else if (a.status === 'stalled' || a.stallNudges > 0) health = 'stalled';

    return {
      assignmentId: a.id,
      ticketId: a.ticketId,
      ticketTitle,
      threadId: a.threadId,
      channel,
      workerId: a.workerId,
      engine: a.engine,
      attempt: a.attempt,
      status: a.status,
      health,
      exemptReason,
      stallNudges: a.stallNudges,
      maxNudges: a.maxNudges,
      silentMs,
      timeoutMs: a.timeoutMs,
      worktreePath: a.worktreePath,
      startedAt: a.startedAt,
      lastHeartbeatAt: effectiveLast
    };
  }

  /** Live snapshot of all active assignments with current Watchdog health & exemption state. */
  snapshot(overrideNow?: number): WatchdogAssignmentView[] {
    const ts = overrideNow ?? this.now();
    const active = this.deps.router.listActiveAssignments();
    const views: WatchdogAssignmentView[] = [];
    for (const a of active) {
      const ticket = this.deps.router.getTicket(a.ticketId);
      const sig = this.deps.inspectWorker(a.workerId, a);
      const view = this.buildView(a, ticket?.title ?? a.ticketId, ticket?.channel ?? null, sig, ts);
      this.lastViews.set(a.id, view);
      views.push(view);
    }
    return views;
  }

  /** Run one Watchdog sweep across all active assignments. */
  async tick(overrideNow?: number): Promise<WatchdogTickSummary> {
    const summary: WatchdogTickSummary = {
      checked: 0, healthy: 0, exempt: 0, reminded: 0, retried: 0, failed: 0, stalled: 0
    };
    const db = this.deps.getDb();
    if (!db || this.deps.isPaused?.() || this.ticking) return summary;

    this.ticking = true;
    const ts = overrideNow ?? this.now();
    this.lastTickAt = ts;
    const stallThresholdMs = Math.max(100, this.deps.getStallThresholdMs?.() ?? 180_000);
    const bootGraceMs = Math.max(0, this.deps.getBootGraceMs?.() ?? 10_000);

    try {
      const active = this.deps.router.listActiveAssignments();
      for (const a of active) {
        summary.checked += 1;
        const ticket = this.deps.router.getTicket(a.ticketId);
        const sig = this.deps.inspectWorker(a.workerId, a);

        // Rule 1a: Live output refreshes heartbeat and clears stalled state.
        if (sig.lastOutputAt && sig.lastOutputAt > a.lastHeartbeatAt) {
          const nextStatus = a.status === 'stalled' ? 'running' : a.status;
          db.prepare('UPDATE assignments SET last_heartbeat_at = ?, status = ? WHERE id = ?')
            .run(sig.lastOutputAt, nextStatus, a.id);
          a.lastHeartbeatAt = sig.lastOutputAt;
          a.status = nextStatus;
        }

        // Rule 2: Hard crash / circuit breaker stop / hard timeout -> fail immediately.
        const pastBootGrace = (ts - a.startedAt) >= bootGraceMs;
        if (!sig.ptyAlive && pastBootGrace) {
          const outcome = await this.failAssignment(a, 'Worker process exited unexpectedly', 'failed', ts);
          if (outcome === 'retried') summary.retried += 1;
          else summary.failed += 1;
          continue;
        }
        if (sig.breakerState === 'stopped') {
          const outcome = await this.failAssignment(a, 'Stopped by circuit breaker', 'killed', ts);
          if (outcome === 'retried') summary.retried += 1;
          else summary.failed += 1;
          continue;
        }
        if ((ts - a.startedAt) > a.timeoutMs) {
          const outcome = await this.failAssignment(a, `Assignment exceeded hard timeout (${Math.round(a.timeoutMs / 60000)}m)`, 'timed_out', ts);
          if (outcome === 'retried') summary.retried += 1;
          else summary.failed += 1;
          continue;
        }

        // Rule 1b: Explicit exemptions never count as stalled.
        const exemptReason = this.resolveExemptReason(sig);
        if (exemptReason) {
          summary.exempt += 1;
          this.lastViews.set(a.id, this.buildView(a, ticket?.title ?? a.ticketId, ticket?.channel ?? null, sig, ts));
          continue;
        }

        // Rule 3: Stall detection ladder.
        const effectiveLast = Math.max(a.lastHeartbeatAt, sig.lastOutputAt ?? 0);
        const silentMs = Math.max(0, ts - effectiveLast);
        if (silentMs < stallThresholdMs) {
          summary.healthy += 1;
          this.lastViews.set(a.id, this.buildView(a, ticket?.title ?? a.ticketId, ticket?.channel ?? null, sig, ts));
          continue;
        }

        if (a.stallNudges < a.maxNudges) {
          const nextNudge = a.stallNudges + 1;
          db.prepare("UPDATE assignments SET status = 'stalled', stall_nudges = ?, last_heartbeat_at = ? WHERE id = ?")
            .run(nextNudge, ts, a.id);
          a.status = 'stalled';
          a.stallNudges = nextNudge;
          a.lastHeartbeatAt = ts;
          await this.deps.remindWorker?.(a, nextNudge, a.maxNudges);
          this.deps.onAlert?.({
            kind: 'reminded',
            ticketId: a.ticketId,
            assignmentId: a.id,
            workerId: a.workerId,
            attempt: a.attempt,
            reason: `Stalled (${nextNudge}/${a.maxNudges})`,
            nudges: nextNudge,
            maxNudges: a.maxNudges
          });
          summary.reminded += 1;
          summary.stalled += 1;
          this.lastViews.set(a.id, this.buildView(a, ticket?.title ?? a.ticketId, ticket?.channel ?? null, sig, ts));
        } else {
          const outcome = await this.failAssignment(a, `Stalled after ${a.maxNudges}/${a.maxNudges} reminders`, 'timed_out', ts);
          if (outcome === 'retried') summary.retried += 1;
          else summary.failed += 1;
        }
      }

      if (summary.reminded > 0 || summary.retried > 0 || summary.failed > 0) {
        this.deps.onChanged?.();
      }
      return summary;
    } finally {
      this.ticking = false;
    }
  }

  /** Manual operator action: send a Watchdog reminder immediately. */
  async remindNow(assignmentId: string, overrideNow?: number): Promise<{ ok: boolean; assignment?: AssignmentRow; error?: string }> {
    const db = this.deps.getDb();
    if (!db) return { ok: false, error: 'Database not open' };
    const a = this.deps.router.getAssignment(assignmentId);
    if (!a) return { ok: false, error: `Unknown assignment: ${assignmentId}` };
    const ts = overrideNow ?? this.now();
    const nextNudge = Math.min(a.maxNudges, a.stallNudges + 1);
    db.prepare("UPDATE assignments SET status = 'stalled', stall_nudges = ?, last_heartbeat_at = ? WHERE id = ?")
      .run(nextNudge, ts, a.id);
    const updated = this.deps.router.getAssignment(a.id)!;
    await this.deps.remindWorker?.(updated, nextNudge, updated.maxNudges);
    this.deps.onAlert?.({
      kind: 'reminded',
      ticketId: updated.ticketId,
      assignmentId: updated.id,
      workerId: updated.workerId,
      attempt: updated.attempt,
      reason: `Manual reminder (${nextNudge}/${updated.maxNudges})`,
      nudges: nextNudge,
      maxNudges: updated.maxNudges
    });
    this.deps.onChanged?.();
    return { ok: true, assignment: updated };
  }

  /** Manual operator action: terminate current attempt and force re-dispatch (optionally on another engine). */
  async failAndRetryNow(
    assignmentId: string,
    opts: { engine?: string; reason?: string; now?: number } = {}
  ): Promise<{ ok: boolean; outcome?: 'retried' | 'failed'; nextAssignment?: AssignmentRow; error?: string }> {
    const a = this.deps.router.getAssignment(assignmentId);
    if (!a) return { ok: false, error: `Unknown assignment: ${assignmentId}` };
    const ts = opts.now ?? this.now();
    const reason = opts.reason ?? 'Manual Fail & Retry triggered by operator';
    await this.deps.killWorkerTree?.(a.workerId, a);
    const db = this.deps.getDb();
    if (!db) return { ok: false, error: 'Database not open' };
    db.prepare("UPDATE assignments SET status = 'killed', ended_at = ?, fail_reason = ? WHERE id = ?")
      .run(ts, reason, a.id);
    const redisp = await this.deps.router.redispatchTicket(a.ticketId, {
      reason,
      engine: opts.engine,
      previousBranch: a.worktreePath,
      now: ts
    });
    this.deps.onChanged?.();
    if (!redisp.ok) return { ok: false, error: redisp.error };
    return { ok: true, outcome: 'retried', nextAssignment: redisp.assignment };
  }

  /** Settle a failed assignment: kill worker tree, auto-retry once if within `maxRetries`, else fail Ticket + Outbox notice. */
  private async failAssignment(
    a: AssignmentRow,
    reason: string,
    terminalStatus: 'failed' | 'timed_out' | 'killed',
    ts: number
  ): Promise<'retried' | 'failed'> {
    const db = this.deps.getDb();
    if (!db) return 'failed';

    // Always kill the full process tree before re-dispatching (prevents zombie workers).
    try { await this.deps.killWorkerTree?.(a.workerId, a); } catch { /* best-effort */ }

    db.prepare('UPDATE assignments SET status = ?, ended_at = ?, fail_reason = ? WHERE id = ?')
      .run(terminalStatus, ts, reason, a.id);

    const ticket = this.deps.router.getTicket(a.ticketId);
    if (!ticket) return 'failed';

    // ADR-005: Auto-retry once on a fresh worktree if attempt <= maxRetries.
    if (a.attempt <= ticket.maxRetries) {
      const redisp = await this.deps.router.redispatchTicket(ticket.id, {
        reason,
        previousBranch: a.worktreePath,
        now: ts
      });
      if (redisp.ok && redisp.assignment) {
        this.deps.onAlert?.({
          kind: 'auto_retried',
          ticketId: ticket.id,
          assignmentId: a.id,
          workerId: a.workerId,
          attempt: a.attempt,
          reason,
          nextAssignmentId: redisp.assignment.id
        });
        return 'retried';
      }
    }

    // Retries exhausted -> mark Ticket failed, clear thread subscription, enqueue failure notice in Outbox.
    const thread = ticket.threadId ? this.deps.router.getThread(ticket.threadId) : null;
    const channel: SuperAgentChannel = thread?.channel ?? ticket.channel ?? 'cli';
    const externalRef = thread?.externalRef ?? ticket.id;

    db.transaction(() => {
      db.prepare("UPDATE tickets SET status = 'failed', last_error = ?, updated_at = ? WHERE id = ?")
        .run(reason, ts, ticket.id);
      if (thread && thread.activeAssignmentId === a.id) {
        db.prepare('UPDATE threads SET subscribed_worker_id = NULL, active_assignment_id = NULL, updated_at = ? WHERE thread_id = ?')
          .run(ts, thread.threadId);
      }
      this.deps.outbox.enqueue({
        channel,
        threadId: ticket.threadId,
        externalRef,
        ticketId: ticket.id,
        assignmentId: a.id,
        dedupeKey: `watchdog-fail:${ticket.id}`,
        body: `Task ${ticket.id} (${ticket.title}) failed after ${a.attempt} attempt(s): ${reason}. Please inspect in Attention or retry.`,
        now: ts
      });
    })();

    if (!this.deps.isPaused?.()) {
      void this.deps.outbox.drainDue(ts);
    }

    this.deps.onAlert?.({
      kind: 'failed',
      ticketId: ticket.id,
      assignmentId: a.id,
      workerId: a.workerId,
      attempt: a.attempt,
      reason
    });
    return 'failed';
  }
}
