import { useEffect, useState, useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import type { WatchdogAssignmentView } from '@shared/superagent';
import { PixelButton } from './PixelButton';
import { useStore } from '@/store/store';

/**
 * WORKERS — live god-triggered ephemeral Slack workers (the Phase-1 spawn loop):
 * fresh isolated worktree → does a job → replies in-thread → safe teardown. This
 * tab reads main's `liveWorkers` map (via workers:list) so a human can SEE what's
 * running and stop one by hand; it also surfaces worktrees PRESERVED at teardown
 * (held until their work integrates, then auto-GC'd) so nothing silently piles up.
 */

// Types flow from main's `workers:list` handler via the typed `window.cth` global
// (declared in preload/index.d.ts) — derived here so there's no cross-package import.
type WorkersData = Awaited<ReturnType<typeof window.cth.listWorkers>>;
type WorkerSnapshot = WorkersData['live'][number];
type PreservedWorktreeSnapshot = WorkersData['preserved'][number];

const POLL_MS = 2000;

function relAge(ms: number): string {
  if (ms < 1000) return '0s';
  const s = Math.round(ms / 1000);
  if (s < 90) return `${s}s`;
  const m = Math.round(s / 60);
  if (m < 90) return `${m}m`;
  const h = Math.round(m / 60);
  return h < 48 ? `${h}h` : `${Math.round(h / 24)}d`;
}

function fmtTokens(n: number): string {
  if (n < 1000) return String(n);
  if (n < 1_000_000) return `${(n / 1000).toFixed(n < 10_000 ? 1 : 0)}k`;
  return `${(n / 1_000_000).toFixed(2)}M`;
}

const card: React.CSSProperties = {
  background: 'var(--cth-paper-100)', boxShadow: 'inset 0 0 0 1px var(--cth-ink-100)',
  padding: '10px 12px', display: 'flex', flexDirection: 'column', gap: 6
};
const metaRow: React.CSSProperties = {
  display: 'flex', flexWrap: 'wrap', gap: '4px 14px', fontFamily: 'var(--cth-font-mono)',
  fontSize: 'var(--cth-text-sm)', color: 'var(--cth-ink-700)'
};
const sectionHead: React.CSSProperties = {
  fontFamily: 'var(--cth-font-ui)', fontSize: 'var(--cth-text-base)', fontWeight: 700, textTransform: 'uppercase',
  letterSpacing: 0.5, color: 'var(--cth-ink-900)', margin: '2px 0'
};

function StatusBadge({ w }: { w: WorkerSnapshot }) {
  const { t } = useTranslation();
  const releasing = w.status === 'releasing';
  return (
    <span style={{
      fontFamily: 'var(--cth-font-mono)', fontSize: 'var(--cth-text-xs)', padding: '1px 6px',
      textTransform: 'uppercase', letterSpacing: 0.5,
      color: releasing ? 'var(--cth-paper-100)' : 'var(--cth-ink-900)',
      background: releasing ? 'var(--cth-ink-700)' : 'var(--cth-green, #2f8f4e)',
      boxShadow: releasing ? 'none' : 'inset 0 0 0 1px var(--cth-ink-100)'
    }}>
      {releasing ? t('workersTab.stopping') : t('workersTab.working')}
    </span>
  );
}

export function WorkersTab() {
  const { t } = useTranslation();
  const godName = useStore((s) => s.agents.find((a) => a.isGod)?.name) ?? 'the orchestrator';
  const openTaskDetail = useStore((s) => s.openTaskDetail);
  const [data, setData] = useState<WorkersData | null>(null);
  const [assignments, setAssignments] = useState<WatchdogAssignmentView[]>([]);
  const [ticking, setTicking] = useState(false);
  const [asgnBusy, setAsgnBusy] = useState<Record<string, boolean>>({});
  const [stopping, setStopping] = useState<Record<string, boolean>>({});

  const refresh = useCallback(() => {
    window.cth.listWorkers().then(setData).catch(() => { /* main not ready */ });
    window.cth.superagentWatchdogSnapshot().then((rows) => setAssignments(Array.isArray(rows) ? rows : [])).catch(() => { /* best-effort */ });
  }, []);

  useEffect(() => {
    refresh();
    const off = window.cth.onSuperagentUpdated?.(refresh);
    const timer = setInterval(refresh, POLL_MS);
    return () => {
      if (typeof off === 'function') off();
      clearInterval(timer);
    };
  }, [refresh]);

  const tickNow = useCallback(async () => {
    setTicking(true);
    try { await window.cth.superagentWatchdogTick(); refresh(); }
    finally { setTicking(false); }
  }, [refresh]);

  const remind = useCallback(async (assignmentId: string) => {
    setAsgnBusy((b) => ({ ...b, [assignmentId]: true }));
    try { await window.cth.superagentAssignmentRemind(assignmentId); refresh(); }
    finally { setAsgnBusy((b) => { const n = { ...b }; delete n[assignmentId]; return n; }); }
  }, [refresh]);

  const failRetry = useCallback(async (assignmentId: string) => {
    setAsgnBusy((b) => ({ ...b, [assignmentId]: true }));
    try { await window.cth.superagentAssignmentFailRetry(assignmentId); refresh(); }
    finally { setAsgnBusy((b) => { const n = { ...b }; delete n[assignmentId]; return n; }); }
  }, [refresh]);

  const stop = useCallback((workerId: string) => {
    setStopping((s) => ({ ...s, [workerId]: true }));
    window.cth.stopWorker(workerId)
      .catch(() => { /* surfaced by the row vanishing or not */ })
      .finally(() => { refresh(); });
  }, [refresh]);

  const live = data?.live ?? [];
  const preserved = data?.preserved ?? [];
  const max = data?.maxWorkers ?? 4;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 14, padding: '12px 14px 16px', overflow: 'auto' }}>
      {/* Super-Agent Active Assignments & Watchdog */}
      <div>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
          <span style={sectionHead}>{t('superagent.watchdog.title')}</span>
          <PixelButton size="sm" variant="secondary" disabled={ticking} onClick={() => void tickNow()}>
            {t('superagent.watchdog.tickNow')}
          </PixelButton>
        </div>
        {assignments.length === 0 ? (
          <div style={{ ...card, marginTop: 6, color: 'var(--cth-ink-700)', fontFamily: 'var(--cth-font-ui)', fontSize: 'var(--cth-text-base)' }}>
            {t('superagent.watchdog.noneActive')}
          </div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginTop: 6 }}>
            {assignments.map((a) => {
              const bg = a.health === 'stalled' ? 'var(--cth-lemon-light)'
                : a.health === 'failed' ? 'var(--cth-coral-light)'
                : a.health === 'exempt' ? 'var(--cth-sky-light)'
                : 'var(--cth-mint-light)';
              const badgeLabel = a.health === 'stalled'
                ? t('superagent.watchdog.stalled', { n: a.stallNudges, max: a.maxNudges })
                : a.health === 'exempt'
                ? t(`superagent.watchdog.exempt_${a.exemptReason ?? 'active_turn'}`, t('superagent.watchdog.exempt'))
                : a.health === 'failed'
                ? t('superagent.watchdog.failed')
                : t('superagent.watchdog.healthy');
              return (
                <div key={a.assignmentId} style={card}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                    <span style={{
                      fontFamily: 'var(--cth-font-mono)', fontSize: 'var(--cth-text-xs)', padding: '1px 6px',
                      background: bg, color: 'var(--cth-ink-900)', boxShadow: 'inset 0 0 0 1px var(--cth-ink-300)'
                    }}>{badgeLabel}</span>
                    <button
                      type="button"
                      onClick={() => openTaskDetail(a.ticketId)}
                      style={{
                        border: 'none', background: 'transparent', cursor: 'pointer', padding: 0,
                        fontFamily: 'var(--cth-font-mono)', fontSize: 'var(--cth-text-sm)', fontWeight: 700, color: 'var(--cth-ink-900)',
                        textDecoration: 'underline'
                      }}
                    >
                      {a.ticketId} · {t('superagent.ticketDetail.attempt', { n: a.attempt })}
                    </button>
                    {a.channel && (
                      <span style={{ fontFamily: 'var(--cth-font-label)', fontSize: 'var(--cth-text-xs)', padding: '1px 4px', background: 'var(--cth-cream-200)', color: 'var(--cth-ink-700)' }}>
                        {a.channel.toUpperCase()}
                      </span>
                    )}
                    <div style={{ display: 'flex', gap: 4, marginLeft: 'auto' }}>
                      <PixelButton size="sm" variant="secondary" disabled={!!asgnBusy[a.assignmentId]} onClick={() => void remind(a.assignmentId)}>
                        {t('superagent.watchdog.remind')}
                      </PixelButton>
                      <PixelButton size="sm" variant="destructive" disabled={!!asgnBusy[a.assignmentId]} onClick={() => void failRetry(a.assignmentId)}>
                        {t('superagent.watchdog.failRetry')}
                      </PixelButton>
                    </div>
                  </div>
                  <div style={{ fontFamily: 'var(--cth-font-ui)', fontSize: 'var(--cth-text-base)', color: 'var(--cth-ink-900)' }}>{a.ticketTitle}</div>
                  <div style={metaRow}>
                    <span>{a.workerId}</span>
                    {a.engine && <span>{a.engine}</span>}
                    <span>{t('superagent.watchdog.silent', { age: relAge(a.silentMs) })}</span>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      <div>
        <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between' }}>
          <span style={sectionHead}>{t('workersTab.liveWorkers')}</span>
          <span style={{ fontFamily: 'var(--cth-font-mono)', fontSize: 'var(--cth-text-sm)', color: 'var(--cth-ink-700)' }}>
            {live.length} / {max}
          </span>
        </div>
        <p style={{ fontFamily: 'var(--cth-font-ui)', fontSize: 'var(--cth-text-sm)', color: 'var(--cth-ink-700)', margin: '2px 0 8px' }}>
          {t('workersTab.liveIntro', { godName })}
        </p>

        {live.length === 0 ? (
          <div style={{ ...card, color: 'var(--cth-ink-700)', fontFamily: 'var(--cth-font-ui)', fontSize: 'var(--cth-text-base)' }}>
            {t('workersTab.noneRunning')}
          </div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            {live.map((w) => (
              <div key={w.workerId} style={card}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, justifyContent: 'space-between' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
                    <StatusBadge w={w} />
                    <span style={{
                      fontFamily: 'var(--cth-font-ui)', fontSize: 'var(--cth-text-base)', fontWeight: 600, color: 'var(--cth-ink-900)',
                      whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis'
                    }}>{w.name}</span>
                    {w.hasSlack && (
                      <span title={t('workersTab.repliesToSlack')} style={{
                        fontFamily: 'var(--cth-font-mono)', fontSize: 'var(--cth-text-xs)', color: 'var(--cth-ink-700)',
                        boxShadow: 'inset 0 0 0 1px var(--cth-ink-100)', padding: '0 5px'
                      }}>slack</span>
                    )}
                  </div>
                  <PixelButton
                    onClick={() => stop(w.workerId)}
                    disabled={w.releasing || !!stopping[w.workerId]}
                  >
                    {w.releasing || stopping[w.workerId] ? t('workersTab.stoppingEllipsis') : t('workersTab.stop')}
                  </PixelButton>
                </div>
                <div style={metaRow}>
                  <span title={t('workersTab.workerIdTitle')}>{w.workerId}</span>
                  <span title={t('workersTab.baseBranchTitle')}>{t('workersTab.base', { branch: w.baseBranch })}</span>
                  <span title={t('workersTab.upSinceTitle')}>{t('workersTab.up', { age: relAge(w.ageMs) })}</span>
                  <span title={t('workersTab.idleTitle')}>
                    {w.idleMs === null ? t('workersTab.ptyGone') : t('workersTab.idle', { age: relAge(w.idleMs) })}
                  </span>
                  <span title={t('workersTab.tokensTitle')}>
                    {t('workersTab.tokens', { value: fmtTokens(w.tokensUsed) })}{w.tokenCap !== null ? ` / ${fmtTokens(w.tokenCap)}` : ` · ${t('workersTab.uncapped')}`}
                  </span>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {preserved.length > 0 && (
        <div>
          <span style={sectionHead}>{t('workersTab.preserved', { count: preserved.length })}</span>
          <p style={{ fontFamily: 'var(--cth-font-ui)', fontSize: 'var(--cth-text-sm)', color: 'var(--cth-ink-700)', margin: '2px 0 8px' }}>
            {t('workersTab.preservedIntro')}
          </p>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            {preserved.map((p) => (
              <div key={p.wtPath} style={card}>
                <div style={{ fontFamily: 'var(--cth-font-ui)', fontSize: 'var(--cth-text-base)', fontWeight: 600, color: 'var(--cth-ink-900)' }}>
                  {p.workerId}
                </div>
                <div style={metaRow}>
                  <span style={{ wordBreak: 'break-all' }}>{p.wtPath}</span>
                  <span>{t('workersTab.base', { branch: p.baseBranch })}</span>
                  <span>{t('workersTab.keptAgo', { age: relAge(Math.max(0, Date.now() - p.preservedAt)) })}</span>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
