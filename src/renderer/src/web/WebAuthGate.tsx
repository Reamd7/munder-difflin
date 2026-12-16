import { useState, type FormEvent } from 'react';

export interface WebAuthGateProps {
  initialError?: string | null;
  onAuthenticated: () => void;
}

export function WebAuthGate({ initialError, onAuthenticated }: WebAuthGateProps) {
  const [token, setToken] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(initialError ?? null);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const trimmed = token.trim();
    if (!trimmed || busy) return;
    setBusy(true);
    setError(null);
    try {
      const res = await fetch('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: trimmed })
      });
      const data = await res.json().catch(() => ({})) as { ok?: boolean; error?: string };
      if (!res.ok || !data.ok) {
        setError(data.error || `Login failed (${res.status})`);
        setBusy(false);
        return;
      }
      onAuthenticated();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Network error');
      setBusy(false);
    }
  };

  return (
    <div style={{
      minHeight: '100vh',
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'center',
      background: 'var(--cth-paper-200, #f5efe0)',
      color: 'var(--cth-ink-900, #1f1a17)',
      fontFamily: 'var(--cth-font-ui, system-ui, sans-serif)',
      padding: 20
    }}>
      <form
        onSubmit={(e) => { void submit(e); }}
        style={{
          width: 420,
          maxWidth: '100%',
          background: 'var(--cth-paper-100, #fffdf7)',
          border: '2px solid var(--cth-ink-900, #1f1a17)',
          boxShadow: '4px 4px 0 var(--cth-ink-900, #1f1a17)',
          padding: 24,
          display: 'flex',
          flexDirection: 'column',
          gap: 14
        }}
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
          <div style={{ fontSize: 18, fontWeight: 700, letterSpacing: '0.02em' }}>
            Munder Difflin · Web Access
          </div>
          <div style={{ fontSize: 13, color: 'var(--cth-ink-500, #665d52)', lineHeight: 1.5 }}>
            Enter the Access Token shown in Settings → Web Access on the host machine.
          </div>
        </div>

        <input
          type="password"
          value={token}
          onChange={(e) => setToken(e.target.value)}
          placeholder="Paste access token…"
          autoFocus
          style={{
            padding: '10px 12px',
            fontSize: 14,
            fontFamily: 'var(--cth-font-mono, monospace)',
            background: '#fff',
            color: '#111',
            border: '2px solid var(--cth-ink-500, #665d52)',
            outline: 'none'
          }}
        />

        {error && (
          <div style={{
            padding: '8px 10px',
            fontSize: 13,
            background: '#fde8e8',
            border: '1px solid #d9534f',
            color: '#991b1b'
          }}>
            {error}
          </div>
        )}

        <button
          type="submit"
          disabled={busy || !token.trim()}
          style={{
            padding: '10px 14px',
            fontSize: 14,
            fontWeight: 700,
            cursor: busy || !token.trim() ? 'default' : 'pointer',
            background: '#1f1a17',
            color: '#fffdf7',
            border: '2px solid #1f1a17',
            opacity: busy || !token.trim() ? 0.55 : 1
          }}
        >
          {busy ? 'Connecting…' : 'Sign in'}
        </button>
      </form>
    </div>
  );
}
