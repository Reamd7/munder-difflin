import { useCallback, useEffect, useRef, useState, type ComponentType } from 'react';
import { createCthBridge } from '@shared/cthBridge';
import type { WebBootstrapPayload } from '@shared/webAccess';
import { WebAuthGate } from './WebAuthGate';
import { WebCompanyBar, WEB_COMPANY_BAR_HEIGHT } from './WebCompanyBar';
import { createWebTransport, type WebConnectionState, type WebTransportController } from './webTransport';

type Phase = 'checking' | 'login' | 'loading' | 'ready' | 'error';

function extractHashToken(): string | null {
  const hash = window.location.hash;
  if (!hash) return null;
  const match = /(?:^#|&)token=([^&]+)/.exec(hash);
  if (!match) return null;
  const token = decodeURIComponent(match[1]);
  // Immediately scrub token from the browser address bar / history.
  const cleanUrl = window.location.pathname + window.location.search;
  window.history.replaceState(null, '', cleanUrl);
  return token;
}

export function WebShell() {
  const [phase, setPhase] = useState<Phase>('checking');
  const [error, setError] = useState<string | null>(null);
  const [bootstrap, setBootstrap] = useState<WebBootstrapPayload | null>(null);
  const [connState, setConnState] = useState<WebConnectionState>('connecting');
  const [kickedReason, setKickedReason] = useState<string | undefined>(undefined);
  const [AppComponent, setAppComponent] = useState<ComponentType | null>(null);
  const controllerRef = useRef<WebTransportController | null>(null);

  const loadWorkspace = useCallback(async () => {
    setPhase('loading');
    setError(null);
    const params = new URLSearchParams(window.location.search);
    const requested = params.get('company');
    const query = requested ? `?company=${encodeURIComponent(requested)}` : '';

    try {
      const res = await fetch(`/api/bootstrap${query}`, { cache: 'no-store' });
      if (res.status === 401) {
        setPhase('login');
        return;
      }
      const data = await res.json().catch(() => ({})) as { ok?: boolean; bootstrap?: WebBootstrapPayload; error?: string };
      if (!res.ok || !data.ok || !data.bootstrap) {
        setError(data.error || `Failed to load company (${res.status})`);
        setPhase('error');
        return;
      }

      const boot = data.bootstrap;
      // Keep URL synced to the active company id so reload returns to the same company.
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

      // Dynamically import the main app shell AFTER `window.cth` is hydrated so
      // store initialization (`readRosterSync`, `configHomeSync`, `season`, etc.)
      // sees a real bridge on its very first evaluation.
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
      const hashToken = extractHashToken();
      if (hashToken) {
        try {
          const loginRes = await fetch('/api/auth/login', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ token: hashToken })
          });
          if (!alive) return;
          if (loginRes.ok) {
            await loadWorkspace();
            return;
          }
          const d = await loginRes.json().catch(() => ({})) as { error?: string };
          setError(d.error || 'Token link expired or invalid');
          setPhase('login');
          return;
        } catch {
          if (!alive) return;
          setError('Could not reach host');
          setPhase('login');
          return;
        }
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
        fontFamily: 'system-ui, sans-serif'
      }}>
        <div style={{ fontWeight: 700, fontSize: 16 }}>Web Access Connection Error</div>
        <div style={{ color: '#991b1b', fontSize: 13 }}>{error}</div>
        <button
          type="button"
          onClick={() => { void loadWorkspace(); }}
          style={{ padding: '8px 16px', background: '#1f1a17', color: '#fff', border: 'none', cursor: 'pointer' }}
        >
          Retry
        </button>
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
      <div style={{ flex: 1, minHeight: 0, position: 'relative', height: `calc(100vh - ${WEB_COMPANY_BAR_HEIGHT}px)` }}>
        <AppComponent />
      </div>
    </div>
  );
}
