import { useCallback, useEffect, useRef, useState, type ComponentType } from 'react';
import { createCthBridge } from '@shared/cthBridge';
import type { WebBootstrapPayload } from '@shared/webAccess';
import { WebAuthGate } from './WebAuthGate';
import { WebCompanyBar, WEB_COMPANY_BAR_HEIGHT } from './WebCompanyBar';
import { createWebTransport, type WebConnectionState, type WebTransportController } from './webTransport';

type Phase = 'checking' | 'login' | 'loading' | 'ready' | 'error';

function extractInitialHashToken(): string | null {
  if (typeof window === 'undefined') return null;
  const hash = window.location.hash;
  if (!hash) return null;
  const match = /(?:^#|&)token=([^&]+)/.exec(hash);
  if (!match) return null;
  const token = decodeURIComponent(match[1]);
  const cleanUrl = window.location.pathname + window.location.search;
  window.history.replaceState(null, '', cleanUrl);
  return token;
}

// Captured ONCE at module evaluation so React <StrictMode> double-effect never
// loses the `#token=` parameter on the second mount.
let pendingHashToken: string | null = extractInitialHashToken();
let hashLoginPromise: Promise<{ ok: boolean; error?: string }> | null = null;

function consumeHashTokenLogin(): Promise<{ ok: boolean; error?: string }> | null {
  if (hashLoginPromise) return hashLoginPromise;
  if (!pendingHashToken) return null;
  const tok = pendingHashToken;
  pendingHashToken = null;
  hashLoginPromise = fetch('/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: tok })
  })
    .then(async (res) => {
      if (res.ok) return { ok: true };
      const d = await res.json().catch(() => ({})) as { error?: string };
      return { ok: false, error: d.error || 'Token link expired or invalid' };
    })
    .catch(() => ({ ok: false, error: 'Could not reach host' }));
  return hashLoginPromise;
}

export function WebShell() {
  const [phase, setPhase] = useState<Phase>('checking');
  const [error, setError] = useState<string | null>(null);
  const [companyOffline, setCompanyOffline] = useState(false);
  const [bootstrap, setBootstrap] = useState<WebBootstrapPayload | null>(null);
  const [connState, setConnState] = useState<WebConnectionState>('connecting');
  const [kickedReason, setKickedReason] = useState<string | undefined>(undefined);
  const [AppComponent, setAppComponent] = useState<ComponentType | null>(null);
  const controllerRef = useRef<WebTransportController | null>(null);

  useEffect(() => {
    document.documentElement.classList.add('cth-web-mode');
    return () => { document.documentElement.classList.remove('cth-web-mode'); };
  }, []);

  const loadWorkspace = useCallback(async () => {
    setPhase('loading');
    setError(null);
    setCompanyOffline(false);
    const params = new URLSearchParams(window.location.search);
    const requested = params.get('company');
    const query = requested ? `?company=${encodeURIComponent(requested)}` : '';

    try {
      const res = await fetch(`/api/bootstrap${query}`, { cache: 'no-store' });
      if (res.status === 401) {
        setPhase('login');
        return;
      }
      const data = await res.json().catch(() => ({})) as { ok?: boolean; code?: string; bootstrap?: WebBootstrapPayload; error?: string };
      if (!res.ok || !data.ok || !data.bootstrap) {
        if (data.code === 'company-offline') setCompanyOffline(true);
        setError(data.error || `Failed to load company (${res.status})`);
        setPhase('error');
        return;
      }

      const boot = data.bootstrap;
      if (boot.companyId && params.get('company') !== boot.companyId) {
        const nextUrl = new URL(window.location.href);
        nextUrl.searchParams.set('company', boot.companyId);
        window.history.replaceState(null, '', nextUrl.toString());
      }

      controllerRef.current?.close();
      const ctrl = createWebTransport(boot);
      controllerRef.current = ctrl;
      ctrl.onStateChange((s, reason) => {
        setConnState(s);
        if (reason) setKickedReason(reason);
      });

      window.cth = createCthBridge(ctrl.transport);
      await ctrl.ready;

      const mod = await import('../webAppMount');
      setBootstrap(boot);
      setAppComponent(() => mod.WebMountedApp);
      setPhase('ready');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to connect');
      setPhase('error');
    }
  }, []);

  useEffect(() => {
    let alive = true;
    const init = async () => {
      const loginAttempt = consumeHashTokenLogin();
      if (loginAttempt) {
        const res = await loginAttempt;
        if (!alive) return;
        if (res.ok) {
          await loadWorkspace();
          return;
        }
        setError(res.error || 'Token link expired or invalid');
        setPhase('login');
        return;
      }

      try {
        const res = await fetch('/api/auth/status', { cache: 'no-store' });
        const data = await res.json().catch(() => ({})) as { authenticated?: boolean };
        if (!alive) return;
        if (data.authenticated) {
          await loadWorkspace();
        } else {
          setPhase('login');
        }
      } catch {
        if (!alive) return;
        setPhase('login');
      }
    };
    void init();
    return () => {
      alive = false;
      controllerRef.current?.close();
    };
  }, [loadWorkspace]);

  const handleLogout = async () => {
    controllerRef.current?.close();
    try { await fetch('/api/auth/logout', { method: 'POST' }); } catch { /* ignore */ }
    window.location.href = '/';
  };

  if (phase === 'login') {
    return <WebAuthGate initialError={error} onAuthenticated={() => { void loadWorkspace(); }} />;
  }

  if (phase === 'error') {
    return (
      <div style={{
        minHeight: '100vh',
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 12,
        background: '#f5efe0',
        color: '#1f1a17',
        fontFamily: 'system-ui, sans-serif',
        padding: 20,
        textAlign: 'center'
      }}>
        <div style={{ fontWeight: 700, fontSize: 16 }}>
          {companyOffline ? 'Company is Offline' : 'Web Access Connection Error'}
        </div>
        <div style={{ color: '#991b1b', fontSize: 13 }}>{error}</div>
        <div style={{ display: 'flex', gap: 10 }}>
          <button
            type="button"
            onClick={() => { void loadWorkspace(); }}
            style={{ padding: '8px 16px', background: '#1f1a17', color: '#fff', border: 'none', cursor: 'pointer' }}
          >
            Retry
          </button>
          {companyOffline && (
            <button
              type="button"
              onClick={() => { window.location.href = '/'; }}
              style={{ padding: '8px 16px', background: '#fff', color: '#1f1a17', border: '1px solid #1f1a17', cursor: 'pointer' }}
            >
              Switch to Running Company
            </button>
          )}
        </div>
      </div>
    );
  }

  if (phase !== 'ready' || !bootstrap || !AppComponent) {
    return (
      <div style={{
        minHeight: '100vh',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        background: '#f5efe0',
        color: '#4a423a',
        fontFamily: 'system-ui, sans-serif',
        fontSize: 14
      }}>
        Connecting to Munder Difflin…
      </div>
    );
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100vh', width: '100vw', overflow: 'hidden' }}>
      <WebCompanyBar
        activeCompanyId={bootstrap.companyId}
        initialCompanies={bootstrap.companies}
        allowRemoteFloorLaunch={bootstrap.allowRemoteFloorLaunch}
        connectionState={connState}
        kickedReason={kickedReason}
        onLogout={() => { void handleLogout(); }}
      />
      <div style={{ flex: 1, minHeight: 0, position: 'relative', height: `calc(100vh - ${WEB_COMPANY_BAR_HEIGHT}px)`, overflow: 'hidden' }}>
        <AppComponent />
      </div>
    </div>
  );
}
