import { useEffect, useMemo, useState, type CSSProperties } from 'react';
import { useTranslation } from 'react-i18next';
import { PixelButton } from './PixelButton';
import {
  AGENTIC_SDLC_PRESET_ID,
  TEAM_PRESETS,
  type RepoProfile,
  type TeamPresetDefinition,
  type TeamPresetTierId,
  type TeamProvisionResult
} from '@shared/teamPresets';

const INPUT_STYLE: CSSProperties = {
  padding: '5px 8px',
  background: 'var(--cth-paper-100)',
  border: 'none',
  boxShadow: 'inset 0 0 0 1px var(--cth-ink-300)',
  fontFamily: 'var(--cth-font-ui)',
  fontSize: 'var(--cth-text-sm)',
  color: 'var(--cth-ink-900)',
  minWidth: 0
};

const LABEL_STYLE: CSSProperties = {
  fontFamily: 'var(--cth-font-label)',
  fontSize: '10px',
  color: 'var(--cth-ink-600)',
  textTransform: 'uppercase',
  letterSpacing: '0.03em'
};

const MEMBER_PROVIDERS = ['', 'claude', 'codex', 'agy', 'omp', 'opencode', 'pi', 'gemini', 'cursor', 'grok', 'copilot'];

export function TeamPresetModal({
  open,
  onClose,
  onLaunched
}: {
  open: boolean;
  onClose: () => void;
  onLaunched: (res: TeamProvisionResult) => void;
}) {
  const { t } = useTranslation();
  const [presets, setPresets] = useState<readonly TeamPresetDefinition[]>(TEAM_PRESETS);
  const [presetId, setPresetId] = useState<string>(AGENTIC_SDLC_PRESET_ID);
  const [tier, setTier] = useState<TeamPresetTierId>('lightweight');
  const [repoPaths, setRepoPaths] = useState<string[]>([]);
  const [profiles, setProfiles] = useState<RepoProfile[]>([]);
  const [manualPath, setManualPath] = useState('');
  const [inspecting, setInspecting] = useState(false);
  const [departmentName, setDepartmentName] = useState('');
  const [goal, setGoal] = useState('');
  const [includeRsiSteward, setIncludeRsiSteward] = useState(true);
  const [memberProvider, setMemberProvider] = useState('');
  const [memberModel, setMemberModel] = useState('');
  const [launching, setLaunching] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setError(null);
    window.cth.orgListTeamPresets?.()
      .then((list) => {
        if (Array.isArray(list) && list.length > 0) setPresets(list);
      })
      .catch(() => { /* keep bundled TEAM_PRESETS fallback */ });
  }, [open]);

  // Re-inspect whenever target paths change.
  useEffect(() => {
    if (!open) return;
    if (repoPaths.length === 0) {
      setProfiles([]);
      return;
    }
    let cancelled = false;
    setInspecting(true);
    window.cth.orgInspectRepos?.(repoPaths)
      .then((res) => {
        if (!cancelled && Array.isArray(res)) setProfiles(res);
      })
      .catch(() => { /* ignore */ })
      .finally(() => {
        if (!cancelled) setInspecting(false);
      });
    return () => { cancelled = true; };
  }, [open, repoPaths]);

  const activePreset = useMemo(
    () => presets.find((p) => p.id === presetId) ?? presets[0],
    [presets, presetId]
  );
  const activeTier = useMemo(
    () => activePreset?.tiers.find((x) => x.id === tier) ?? activePreset?.tiers[0],
    [activePreset, tier]
  );

  if (!open || !activePreset || !activeTier) return null;

  const addPath = (raw: string) => {
    const trimmed = raw.trim();
    if (!trimmed) return;
    setError(null);
    setRepoPaths((prev) => {
      const low = trimmed.toLowerCase();
      if (prev.some((p) => p.trim().toLowerCase() === low)) return prev;
      return [...prev, trimmed];
    });
  };

  const handleBrowse = async () => {
    setError(null);
    try {
      const res = await window.cth.chooseFolder();
      if (res.ok && res.path) addPath(res.path);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const handleAddManual = () => {
    if (!manualPath.trim()) return;
    addPath(manualPath);
    setManualPath('');
  };

  const removeRepo = (idx: number) => {
    setRepoPaths((prev) => prev.filter((_, i) => i !== idx));
  };

  const hasInvalidRepo = profiles.some((p) => !p.exists || !p.isDirectory);
  const canLaunch = !launching && !inspecting && repoPaths.length > 0 && !hasInvalidRepo;

  const handleLaunch = async () => {
    if (!canLaunch) return;
    setLaunching(true);
    setError(null);
    try {
      const res = await window.cth.orgLaunchTeamPreset({
        presetId: activePreset.id,
        tier: activeTier.id,
        repoPaths,
        ...(departmentName.trim() ? { departmentName: departmentName.trim() } : {}),
        ...(goal.trim() ? { goal: goal.trim() } : {}),
        includeRsiSteward,
        ...(memberProvider.trim() ? { memberProvider: memberProvider.trim() } : {}),
        ...(memberModel.trim() ? { memberModel: memberModel.trim() } : {})
      });
      if (!res.ok) {
        setError(res.error ?? t('teamPresets.launchFailed'));
        return;
      }
      onLaunched(res);
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLaunching(false);
    }
  };

  const visibleRoles = activeTier.roles.filter((r) => !(r.cardinality === 'optional' && r.rsiRole && !includeRsiSteward));

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={t('teamPresets.modalTitle')}
      onClick={(e) => { if (e.target === e.currentTarget && !launching) onClose(); }}
      style={{
        position: 'fixed',
        inset: 0,
        zIndex: 1200,
        background: 'rgba(26, 19, 32, 0.55)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: 16
      }}
    >
      <div
        style={{
          width: 'min(680px, 96vw)',
          maxHeight: '90vh',
          display: 'flex',
          flexDirection: 'column',
          background: 'var(--cth-paper-100)',
          boxShadow: '0 10px 30px rgba(0,0,0,0.35), inset 0 0 0 2px var(--cth-ink-900)'
        }}
      >
        {/* Header */}
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 8,
            padding: '10px 14px',
            background: 'var(--cth-cream-100)',
            borderBottom: '1px solid var(--cth-ink-300)'
          }}
        >
          <span style={{ fontFamily: 'var(--cth-font-label)', fontSize: 'var(--cth-text-md)', color: 'var(--cth-ink-900)', flex: 1 }}>
            ✦ {t('teamPresets.modalTitle')}
          </span>
          <button
            type="button"
            disabled={launching}
            onClick={onClose}
            style={{
              border: 'none',
              background: 'transparent',
              cursor: 'pointer',
              color: 'var(--cth-ink-700)',
              fontSize: 'var(--cth-text-sm)',
              padding: '2px 6px'
            }}
          >
            ✕
          </button>
        </div>

        {/* Body */}
        <div style={{ flex: 1, overflowY: 'auto', padding: 14, display: 'flex', flexDirection: 'column', gap: 12 }}>
          {/* Preset selector & summary */}
          <div style={{ padding: 10, background: 'var(--cth-cream-100)', boxShadow: 'inset 0 0 0 1px var(--cth-ink-300)', display: 'flex', flexDirection: 'column', gap: 4 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              {presets.length > 1 ? (
                <select value={presetId} onChange={(e) => setPresetId(e.target.value)} style={INPUT_STYLE}>
                  {presets.map((p) => (
                    <option key={p.id} value={p.id}>{t(p.nameKey, { defaultValue: p.fallbackName })}</option>
                  ))}
                </select>
              ) : (
                <span style={{ fontFamily: 'var(--cth-font-label)', fontSize: 'var(--cth-text-sm)', color: 'var(--cth-ink-900)' }}>
                  {t(activePreset.nameKey, { defaultValue: activePreset.fallbackName })}
                </span>
              )}
              <span style={{ padding: '1px 6px', background: 'var(--cth-sky-light)', boxShadow: 'inset 0 0 0 1px var(--cth-sky)', fontSize: '10px', color: 'var(--cth-ink-900)', fontFamily: 'var(--cth-font-mono)' }}>
                {t(activePreset.taglineKey, { defaultValue: activePreset.fallbackTagline })}
              </span>
            </div>
            <div style={{ fontSize: 'var(--cth-text-xs)', color: 'var(--cth-ink-600)', lineHeight: '16px' }}>
              {t(activePreset.descriptionKey, { defaultValue: activePreset.fallbackDescription })}
            </div>
          </div>

          {/* Tier cards */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            <div style={LABEL_STYLE}>{t('teamPresets.tierSectionLabel')}</div>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))', gap: 8 }}>
              {activePreset.tiers.map((opt) => {
                const selected = opt.id === activeTier.id;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    disabled={launching}
                    onClick={() => setTier(opt.id)}
                    style={{
                      textAlign: 'left',
                      padding: 10,
                      border: 'none',
                      cursor: 'pointer',
                      background: selected ? 'var(--cth-lemon)' : 'var(--cth-cream-50)',
                      boxShadow: selected ? 'inset 0 0 0 2px var(--cth-ink-900)' : 'inset 0 0 0 1px var(--cth-ink-300)',
                      display: 'flex',
                      flexDirection: 'column',
                      gap: 4
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
                      <span style={{ fontFamily: 'var(--cth-font-label)', fontSize: 'var(--cth-text-xs)', color: 'var(--cth-ink-900)' }}>
                        {t(opt.labelKey, { defaultValue: opt.fallbackLabel })}
                      </span>
                      <span style={{ fontFamily: 'var(--cth-font-mono)', fontSize: '10px', color: 'var(--cth-ink-600)' }}>
                        {opt.recommendedSize}
                      </span>
                    </div>
                    <div style={{ fontSize: '11px', color: 'var(--cth-ink-700)', lineHeight: '15px' }}>
                      {t(opt.descriptionKey, { defaultValue: opt.fallbackDescription })}
                    </div>
                  </button>
                );
              })}
            </div>

            {/* Active role topology preview */}
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 5, paddingTop: 2 }}>
              {visibleRoles.map((r) => (
                <span
                  key={r.key}
                  title={r.summary}
                  style={{
                    padding: '2px 6px',
                    background: r.tier === 'lead' ? 'var(--cth-sky-light)' : 'var(--cth-cream-100)',
                    boxShadow: 'inset 0 0 0 1px var(--cth-ink-300)',
                    fontSize: '10px',
                    color: 'var(--cth-ink-900)',
                    fontFamily: 'var(--cth-font-mono)'
                  }}
                >
                  {r.title}
                  {r.isolate ? ' · Worktree' : ''}
                  {r.rsiRole ? ' · RSI' : ''}
                </span>
              ))}
            </div>
          </div>

          {/* Target Local Repositories (1..N) */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
              <span style={LABEL_STYLE}>{t('teamPresets.reposSectionLabel')} ({repoPaths.length})</span>
              <span style={{ fontSize: '10px', color: 'var(--cth-ink-500)' }}>
                {t('teamPresets.singleDeptMultiRepoHint')}
              </span>
            </div>

            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
              <PixelButton size="sm" variant="secondary" disabled={launching} onClick={() => { void handleBrowse(); }}>
                + {t('teamPresets.pickFolderBtn')}
              </PixelButton>
              <input
                type="text"
                value={manualPath}
                disabled={launching}
                onChange={(e) => setManualPath(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); handleAddManual(); } }}
                placeholder={t('teamPresets.manualPathPlaceholder')}
                style={{ ...INPUT_STYLE, flex: 1, minWidth: 180, fontFamily: 'var(--cth-font-mono)' }}
              />
              <PixelButton size="sm" variant="ghost" disabled={launching || !manualPath.trim()} onClick={handleAddManual}>
                {t('teamPresets.addPathBtn')}
              </PixelButton>
            </div>

            {repoPaths.length === 0 ? (
              <div style={{ padding: 10, background: 'var(--cth-cream-50)', boxShadow: 'inset 0 0 0 1px var(--cth-ink-200)', fontSize: 'var(--cth-text-xs)', color: 'var(--cth-ink-500)' }}>
                {t('teamPresets.emptyReposHint')}
              </div>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
                {repoPaths.map((rawPath, idx) => {
                  const prof = profiles[idx];
                  const invalid = Boolean(prof && (!prof.exists || !prof.isDirectory));
                  return (
                    <div
                      key={`${rawPath}-${idx}`}
                      style={{
                        padding: '6px 8px',
                        background: 'var(--cth-cream-50)',
                        boxShadow: invalid ? 'inset 0 0 0 1px var(--cth-status-blocked)' : 'inset 0 0 0 1px var(--cth-ink-200)',
                        display: 'flex',
                        flexDirection: 'column',
                        gap: 3
                      }}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                        <span style={{ fontFamily: 'var(--cth-font-label)', fontSize: 'var(--cth-text-xs)', color: 'var(--cth-ink-900)' }}>
                          {prof?.name || rawPath}
                        </span>
                        <span style={{ fontFamily: 'var(--cth-font-mono)', fontSize: '10px', color: 'var(--cth-ink-500)', flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={prof?.path || rawPath}>
                          {prof?.path || rawPath}
                        </span>
                        <button
                          type="button"
                          disabled={launching}
                          onClick={() => removeRepo(idx)}
                          title={t('common.cancel')}
                          style={{ border: 'none', background: 'transparent', cursor: 'pointer', color: 'var(--cth-ink-500)', fontSize: '12px', padding: '0 4px' }}
                        >
                          ×
                        </button>
                      </div>
                      {prof && (
                        invalid ? (
                          <div style={{ fontSize: '10px', color: 'var(--cth-status-blocked)' }}>{prof.error}</div>
                        ) : (
                          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4, fontSize: '10px', fontFamily: 'var(--cth-font-mono)', color: 'var(--cth-ink-600)' }}>
                            <span style={{ padding: '0 4px', background: prof.isGitRepo ? 'var(--cth-sky-light)' : 'var(--cth-cream-200)' }}>
                              {prof.isGitRepo ? `git:${prof.defaultBranch || 'HEAD'}` : 'non-git'}
                            </span>
                            {prof.stacks.map((s) => (
                              <span key={s} style={{ padding: '0 4px', background: 'var(--cth-paper-100)', boxShadow: 'inset 0 0 0 1px var(--cth-ink-200)' }}>
                                {s}
                              </span>
                            ))}
                            {prof.verifyCommands.length > 0 && (
                              <span style={{ padding: '0 4px', background: 'var(--cth-paper-100)', boxShadow: 'inset 0 0 0 1px var(--cth-ink-200)' }}>
                                verify: {prof.verifyCommands.join(' && ')}
                              </span>
                            )}
                            {prof.hasAgentsMd && <span style={{ padding: '0 4px', background: 'var(--cth-lemon)' }}>AGENTS.md</span>}
                            {prof.hasClaudeMd && <span style={{ padding: '0 4px', background: 'var(--cth-lemon)' }}>CLAUDE.md</span>}
                          </div>
                        )
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {/* Optional customization */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8, paddingTop: 4, borderTop: '1px solid var(--cth-ink-200)' }}>
            <div style={LABEL_STYLE}>{t('teamPresets.optionsSectionLabel')}</div>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <input
                type="text"
                value={departmentName}
                disabled={launching}
                onChange={(e) => setDepartmentName(e.target.value)}
                placeholder={t('teamPresets.deptNamePlaceholder')}
                style={{ ...INPUT_STYLE, flex: 1, minWidth: 180 }}
              />
              <select
                value={memberProvider}
                disabled={launching}
                onChange={(e) => setMemberProvider(e.target.value)}
                style={{ ...INPUT_STYLE, minWidth: 130 }}
                title={t('teamPresets.memberProviderHint')}
              >
                {MEMBER_PROVIDERS.map((p) => (
                  <option key={p || 'auto'} value={p}>
                    {p || t('teamPresets.inheritMemberEngine')}
                  </option>
                ))}
              </select>
              <input
                type="text"
                value={memberModel}
                disabled={launching}
                onChange={(e) => setMemberModel(e.target.value)}
                placeholder={t('teamPresets.memberModelPlaceholder')}
                style={{ ...INPUT_STYLE, width: 150, fontFamily: 'var(--cth-font-mono)' }}
              />
            </div>

            <textarea
              rows={2}
              value={goal}
              disabled={launching}
              onChange={(e) => setGoal(e.target.value)}
              placeholder={t('teamPresets.goalPlaceholder')}
              style={{ ...INPUT_STYLE, resize: 'vertical', lineHeight: '16px' }}
            />

            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, cursor: 'pointer', fontSize: 'var(--cth-text-xs)', color: 'var(--cth-ink-800)' }}>
              <input
                type="checkbox"
                checked={includeRsiSteward}
                disabled={launching}
                onChange={(e) => setIncludeRsiSteward(e.target.checked)}
              />
              <span>{t('teamPresets.enableRsiLabel')}</span>
            </label>
          </div>

          {/* Isolation note */}
          <div style={{ padding: '7px 10px', background: 'var(--cth-sky-light)', boxShadow: 'inset 0 0 0 1px var(--cth-sky)', fontSize: '11px', color: 'var(--cth-ink-900)', lineHeight: '16px' }}>
            {t('teamPresets.architectIsolationNote')}
          </div>

          {error && (
            <div style={{ padding: '6px 8px', background: 'var(--cth-paper-100)', boxShadow: 'inset 0 0 0 1px var(--cth-status-blocked)', fontSize: 'var(--cth-text-xs)', color: 'var(--cth-status-blocked)' }}>
              {error}
            </div>
          )}
        </div>

        {/* Footer */}
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'flex-end',
            gap: 8,
            padding: '10px 14px',
            background: 'var(--cth-cream-100)',
            borderTop: '1px solid var(--cth-ink-300)'
          }}
        >
          <PixelButton size="sm" variant="ghost" disabled={launching} onClick={onClose}>
            {t('common.cancel')}
          </PixelButton>
          <PixelButton size="sm" variant="primary" disabled={!canLaunch} onClick={() => { void handleLaunch(); }}>
            {launching ? t('teamPresets.launchingBtn') : t('teamPresets.launchBtn')}
          </PixelButton>
        </div>
      </div>
    </div>
  );
}
