import { useCallback, useEffect, useState, type CSSProperties } from 'react';
import { useTranslation } from 'react-i18next';
import type {
  HifoxChannelConfig,
  HifoxCliInfo,
  HifoxEventType,
  HifoxProfileSummary,
  HifoxRuntimeStatus,
  RoutingPolicyMode,
  SuperAgentConfig
} from '@shared/superagent';
import { PixelButton } from '../PixelButton';
import { PixelBadge, type StatusKind } from '../PixelBadge';
import { Icon } from '../Icon';
import { OnOff, classicInput, classicLabel } from '../settings/classicBits';
import { HIFOX_TONE } from './integrationsModel';
import type { LookTone } from './integrationsModel';

const BADGE: Record<LookTone, StatusKind> = { ok: 'success', warn: 'waiting', bad: 'blocked', off: 'idle' };
const ALL_EVENTS: readonly HifoxEventType[] = ['task_assigned', 'task_comment', 'chat'];

const SECTION_STYLE: CSSProperties = {
  paddingBottom: 14,
  marginBottom: 14,
  boxShadow: 'inset 0 -1px 0 var(--cth-ink-300)'
};

const BODY_LINE: CSSProperties = {
  margin: '0 0 8px',
  fontSize: 'var(--cth-text-sm)',
  color: 'var(--cth-ink-700)',
  lineHeight: 1.45
};

const MONO_META: CSSProperties = {
  fontFamily: 'var(--cth-font-mono)',
  fontSize: 'var(--cth-text-xs)',
  color: 'var(--cth-ink-500)',
  wordBreak: 'break-all'
};

export function HifoxPane({
  status,
  cli,
  profiles,
  profilesError,
  onRefresh,
  onChanged
}: {
  status: HifoxRuntimeStatus | null;
  cli: HifoxCliInfo | null;
  profiles: HifoxProfileSummary[];
  profilesError?: string;
  onRefresh: () => void;
  onChanged: () => void;
}) {
  const { t } = useTranslation();
  const [saConfig, setSaConfig] = useState<SuperAgentConfig>({});
  const [enabled, setEnabled] = useState(false);
  const [profile, setProfile] = useState('');
  const [serverUrl, setServerUrl] = useState('');
  const [events, setEvents] = useState<HifoxEventType[]>([...ALL_EVENTS]);
  const [policyMode, setPolicyMode] = useState<RoutingPolicyMode>('observe');
  const [policyTarget, setPolicyTarget] = useState('temp');

  const [showBind, setShowBind] = useState(false);
  const [newProfile, setNewProfile] = useState('default');
  const [newServerUrl, setNewServerUrl] = useState('');
  const [newToken, setNewToken] = useState('');

  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ bad: boolean; text: string } | null>(null);
  const [showActivity, setShowActivity] = useState(false);

  const loadConfig = useCallback(async () => {
    try {
      const res = await window.cth.superagentGetConfig();
      const c = res.config ?? {};
      setSaConfig(c);
      const h = c.hifox ?? {};
      setEnabled(Boolean(h.enabled));
      setProfile(h.profile ?? '');
      setServerUrl(h.serverUrl ?? '');
      setEvents(Array.isArray(h.events) && h.events.length ? h.events : [...ALL_EVENTS]);
      const p = c.routingPolicies?.hifox;
      setPolicyMode(p?.mode ?? 'observe');
      setPolicyTarget(p?.target ?? 'temp');
    } catch { /* keep previous */ }
  }, []);

  useEffect(() => {
    void loadConfig();
  }, [loadConfig]);

  const persist = useCallback(async (patch: {
    enabled?: boolean;
    profile?: string;
    serverUrl?: string;
    events?: HifoxEventType[];
    policyMode?: RoutingPolicyMode;
    policyTarget?: string;
  }) => {
    setBusy(true);
    setMsg(null);
    try {
      const nextEnabled = patch.enabled ?? enabled;
      const nextProfile = (patch.profile ?? profile).trim();
      const nextServer = (patch.serverUrl ?? serverUrl).trim();
      const nextEvents = patch.events ?? events;
      const nextMode = patch.policyMode ?? policyMode;
      const nextTarget = (patch.policyTarget ?? policyTarget).trim() || 'temp';

      const nextHifox: HifoxChannelConfig = {
        ...(saConfig.hifox ?? {}),
        enabled: nextEnabled,
        profile: nextProfile || undefined,
        serverUrl: nextServer || undefined,
        events: nextEvents
      };
      const nextCfg: SuperAgentConfig = {
        ...saConfig,
        hifox: nextHifox,
        routingPolicies: {
          ...(saConfig.routingPolicies ?? {}),
          hifox: nextMode === 'pinned' ? { mode: 'pinned', target: nextTarget } : { mode: nextMode }
        }
      };
      const res = await window.cth.superagentSaveConfig({ config: nextCfg });
      if (!res.ok) {
        setMsg({ bad: true, text: res.error ?? 'Save failed' });
        return;
      }
      setSaConfig(nextCfg);
      setEnabled(nextEnabled);
      setProfile(nextProfile);
      setServerUrl(nextServer);
      setEvents(nextEvents);
      setPolicyMode(nextMode);
      setPolicyTarget(nextTarget);
      onRefresh();
      onChanged();
      setMsg({ bad: false, text: t('integrations.hifox.saved') });
    } finally {
      setBusy(false);
    }
  }, [enabled, events, onChanged, onRefresh, policyMode, policyTarget, profile, saConfig, serverUrl, t]);

  const toggleEvent = (ev: HifoxEventType, checked: boolean) => {
    const next = checked ? [...new Set([...events, ev])] : events.filter((x) => x !== ev);
    void persist({ events: next.length ? next : [...ALL_EVENTS] });
  };

  const handleTest = async () => {
    setBusy(true);
    setMsg(null);
    try {
      const res = await window.cth.superagentHifoxTest(profile || undefined);
      if (res.ok) {
        setMsg({ bad: false, text: t('integrations.hifox.testOk', { name: res.agentName ?? res.agentId ?? profile }) });
      } else {
        setMsg({ bad: true, text: res.error ?? 'Connection failed' });
      }
      onRefresh();
    } finally {
      setBusy(false);
    }
  };

  const handleReconnect = async () => {
    setBusy(true);
    setMsg(null);
    try {
      const res = await window.cth.superagentHifoxReconnect();
      setMsg(res.ok ? { bad: false, text: t('integrations.hifox.reconnected') } : { bad: true, text: res.error ?? 'Reconnect failed' });
      onRefresh();
    } finally {
      setBusy(false);
    }
  };

  const handleLogin = async () => {
    setBusy(true);
    setMsg(null);
    try {
      const res = await window.cth.superagentHifoxLogin({
        profile: newProfile.trim(),
        token: newToken.trim(),
        serverUrl: newServerUrl.trim() || undefined
      });
      if (!res.ok) {
        setMsg({ bad: true, text: res.error ?? 'Login failed' });
        return;
      }
      setNewToken('');
      setShowBind(false);
      await loadConfig();
      onRefresh();
      onChanged();
      setMsg({ bad: false, text: t('integrations.hifox.loginOk', { name: res.agentName ?? res.profile ?? newProfile }) });
    } finally {
      setBusy(false);
    }
  };

  const handleLogout = async () => {
    if (!profile.trim()) return;
    setBusy(true);
    setMsg(null);
    try {
      const res = await window.cth.superagentHifoxLogout(profile.trim());
      if (!res.ok) {
        setMsg({ bad: true, text: res.error ?? 'Logout failed' });
        return;
      }
      await loadConfig();
      onRefresh();
      onChanged();
      setMsg({ bad: false, text: t('integrations.hifox.loggedOut') });
    } finally {
      setBusy(false);
    }
  };

  const stateCode = status?.state ?? 'off';
  const tone = HIFOX_TONE[stateCode];
  const cliFound = cli?.found === true;
  const activity = status?.activity ?? [];

  return (
    <div style={{ display: 'flex', flexDirection: 'column' }} data-hifox-pane>
      {/* Connection toggle & live status */}
      <section style={SECTION_STYLE}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, marginBottom: 8 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <h3 style={{ ...classicLabel, margin: 0 }}>{t('integrations.hifox.title')}</h3>
            <PixelBadge status={BADGE[tone]} label={t(`integrations.screen.chip.hifox.${stateCode}`)} />
          </div>
          <OnOff
            on={enabled}
            label={t('integrations.hifox.enableToggle')}
            onChange={(on) => { void persist({ enabled: on }); }}
          />
        </div>
        <p style={BODY_LINE}>{t('integrations.hifox.subtitle')}</p>
        {status?.lastError && (
          <div style={{ ...MONO_META, color: 'var(--cth-status-blocked)', marginBottom: 8 }}>
            {status.lastError}
          </div>
        )}
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          <PixelButton size="sm" variant="secondary" disabled={busy || !cliFound || !profile.trim()} onClick={() => { void handleTest(); }}>
            {t('integrations.hifox.test')}
          </PixelButton>
          <PixelButton size="sm" variant="secondary" disabled={busy || !enabled} onClick={() => { void handleReconnect(); }}>
            {t('integrations.hifox.reconnect')}
          </PixelButton>
          <PixelButton size="sm" variant="secondary" disabled={busy} onClick={onRefresh}>
            {t('integrations.hifox.refresh')}
          </PixelButton>
        </div>
        {msg && (
          <div style={{ marginTop: 8, fontSize: 'var(--cth-text-sm)', color: msg.bad ? 'var(--cth-status-blocked)' : 'var(--cth-status-success)' }}>
            {msg.text}
          </div>
        )}
      </section>

      {/* Step 1: CLI environment check */}
      <section style={SECTION_STYLE}>
        <h3 style={{ ...classicLabel, display: 'flex', alignItems: 'center', gap: 8, margin: '0 0 8px' }}>
          <Icon name="terminal" size={1} />{t('integrations.hifox.stepCli')}
        </h3>
        {cliFound ? (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
            <div style={{ fontSize: 'var(--cth-text-sm)', color: 'var(--cth-status-success)' }}>
              {t('integrations.hifox.cliFound')}
            </div>
            <div style={MONO_META}>{cli?.path}</div>
            {cli?.version && <div style={MONO_META}>{cli.version}</div>}
          </div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            <div style={{ fontSize: 'var(--cth-text-sm)', color: 'var(--cth-status-waiting)' }}>
              {t('integrations.hifox.cliMissing')}
            </div>
            <div style={MONO_META}>~/.hifox/bin/hifox</div>
          </div>
        )}
      </section>

      {/* Step 2: Profile & identity */}
      <section style={SECTION_STYLE}>
        <h3 style={{ ...classicLabel, display: 'flex', alignItems: 'center', gap: 8, margin: '0 0 8px' }}>
          <Icon name="sparkle" size={1} />{t('integrations.hifox.stepProfile')}
        </h3>
        {profilesError && cliFound && (
          <div style={{ ...MONO_META, color: 'var(--cth-status-blocked)', marginBottom: 6 }}>{profilesError}</div>
        )}
        <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', marginBottom: 8 }}>
          <select
            value={profile}
            disabled={busy || !cliFound}
            onChange={(e) => { void persist({ profile: e.target.value }); }}
            style={{ ...classicInput, flex: 1, minWidth: 180 }}
          >
            <option value="">{t('integrations.hifox.selectProfile')}</option>
            {profiles.map((p) => (
              <option key={p.profile} value={p.profile}>
                {p.profile}{p.agentName ? ` — ${p.agentName}` : ''}
              </option>
            ))}
            {profile && !profiles.some((p) => p.profile === profile) && (
              <option value={profile}>{profile}</option>
            )}
          </select>
          <PixelButton size="sm" variant="secondary" disabled={busy || !cliFound} onClick={() => setShowBind((v) => !v)}>
            {showBind ? t('common.cancel') : t('integrations.hifox.bindNew')}
          </PixelButton>
          {profile && (
            <PixelButton size="sm" variant="secondary" disabled={busy || !cliFound} onClick={() => { void handleLogout(); }}>
              {t('integrations.hifox.logout')}
            </PixelButton>
          )}
        </div>
        {status?.agentName || status?.agentId ? (
          <div style={MONO_META}>
            {status.agentName ?? 'agent'}{status.agentId ? ` (${status.agentId})` : ''}
            {status.externalSetupState ? ` · ${status.externalSetupState}` : ''}
            {status.roleCeiling ? ` · role: ${status.roleCeiling}` : ''}
          </div>
        ) : null}

        {showBind && (
          <div style={{ marginTop: 10, padding: 10, background: 'var(--cth-paper-100)', boxShadow: 'inset 0 0 0 1px var(--cth-ink-300)', display: 'flex', flexDirection: 'column', gap: 8 }}>
            <input
              type="text"
              value={newProfile}
              onChange={(e) => setNewProfile(e.target.value)}
              placeholder={t('integrations.hifox.profileNamePlaceholder')}
              style={classicInput}
            />
            <input
              type="text"
              value={newServerUrl}
              onChange={(e) => setNewServerUrl(e.target.value)}
              placeholder={t('integrations.hifox.serverPlaceholder')}
              style={classicInput}
            />
            <input
              type="password"
              value={newToken}
              onChange={(e) => setNewToken(e.target.value)}
              placeholder={t('integrations.hifox.tokenPlaceholder')}
              style={classicInput}
            />
            <div style={{ fontSize: 'var(--cth-text-xs)', color: 'var(--cth-ink-500)' }}>
              {t('integrations.hifox.tokenHint')}
            </div>
            <div>
              <PixelButton size="sm" variant="primary" disabled={busy || !newProfile.trim() || !newToken.trim()} onClick={() => { void handleLogin(); }}>
                {t('integrations.hifox.bindSubmit')}
              </PixelButton>
            </div>
          </div>
        )}
      </section>

      {/* Step 3: Routing policy & subscribed events */}
      <section style={SECTION_STYLE}>
        <h3 style={{ ...classicLabel, display: 'flex', alignItems: 'center', gap: 8, margin: '0 0 8px' }}>
          <Icon name="arrow-right" size={1} />{t('integrations.hifox.stepRouting')}
        </h3>
        <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', marginBottom: 10 }}>
          <select
            value={policyMode}
            disabled={busy}
            onChange={(e) => { void persist({ policyMode: e.target.value as RoutingPolicyMode }); }}
            style={{ ...classicInput, flex: 1, minWidth: 180 }}
          >
            <option value="observe">{t('superagent.routing.observe')}</option>
            <option value="router">{t('superagent.routing.router')}</option>
            <option value="pinned">{t('superagent.routing.pinned')}</option>
          </select>
          {policyMode === 'pinned' && (
            <input
              type="text"
              value={policyTarget}
              onChange={(e) => setPolicyTarget(e.target.value)}
              onBlur={() => { void persist({ policyTarget }); }}
              placeholder="temp / agentId"
              style={{ ...classicInput, width: 120 }}
            />
          )}
        </div>
        <div style={{ display: 'flex', gap: 14, flexWrap: 'wrap' }}>
          {ALL_EVENTS.map((ev) => (
            <label key={ev} style={{ display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer', fontSize: 'var(--cth-text-sm)', color: 'var(--cth-ink-900)' }}>
              <input
                type="checkbox"
                checked={events.includes(ev)}
                disabled={busy}
                onChange={(e) => toggleEvent(ev, e.target.checked)}
              />
              <span>{t(`integrations.hifox.event.${ev}`)}</span>
            </label>
          ))}
        </div>
      </section>

      {/* Step 4: Collapsible activity log */}
      <section style={{ paddingBottom: 8 }}>
        <button
          type="button"
          onClick={() => setShowActivity((v) => !v)}
          style={{ ...classicLabel, background: 'transparent', border: 'none', padding: 0, cursor: 'pointer', display: 'flex', alignItems: 'center', gap: 6 }}
        >
          <span>{showActivity ? '▾' : '▸'}</span>
          {t('integrations.hifox.activity')} ({activity.length})
        </button>
        {showActivity && (
          <div style={{ marginTop: 8, display: 'flex', flexDirection: 'column', gap: 4, maxHeight: 200, overflowY: 'auto' }}>
            {activity.length === 0 ? (
              <div style={MONO_META}>{t('integrations.hifox.noActivity')}</div>
            ) : activity.map((entry, idx) => (
              <div key={`${entry.at}-${idx}`} style={{ ...MONO_META, color: entry.kind === 'error' ? 'var(--cth-status-blocked)' : 'var(--cth-ink-700)' }}>
                [{new Date(entry.at).toLocaleTimeString()}] [{entry.kind}] {entry.message}
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
