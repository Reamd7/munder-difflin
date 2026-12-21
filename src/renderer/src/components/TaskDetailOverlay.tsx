import { useCallback, useEffect, useRef, useState } from 'react';
import { useStore } from '@/store/store';
import type { TicketDetailView } from '@shared/superagent';
import { TaskDetail, parseTasks, type HiveTask } from './TasksKanban';

/**
 * App-wide host for the task detail: whoever calls store.openTaskDetail(id) —
 * a kanban card, the sticky note on an agent's strip card, a floor prop —
 * gets the SAME big overlay rendered over the office floor. Keeps its own
 * 5s ledger poll so an open detail stays fresh while the god edits cards.
 */

const POLL_MS = 5000;

export function TaskDetailOverlay() {
  const taskDetailId = useStore((s) => s.taskDetailId);
  const closeTaskDetail = useStore((s) => s.closeTaskDetail);
  const agents = useStore((s) => s.agents);
  const restorable = useStore((s) => s.restorableAgents);
  const [tasks, setTasks] = useState<HiveTask[]>([]);
  const [saDetail, setSaDetail] = useState<TicketDetailView | null>(null);
  const timer = useRef<ReturnType<typeof setInterval> | null>(null);

  const refresh = useCallback(async () => {
    // parseTasks NORMALIZES (the ledger is a hand-written file; cards may lack
    // dependsOn/priority/etc.) — a raw card without dependsOn crashed the
    // detail once. Never feed TaskDetail unparsed ledger entries.
    try { setTasks(parseTasks(await window.cth.hiveTasks())); } catch { /* keep last good */ }
    if (taskDetailId) {
      try { setSaDetail(await window.cth.superagentTicketDetail(taskDetailId)); } catch { setSaDetail(null); }
    }
  }, [taskDetailId]);

  useEffect(() => {
    if (!taskDetailId) return;
    void refresh();
    timer.current = setInterval(() => { void refresh(); }, POLL_MS);
    return () => { if (timer.current) clearInterval(timer.current); };
  }, [taskDetailId, refresh]);

  if (!taskDetailId) return null;
  const hiveTask = tasks.find((t) => t.id === taskDetailId);
  const task: HiveTask | undefined = hiveTask ?? (saDetail ? {
    id: saDetail.ticket.id,
    title: saDetail.ticket.title,
    description: saDetail.ticket.body,
    status: saDetail.ticket.status === 'assigned' ? 'doing'
      : saDetail.ticket.status === 'done' || saDetail.ticket.status === 'cancelled' ? 'done'
      : saDetail.ticket.status === 'blocked' || saDetail.ticket.status === 'failed' ? 'blocked'
      : 'todo',
    dependsOn: [],
    priority: saDetail.ticket.priority,
    createdAt: new Date(saDetail.ticket.createdAt).toISOString(),
    result: saDetail.ticket.resultSummary ?? undefined
  } : undefined);
  if (!task) return null;

  const nameFor = (id?: string): string | undefined =>
    id ? (agents.find((a) => a.id === id)?.name ?? restorable.find((a) => a.id === id)?.name ?? id) : undefined;

  // Moving a card writes ONE field. Operate on the RAW ledger (the same pattern
  // as TasksKanban.dismissTask), never on the display-parsed state: parseTasks
  // NORMALIZES, so re-serializing it turns a hand-written `priority: "high"`
  // into the number 3 and grafts `dependsOn: []` onto a card that spells the key
  // `deps`. Those are real values, so they survive the merge in hive.writeTasks
  // and land on disk — a status change quietly rewriting the god's cards.
  const move = async (status: HiveTask['status']) => {
    const next = tasks.map((t) => (t.id === task.id ? { ...t, status } : t));
    setTasks(next); // optimistic
    try {
      const result = await window.cth.hivePatchTask(task.id, { status });
      if (!result.ok) void refresh();
    } catch { void refresh(); }
  };

  const assign = () => {
    // Route through the Command Center's dispatch box (which mails the god —
    // the human never writes into a worker's inbox directly).
    const st = useStore.getState();
    const god = st.agents.find((a) => a.isGod);
    if (god) st.select(god.id);
    const desc = task.description?.trim() ? task.description.trim() : '(no description)';
    st.requestDispatchSeed(`Task: ${task.title}\nContext: ${desc}\n`);
    st.requestCommandCenterTab('floor');
    closeTaskDetail();
  };

  const redispatch = async () => {
    if (!saDetail) return;
    await window.cth.superagentRedispatchTicket(saDetail.ticket.id, { reason: 'Manual retry from Ticket detail' });
    void refresh();
  };

  return (
    <TaskDetail
      task={task}
      all={tasks}
      assigneeName={nameFor(task.assignee)}
      nameFor={nameFor}
      onOpenTask={(id) => useStore.getState().openTaskDetail(id)}
      superagentDetail={saDetail}
      onRedispatch={saDetail ? () => void redispatch() : undefined}
      onRefreshSuperagent={saDetail ? () => void refresh() : undefined}
      onMove={(s) => void move(s)}
      onAssign={assign}
      onClose={closeTaskDetail}
    />
  );
}
