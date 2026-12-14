import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type {
  RemoteBootstrapInfo,
  RemoteEncryptionMode,
  RemoteGatewayStatus,
  RemoteMachineInput,
  RemoteMachineMode,
  RemoteMachineView,
  SshKeepaliveMode
} from '@shared/remoteMachines';
import { PixelButton } from './PixelButton';
import { Icon } from './Icon';
import { RemoteFolderPickerModal } from './RemoteFolderPickerModal';
import { useStore } from '@/store/store';

const cardStyle: React.CSSProperties = {
  background: 'var(--cth-paper-100)',
  boxShadow: 'inset 0 0 0 1px var(--cth-ink-100)',
  padding: '10px 12px',
  display: 'flex',
  flexDirection: 'column',
  gap: 8
};

const inputStyle: React.CSSProperties = {
  background: 'var(--cth-cream-50)',
  border: 'none',
  boxShadow: 'inset 0 0 0 1px var(--cth-ink-200)',
  padding: '4px 7px',
  fontFamily: 'var(--cth-font-mono)',
  fontSize: 'var(--cth-text-base)',
  color: 'var(--cth-ink-900)',
  width: '100%',
  boxSizing: 'border-box'
};

const labelStyle: React.CSSProperties = {
  fontFamily: 'var(--cth-font-label)',
  fontSize: 'var(--cth-text-xs)',
  color: 'var(--cth-ink-600)',
  textTransform: 'uppercase',
  marginBottom: 3,
  display: 'block'
};

const chipStyle: React.CSSProperties = {
  fontFamily: 'var(--cth-font-mono)',
  fontSize: 'var(--cth-text-xs)',
  padding: '1px 6px',
  background: 'var(--cth-cream-200)',
  boxShadow: 'inset 0 0 0 1px var(--cth-ink-200)',
  color: 'var(--cth-ink-800)'
};

function statusTone(status: RemoteMachineView['status']): { bg: string; dot: string } {
  if (status === 'online') return { bg: 'var(--cth-mint-light)', dot: '#2f8f4e' };
  if (status === 'error') return { bg: 'var(--cth-coral-light)', dot: '#c84b31' };
  if (status === 'offline') return { bg: 'var(--cth-cream-200)', dot: '#7d7a72' };
  return { bg: 'var(--cth-lemon-light)', dot: '#b58900' };
}

export function RemoteMachinesPanel() {
  const { t } = useTranslation();
  const [machines, setMachines] = useState<RemoteMachineView[]>([]);
  const [gateway, setGateway] = useState<RemoteGatewayStatus | null>(null);
  const [gwPort, setGwPort] = useState('17891');
  const [gwPublicHost, setGwPublicHost] = useState('');
  const [gwEncryption, setGwEncryption] = useState<RemoteEncryptionMode>('auto');
  const [gwTlsEnabled, setGwTlsEnabled] = useState(false);
  const [gwBusy, setGwBusy] = useState(false);
  const [confirmResetId, setConfirmResetId] = useState(false);
  const [auditOpen, setAuditOpen] = useState(false);

  // Add / Edit form
  const [formOpen, setFormOpen] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [mode, setMode] = useState<RemoteMachineMode>('agent');
  const [name, setName] = useState('');
  const [sshHost, setSshHost] = useState('');
  const [sshPort, setSshPort] = useState('22');
  const [sshIdentityFile, setSshIdentityFile] = useState('');
  const [sshExtraArgs, setSshExtraArgs] = useState('');
  const [keepaliveMode, setKeepaliveMode] = useState<SshKeepaliveMode>('none');
  const [defaultCwd, setDefaultCwd] = useState('~');
  const [folderPickerOpen, setFolderPickerOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const editingMachine = editingId ? machines.find((m) => m.id === editingId) ?? null : null;
  const canBrowseEditing = Boolean(editingMachine && editingMachine.status === 'online');

  // Bootstrap modal/card & probe busy state
  const [bootstrap, setBootstrap] = useState<RemoteBootstrapInfo | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [probing, setProbing] = useState<Record<string, boolean>>({});
  const [probeMsg, setProbeMsg] = useState<Record<string, string>>({});

  const refresh = useCallback(async () => {
    try {
      const [list, gw] = await Promise.all([
        window.cth.remoteListMachines(),
        window.cth.remoteGatewayStatus()
      ]);
      setMachines(Array.isArray(list) ? list : []);
      if (gw) {
        setGateway(gw);
        setGwPort((cur) => (cur ? cur : String(gw.port)));
        setGwEncryption(gw.encryption ?? 'auto');
        setGwTlsEnabled(Boolean(gw.tlsEnabled));
      }
    } catch { /* main not ready */ }
  }, []);

  useEffect(() => {
    void refresh().then(() => {
      window.cth.remoteGatewayStatus().then((gw) => {
        if (!gw) return;
        setGwPort(String(gw.port));
        setGwPublicHost(gw.publicHost && !gw.candidateHosts.includes(gw.publicHost) ? gw.publicHost : '');
      }).catch(() => { /* ignore */ });
    });
    const off = window.cth.onRemoteUpdated?.(() => { void refresh(); });
    const timer = setInterval(() => { void refresh(); }, 4000);
    const plaintextOnlineCount = machines.filter((m) => m.mode === 'agent' && m.status === 'online' && !m.encrypted).length;

  return () => {
      if (typeof off === 'function') off();
      clearInterval(timer);
    };
  }, [refresh]);

  const copyText = (key: string, text: string) => {
    navigator.clipboard?.writeText(text).catch(() => { /* ignore */ });
    setCopiedKey(key);
    setTimeout(() => setCopiedKey((c) => (c === key ? null : c)), 1800);
  };

  const applyGateway = async (
    overrideEnabled?: boolean,
    overrideEncryption?: RemoteEncryptionMode,
    overrideTls?: boolean
  ) => {
    setGwBusy(true);
    try {
      const parsedPort = Number(gwPort);
      const nextEnc = overrideEncryption ?? gwEncryption;
      const nextTls = overrideTls ?? gwTlsEnabled;
      const res = await window.cth.remoteSaveGatewayConfig({
        enabled: overrideEnabled ?? gateway?.enabled ?? true,
        port: Number.isFinite(parsedPort) && parsedPort > 0 ? parsedPort : 17891,
        publicHost: gwPublicHost.trim(),
        encryption: nextEnc,
        tlsEnabled: nextTls
      });
      if (res.ok && res.status) {
        setGateway(res.status);
        setGwEncryption(res.status.encryption ?? 'auto');
        setGwTlsEnabled(Boolean(res.status.tlsEnabled));
      }
    } finally {
      setGwBusy(false);
    }
  };

  const resetGatewayIdentity = async () => {
    if (!confirmResetId) {
      setConfirmResetId(true);
      setTimeout(() => setConfirmResetId(false), 5000);
      return;
    }
    setConfirmResetId(false);
    setGwBusy(true);
    try {
      const res = await window.cth.remoteResetGatewayIdentity();
      if (res.ok && res.status) setGateway(res.status);
      setBootstrap(null);
      await refresh();
    } finally {
      setGwBusy(false);
    }
  };

  const openCreate = (initialMode: RemoteMachineMode) => {
    setEditingId(null);
    setMode(initialMode);
    setName('');
    setSshHost('');
    setSshPort('22');
    setSshIdentityFile('');
    setSshExtraArgs('');
    setKeepaliveMode('none');
    setDefaultCwd('~');
    setFormError(null);
    setFormOpen(true);
  };

  const openEdit = (m: RemoteMachineView) => {
    setEditingId(m.id);
    setMode(m.mode);
    setName(m.name);
    setSshHost(m.sshHost ?? '');
    setSshPort(String(m.sshPort || 22));
    setSshIdentityFile(m.sshIdentityFile ?? '');
    setSshExtraArgs(m.sshExtraArgs ?? '');
    setKeepaliveMode(m.keepaliveMode);
    setDefaultCwd(m.defaultCwd || '~');
    setFormError(null);
    setFormOpen(true);
  };

  const submitForm = async () => {
    setFormError(null);
    if (!name.trim()) { setFormError(t('remoteMachines.errName')); return; }
    if (mode === 'ssh' && !sshHost.trim()) { setFormError(t('remoteMachines.errSshHost')); return; }
    setSaving(true);
    try {
      const input: RemoteMachineInput = {
        ...(editingId ? { id: editingId } : {}),
        name: name.trim(),
        mode,
        sshHost: mode === 'ssh' ? sshHost.trim() : null,
        sshPort: mode === 'ssh' ? (Number(sshPort) || 22) : 22,
        sshIdentityFile: mode === 'ssh' && sshIdentityFile.trim() ? sshIdentityFile.trim() : null,
        sshExtraArgs: mode === 'ssh' && sshExtraArgs.trim() ? sshExtraArgs.trim() : null,
        keepaliveMode: mode === 'ssh' ? keepaliveMode : 'none',
        defaultCwd: defaultCwd.trim() || '~'
      };
      const res = await window.cth.remoteSaveMachine(input);
      if (!res.ok) {
        setFormError(res.error ?? 'Save failed');
        return;
      }
      setFormOpen(false);
      if (res.bootstrap) setBootstrap(res.bootstrap);
      await refresh();
    } finally {
      setSaving(false);
    }
  };

  const runProbe = async (id: string) => {
    setProbing((p) => ({ ...p, [id]: true }));
    setProbeMsg((m) => ({ ...m, [id]: '' }));
    try {
      const res = await window.cth.remoteProbeMachine(id);
      if (res.probe.ok) {
        setProbeMsg((m) => ({
          ...m,
          [id]: t('remoteMachines.probeOk', {
            ms: res.probe.latencyMs ?? 0,
            count: res.probe.detectedClis?.length ?? 0
          })
        }));
      } else {
        setProbeMsg((m) => ({ ...m, [id]: res.probe.error ?? t('remoteMachines.probeFailed') }));
      }
      await refresh();
    } finally {
      setProbing((p) => { const n = { ...p }; delete n[id]; return n; });
    }
  };

  const showBootstrap = async (id: string) => {
    const machine = machines.find((m) => m.id === id);
    if (machine && machine.mode !== 'agent') return;
    const res = await window.cth.remoteGetBootstrap(id);
    if (res.ok && res.bootstrap) setBootstrap(res.bootstrap);
  };

  const rotateToken = async (id: string) => {
    const machine = machines.find((m) => m.id === id);
    if (machine && machine.mode !== 'agent') return;
    const res = await window.cth.remoteRotateToken(id);
    if (res.ok && res.bootstrap) setBootstrap(res.bootstrap);
  };

  const revokeDevices = async (id: string) => {
    await window.cth.remoteRevokeDevices(id);
    await refresh();
  };

  const removeMachine = async (id: string) => {
    const machine = machines.find((m) => m.id === id);
    const affected = useStore.getState().agents.filter((a) => a.remoteMachineId === id && !a.archived);
    const msg = affected.length > 0
      ? t('remoteMachines.deleteConfirmWithAgents', {
          name: machine?.name ?? id,
          count: affected.length,
          agents: affected.map((a) => a.name).join(', ')
        })
      : t('remoteMachines.deleteConfirm', { name: machine?.name ?? id });
    if (!confirm(msg)) return;
    await window.cth.remoteDeleteMachine(id);
    if (bootstrap?.machineId === id) setBootstrap(null);
    await refresh();
  };

  const plaintextOnlineCount = machines.filter((m) => m.mode === 'agent' && m.status === 'online' && !m.encrypted).length;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 12, padding: '12px 14px 18px', overflow: 'auto', flex: 1 }}>
      {/* Header & quick add */}
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
        <div>
          <div style={{ fontFamily: 'var(--cth-font-label)', fontSize: 'var(--cth-text-xs)', color: 'var(--cth-ink-900)' }}>
            {t('remoteMachines.title')}
          </div>
          <div style={{ fontFamily: 'var(--cth-font-ui)', fontSize: 'var(--cth-text-base)', color: 'var(--cth-ink-600)', marginTop: 2 }}>
            {t('remoteMachines.subtitle')}
          </div>
        </div>
        <div style={{ display: 'flex', gap: 6 }}>
          <PixelButton size="sm" variant="primary" onClick={() => openCreate('agent')}>
            + {t('remoteMachines.addAgentBtn')}
          </PixelButton>
          <PixelButton size="sm" variant="secondary" onClick={() => openCreate('ssh')}>
            + {t('remoteMachines.addSshBtn')}
          </PixelButton>
        </div>
      </div>

      {/* Scheme B Gateway Control Card */}
      <div style={cardStyle}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <span style={{
              width: 8, height: 8, borderRadius: '50%', display: 'inline-block',
              background: gateway?.running ? '#2f8f4e' : '#9c968b'
            }} />
            <span style={{ fontFamily: 'var(--cth-font-label)', fontSize: 'var(--cth-text-xs)', color: 'var(--cth-ink-900)' }}>
              {t('remoteMachines.gatewayTitle')}
            </span>
            <span style={chipStyle}>
              {gateway?.running
                ? t('remoteMachines.gatewayRunning', { port: gateway.port, count: gateway.connectedMachines })
                : t('remoteMachines.gatewayStopped')}
            </span>
          </div>
          <PixelButton
            size="sm"
            variant="secondary"
            disabled={gwBusy}
            onClick={() => void applyGateway(!(gateway?.enabled ?? true))}
          >
            {gateway?.enabled ? t('remoteMachines.disableGateway') : t('remoteMachines.enableGateway')}
          </PixelButton>
        </div>

        <div style={{ display: 'grid', gridTemplateColumns: '100px 1fr 150px auto', gap: 8, alignItems: 'end' }}>
          <div>
            <label style={labelStyle}>{t('remoteMachines.gatewayPort')}</label>
            <input value={gwPort} onChange={(e) => setGwPort(e.target.value)} style={inputStyle} />
          </div>
          <div>
            <label style={labelStyle}>{t('remoteMachines.gatewayPublicHost')}</label>
            <input
              value={gwPublicHost}
              onChange={(e) => setGwPublicHost(e.target.value)}
              placeholder={gateway?.publicHost ?? '192.168.x.x'}
              style={inputStyle}
            />
          </div>
          <div>
            <label style={labelStyle}>{t('remoteMachines.encryptionMode')}</label>
            <select
              value={gwEncryption}
              disabled={gwBusy}
              onChange={(e) => {
                const nextEnc = e.target.value as RemoteEncryptionMode;
                setGwEncryption(nextEnc);
                void applyGateway(undefined, nextEnc);
              }}
              style={{ ...inputStyle, fontFamily: 'var(--cth-font-ui)' }}
            >
              <option value="auto">{t('remoteMachines.encryptionAuto')}</option>
              <option value="require">{t('remoteMachines.encryptionRequire')}</option>
              <option value="off">{t('remoteMachines.encryptionOff')}</option>
            </select>
          </div>
          <PixelButton size="sm" variant="secondary" disabled={gwBusy} onClick={() => void applyGateway()}>
            {t('remoteMachines.apply')}
          </PixelButton>
        </div>

        {gateway?.fingerprint && (
          <div style={{
            display: 'flex', alignItems: 'center', justifyContent: 'space-between',
            gap: 8, flexWrap: 'wrap', padding: '6px 8px',
            background: 'var(--cth-cream-50)', boxShadow: 'inset 0 0 0 1px var(--cth-ink-150)'
          }}>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0, flex: 1 }}>
              <span style={{ fontFamily: 'var(--cth-font-label)', fontSize: 'var(--cth-text-xs)', color: 'var(--cth-ink-600)' }}>
                🔒 {t('remoteMachines.gatewayFingerprint')}
              </span>
              <span
                title={gateway.fingerprintHex}
                style={{ fontFamily: 'var(--cth-font-mono)', fontSize: 'var(--cth-text-sm)', color: 'var(--cth-ink-900)', wordBreak: 'break-all' }}
              >
                {gateway.fingerprint}
              </span>
              {gateway.fingerprintHex && (
                <span style={{ fontFamily: 'var(--cth-font-mono)', fontSize: 'var(--cth-text-xs)', color: 'var(--cth-ink-500)' }}>
                  {gateway.fingerprintHex}
                </span>
              )}
            </div>
            <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
              <button
                type="button"
                onClick={() => copyText('gw-fp', gateway.fingerprint)}
                style={{ ...chipStyle, border: 'none', cursor: 'pointer' }}
              >
                {copiedKey === 'gw-fp' ? t('remoteMachines.copied') : t('remoteMachines.copy')}
              </button>
              <PixelButton size="sm" variant="secondary" disabled={gwBusy} onClick={() => void resetGatewayIdentity()}>
                {confirmResetId ? t('remoteMachines.resetIdentityConfirm') : t('remoteMachines.resetIdentity')}
              </PixelButton>
            </div>
          </div>
        )}

        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
          <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 'var(--cth-text-sm)', color: 'var(--cth-ink-700)', cursor: 'pointer' }}>
            <input
              type="checkbox"
              checked={gwTlsEnabled}
              disabled={gwBusy}
              onChange={(e) => {
                const checked = e.target.checked;
                setGwTlsEnabled(checked);
                void applyGateway(undefined, undefined, checked);
              }}
            />
            <span>{t('remoteMachines.directTlsLabel')}</span>
          </label>
          {gateway?.tlsEnabled && gateway.tlsFingerprint && (
            <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
              <span style={{ fontFamily: 'var(--cth-font-mono)', fontSize: 'var(--cth-text-xs)', color: 'var(--cth-ink-600)' }}>
                {t('remoteMachines.tlsFingerprint')}: {gateway.tlsFingerprint.slice(0, 22)}…
              </span>
              <button
                type="button"
                onClick={() => copyText('gw-tls', gateway.tlsFingerprint!)}
                style={{ ...chipStyle, border: 'none', cursor: 'pointer' }}
              >
                {copiedKey === 'gw-tls' ? t('remoteMachines.copied') : t('remoteMachines.copy')}
              </button>
            </div>
          )}
        </div>

        {gateway && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, fontSize: 'var(--cth-text-xs)', color: 'var(--cth-ink-600)' }}>
              <span>
                {t('remoteMachines.auditSummary', {
                  failed: gateway.failedHandshakeCount ?? 0,
                  limited: gateway.rateLimitedCount ?? 0
                })}
              </span>
              <button
                type="button"
                onClick={() => setAuditOpen((v) => !v)}
                style={{ ...chipStyle, border: 'none', cursor: 'pointer' }}
              >
                {auditOpen ? t('remoteMachines.auditToggleHide') : t('remoteMachines.auditToggleShow')}
              </button>
            </div>
            {auditOpen && (
              <div style={{
                maxHeight: 130, overflow: 'auto', padding: '5px 8px',
                background: 'var(--cth-cream-50)', boxShadow: 'inset 0 0 0 1px var(--cth-ink-150)',
                fontFamily: 'var(--cth-font-mono)', fontSize: 'var(--cth-text-xs)',
                display: 'flex', flexDirection: 'column', gap: 3
              }}>
                {(gateway.recentAuditEvents ?? []).length === 0 ? (
                  <span style={{ color: 'var(--cth-ink-500)' }}>{t('remoteMachines.auditEmpty')}</span>
                ) : (
                  (gateway.recentAuditEvents ?? []).map((ev) => (
                    <div key={ev.id} style={{ color: ev.kind.includes('failed') || ev.kind.includes('rejected') || ev.kind.includes('error') || ev.kind.includes('rate_limited') ? 'var(--cth-coral)' : 'var(--cth-ink-700)' }}>
                      [{new Date(ev.ts).toLocaleTimeString()}] {ev.kind}{ev.machineId ? ` (${ev.machineId})` : ''}: {ev.detail}
                    </div>
                  ))
                )}
              </div>
            )}
          </div>
        )}

        {plaintextOnlineCount > 0 && (
          <div style={{
            padding: '6px 8px', background: 'var(--cth-coral-light)',
            boxShadow: 'inset 0 0 0 1px var(--cth-coral)',
            fontSize: 'var(--cth-text-sm)', color: 'var(--cth-ink-900)'
          }}>
            ⚠ {t('remoteMachines.plaintextUpgradeBanner', { count: plaintextOnlineCount })}
          </div>
        )}

        {gateway && gateway.candidateHosts.length > 0 && (
          <div style={{ display: 'flex', alignItems: 'center', gap: 5, flexWrap: 'wrap', fontSize: 'var(--cth-text-sm)', color: 'var(--cth-ink-600)' }}>
            <span>{t('remoteMachines.detectedIps')}:</span>
            {gateway.candidateHosts.map((ip) => (
              <button
                key={ip}
                type="button"
                onClick={() => setGwPublicHost(ip)}
                style={{
                  ...chipStyle,
                  border: 'none',
                  cursor: 'pointer',
                  background: (gwPublicHost || gateway.publicHost) === ip ? 'var(--cth-mint-light)' : 'var(--cth-cream-100)'
                }}
              >
                {ip}
              </button>
            ))}
          </div>
        )}
        {gateway?.lastError && (
          <div style={{ fontSize: 'var(--cth-text-sm)', color: 'var(--cth-coral)', fontFamily: 'var(--cth-font-mono)' }}>
            {gateway.lastError}
          </div>
        )}
      </div>

      {/* Add / Edit Machine Form */}
      {formOpen && (
        <div style={{ ...cardStyle, background: 'var(--cth-cream-100)', boxShadow: 'inset 0 0 0 1.5px var(--cth-ink-500)' }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
            <span style={{ fontFamily: 'var(--cth-font-label)', fontSize: 'var(--cth-text-xs)', color: 'var(--cth-ink-900)' }}>
              {editingId ? t('remoteMachines.editMachine') : t('remoteMachines.newMachine')}
            </span>
            <div style={{ display: 'flex', gap: 4 }}>
              {(['agent', 'ssh'] as const).map((m) => (
                <button
                  key={m}
                  type="button"
                  onClick={() => setMode(m)}
                  style={{
                    border: 'none', cursor: 'pointer', padding: '3px 8px',
                    fontFamily: 'var(--cth-font-label)', fontSize: 'var(--cth-text-xs)',
                    background: mode === m ? 'var(--cth-ink-900)' : 'var(--cth-paper-100)',
                    color: mode === m ? 'var(--cth-cream-50)' : 'var(--cth-ink-700)',
                    boxShadow: 'inset 0 0 0 1px var(--cth-ink-300)'
                  }}
                >
                  {m === 'agent' ? t('remoteMachines.modeAgent') : t('remoteMachines.modeSsh')}
                </button>
              ))}
            </div>
          </div>

          <div style={{ fontSize: 'var(--cth-text-base)', color: 'var(--cth-ink-600)' }}>
            {mode === 'agent' ? t('remoteMachines.modeAgentHint') : t('remoteMachines.modeSshHint')}
          </div>

          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
            <div>
              <label style={labelStyle}>{t('remoteMachines.fieldName')}</label>
              <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Win-GPU / Linux-Box" style={inputStyle} />
            </div>
            <div>
              <label style={labelStyle}>{t('remoteMachines.fieldDefaultCwd')}</label>
              <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                <input
                  value={defaultCwd}
                  onChange={(e) => setDefaultCwd(e.target.value)}
                  placeholder={mode === 'agent' ? '~' : '/home/dev/project'}
                  style={{ ...inputStyle, flex: 1 }}
                />
                {canBrowseEditing && (
                  <PixelButton size="sm" variant="secondary" onClick={() => setFolderPickerOpen(true)}>
                    <span style={{ display: 'inline-flex', gap: 4, alignItems: 'center' }}>
                      <Icon name="folder" /> {t('remoteMachines.browseRemote')}
                    </span>
                  </PixelButton>
                )}
              </div>
            </div>
          </div>

          {mode === 'ssh' && (
            <>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 90px 130px', gap: 8 }}>
                <div>
                  <label style={labelStyle}>{t('remoteMachines.fieldSshHost')}</label>
                  <input value={sshHost} onChange={(e) => setSshHost(e.target.value)} placeholder="ubuntu@192.168.1.50" style={inputStyle} />
                </div>
                <div>
                  <label style={labelStyle}>{t('remoteMachines.fieldSshPort')}</label>
                  <input value={sshPort} onChange={(e) => setSshPort(e.target.value)} placeholder="22" style={inputStyle} />
                </div>
                <div>
                  <label style={labelStyle}>{t('remoteMachines.fieldKeepalive')}</label>
                  <select
                    value={keepaliveMode}
                    onChange={(e) => setKeepaliveMode(e.target.value as SshKeepaliveMode)}
                    style={{ ...inputStyle, fontFamily: 'var(--cth-font-ui)' }}
                  >
                    <option value="none">{t('remoteMachines.keepaliveNone')}</option>
                    <option value="tmux">{t('remoteMachines.keepaliveTmux')}</option>
                  </select>
                </div>
              </div>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
                <div>
                  <label style={labelStyle}>{t('remoteMachines.fieldIdentityFile')}</label>
                  <input value={sshIdentityFile} onChange={(e) => setSshIdentityFile(e.target.value)} placeholder="~/.ssh/id_ed25519" style={inputStyle} />
                </div>
                <div>
                  <label style={labelStyle}>{t('remoteMachines.fieldExtraArgs')}</label>
                  <input value={sshExtraArgs} onChange={(e) => setSshExtraArgs(e.target.value)} placeholder="-J bastion" style={inputStyle} />
                </div>
              </div>
            </>
          )}

          {formError && (
            <div style={{ fontSize: 'var(--cth-text-base)', color: 'var(--cth-coral)' }}>{formError}</div>
          )}

          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 6 }}>
            <PixelButton size="sm" variant="secondary" onClick={() => setFormOpen(false)}>
              {t('common.cancel')}
            </PixelButton>
            <PixelButton size="sm" variant="primary" disabled={saving} onClick={() => void submitForm()}>
              {saving ? '...' : t('remoteMachines.saveMachine')}
            </PixelButton>
          </div>
        </div>
      )}

      {/* Scheme B Bootstrap Command Card */}
      {bootstrap && (
        <div style={{ ...cardStyle, background: 'var(--cth-sky-light)', boxShadow: 'inset 0 0 0 1.5px var(--cth-ink-500)' }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
            <span style={{ fontFamily: 'var(--cth-font-label)', fontSize: 'var(--cth-text-xs)', color: 'var(--cth-ink-900)' }}>
              {t('remoteMachines.bootstrapTitle', { name: bootstrap.machineName })}
            </span>
            <div style={{ display: 'flex', gap: 6 }}>
              <PixelButton size="sm" variant="secondary" onClick={() => void rotateToken(bootstrap.machineId)}>
                {t('remoteMachines.rotateToken')}
              </PixelButton>
              <PixelButton size="sm" variant="secondary" onClick={() => setBootstrap(null)}>
                {t('common.close')}
              </PixelButton>
            </div>
          </div>
          <div style={{ fontSize: 'var(--cth-text-base)', color: 'var(--cth-ink-700)' }}>
            {t('remoteMachines.bootstrapHint')}
          </div>
          <div style={{
            padding: '5px 8px', background: 'var(--cth-mint-light)',
            boxShadow: 'inset 0 0 0 1px var(--cth-ink-200)',
            fontSize: 'var(--cth-text-sm)', color: 'var(--cth-ink-900)',
            display: 'flex', flexDirection: 'column', gap: 2
          }}>
            <span>🔒 {t('remoteMachines.bootstrapSecurityNotice')}</span>
            <span style={{ fontSize: 'var(--cth-text-xs)', color: 'var(--cth-ink-700)' }}>
              {t('remoteMachines.bootstrapTicketNotice')}
            </span>
            {bootstrap.pin && (
              <span style={{ fontFamily: 'var(--cth-font-mono)', fontSize: 'var(--cth-text-xs)', color: 'var(--cth-ink-700)', wordBreak: 'break-all' }}>
                {t('remoteMachines.gatewayFingerprint')}: {bootstrap.pin}
              </span>
            )}
            {bootstrap.tlsPin && (
              <span style={{ fontFamily: 'var(--cth-font-mono)', fontSize: 'var(--cth-text-xs)', color: 'var(--cth-ink-700)', wordBreak: 'break-all' }}>
                {t('remoteMachines.tlsFingerprint')}: {bootstrap.tlsPin}
              </span>
            )}
            {bootstrap.workerSha256 && (
              <span style={{ fontFamily: 'var(--cth-font-mono)', fontSize: 'var(--cth-text-xs)', color: 'var(--cth-ink-700)', wordBreak: 'break-all' }}>
                {t('remoteMachines.workerShaLabel')}: {bootstrap.workerSha256.slice(0, 24)}…
              </span>
            )}
          </div>

          {([
            ['ps', 'Windows PowerShell (No SSH)', bootstrap.powershellCommand],
            ['bash', 'macOS / Linux Bash (No SSH)', bootstrap.bashCommand],
            ['node', 'Offline Single-File (md-remote-worker.cjs)', bootstrap.localNodeCommand]
          ] as const).map(([key, title, cmd]) => (
            <div key={key} style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                <span style={labelStyle}>{title}</span>
                <button
                  type="button"
                  onClick={() => copyText(key, cmd)}
                  style={{ ...chipStyle, border: 'none', cursor: 'pointer' }}
                >
                  {copiedKey === key ? t('remoteMachines.copied') : t('remoteMachines.copy')}
                </button>
              </div>
              <pre style={{
                margin: 0, padding: '6px 8px', background: 'var(--cth-paper-100)',
                boxShadow: 'inset 0 0 0 1px var(--cth-ink-200)',
                fontFamily: 'var(--cth-font-mono)', fontSize: 'var(--cth-text-sm)',
                whiteSpace: 'pre-wrap', wordBreak: 'break-all', color: 'var(--cth-ink-900)'
              }}>{cmd}</pre>
            </div>
          ))}
        </div>
      )}

      {/* Machine List */}
      {machines.length === 0 ? (
        <div style={{ ...cardStyle, color: 'var(--cth-ink-600)', fontSize: 'var(--cth-text-base)' }}>
          {t('remoteMachines.empty')}
        </div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          {machines.map((m) => {
            const tone = statusTone(m.status);
            const plaintextOnlineCount = machines.filter((m) => m.mode === 'agent' && m.status === 'online' && !m.encrypted).length;

  return (
              <div key={m.id} style={cardStyle}>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                    <span style={{ width: 8, height: 8, borderRadius: '50%', background: tone.dot, display: 'inline-block' }} />
                    <span style={{ fontFamily: 'var(--cth-font-label)', fontSize: 'var(--cth-text-xs)', color: 'var(--cth-ink-900)' }}>
                      {m.name}
                    </span>
                    <span style={{ ...chipStyle, background: tone.bg }}>
                      {t(`remoteMachines.status_${m.status}`)}
                    </span>
                    <span style={chipStyle}>
                      {m.mode === 'agent' ? t('remoteMachines.badgeAgent') : t('remoteMachines.badgeSsh')}
                    </span>
                    {m.mode === 'agent' && m.status === 'online' && (
                      <span
                        title={m.securityMode}
                        style={{
                          ...chipStyle,
                          background: m.encrypted ? 'var(--cth-mint-light)' : 'var(--cth-coral-light)',
                          color: 'var(--cth-ink-900)'
                        }}
                      >
                        {m.encrypted ? `🔒 ${t('remoteMachines.badgeEncrypted')}` : `⚠ ${t('remoteMachines.badgePlaintext')}`}
                      </span>
                    )}
                    {m.mode === 'agent' && m.status === 'online' && m.encrypted && m.sasCode && (
                      <span style={{ ...chipStyle, background: 'var(--cth-cream-50)' }}>
                        {t('remoteMachines.badgeSas', { code: m.sasCode })}
                      </span>
                    )}
                    {m.mode === 'agent' && (m.enrolledDeviceCount ?? 0) > 0 && (
                      <span style={{ ...chipStyle, background: 'var(--cth-sky-light)' }}>
                        {t('remoteMachines.enrolledDevices', { count: m.enrolledDeviceCount })}
                      </span>
                    )}
                    {m.activeSessionCount > 0 && (
                      <span style={{ ...chipStyle, background: 'var(--cth-mint-light)' }}>
                        {t('remoteMachines.activeSessions', { count: m.activeSessionCount })}
                      </span>
                    )}
                  </div>
                  <div style={{ display: 'flex', gap: 5, flexWrap: 'wrap' }}>
                    <PixelButton size="sm" variant="secondary" disabled={probing[m.id]} onClick={() => void runProbe(m.id)}>
                      {probing[m.id] ? '...' : t('remoteMachines.probe')}
                    </PixelButton>
                    {m.mode === 'agent' && (
                      <PixelButton size="sm" variant="secondary" onClick={() => void showBootstrap(m.id)}>
                        {t('remoteMachines.setupCmd')}
                      </PixelButton>
                    )}
                    {m.mode === 'agent' && (m.enrolledDeviceCount ?? 0) > 0 && (
                      <PixelButton size="sm" variant="secondary" onClick={() => void revokeDevices(m.id)}>
                        {t('remoteMachines.revokeDevices')}
                      </PixelButton>
                    )}
                    <PixelButton size="sm" variant="secondary" onClick={() => openEdit(m)}>
                      {t('remoteMachines.edit')}
                    </PixelButton>
                    <PixelButton size="sm" variant="secondary" onClick={() => void removeMachine(m.id)}>
                      {t('remoteMachines.delete')}
                    </PixelButton>
                  </div>
                </div>

                <div style={{ display: 'flex', flexWrap: 'wrap', gap: '4px 12px', fontFamily: 'var(--cth-font-mono)', fontSize: 'var(--cth-text-sm)', color: 'var(--cth-ink-700)' }}>
                  {m.mode === 'ssh' && m.sshHost && (
                    <span>ssh://{m.sshHost}:{m.sshPort}{m.keepaliveMode === 'tmux' ? ' (tmux)' : ''}</span>
                  )}
                  <span>cwd: {m.defaultCwd}</span>
                  {m.platform && <span>{m.platform}/{m.arch ?? '?'}{m.hostname ? ` · ${m.hostname}` : ''}</span>}
                  {m.latencyMs !== null && <span>{m.latencyMs}ms</span>}
                </div>

                {m.detectedClis.length > 0 && (
                  <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap', alignItems: 'center' }}>
                    <span style={{ fontSize: 'var(--cth-text-sm)', color: 'var(--cth-ink-500)' }}>CLIs:</span>
                    {m.detectedClis.map((cli) => (
                      <span key={cli} style={{ ...chipStyle, background: 'var(--cth-cream-50)' }}>{cli}</span>
                    ))}
                  </div>
                )}

                {(probeMsg[m.id] || m.lastError) && (
                  <div style={{
                    fontSize: 'var(--cth-text-sm)',
                    fontFamily: 'var(--cth-font-mono)',
                    color: m.status === 'error' || (!probeMsg[m.id] && m.lastError) ? 'var(--cth-coral)' : 'var(--cth-ink-600)'
                  }}>
                    {probeMsg[m.id] || m.lastError}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
      {folderPickerOpen && editingMachine && (
        <RemoteFolderPickerModal
          machine={editingMachine}
          initialPath={defaultCwd.trim() || editingMachine.defaultCwd || '~'}
          onSelect={(selected) => {
            setDefaultCwd(selected);
            setFolderPickerOpen(false);
          }}
          onClose={() => setFolderPickerOpen(false)}
        />
      )}
    </div>
  );
}
