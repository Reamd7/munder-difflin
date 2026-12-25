import { useCallback, useEffect, useState, type CSSProperties } from 'react';
import { useTranslation } from 'react-i18next';
import { PixelButton } from '../PixelButton';
import { PtyTerminalView } from '../PtyTerminalView';
import { resetTerminal } from '../terminalPool';
import type { HiveDepartment } from '@shared/orgHierarchy';

const CARD_STYLE: CSSProperties = {
  padding: 8,
  background: 'var(--cth-paper-100)',
  boxShadow: 'inset 0 0 0 1px var(--cth-ink-300)',
  display: 'flex',
  flexDirection: 'column',
  gap: 6
};

const INPUT_STYLE: CSSProperties = {
  padding: '3px 6px',
  background: 'var(--cth-paper-100)',
  border: 'none',
  boxShadow: 'inset 0 0 0 1px var(--cth-ink-300)',
  fontFamily: 'var(--cth-font-ui)',
  fontSize: 'var(--cth-text-xs)',
  color: 'var(--cth-ink-900)'
};

type OverviewRes = Awaited<ReturnType<typeof window.cth.rsiGetOverview>>;
type OverviewData = Extract<OverviewRes, { ok: true }>['overview'];
type RuntimeRes = Awaited<ReturnType<typeof window.cth.rsiListWorkerRuntimes>>;
type WorkerRuntimeInfo = Extract<RuntimeRes, { ok: true }>['runtimes'][number];

export interface RsiLeadDashboardProps {
  department: HiveDepartment;
}

/**
 * Department Lead's dedicated RSI Canary Control Plane Dashboard.
 * ONLY rendered when `department.executionMode === 'rsi_canary'`.
 * Hosts live embedded PTY terminals for department-private persistent RSI employees
 * (completely hidden from God & global Floor), task dispatch + ASI harvest, global shared
 * Worktree pool (mount rw/ro & unmount), Episodes + manual evolution trigger, DGM lineage
 * bundles, HITL queue, SIM ledger, and OrgAdvisor proposals.
 */
export function RsiLeadDashboard({ department }: RsiLeadDashboardProps) {
  const { t } = useTranslation();
  const [overview, setOverview] = useState<OverviewData | null>(null);
  const [runtimes, setRuntimes] = useState<Record<string, WorkerRuntimeInfo>>({});
  const [selectedWorkerId, setSelectedWorkerId] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ bad?: boolean; text: string } | null>(null);

  // Create private persistent RSI employee form (synced to department's allowed nodes/providers)
  const [archInput, setArchInput] = useState('');
  const [nameInput, setNameInput] = useState('');
  const [nodeInput, setNodeInput] = useState(department.rsiCanary?.computePool.allowedNodeIds[0] ?? 'local');
  const [providerInput, setProviderInput] = useState(department.rsiCanary?.computePool.allowedProviders?.[0] ?? 'claude');

  // Task dispatch form for selected private worker
  const [taskIdInput, setTaskIdInput] = useState('T-1');
  const [taskTitleInput, setTaskTitleInput] = useState('');
  const [taskObjectiveInput, setTaskObjectiveInput] = useState('');
  const [taskRepoId, setTaskRepoId] = useState(department.rsiCanary?.repoMatrix[0]?.repoId ?? '');
  const [taskAccess, setTaskAccess] = useState<'rw' | 'ro'>('rw');
  const [taskDeterminism, setTaskDeterminism] = useState<'deterministic_local' | 'open_interactive'>('deterministic_local');
  const [taskProvenance, setTaskProvenance] = useState<'trusted_human' | 'untrusted_external'>('trusted_human');
  const [mergeEditEpId, setMergeEditEpId] = useState<string | null>(null);
  const [mergeEditLines, setMergeEditLines] = useState('15');

  // Worktree manual mount controls (1 Writer + N Readers)
  const [mountWorkerId, setMountWorkerId] = useState('');
  const [mountRepoId, setMountRepoId] = useState(department.rsiCanary?.repoMatrix[0]?.repoId ?? '');
  const [mountTaskId, setMountTaskId] = useState('T-1');
  const [mountAccess, setMountAccess] = useState<'rw' | 'ro'>('ro');

  // Stable reload callback (does NOT re-trigger on worker/repo selection changes!)
  const reload = useCallback(async () => {
    if (!window.cth.rsiGetOverview) return;
    setLoading(true);
    try {
      const [res, rtRes] = await Promise.all([
        window.cth.rsiGetOverview(department.id),
        window.cth.rsiListWorkerRuntimes?.(department.id)
      ]);
      if (res.ok) {
        setOverview(res.overview);
        const firstNode = res.overview.computePool.allowedNodeIds[0] ?? 'local';
        const firstProv = res.overview.computePool.allowedProviders?.[0] ?? 'claude';
        const firstRepo = res.overview.repoMatrix[0]?.repoId ?? '';
        setNodeInput((cur) => (res.overview.computePool.allowedNodeIds.includes(cur) ? cur : firstNode));
        setProviderInput((cur) => ((res.overview.computePool.allowedProviders ?? ['claude']).includes(cur) ? cur : firstProv));
        setTaskRepoId((cur) => (cur && res.overview.repoMatrix.some((r) => r.repoId === cur) ? cur : firstRepo));
        setMountRepoId((cur) => (cur && res.overview.repoMatrix.some((r) => r.repoId === cur) ? cur : firstRepo));
        setSelectedWorkerId((cur) => (cur && res.overview.workers.some((w) => w.id === cur) ? cur : (res.overview.workers[0]?.id ?? null)));
        setMountWorkerId((cur) => (cur && res.overview.workers.some((w) => w.id === cur) ? cur : (res.overview.workers[0]?.id ?? '')));
      } else {
        setNotice({ bad: true, text: res.error });
      }
      if (rtRes && rtRes.ok) {
        setRuntimes(Object.fromEntries(rtRes.runtimes.map((r) => [r.workerId, r])));
      }
    } finally {
      setLoading(false);
    }
  }, [department.id]);

  useEffect(() => {
    void reload();
  }, [reload]);

  // Subscribe to main's `rsi:runtimeChanged` so natural PTY exits update UI immediately
  useEffect(() => {
    const unsub = window.cth.onRsiRuntimeChanged?.((ev) => {
      if (ev.departmentId === department.id) {
        void reload();
      }
    });
    return () => { unsub?.(); };
  }, [department.id, reload]);

  const runAction = async (fn: () => Promise<{ ok: boolean; error?: string }>, successText: string): Promise<boolean> => {
    if (busy) return false;
    setBusy(true);
    setNotice(null);
    try {
      const res = await fn();
      if (!res.ok) {
        setNotice({ bad: true, text: res.error ?? 'Operation failed' });
        return false;
      }
      setNotice({ text: successText });
      await reload();
      return true;
    } catch (err) {
      setNotice({ bad: true, text: err instanceof Error ? err.message : String(err) });
      return false;
    } finally {
      setBusy(false);
    }
  };

  if (!overview) {
    return (
      <div style={{ padding: 12, fontSize: 'var(--cth-text-xs)', color: 'var(--cth-ink-600)' }}>
        {loading ? t('rsiCanary.loading') : (notice?.text || t('rsiCanary.notInitialized'))}
        <div style={{ marginTop: 8 }}>
          <PixelButton size="sm" variant="primary" disabled={busy} onClick={() => { void runAction(() => window.cth.rsiBootstrapDepartment(department.id), t('rsiCanary.bootstrapped')); }}>
            {t('rsiCanary.bootstrapBtn')}
          </PixelButton>
        </div>
      </div>
    );
  }

  const selectedWorker = overview.workers.find((w) => w.id === selectedWorkerId) ?? overview.workers[0] ?? null;
  const selectedRuntime = selectedWorker ? runtimes[selectedWorker.id] : null;

  const handleCompleteTask = async (workerId: string) => {
    if (busy) return;
    setBusy(true);
    setNotice(null);
    try {
      const res = await window.cth.rsiCompleteActiveTask(department.id, workerId, { runExternalVerify: true, autoEvolve: true });
      if (!res.ok) {
        setNotice({ bad: true, text: res.error ?? 'Failed to complete episode' });
        return;
      }
      const issues: string[] = [];
      if (res.harnessIntegrity && !res.harnessIntegrity.ok) {
        issues.push(`Harness tampered (${res.harnessIntegrity.tamperedFiles.join(', ')})`);
      }
      if (res.baselineClean === false) {
        issues.push('User baseline repo is dirty!');
      }
      const evoVerdict = res.evolutionReport?.verdict;
      if (issues.length > 0) {
        setNotice({ bad: true, text: `Episode recorded with gate violations: ${issues.join(' · ')}` });
      } else {
        const suffix = evoVerdict ? ` · evolution=${evoVerdict}` : '';
        setNotice({ text: `${t('rsiCanary.taskCompleted')}${suffix}` });
      }
      await reload();
    } catch (err) {
      setNotice({ bad: true, text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div style={{
      flex: 1, minHeight: 0, overflowY: 'auto',
      display: 'flex', flexDirection: 'column', gap: 10, padding: 10,
      background: 'var(--cth-paper-200)', boxShadow: 'inset 0 0 0 1px var(--cth-ink-300)'
    }}>
      {/* Top Status & Control Strip */}
      <div style={CARD_STYLE}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <span style={{ fontFamily: 'var(--cth-font-label)', fontSize: 'var(--cth-text-sm)', color: 'var(--cth-ink-900)' }}>
            ⚗ {overview.departmentName} · RSI Canary
          </span>
          <span style={{ padding: '1px 5px', background: 'var(--cth-lemon)', boxShadow: 'inset 0 0 0 1px var(--cth-ink-300)', fontFamily: 'var(--cth-font-mono)', fontSize: '10px' }}>
            {overview.autonomyLevel}
          </span>
          <span style={{ fontFamily: 'var(--cth-font-mono)', fontSize: '10px', color: 'var(--cth-ink-700)' }}>
            {t('rsiCanary.slotsUsage', { active: overview.activeWorkingCount, max: overview.computePool.maxConcurrentWorkers })}
          </span>
          <span style={{ fontFamily: 'var(--cth-font-mono)', fontSize: '10px', color: 'var(--cth-ink-700)' }}>
            bundle: {overview.activeBundle.sha.slice(0, 12)} (Pareto #{overview.activeBundle.paretoRank})
          </span>
          <div style={{ marginLeft: 'auto', display: 'flex', gap: 6, flexWrap: 'wrap' }}>
            <PixelButton size="sm" variant="secondary" disabled={busy} onClick={() => { void reload(); }}>
              {t('rsiCanary.refreshBtn')}
            </PixelButton>
            <PixelButton size="sm" variant="secondary" disabled={busy} onClick={() => { void runAction(() => window.cth.rsiAnalyzeOrg(department.id), t('rsiCanary.orgAnalyzed')); }}>
              {t('rsiCanary.analyzeOrgBtn')}
            </PixelButton>
            <PixelButton size="sm" variant="secondary" disabled={busy} onClick={() => { void runAction(() => window.cth.rsiPruneAssets(department.id), t('rsiCanary.assetsPruned')); }}>
              {t('rsiCanary.pruneBtn')}
            </PixelButton>
            {overview.activeBundle.sha !== 'genesis' && (
              <PixelButton
                size="sm"
                variant="ghost"
                disabled={busy}
                onClick={() => { void runAction(() => window.cth.rsiRollbackBundle(department.id, overview.activeBundle.sha), t('rsiCanary.rolledBack')); }}
              >
                {t('rsiCanary.rollbackBtn')}
              </PixelButton>
            )}
          </div>
        </div>
        <div style={{ fontFamily: 'var(--cth-font-mono)', fontSize: '10px', color: 'var(--cth-ink-500)' }}>
          lead-workspace: {overview.leadWorkspaceDir} · nodes: [{overview.computePool.allowedNodeIds.join(', ')}] · repos: {overview.repoMatrix.map((r) => r.repoId).join(', ')}
        </div>
        {notice && (
          <div style={{ fontSize: 'var(--cth-text-xs)', color: notice.bad ? 'var(--cth-status-blocked)' : 'var(--cth-ink-700)' }}>
            {notice.text}
          </div>
        )}
      </div>

      {/* Department-Private Persistent RSI Employees (Hidden from God) */}
      <div style={CARD_STYLE}>
        <div style={{ fontFamily: 'var(--cth-font-label)', fontSize: 'var(--cth-text-xs)', color: 'var(--cth-ink-800)' }}>
          {t('rsiCanary.privateWorkersTitle', { count: overview.workers.length })}
        </div>
        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
          <input type="text" value={archInput} onChange={(e) => setArchInput(e.target.value)} placeholder="archetype (e.g. win-conpty)" style={{ ...INPUT_STYLE, width: 150, fontFamily: 'var(--cth-font-mono)' }} />
          <input type="text" value={nameInput} onChange={(e) => setNameInput(e.target.value)} placeholder="Display Name" style={{ ...INPUT_STYLE, width: 140 }} />
          <select value={nodeInput} onChange={(e) => setNodeInput(e.target.value)} style={INPUT_STYLE}>
            {overview.computePool.allowedNodeIds.map((n) => <option key={n} value={n}>{n}</option>)}
          </select>
          <select value={providerInput} onChange={(e) => setProviderInput(e.target.value)} style={INPUT_STYLE}>
            {(overview.computePool.allowedProviders ?? ['claude', 'codex', 'antigravity']).map((p) => (
              <option key={p} value={p}>{p}</option>
            ))}
          </select>
          <PixelButton
            size="sm"
            variant="primary"
            disabled={busy || !archInput.trim()}
            onClick={() => {
              void runAction(
                () => window.cth.rsiCreateWorker(department.id, {
                  archetypeId: archInput.trim(),
                  displayName: nameInput.trim() || archInput.trim(),
                  nodeId: nodeInput,
                  provider: providerInput
                }),
                t('rsiCanary.workerCreated')
              ).then((ok) => { if (ok) { setArchInput(''); setNameInput(''); } });
            }}
          >
            + {t('rsiCanary.createWorkerBtn')}
          </PixelButton>
        </div>

        {overview.workers.length === 0 ? (
          <div style={{ fontSize: 'var(--cth-text-xs)', color: 'var(--cth-ink-500)' }}>{t('rsiCanary.noWorkersYet')}</div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
            {overview.workers.map((w) => {
              const rt = runtimes[w.id];
              const isSelected = selectedWorker?.id === w.id;
              return (
                <div
                  key={w.id}
                  style={{
                    padding: '5px 7px',
                    background: isSelected ? 'var(--cth-sky-light)' : 'var(--cth-cream-100)',
                    boxShadow: isSelected ? 'inset 0 0 0 1px var(--cth-sky)' : 'inset 0 0 0 1px var(--cth-ink-200)',
                    display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap'
                  }}
                >
                  <button
                    type="button"
                    onClick={() => setSelectedWorkerId(w.id)}
                    style={{ border: 'none', background: 'transparent', padding: 0, cursor: 'pointer', fontFamily: 'var(--cth-font-label)', fontSize: 'var(--cth-text-xs)', color: 'var(--cth-ink-900)' }}
                  >
                    {rt?.running ? '● ' : '○ '}{w.displayName}
                  </button>
                  <span style={{ fontFamily: 'var(--cth-font-mono)', fontSize: '10px', color: 'var(--cth-ink-600)' }}>
                    [{w.archetypeId}] · {w.nodeId} · {w.provider} · {rt?.running ? 'LIVE' : w.status}
                    {w.replicaOf ? ` · replicaOf:${w.replicaOf.slice(-6)}` : ''}
                  </span>
                  <span style={{ fontFamily: 'var(--cth-font-mono)', fontSize: '10px', color: 'var(--cth-ink-700)' }}>
                    solved:{w.affinity.solvedCount} · pass:{Math.round(w.affinity.firstPassRate * 100)}% · mounts:{w.mounts.length}
                  </span>
                  <div style={{ marginLeft: 'auto', display: 'flex', gap: 4, flexWrap: 'wrap' }}>
                    {rt?.running ? (
                      <PixelButton
                        size="sm"
                        variant="ghost"
                        disabled={busy}
                        onClick={() => {
                          void runAction(() => window.cth.rsiStopWorker(department.id, w.id), t('rsiCanary.ptyStopped'));
                        }}
                      >
                        {t('rsiCanary.stopPtyBtn')}
                      </PixelButton>
                    ) : (
                      <PixelButton
                        size="sm"
                        variant="primary"
                        disabled={busy}
                        onClick={() => {
                          setSelectedWorkerId(w.id);
                          resetTerminal(`rsi-pty:${w.id}`);
                          void runAction(() => window.cth.rsiStartWorker(department.id, w.id), t('rsiCanary.ptyStarted'));
                        }}
                      >
                        {t('rsiCanary.startPtyBtn')}
                      </PixelButton>
                    )}
                    <PixelButton size="sm" variant="secondary" onClick={() => setSelectedWorkerId(w.id)}>
                      {t('rsiCanary.openTerminalBtn')}
                    </PixelButton>
                    {overview.computePool.allowedNodeIds.map((targetNode) => (
                      <PixelButton
                        key={targetNode}
                        size="sm"
                        variant="secondary"
                        disabled={busy}
                        onClick={() => {
                          void runAction(
                            () => window.cth.rsiSpawnReplica(department.id, w.id, { nodeId: targetNode }),
                            t('rsiCanary.replicaSpawned', { node: targetNode })
                          );
                        }}
                      >
                        + Replica ({targetNode})
                      </PixelButton>
                    ))}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Live Private RSI Employee Terminal + Task Dispatch & ASI Harvest */}
      {selectedWorker && (
        <div style={CARD_STYLE}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <span style={{ fontFamily: 'var(--cth-font-label)', fontSize: 'var(--cth-text-xs)', color: 'var(--cth-ink-900)' }}>
              {t('rsiCanary.liveTerminalTitle')} — {selectedWorker.displayName} ({selectedWorker.provider} · {selectedWorker.nodeId})
            </span>
            {selectedRuntime?.activeTask && (
              <span style={{ padding: '1px 5px', background: 'var(--cth-lemon)', fontFamily: 'var(--cth-font-mono)', fontSize: '10px' }}>
                {selectedRuntime.activeTask.taskId}: {selectedRuntime.activeTask.title} · steers={selectedRuntime.activeTask.humanSteerCount}
              </span>
            )}
            <div style={{ marginLeft: 'auto', display: 'flex', gap: 6 }}>
              <PixelButton
                size="sm"
                variant="primary"
                disabled={busy || (!selectedRuntime?.activeTask && !selectedRuntime?.running)}
                onClick={() => { void handleCompleteTask(selectedWorker.id); }}
              >
                {t('rsiCanary.completeTaskBtn')}
              </PixelButton>
            </div>
          </div>

          {/* Dispatch Task Bar */}
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
            <input type="text" value={taskIdInput} onChange={(e) => setTaskIdInput(e.target.value)} placeholder="T-1" style={{ ...INPUT_STYLE, width: 64, fontFamily: 'var(--cth-font-mono)' }} />
            <select value={taskRepoId} onChange={(e) => setTaskRepoId(e.target.value)} style={INPUT_STYLE}>
              {overview.repoMatrix.map((r) => <option key={r.repoId} value={r.repoId}>{r.displayName}</option>)}
            </select>
            <select value={taskAccess} onChange={(e) => setTaskAccess(e.target.value as 'rw' | 'ro')} style={INPUT_STYLE}>
              <option value="rw">rw</option>
              <option value="ro">ro</option>
            </select>
            <select value={taskDeterminism} onChange={(e) => setTaskDeterminism(e.target.value as 'deterministic_local' | 'open_interactive')} style={INPUT_STYLE}>
              <option value="deterministic_local">deterministic_local</option>
              <option value="open_interactive">open_interactive</option>
            </select>
            <select value={taskProvenance} onChange={(e) => setTaskProvenance(e.target.value as 'trusted_human' | 'untrusted_external')} style={INPUT_STYLE} title="Task signal provenance">
              <option value="trusted_human">human</option>
              <option value="untrusted_external">external</option>
            </select>
            <input type="text" value={taskTitleInput} onChange={(e) => setTaskTitleInput(e.target.value)} placeholder="Task title" style={{ ...INPUT_STYLE, width: 140 }} />
            <input type="text" value={taskObjectiveInput} onChange={(e) => setTaskObjectiveInput(e.target.value)} placeholder="Objective / prompt" style={{ ...INPUT_STYLE, flex: 1, minWidth: 150 }} />
            <PixelButton
              size="sm"
              variant="ghost"
              disabled={busy || overview.workers.length === 0}
              onClick={() => {
                void (async () => {
                  if (!window.cth.rsiRecommendWorker) return;
                  const tags = taskTitleInput.trim().split(/[\s,]+/).filter(Boolean).slice(0, 3);
                  const res = await window.cth.rsiRecommendWorker(department.id, { problemTags: tags });
                  if (!res.ok) {
                    setNotice({ bad: true, text: res.error });
                    return;
                  }
                  if (res.recommendation.worker) {
                    setSelectedWorkerId(res.recommendation.worker.id);
                  }
                  setNotice({ text: res.recommendation.reason });
                })();
              }}
            >
              Bandit Pick
            </PixelButton>
            <PixelButton
              size="sm"
              variant="secondary"
              disabled={busy || !taskObjectiveInput.trim()}
              onClick={() => {
                if (!selectedRuntime?.running) {
                  resetTerminal(`rsi-pty:${selectedWorker.id}`);
                }
                void runAction(
                  () => window.cth.rsiDispatchTask(department.id, selectedWorker.id, {
                    taskId: taskIdInput.trim() || `T-${Date.now().toString(36).slice(-3)}`,
                    title: taskTitleInput.trim() || taskObjectiveInput.trim().slice(0, 48),
                    objective: taskObjectiveInput.trim(),
                    repoId: taskRepoId || undefined,
                    access: taskAccess,
                    determinism: taskDeterminism,
                    provenance: taskProvenance
                  }),
                  t('rsiCanary.taskDispatched')
                );
              }}
            >
              {t('rsiCanary.dispatchBtn')}
            </PixelButton>
          </div>

          {selectedRuntime?.running ? (
            <div style={{ height: 300, minHeight: 240, display: 'flex', flexDirection: 'column', boxShadow: 'inset 0 0 0 1px var(--cth-ink-400)' }}>
              <PtyTerminalView
                key={selectedRuntime.ptyId}
                ptyId={selectedRuntime.ptyId}
                provider={selectedWorker.provider}
                embedded
                onUserPrompt={(text) => {
                  void window.cth.rsiRecordHumanSteer(department.id, selectedWorker.id, text, 'steer', false)
                    .then(() => window.cth.rsiListWorkerRuntimes?.(department.id))
                    .then((rtRes) => {
                      if (rtRes && rtRes.ok) {
                        setRuntimes(Object.fromEntries(rtRes.runtimes.map((r) => [r.workerId, r])));
                      }
                    })
                    .catch(() => { /* ignore */ });
                }}
              />
            </div>
          ) : (
            <div style={{ padding: 10, background: 'var(--cth-cream-100)', fontFamily: 'var(--cth-font-mono)', fontSize: '10px', color: 'var(--cth-ink-600)' }}>
              cwd: {selectedRuntime?.workspaceDir ?? '(not started)'} — Click "{t('rsiCanary.startPtyBtn')}" or "{t('rsiCanary.dispatchBtn')}" to launch the live private terminal.
            </div>
          )}
        </div>
      )}

      {/* Global Shared Worktree Pool (1 Writer + N Readers) with Mount/Unmount */}
      <div style={CARD_STYLE}>
        <div style={{ fontFamily: 'var(--cth-font-label)', fontSize: 'var(--cth-text-xs)', color: 'var(--cth-ink-800)' }}>
          {t('rsiCanary.worktreePoolTitle', { count: overview.worktrees.length })}
        </div>
        {overview.workers.length > 0 && overview.repoMatrix.length > 0 && (
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
            <select value={mountWorkerId} onChange={(e) => setMountWorkerId(e.target.value)} style={INPUT_STYLE}>
              {overview.workers.map((w) => <option key={w.id} value={w.id}>{w.displayName}</option>)}
            </select>
            <select value={mountRepoId} onChange={(e) => setMountRepoId(e.target.value)} style={INPUT_STYLE}>
              {overview.repoMatrix.map((r) => <option key={r.repoId} value={r.repoId}>{r.displayName}</option>)}
            </select>
            <input type="text" value={mountTaskId} onChange={(e) => setMountTaskId(e.target.value)} placeholder="T-1" style={{ ...INPUT_STYLE, width: 76, fontFamily: 'var(--cth-font-mono)' }} />
            <select value={mountAccess} onChange={(e) => setMountAccess(e.target.value as 'rw' | 'ro')} style={INPUT_STYLE}>
              <option value="rw">rw (Writer)</option>
              <option value="ro">ro (Reader)</option>
            </select>
            <PixelButton
              size="sm"
              variant="secondary"
              disabled={busy || !mountWorkerId || !mountRepoId}
              onClick={() => {
                void runAction(
                  () => window.cth.rsiMountWorktree(department.id, {
                    workerId: mountWorkerId,
                    repoId: mountRepoId,
                    taskId: mountTaskId.trim() || 'T-1',
                    access: mountAccess
                  }),
                  t('rsiCanary.worktreeMounted')
                );
              }}
            >
              {t('rsiCanary.mountBtn')}
            </PixelButton>
          </div>
        )}
        {overview.worktrees.length === 0 ? (
          <div style={{ fontSize: 'var(--cth-text-xs)', color: 'var(--cth-ink-500)' }}>{t('rsiCanary.noWorktreesYet')}</div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
            {overview.worktrees.map((wt) => (
              <div key={wt.id} style={{ padding: '4px 7px', background: 'var(--cth-cream-100)', boxShadow: 'inset 0 0 0 1px var(--cth-ink-200)', fontFamily: 'var(--cth-font-mono)', fontSize: '10px', display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
                <span>{wt.id}</span>
                <span>branch={wt.branch}</span>
                <span>writer={wt.writerWorkerId ?? 'none'}</span>
                <span>readers=[{wt.readerWorkerIds.join(', ') || 'none'}]</span>
                <span style={{ color: 'var(--cth-ink-500)' }}>{wt.status}</span>
                {wt.writerWorkerId && (
                  <PixelButton
                    size="sm"
                    variant="ghost"
                    disabled={busy}
                    onClick={() => {
                      void runAction(
                        () => window.cth.rsiUnmountWorktree(department.id, { worktreeId: wt.id, workerId: wt.writerWorkerId! }),
                        'Released writer lock & unmounted worktree.'
                      );
                    }}
                  >
                    Release rw
                  </PixelButton>
                )}
                {wt.readerWorkerIds.map((readerId) => (
                  <PixelButton
                    key={readerId}
                    size="sm"
                    variant="ghost"
                    disabled={busy}
                    onClick={() => {
                      void runAction(
                        () => window.cth.rsiUnmountWorktree(department.id, { worktreeId: wt.id, workerId: readerId }),
                        `Unmounted ro reader (${readerId}).`
                      );
                    }}
                  >
                    Unmount ro ({readerId.slice(-6)})
                  </PixelButton>
                ))}
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Pending HITL Approvals */}
      {overview.pendingHitl.length > 0 && (
        <div style={CARD_STYLE}>
          <div style={{ fontFamily: 'var(--cth-font-label)', fontSize: 'var(--cth-text-xs)', color: 'var(--cth-ink-900)' }}>
            {t('rsiCanary.pendingHitlTitle', { count: overview.pendingHitl.length })}
          </div>
          {overview.pendingHitl.map((item) => (
            <div key={item.id} style={{ padding: 6, background: 'var(--cth-cream-100)', boxShadow: 'inset 0 0 0 1px var(--cth-ink-300)', display: 'flex', flexDirection: 'column', gap: 4 }}>
              <div style={{ fontSize: 'var(--cth-text-xs)', color: 'var(--cth-ink-900)' }}>{item.hypothesis}</div>
              <div style={{ fontFamily: 'var(--cth-font-mono)', fontSize: '10px', color: 'var(--cth-ink-600)' }}>
                assets: {item.assetChanges.join(', ')} · episodes: {item.sourceEpisodeIds.join(', ')}
              </div>
              <div style={{ display: 'flex', gap: 6 }}>
                <PixelButton size="sm" variant="primary" disabled={busy} onClick={() => { void runAction(() => window.cth.rsiResolveHitl(department.id, item.id, 'approve'), t('rsiCanary.hitlApproved')); }}>
                  {t('rsiCanary.approveBtn')}
                </PixelButton>
                <PixelButton size="sm" variant="ghost" disabled={busy} onClick={() => { void runAction(() => window.cth.rsiResolveHitl(department.id, item.id, 'reject'), t('rsiCanary.hitlRejected')); }}>
                  {t('rsiCanary.rejectBtn')}
                </PixelButton>
              </div>
            </div>
          ))}
        </div>
      )}

      {/* OrgAdvisor Proposals */}
      {overview.orgProposals.filter((p) => p.status === 'pending').length > 0 && (
        <div style={CARD_STYLE}>
          <div style={{ fontFamily: 'var(--cth-font-label)', fontSize: 'var(--cth-text-xs)', color: 'var(--cth-ink-900)' }}>
            {t('rsiCanary.orgProposalsTitle')}
          </div>
          {overview.orgProposals.filter((p) => p.status === 'pending').map((prop) => (
            <div key={prop.id} style={{ padding: 6, background: 'var(--cth-cream-100)', boxShadow: 'inset 0 0 0 1px var(--cth-ink-300)', display: 'flex', flexDirection: 'column', gap: 4 }}>
              <div style={{ fontSize: 'var(--cth-text-xs)' }}>
                <strong>[{prop.kind}]</strong> {prop.rationale}
              </div>
              <div style={{ display: 'flex', gap: 6 }}>
                <PixelButton size="sm" variant="primary" disabled={busy} onClick={() => { void runAction(() => window.cth.rsiApplyOrgProposal(department.id, prop.id), t('rsiCanary.orgProposalApplied')); }}>
                  {t('rsiCanary.applyProposalBtn')}
                </PixelButton>
                <PixelButton size="sm" variant="ghost" disabled={busy} onClick={() => { void runAction(() => window.cth.rsiDismissOrgProposal(department.id, prop.id), t('rsiCanary.orgProposalDismissed')); }}>
                  {t('rsiCanary.dismissBtn')}
                </PixelButton>
              </div>
            </div>
          ))}
        </div>
      )}

      {/* Recent ASI Episodes + Merge-Edit Truth Feedback + Manual Evolution Trigger */}
      {overview.episodes.length > 0 && (
        <div style={CARD_STYLE}>
          <div style={{ fontFamily: 'var(--cth-font-label)', fontSize: 'var(--cth-text-xs)' }}>
            Recent ASI Episodes ({overview.episodes.length})
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 3, maxHeight: 180, overflowY: 'auto' }}>
            {overview.episodes.slice(0, 10).map((ep) => (
              <div key={ep.id} style={{ fontFamily: 'var(--cth-font-mono)', fontSize: '10px', padding: '3px 6px', background: 'var(--cth-cream-100)', display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                <span>{ep.fitness.passed ? '✓' : '✗'} {ep.taskId}</span>
                <span>{ep.archetypeId}</span>
                <span>tools={ep.fitness.toolCalls} steers={ep.fitness.humanSteers} editDiff={ep.fitness.humanEditDiffLines}</span>
                {ep.provenance === 'untrusted_external' && (
                  <span style={{ color: 'var(--cth-status-blocked)' }}>[external]</span>
                )}
                <div style={{ marginLeft: 'auto', display: 'flex', gap: 4, alignItems: 'center', flexWrap: 'wrap' }}>
                  <PixelButton
                    size="sm"
                    variant="ghost"
                    disabled={busy}
                    onClick={() => {
                      void runAction(
                        () => window.cth.rsiRecordMergeDisposition(department.id, { episodeId: ep.id, disposition: 'merged_clean', humanEditDiffLines: 0 }),
                        `Marked ${ep.taskId} merged cleanly.`
                      );
                    }}
                  >
                    Clean
                  </PixelButton>
                  {mergeEditEpId === ep.id ? (
                    <>
                      <input
                        type="number"
                        min={1}
                        value={mergeEditLines}
                        onChange={(e) => setMergeEditLines(e.target.value)}
                        style={{ ...INPUT_STYLE, width: 52, fontFamily: 'var(--cth-font-mono)' }}
                        title="Human post-submission edit lines"
                      />
                      <PixelButton
                        size="sm"
                        variant="primary"
                        disabled={busy}
                        onClick={() => {
                          const lines = Math.max(1, Number(mergeEditLines) || 1);
                          void runAction(
                            () => window.cth.rsiRecordMergeDisposition(department.id, { episodeId: ep.id, disposition: 'merged_edited', humanEditDiffLines: lines }),
                            `Recorded ${lines} human edit lines on ${ep.taskId}.`
                          ).then((ok) => { if (ok) setMergeEditEpId(null); });
                        }}
                      >
                        Save
                      </PixelButton>
                    </>
                  ) : (
                    <PixelButton size="sm" variant="ghost" disabled={busy} onClick={() => setMergeEditEpId(ep.id)}>
                      +Edits
                    </PixelButton>
                  )}
                  <PixelButton
                    size="sm"
                    variant="ghost"
                    disabled={busy}
                    onClick={() => {
                      void runAction(
                        () => window.cth.rsiRecordMergeDisposition(department.id, { episodeId: ep.id, disposition: 'reverted', humanEditDiffLines: 0 }),
                        `Marked ${ep.taskId} reverted (penalized Bandit arm).`
                      );
                    }}
                  >
                    Reverted
                  </PixelButton>
                  <PixelButton
                    size="sm"
                    variant="secondary"
                    disabled={busy}
                    onClick={() => {
                      void runAction(
                        () => window.cth.rsiRunEvolution(department.id, { episodeIds: [ep.id], repoId: overview.repoMatrix[0]?.repoId }),
                        `Ran Headless CLI Proposer on ${ep.id}.`
                      );
                    }}
                  >
                    Evolve
                  </PixelButton>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Active Shortcuts & Alita-G Tools Real Mid-Flight Telemetry */}
      {(overview.shortcuts.length > 0 || overview.tools.length > 0) && (
        <div style={CARD_STYLE}>
          <div style={{ fontFamily: 'var(--cth-font-label)', fontSize: 'var(--cth-text-xs)' }}>
            Mid-Flight Shortcuts ({overview.shortcuts.length}) &amp; Alita-G Tools ({overview.tools.length})
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 3, maxHeight: 130, overflowY: 'auto' }}>
            {overview.shortcuts.slice(0, 12).map((sc) => (
              <div key={`${sc.id}@v${sc.version}`} style={{ fontFamily: 'var(--cth-font-mono)', fontSize: '10px', padding: '2px 5px', background: 'var(--cth-cream-100)' }}>
                [SC:{sc.status}] {sc.id}@v{sc.version} · trig={sc.stats.triggered} · follow={sc.stats.followed} · saved={sc.stats.stepsSavedTotal} · acc/rej={sc.stats.humanAccepted}/{sc.stats.humanRejected}
              </div>
            ))}
            {overview.tools.slice(0, 8).map((tl) => (
              <div key={`${tl.id}@v${tl.version}`} style={{ fontFamily: 'var(--cth-font-mono)', fontSize: '10px', padding: '2px 5px', background: 'var(--cth-cream-100)' }}>
                [TOOL:{tl.kind}:{tl.status}] {tl.name}@v{tl.version} · calls={tl.stats.triggered} · ok={tl.stats.followed} · saved={tl.stats.stepsSavedTotal}
              </div>
            ))}
          </div>
        </div>
      )}

      {/* DGM Lineage Bundles + SIM Causal Ledger */}
      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
        <div style={CARD_STYLE}>
          <div style={{ fontFamily: 'var(--cth-font-label)', fontSize: 'var(--cth-text-xs)' }}>
            {t('rsiCanary.bundlesTitle', { count: overview.bundles.length })}
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 3, maxHeight: 160, overflowY: 'auto' }}>
            {overview.bundles.map((b) => (
              <div key={b.sha} style={{ fontFamily: 'var(--cth-font-mono)', fontSize: '10px', padding: '3px 5px', background: 'var(--cth-cream-100)' }}>
                {b.sha.slice(0, 10)} · rank={b.paretoRank} · {b.status} · sc={b.includedShortcuts.length} · tools={b.includedTools.length}
              </div>
            ))}
          </div>
        </div>

        <div style={CARD_STYLE}>
          <div style={{ fontFamily: 'var(--cth-font-label)', fontSize: 'var(--cth-text-xs)' }}>
            {t('rsiCanary.simLedgerTitle', { count: overview.simLedger.length })}
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 3, maxHeight: 160, overflowY: 'auto' }}>
            {overview.simLedger.length === 0 ? (
              <div style={{ fontSize: 'var(--cth-text-xs)', color: 'var(--cth-ink-500)' }}>{t('rsiCanary.noSimYet')}</div>
            ) : overview.simLedger.slice(0, 15).map((e) => (
              <div key={e.id} style={{ fontFamily: 'var(--cth-font-mono)', fontSize: '10px', padding: '3px 5px', background: 'var(--cth-cream-100)' }}>
                [{e.verdict}] {e.hypothesis.slice(0, 72)}
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}
