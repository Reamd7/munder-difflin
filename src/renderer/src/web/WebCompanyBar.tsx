import { useEffect, useState } from 'react';
import type { WebCompanyInfo } from '@shared/webAccess';
import type { WebConnectionState } from './webTransport';

export const WEB_COMPANY_BAR_HEIGHT = 34;

export interface WebCompanyBarProps {
  activeCompanyId: string;
  initialCompanies: WebCompanyInfo[];
  allowRemoteFloorLaunch: boolean;
  connectionState: WebConnectionState;
  kickedReason?: string;
  onLogout: () => void;
}

export function WebCompanyBar({
  activeCompanyId,
  initialCompanies,
  allowRemoteFloorLaunch,
  connectionState,
  kickedReason,
  onLogout
}: WebCompanyBarProps) {
  const [companies, setCompanies] = useState<WebCompanyInfo[]>(initialCompanies);
  const [launching, setLaunching] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    const poll = async () => {
      try {
        const res = await fetch('/api/companies', { cache: 'no-store' });
        if (!res.ok) return;
        const data = await res.json() as { ok?: boolean; companies?: WebCompanyInfo[] };
        if (alive && data.ok && Array.isArray(data.companies)) {
          setCompanies(data.companies);
        }
      } catch { /* keep last known list */ }
    };
    const iv = setInterval(() => { void poll(); }, 6000);
    return () => { alive = false; clearInterval(iv); };
  }, []);

  const switchCompany = (companyId: string) => {
    if (companyId === activeCompanyId) return;
    const url = new URL(window.location.href);
    url.searchParams.set('company', companyId);
    window.location.href = url.toString();
  };

  const openClosedCompany = async (company: WebCompanyInfo) => {
    if (!allowRemoteFloorLaunch || launching) return;
    setLaunching(company.id);
    setErr(null);
    try {
      const res = await fetch('/api/companies/open', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ harnessHome: company.harnessHome })
      });
      const data = await res.json().catch(() => ({})) as { ok?: boolean; companyId?: string; error?: string };
      if (!res.ok || !data.ok) {
        setErr(data.error || `Failed to open ${company.name}`);
        setLaunching(null);
        return;
      }
      switchCompany(data.companyId || company.id);
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Network error');
      setLaunching(null);
    }
  };

  const dotColor =
    connectionState === 'connected' ? '#22c55e'
    : connectionState === 'kicked' ? '#ef4444'
    : '#f59e0b';
  const statusText =
    connectionState === 'connected' ? 'LIVE'
    : connectionState === 'kicked' ? (kickedReason || 'DISCONNECTED')
    : 'RECONNECTING…';

  return (
    <div
      data-web-company-bar
      style={{
        height: WEB_COMPANY_BAR_HEIGHT,
        flexShrink: 0,
        display: 'flex',
        alignItems: 'center',
        gap: 8,
        padding: '0 10px',
        background: '#1c1816',
        color: '#f5efe0',
        borderBottom: '1px solid #3a322d',
        fontFamily: 'var(--cth-font-ui, system-ui, sans-serif)',
        fontSize: 12,
        overflowX: 'auto',
        whiteSpace: 'nowrap',
        zIndex: 1200
      }}
    >
      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontWeight: 700, letterSpacing: '0.04em', marginRight: 4 }}>
        <span style={{ width: 8, height: 8, borderRadius: '50%', background: dotColor, display: 'inline-block' }} />
        WEB · {statusText}
      </span>

      <div style={{ display: 'flex', alignItems: 'center', gap: 6, flex: 1, minWidth: 0 }}>
        {companies.map((c) => {
          const active = c.id === activeCompanyId;
          const isLaunching = launching === c.id;
          return (
            <button
              key={c.id}
              type="button"
              disabled={isLaunching || (!c.running && !allowRemoteFloorLaunch)}
              onClick={() => {
                if (c.running) switchCompany(c.id);
                else void openClosedCompany(c);
              }}
              title={c.running ? `${c.name} (${c.harnessHome})` : `Start ${c.name} (${c.harnessHome})`}
              style={{
                padding: '3px 9px',
                borderRadius: 4,
                border: active ? '1px solid #f5c469' : '1px solid #49403a',
                background: active ? '#382f27' : c.running ? '#292420' : 'transparent',
                color: active ? '#ffe29c' : c.running ? '#f5efe0' : '#a89f96',
                cursor: isLaunching ? 'wait' : (c.running || allowRemoteFloorLaunch) ? 'pointer' : 'not-allowed',
                fontSize: 12,
                fontWeight: active ? 700 : 500,
                display: 'inline-flex',
                alignItems: 'center',
                gap: 5
              }}
            >
              <span style={{
                width: 6,
                height: 6,
                borderRadius: '50%',
                background: c.running ? '#4ade80' : '#78716c',
                display: 'inline-block'
              }} />
              {c.officeNumber ? `#${c.officeNumber} ` : ''}{c.name}
              {!c.running && (isLaunching ? ' (starting…)' : ' (+ open)')}
            </button>
          );
        })}
      </div>

      {err && (
        <span style={{ color: '#fca5a5', fontSize: 11 }}>{err}</span>
      )}

      {connectionState === 'kicked' && (
        <button
          type="button"
          onClick={() => window.location.reload()}
          style={{
            padding: '2px 8px',
            borderRadius: 4,
            border: '1px solid #f59e0b',
            background: '#451a03',
            color: '#fde68a',
            cursor: 'pointer',
            fontSize: 11
          }}
        >
          Reconnect
        </button>
      )}

      <button
        type="button"
        onClick={onLogout}
        style={{
          padding: '2px 8px',
          borderRadius: 4,
          border: '1px solid #574d46',
          background: 'transparent',
          color: '#d6ccc2',
          cursor: 'pointer',
          fontSize: 11,
          flexShrink: 0
        }}
      >
        Sign out
      </button>
    </div>
  );
}
