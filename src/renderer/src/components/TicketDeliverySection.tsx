import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { DiffFileStat, TicketDetailView, TicketVerificationRow } from '@shared/superagent';
import { useRtl } from '@/i18n/useDirection';
import { PixelButton } from './PixelButton';

const REWORK_ENGINES = ['', 'claude', 'codex', 'agy', 'omp', 'devin', 'opencode', 'pi'] as const;

function statusTagStyle(status: DiffFileStat['status']): { label: string; bg: string } {
  if (status === 'added') return { label: 'A', bg: 'var(--cth-mint-light, #d9eed9)' };
  if (status === 'deleted') return { label: 'D', bg: 'var(--cth-coral-light, #f7d9d4)' };
  if (status === 'renamed') return { label: 'R', bg: 'var(--cth-sky-light, #d7ebf7)' };
  return { label: 'M', bg: 'var(--cth-lemon-light, #f7f0c6)' };
}

function renderUnifiedDiff(diff: string) {
  if (!diff.trim()) return null;
  const lines = diff.split(/\r?\n/);
  return (
    <pre style={{
      margin: 0,
      padding: '6px 8px',
      background: 'var(--cth-paper-100)',
      boxShadow: 'inset 0 0 0 1px var(--cth-ink-200)',
      fontFamily: 'var(--cth-font-mono)',
      fontSize: 'var(--cth-text-sm)',
      lineHeight: '15px',
      overflowX: 'auto',
      maxHeight: 280,
      overflowY: 'auto',
      whiteSpace: 'pre'
    }}>
      {lines.map((line, idx) => {
        let bg = 'transparent';
        let color = 'var(--cth-ink-900)';
        if (line.startsWith('+') && !line.startsWith('+++')) {
          bg = 'rgba(56, 161, 105, 0.16)';
          color = '#1a5d34';
        } else if (line.startsWith('-') && !line.startsWith('---')) {
          bg = 'rgba(229, 62, 62, 0.15)';
          color = '#8b1e1e';
        } else if (line.startsWith('@@')) {
          bg = 'rgba(66, 153, 225, 0.14)';
          color = '#1e4e79';
        } else if (line.startsWith('diff --git') || line.startsWith('---') || line.startsWith('+++')) {
          color = 'var(--cth-ink-500)';
        }
        return (
          <div key={idx} style={{ background: bg, color, padding: '0 2px' }}>
            {line || ' '}
          </div>
        );
      })}
    </pre>
  );
}

function VerificationRunCard({ run, defaultOpen }: { run: TicketVerificationRow; defaultOpen: boolean }) {
  const { t } = useTranslation();
  const [expandedCmds, setExpandedCmds] = useState<Record<number, boolean>>(() => {
    const init: Record<number, boolean> = {};
    if (defaultOpen) {
      run.results.forEach((r, idx) => { if (!r.ok) init[idx] = true; });
    }
    return init;
  });

  return (
    <div style={{
      background: 'var(--cth-paper-100)',
      boxShadow: run.passed ? 'inset 0 0 0 1px var(--cth-mint, #4caf50)' : 'inset 0 0 0 1px var(--cth-coral)',
      padding: 6,
      display: 'flex',
      flexDirection: 'column',
      gap: 4
    }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
        <span style={{
          fontFamily: 'var(--cth-font-label)',
          fontSize: 'var(--cth-text-xs)',
          padding: '2px 5px',
          background: run.passed ? 'var(--cth-mint-light, #d9eed9)' : 'var(--cth-coral-light, #f7d9d4)',
          color: 'var(--cth-ink-900)'
        }}>
          {run.passed ? t('superagent.delivery.verifyPassed') : t('superagent.delivery.verifyFailed')}
        </span>
        <span style={{ fontSize: 'var(--cth-text-sm)', color: 'var(--cth-ink-900)', fontFamily: 'var(--cth-font-ui)', fontWeight: 600 }}>
          {run.summary}
        </span>
        {run.remoteMachineId && (
          <span style={{
            fontFamily: 'var(--cth-font-mono)',
            fontSize: 'var(--cth-text-xs)',
            padding: '1px 4px',
            background: 'var(--cth-sky-light, #d7ebf7)',
            color: 'var(--cth-ink-700)'
          }}>
            {t('superagent.delivery.remoteBadge')}
          </span>
        )}
        <span style={{ marginLeft: 'auto', fontFamily: 'var(--cth-font-mono)', fontSize: 'var(--cth-text-xs)', color: 'var(--cth-ink-500)' }}>
          {new Date(run.createdAt).toLocaleTimeString()}
        </span>
      </div>

      {run.results.map((r, i) => {
        const open = Boolean(expandedCmds[i]);
        return (
          <div key={i} style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
            <button
              type="button"
              onClick={() => setExpandedCmds((prev) => ({ ...prev, [i]: !prev[i] }))}
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 6,
                width: '100%',
                textAlign: 'left',
                border: 'none',
                background: 'var(--cth-cream-100)',
                padding: '3px 6px',
                cursor: 'pointer',
                fontFamily: 'var(--cth-font-mono)',
                fontSize: 'var(--cth-text-sm)',
                color: 'var(--cth-ink-900)'
              }}
            >
              <span style={{ color: r.ok ? '#1a7f37' : 'var(--cth-coral)', fontWeight: 700 }}>
                {r.ok ? '✓' : '✕'}
              </span>
              <span style={{ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                $ {r.command}
              </span>
              <span style={{ fontSize: 'var(--cth-text-xs)', color: 'var(--cth-ink-500)', flexShrink: 0 }}>
                {r.maskedRejected
                  ? t('superagent.delivery.maskedRejected')
                  : r.timedOut
                    ? t('superagent.delivery.timedOut')
                    : `exit ${r.exitCode ?? '?'} · ${(r.durationMs / 1000).toFixed(1)}s`}
              </span>
              <span style={{ fontSize: 'var(--cth-text-xs)', color: 'var(--cth-ink-500)' }}>{open ? '▾' : '▸'}</span>
            </button>
            {open && (
              <pre style={{
                margin: 0,
                padding: '6px 8px',
                background: 'var(--cth-paper-200)',
                fontFamily: 'var(--cth-font-mono)',
                fontSize: 'var(--cth-text-sm)',
                lineHeight: '15px',
                color: 'var(--cth-ink-900)',
                whiteSpace: 'pre-wrap',
                wordBreak: 'break-word',
                maxHeight: 200,
                overflowY: 'auto'
              }}>
                {r.outputTail || t('superagent.delivery.noOutput')}
              </pre>
            )}
          </div>
        );
      })}
    </div>
  );
}

export function TicketDeliverySection({
  detail,
  onUpdated
}: {
  detail: TicketDetailView;
  onUpdated: () => void;
}) {
  const { t } = useTranslation();
  const rtl = useRtl();
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ ok: boolean; text: string; conflicts?: string[] } | null>(null);
  const [openFiles, setOpenFiles] = useState<Record<string, boolean>>({});
  const [showHistory, setShowHistory] = useState(false);
  const [reworkOpen, setReworkOpen] = useState(false);
  const [reworkFeedback, setReworkFeedback] = useState('');
  const [reworkEngine, setReworkEngine] = useState('');

  const ticketId = detail.ticket.id;
  const verifications = detail.verifications ?? [];
  const latestVer = verifications[0] ?? null;
  const delivery = detail.delivery ?? null;

  const runAction = async (key: string, fn: () => Promise<void>) => {
    setBusy(key);
    setNotice(null);
    try {
      await fn();
      onUpdated();
    } catch (e) {
      setNotice({ ok: false, text: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(null);
    }
  };

  const handleRerunVerify = () => runAction('verify', async () => {
    const res = await window.cth.superagentVerifyTicket(ticketId);
    if (!res.ok) {
      setNotice({ ok: false, text: res.error ?? t('superagent.delivery.verifyFailed') });
    } else if (res.verification) {
      setNotice({ ok: res.verification.passed, text: res.verification.summary });
    }
  });

  const handleRefreshDiff = () => runAction('diff', async () => {
    const res = await window.cth.superagentRefreshDelivery(ticketId);
    if (!res.ok) setNotice({ ok: false, text: res.error ?? 'Failed to refresh diff' });
  });

  const handleMergeWorktree = () => runAction('merge', async () => {
    const res = await window.cth.superagentMergeWorktree(ticketId);
    if (res.ok) {
      setNotice({
        ok: true,
        text: t('superagent.delivery.mergedSuccess', { sha: (res.mergeCommit ?? '').slice(0, 7) || 'HEAD' })
      });
    } else {
      setNotice({
        ok: false,
        text: res.error ?? t('superagent.delivery.mergeFailed'),
        conflicts: res.conflicts
      });
    }
  });

  const handleCreatePr = () => runAction('pr', async () => {
    const res = await window.cth.superagentCreatePr(ticketId);
    if (res.ok) {
      setNotice({
        ok: true,
        text: res.prUrl ? t('superagent.delivery.prCreated', { url: res.prUrl }) : t('superagent.delivery.prCreatedShort')
      });
    } else {
      setNotice({ ok: false, text: res.error ?? t('superagent.delivery.prFailed') });
    }
  });

  const handleRejectRework = () => runAction('rework', async () => {
    const fb = reworkFeedback.trim();
    if (!fb) return;
    const res = await window.cth.superagentRejectTicketRework(ticketId, {
      feedback: fb,
      engine: reworkEngine || undefined
    });
    if (res.ok) {
      setReworkFeedback('');
      setReworkOpen(false);
      setNotice({ ok: true, text: t('superagent.delivery.reworkSent') });
    } else {
      setNotice({ ok: false, text: res.error ?? t('superagent.delivery.reworkFailed') });
    }
  });

  return (
    <div style={{
      display: 'flex',
      flexDirection: 'column',
      gap: 8,
      padding: 8,
      background: 'var(--cth-paper-200)',
      boxShadow: 'inset 0 0 0 1px var(--cth-ink-300)',
      fontVariantEastAsian: 'proportional-width'
    }}>
      {/* Section Header + One-Click Acceptance Action Bar */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
        <span style={{ fontFamily: 'var(--cth-font-label)', fontSize: 'var(--cth-text-xs)', color: 'var(--cth-ink-900)' }}>
          {t('superagent.delivery.title')}
        </span>
        {delivery?.branch && (
          <span style={{
            fontFamily: 'var(--cth-font-mono)',
            fontSize: 'var(--cth-text-xs)',
            padding: '1px 5px',
            background: 'var(--cth-paper-100)',
            boxShadow: 'inset 0 0 0 1px var(--cth-ink-200)',
            color: 'var(--cth-ink-900)'
          }}>
            {delivery.branch}{delivery.baseBranch ? ` → ${delivery.baseBranch}` : ''}
          </span>
        )}
        {delivery?.isWorktree && (
          <span style={{
            fontFamily: 'var(--cth-font-label)',
            fontSize: 'var(--cth-text-xs)',
            padding: '2px 4px',
            background: 'var(--cth-lilac-light, #ece2f5)',
            color: 'var(--cth-ink-900)'
          }}>
            WORKTREE
          </span>
        )}
        {delivery?.mergedAt && (
          <span style={{
            fontFamily: 'var(--cth-font-label)',
            fontSize: 'var(--cth-text-xs)',
            padding: '2px 5px',
            background: 'var(--cth-mint-light, #d9eed9)',
            color: 'var(--cth-ink-900)'
          }}>
            {t('superagent.delivery.mergedBadge', { sha: (delivery.mergeCommit ?? '').slice(0, 7) || 'HEAD' })}
          </span>
        )}
        {delivery?.prUrl && (
          <a
            href={delivery.prUrl}
            target="_blank"
            rel="noreferrer"
            style={{
              fontFamily: 'var(--cth-font-ui)',
              fontSize: 'var(--cth-text-sm)',
              color: '#1e4e79',
              textDecoration: 'underline'
            }}
          >
            {t('superagent.delivery.openPr')}
          </a>
        )}
      </div>

      {/* Action buttons */}
      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
        <PixelButton size="sm" variant="secondary" disabled={busy !== null} onClick={() => void handleRerunVerify()}>
          {busy === 'verify' ? t('superagent.delivery.runningVerify') : t('superagent.delivery.rerunVerify')}
        </PixelButton>
        <PixelButton size="sm" variant="ghost" disabled={busy !== null} onClick={() => void handleRefreshDiff()}>
          {busy === 'diff' ? '…' : t('superagent.delivery.refreshDiff')}
        </PixelButton>
        {delivery?.isWorktree && !delivery.mergedAt && !delivery.remoteMachineId && (
          <PixelButton size="sm" variant="primary" disabled={busy !== null} onClick={() => void handleMergeWorktree()}>
            {busy === 'merge' ? '…' : t('superagent.delivery.mergeWorktree')}
          </PixelButton>
        )}
        {delivery?.branch && !delivery.remoteMachineId && (
          <PixelButton size="sm" variant="secondary" disabled={busy !== null} onClick={() => void handleCreatePr()}>
            {busy === 'pr' ? '…' : t('superagent.delivery.pushCreatePr')}
          </PixelButton>
        )}
        <PixelButton size="sm" variant="ghost" disabled={busy !== null} onClick={() => setReworkOpen((v) => !v)}>
          {t('superagent.delivery.rejectRework')}
        </PixelButton>
      </div>

      {/* Action feedback notice */}
      {notice && (
        <div style={{
          padding: '5px 8px',
          background: notice.ok ? 'var(--cth-mint-light, #d9eed9)' : 'var(--cth-coral-light, #f7d9d4)',
          boxShadow: 'inset 0 0 0 1px var(--cth-ink-300)',
          fontSize: 'var(--cth-text-sm)',
          fontFamily: 'var(--cth-font-mono)',
          color: 'var(--cth-ink-900)',
          whiteSpace: 'pre-wrap'
        }}>
          {notice.text}
          {notice.conflicts && notice.conflicts.length > 0 && (
            <div style={{ marginTop: 4 }}>
              {notice.conflicts.map((c) => <div key={c}>• {c}</div>)}
            </div>
          )}
        </div>
      )}

      {/* Inline Reject & Rework Composer */}
      {reworkOpen && (
        <div style={{
          padding: 8,
          background: 'var(--cth-paper-100)',
          boxShadow: 'inset 0 0 0 1px var(--cth-coral)',
          display: 'flex',
          flexDirection: 'column',
          gap: 6
        }}>
          <textarea
            dir={rtl ? 'auto' : undefined}
            rows={2}
            value={reworkFeedback}
            onChange={(e) => setReworkFeedback(e.target.value)}
            placeholder={t('superagent.delivery.reworkPlaceholder')}
            style={{
              width: '100%',
              boxSizing: 'border-box',
              padding: '5px 7px',
              background: 'var(--cth-paper-200)',
              border: 'none',
              boxShadow: 'inset 0 0 0 1px var(--cth-ink-300)',
              fontFamily: 'var(--cth-font-mono)',
              fontSize: 'var(--cth-text-base)',
              color: 'var(--cth-ink-900)',
              resize: 'vertical'
            }}
          />
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
            <select
              value={reworkEngine}
              onChange={(e) => setReworkEngine(e.target.value)}
              style={{
                padding: '3px 6px',
                background: 'var(--cth-paper-200)',
                border: 'none',
                boxShadow: 'inset 0 0 0 1px var(--cth-ink-300)',
                fontFamily: 'var(--cth-font-ui)',
                fontSize: 'var(--cth-text-sm)',
                color: 'var(--cth-ink-900)'
              }}
            >
              {REWORK_ENGINES.map((eng) => (
                <option key={eng || 'keep'} value={eng}>
                  {eng ? eng : t('superagent.delivery.keepWorker')}
                </option>
              ))}
            </select>
            <PixelButton
              size="sm"
              variant="primary"
              disabled={!reworkFeedback.trim() || busy !== null}
              onClick={() => void handleRejectRework()}
            >
              {t('superagent.delivery.sendRework')}
            </PixelButton>
            <PixelButton size="sm" variant="ghost" onClick={() => setReworkOpen(false)}>
              {t('common.cancel')}
            </PixelButton>
          </div>
        </div>
      )}

      {/* Verify-on-Stop Results */}
      {latestVer ? (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
          <VerificationRunCard run={latestVer} defaultOpen={!latestVer.passed} />
          {verifications.length > 1 && (
            <button
              type="button"
              onClick={() => setShowHistory((v) => !v)}
              style={{
                alignSelf: 'flex-start',
                border: 'none',
                background: 'transparent',
                padding: 0,
                cursor: 'pointer',
                fontFamily: 'var(--cth-font-label)',
                fontSize: 'var(--cth-text-xs)',
                color: 'var(--cth-ink-500)',
                textDecoration: 'underline'
              }}
            >
              {showHistory
                ? t('superagent.delivery.hideHistory')
                : t('superagent.delivery.showHistory', { count: verifications.length - 1 })}
            </button>
          )}
          {showHistory && verifications.slice(1).map((run) => (
            <VerificationRunCard key={run.id} run={run} defaultOpen={false} />
          ))}
        </div>
      ) : (
        <div style={{ fontSize: 'var(--cth-text-sm)', color: 'var(--cth-ink-500)', fontFamily: 'var(--cth-font-mono)' }}>
          {t('superagent.delivery.noVerifyYet')}
        </div>
      )}

      {/* Changed Files & Unified Diff Viewer */}
      {delivery && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <span style={{ fontFamily: 'var(--cth-font-label)', fontSize: 'var(--cth-text-xs)', color: 'var(--cth-ink-500)' }}>
              {t('superagent.delivery.diffTitle', { count: delivery.files.length })}
            </span>
            <span style={{ fontFamily: 'var(--cth-font-mono)', fontSize: 'var(--cth-text-sm)', color: '#1a7f37' }}>
              +{delivery.totalAdditions}
            </span>
            <span style={{ fontFamily: 'var(--cth-font-mono)', fontSize: 'var(--cth-text-sm)', color: 'var(--cth-coral)' }}>
              -{delivery.totalDeletions}
            </span>
            {delivery.aheadCount > 0 && (
              <span style={{ fontFamily: 'var(--cth-font-mono)', fontSize: 'var(--cth-text-xs)', color: 'var(--cth-ink-500)' }}>
                {t('superagent.delivery.commitsAhead', { count: delivery.aheadCount })}
              </span>
            )}
            {delivery.dirty && (
              <span style={{ fontFamily: 'var(--cth-font-mono)', fontSize: 'var(--cth-text-xs)', color: 'var(--cth-ink-500)' }}>
                ({t('superagent.delivery.uncommitted')})
              </span>
            )}
          </div>

          {delivery.files.length === 0 ? (
            <div style={{ fontSize: 'var(--cth-text-sm)', color: 'var(--cth-ink-500)', fontFamily: 'var(--cth-font-mono)' }}>
              {t('superagent.delivery.noChanges')}
            </div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
              {delivery.files.map((f) => {
                const open = Boolean(openFiles[f.path]);
                const tag = statusTagStyle(f.status);
                return (
                  <div key={f.path} style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                    <button
                      type="button"
                      onClick={() => setOpenFiles((prev) => ({ ...prev, [f.path]: !prev[f.path] }))}
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        gap: 6,
                        width: '100%',
                        textAlign: 'left',
                        border: 'none',
                        padding: '4px 6px',
                        cursor: 'pointer',
                        background: 'var(--cth-paper-100)',
                        boxShadow: 'inset 0 0 0 1px var(--cth-ink-100)',
                        fontFamily: 'var(--cth-font-mono)',
                        fontSize: 'var(--cth-text-sm)',
                        color: 'var(--cth-ink-900)'
                      }}
                    >
                      <span style={{
                        fontFamily: 'var(--cth-font-label)',
                        fontSize: 'var(--cth-text-xs)',
                        padding: '1px 4px',
                        background: tag.bg,
                        color: 'var(--cth-ink-900)'
                      }}>
                        {tag.label}
                      </span>
                      <span style={{ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                        {f.oldPath ? `${f.oldPath} → ${f.path}` : f.path}
                      </span>
                      <span style={{ color: '#1a7f37', fontSize: 'var(--cth-text-xs)' }}>+{f.additions}</span>
                      <span style={{ color: 'var(--cth-coral)', fontSize: 'var(--cth-text-xs)' }}>-{f.deletions}</span>
                      <span style={{ color: 'var(--cth-ink-500)', fontSize: 'var(--cth-text-xs)' }}>{open ? '▾' : '▸'}</span>
                    </button>
                    {open && renderUnifiedDiff(f.diff)}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
