import { useCallback, useEffect, useRef, useState } from 'react';
import type { WebAccessHost, WebAccessStatus, WebBindMode } from '@shared/webAccess';
import { copyTextInBrowser } from '@/web/webTransport';
import { PixelButton } from '../PixelButton';
import { settingsKit } from './classicChrome';

export function WebAccessSection() {
  const { sectionHead, sectionHeadTight, rule, input, label, chip, statusDot, errorText } = settingsKit;
  const [status, setStatus] = useState<WebAccessStatus | null>(null);
  const [portDraft, setPortDraft] = useState('17899');
  const portDirtyRef = useRef(false);
  const [showToken, setShowToken] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const load = useCallback(async (syncPort = false) => {
    try {
      const s = await window.cth.webAccessStatus();
      setStatus(s);
      if (syncPort || !portDirtyRef.current) {
        setPortDraft(String(s.port));
        portDirtyRef.current = false;
      }
      if (s.error) setError(s.error);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, []);

  useEffect(() => {
    void load(true);
    const iv = setInterval(() => { void load(false); }, 5000);
    return () => clearInterval(iv);
  }, [load]);

  const copyText = async (key: string, text: string) => {
    const ok = await copyTextInBrowser(text);
    if (ok) {
      setCopiedKey(key);
      setTimeout(() => setCopiedKey((cur) => cur === key ? null : cur), 1800);
    }
  };

  const applyPatch = async (patch: { enabled?: boolean; bindMode?: WebBindMode; port?: number; allowRemoteFloorLaunch?: boolean }) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const res = await window.cth.webAccessSaveConfig(patch);
      if (res.status) {
        setStatus(res.status);
        setPortDraft(String(res.status.port));
        portDirtyRef.current = false;
      }
      if (!res.ok) setError(res.error ?? 'Failed to save Web Access settings');
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const savePort = () => {
    const parsed = Number(portDraft.trim());
    if (!Number.isInteger(parsed) || parsed < 1024 || parsed > 65535) {
      setError('Port must be an integer between 1024 and 65535.');
      return;
    }
    void applyPatch({ port: parsed });
  };

  const rotateToken = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const res = await window.cth.webAccessRotateToken();
      if (res.status) setStatus(res.status);
      if (!res.ok) setError(res.error ?? 'Failed to rotate token');
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const kickClients = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await window.cth.webAccessKickClients();
      await load(false);
    } finally {
      setBusy(false);
    }
  };

  const kindColor = (kind: WebAccessHost['kind']): string => {
    switch (kind) {
      case 'tailscale': return '#2563eb';
      case 'easytier': return '#7c3aed';
      case 'lan': return '#059669';
      case 'localhost': return '#57534e';
      default: return '#6b7280';
    }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      <div>
        <div style={sectionHeadTight}>Web Access (Browser &amp; Multi-Company Hub)</div>
        <p style={{ margin: '4px 0 0', fontSize: 'var(--cth-text-base)', color: 'var(--cth-ink-500)', lineHeight: '18px' }}>
          Access the full Munder Difflin UI and live terminals from a browser over localhost, LAN, Tailscale, or EasyTier.
          One unified port routes to all running companies.
        </p>
      </div>

      {status && (
        <>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <span style={statusDot(status.running)} />
              <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                <span style={{ fontSize: 'var(--cth-text-md)', fontWeight: 600, color: 'var(--cth-ink-900)' }}>
                  {status.running
                    ? `Running on ${status.bindHost}:${status.port}`
                    : status.enabled ? 'Enabled (waiting for hub)' : 'Disabled'}
                </span>
                <span style={{ fontSize: 'var(--cth-text-sm)', color: 'var(--cth-ink-500)' }}>
                  {status.companies.filter((c) => c.running).length} live company(ies) · {status.connectedClients} browser client(s)
                  {status.hubPid ? ` · Hub PID ${status.hubPid}` : ''}
                </span>
              </div>
            </div>
            <div style={{ display: 'flex', gap: 8 }}>
              {status.running && !window.cth.isWeb && (
                <PixelButton
                  variant="secondary"
                  size="sm"
                  onClick={() => {
                    const local = status.hosts.find((h) => h.kind === 'localhost')?.tokenUrl ?? `http://127.0.0.1:${status.port}/#token=${encodeURIComponent(status.token)}`;
                    void window.cth.openExternal(local);
                  }}
                >
                  Open in Browser
                </PixelButton>
              )}
              <PixelButton
                variant={status.enabled ? 'primary' : 'secondary'}
                size="sm"
                disabled={busy}
                onClick={() => void applyPatch({ enabled: !status.enabled })}
              >
                {status.enabled ? 'ON' : 'OFF'}
              </PixelButton>
            </div>
          </div>

          <div style={rule} />

          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            <div style={sectionHead}>Network &amp; Port</div>

            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <PixelButton
                variant={status.bindMode === 'loopback' ? 'primary' : 'secondary'}
                size="sm"
                disabled={busy}
                onClick={() => void applyPatch({ bindMode: 'loopback' })}
              >
                Localhost Only (127.0.0.1)
              </PixelButton>
              <PixelButton
                variant={status.bindMode === 'lan' ? 'primary' : 'secondary'}
                size="sm"
                disabled={busy}
                onClick={() => void applyPatch({ bindMode: 'lan' })}
              >
                LAN / Tailscale / EasyTier (0.0.0.0)
              </PixelButton>
            </div>

            {status.bindMode === 'lan' && (
              <div style={{
                padding: '8px 12px',
                background: 'var(--cth-coral-light, #fef3c7)',
                boxShadow: 'inset 0 0 0 1px var(--cth-ink-300)',
                fontSize: 'var(--cth-text-sm)',
                lineHeight: '18px',
                color: 'var(--cth-ink-900)'
              }}>
                Listening on <code>0.0.0.0:{status.port}</code> exposes all active network adapters (LAN, Tailscale, EasyTier).
                Access always requires the token below. On Windows, allow TCP port <code>{status.port}</code> in Windows Firewall if remote devices cannot connect.
              </div>
            )}

            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <label style={{ ...label, marginBottom: 0, minWidth: 48 }}>Port</label>
              <input
                type="number"
                min={1024}
                max={65535}
                value={portDraft}
                onChange={(e) => {
                  portDirtyRef.current = true;
                  setPortDraft(e.target.value);
                }}
                style={{ ...input, width: 110 }}
              />
              <PixelButton
                variant="secondary"
                size="sm"
                disabled={busy || Number(portDraft) === status.port}
                onClick={savePort}
              >
                Apply Port
              </PixelButton>
            </div>

            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, marginTop: 4 }}>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                <span style={{ fontSize: 'var(--cth-text-base)', color: 'var(--cth-ink-900)', fontWeight: 600 }}>
                  Allow launching closed companies from browser
                </span>
                <span style={{ fontSize: 'var(--cth-text-sm)', color: 'var(--cth-ink-500)' }}>
                  Lets authenticated browsers start remembered companies directly from the top Company Switcher.
                </span>
              </div>
              <PixelButton
                variant={status.allowRemoteFloorLaunch ? 'primary' : 'secondary'}
                size="sm"
                disabled={busy}
                onClick={() => void applyPatch({ allowRemoteFloorLaunch: !status.allowRemoteFloorLaunch })}
              >
                {status.allowRemoteFloorLaunch ? 'ON' : 'OFF'}
              </PixelButton>
            </div>
          </div>

          <div style={rule} />

          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            <div style={sectionHead}>Access Token &amp; Sessions</div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <input
                type={showToken ? 'text' : 'password'}
                readOnly
                value={status.token}
                style={{ ...input, flex: 1, minWidth: 200, fontFamily: 'var(--cth-font-mono)' }}
              />
              <PixelButton variant="secondary" size="sm" onClick={() => setShowToken((v) => !v)}>
                {showToken ? 'Hide' : 'Show'}
              </PixelButton>
              <PixelButton variant="secondary" size="sm" onClick={() => void copyText('token', status.token)}>
                {copiedKey === 'token' ? 'Copied' : 'Copy'}
              </PixelButton>
              <PixelButton variant="secondary" size="sm" disabled={busy} onClick={() => void rotateToken()}>
                Rotate
              </PixelButton>
              <PixelButton variant="destructive" size="sm" disabled={busy} onClick={() => void kickClients()}>
                Kick Clients
              </PixelButton>
            </div>
          </div>

          <div style={rule} />

          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            <div style={sectionHead}>Reachable URLs</div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              {status.hosts.map((h) => (
                <div
                  key={`${h.kind}-${h.ip}`}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: 8,
                    padding: '6px 10px',
                    background: 'var(--cth-paper-100)',
                    boxShadow: 'inset 0 0 0 1px var(--cth-ink-200)'
                  }}
                >
                  <span style={{
                    ...chip,
                    background: kindColor(h.kind),
                    color: '#fff',
                    fontSize: 11,
                    padding: '2px 6px'
                  }}>
                    {h.kind.toUpperCase()}
                  </span>
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div style={{ fontSize: 'var(--cth-text-sm)', fontFamily: 'var(--cth-font-mono)', color: 'var(--cth-ink-900)', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                      {h.url}
                    </div>
                    <div style={{ fontSize: 11, color: 'var(--cth-ink-500)' }}>{h.label}</div>
                  </div>
                  <PixelButton variant="secondary" size="sm" onClick={() => void copyText(`url-${h.ip}`, h.url)}>
                    {copiedKey === `url-${h.ip}` ? 'Copied' : 'Copy URL'}
                  </PixelButton>
                  {h.tokenUrl && (
                    <PixelButton variant="primary" size="sm" onClick={() => void copyText(`tok-${h.ip}`, h.tokenUrl!)}>
                      {copiedKey === `tok-${h.ip}` ? 'Copied' : 'Copy Login Link'}
                    </PixelButton>
                  )}
                </div>
              ))}
            </div>
          </div>
        </>
      )}

      {error && <div style={errorText}>{error}</div>}
    </div>
  );
}
