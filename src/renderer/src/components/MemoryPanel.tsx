import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { PixelPanel } from './PixelPanel';
import { PixelButton } from './PixelButton';
import { isComposingKey } from '@shared/imeGuard';
import { useRtl } from '@/i18n/useDirection';
import type { MemoryStats, RecallHit } from '@shared/superagent';

interface LegacyMemoryStatus {
  available: boolean;
  enabled: boolean;
  active: boolean;
  initialized: boolean;
  palacePath: string | null;
  model: 'minilm' | 'embeddinggemma';
  bin: string | null;
}

/**
 * Floating built-in memory quick search (SQLite FTS5 + CJK hybrid recall).
 * Always ready out-of-the-box without external MemPalace CLI; MemPalace is
 * surfaced as an optional vector-boost note only.
 */
export function MemoryPanel() {
  const { t } = useTranslation();
  const rtl = useRtl();
  const [open, setOpen] = useState(false);
  const [stats, setStats] = useState<MemoryStats | null>(null);
  const [legacyStatus, setLegacyStatus] = useState<LegacyMemoryStatus | null>(null);
  const [query, setQuery] = useState('');
  const [hits, setHits] = useState<RecallHit[]>([]);
  const [searched, setSearched] = useState(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const refreshStatus = async () => {
    try {
      const s = await window.cth.superagentMemoryStats();
      setStats(s);
    } catch { /* fallback */ }
    try {
      setLegacyStatus(await window.cth.memoryStatus());
    } catch { /* optional */ }
  };

  useEffect(() => { void refreshStatus(); }, []);

  const run = async () => {
    setBusy(true);
    setError('');
    try {
      const res = await window.cth.superagentMemorySearch({ query: query.trim(), limit: 10 });
      if (res.ok) {
        setHits(res.hits ?? []);
      } else {
        setHits([]);
        setError(res.error ?? 'search failed');
      }
      setSearched(true);
    } catch (e) {
      setHits([]);
      setError(e instanceof Error ? e.message : String(e));
      setSearched(true);
    } finally {
      setBusy(false);
    }
  };

  const count = stats?.totalActive ?? 0;
  const ready = stats?.ready !== false;
  const pill = `🧠 ${t('superagent.memory.builtinPill', { count })}`;

  return (
    <div style={{ position: 'absolute', bottom: 12, left: 12, width: open ? 400 : 'auto', zIndex: 40 }}>
      {!open ? (
        <button
          onClick={() => { setOpen(true); void refreshStatus(); }}
          title={t('memoryPanel.openTitle')}
          style={{
            padding: '5px 10px 3px',
            background: ready ? 'var(--cth-lemon-light)' : 'var(--cth-cream-200)',
            boxShadow: 'inset 0 0 0 1.5px var(--cth-ink-500)',
            fontFamily: 'var(--cth-font-ui)',
            fontSize: 'var(--cth-text-base)',
            color: 'var(--cth-ink-900)',
            cursor: 'pointer',
            border: 'none'
          }}
        >
          {pill}
        </button>
      ) : (
        <PixelPanel variant="dialog" title={t('memoryPanel.title')} noPadding>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10, padding: 14 }}>
            {/* Built-in status bar: always ready with SQLite FTS5 */}
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 7, fontSize: 'var(--cth-text-base)', color: 'var(--cth-ink-900)', fontFamily: 'var(--cth-font-ui)' }}>
                <span style={{ width: 9, height: 9, background: ready ? 'var(--cth-mint)' : 'var(--cth-lemon)', boxShadow: 'inset 0 0 0 1px var(--cth-ink-300)' }} />
                {t('superagent.memory.builtinReady', { count })}
              </span>
              <PixelButton
                variant="secondary"
                size="sm"
                onClick={async () => {
                  await window.cth.superagentMemorySync();
                  await refreshStatus();
                }}
              >
                {t('superagent.memory.syncBtn')}
              </PixelButton>
            </div>

            {/* Always-enabled hybrid search input */}
            <div style={{ display: 'flex', gap: 6 }}>
              <input
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                onKeyDown={(e) => { if (isComposingKey(e)) return; if (e.key === 'Enter') void run(); }}
                placeholder={t('superagent.memory.searchPlaceholder')}
                dir={rtl ? 'auto' : undefined}
                style={{
                  flex: 1, padding: '6px 8px 4px',
                  background: 'var(--cth-paper-100)', border: 'none',
                  boxShadow: 'inset 0 0 0 1px var(--cth-ink-100)',
                  fontFamily: 'var(--cth-font-ui)', fontSize: 'var(--cth-text-md)',
                  color: 'var(--cth-ink-900)', outline: 'none'
                }}
              />
              <PixelButton variant="primary" size="sm" onClick={() => void run()} disabled={busy}>
                {busy ? '…' : t('common.search')}
              </PixelButton>
            </div>

            {error && (
              <div style={{ fontSize: 'var(--cth-text-base)', color: 'var(--cth-coral)' }}>{error}</div>
            )}

            {hits.length > 0 && (
              <div style={{ maxHeight: '38vh', overflow: 'auto', display: 'flex', flexDirection: 'column', gap: 6 }}>
                {hits.map((h) => (
                  <div
                    key={h.entry.id}
                    style={{
                      background: 'var(--cth-cream-100)',
                      boxShadow: 'inset 0 0 0 1px var(--cth-ink-300)',
                      padding: '6px 8px',
                      display: 'flex',
                      flexDirection: 'column',
                      gap: 3
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                      <span style={{
                        fontFamily: 'var(--cth-font-mono)', fontSize: 'var(--cth-text-xs)', padding: '0 5px',
                        background: h.entry.scope === 'rule' ? 'var(--cth-lemon-light)' : 'var(--cth-paper-100)',
                        boxShadow: 'inset 0 0 0 1px var(--cth-ink-300)', color: 'var(--cth-ink-900)',
                        textTransform: 'uppercase'
                      }}>{h.entry.scope}</span>
                      <span style={{ fontSize: 'var(--cth-text-base)', fontWeight: 700, color: 'var(--cth-ink-900)', flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                        {h.entry.title || h.entry.id}
                      </span>
                      {h.entry.tainted && (
                        <span style={{ fontSize: 'var(--cth-text-xs)', color: 'var(--cth-coral)', fontFamily: 'var(--cth-font-mono)' }}>
                          {t('superagent.memory.tainted')}
                        </span>
                      )}
                    </div>
                    <div
                      dir={rtl ? 'auto' : undefined}
                      style={{ fontFamily: 'var(--cth-font-mono)', fontSize: 'var(--cth-text-base)', color: 'var(--cth-ink-700)', whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}
                    >
                      {h.excerpt}
                    </div>
                  </div>
                ))}
              </div>
            )}

            {searched && !error && hits.length === 0 && (
              <div style={{ fontSize: 'var(--cth-text-base)', color: 'var(--cth-ink-500)' }} dir={rtl ? 'auto' : undefined}>
                {t('superagent.memory.empty')}
              </div>
            )}

            {/* Optional external vector boost note (never blocks built-in search) */}
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', fontSize: 'var(--cth-text-sm)', color: 'var(--cth-ink-500)', borderTop: '1px solid var(--cth-ink-300)', paddingTop: 8 }}>
              <span>
                {t('superagent.memory.optionalVector')}: {legacyStatus?.active ? `${legacyStatus.model}` : t('common.off')}
              </span>
              <PixelButton variant="ghost" size="sm" onClick={() => setOpen(false)}>{t('common.close')}</PixelButton>
            </div>
          </div>
        </PixelPanel>
      )}
    </div>
  );
}
