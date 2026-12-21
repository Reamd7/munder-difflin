import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { RoutingPolicyMode, SuperAgentChannel, SuperAgentConfig, VerifyMode } from '@shared/superagent';
import { PixelButton } from '../PixelButton';

const POLICY_CHANNELS: SuperAgentChannel[] = ['feishu', 'hifox', 'slack', 'github', 'webhook', 'a2a', 'cli', 'routine'];

export function SuperAgentChannelsSection({ onSummary }: { onSummary?: (summary: string) => void }) {
  const { t } = useTranslation();
  const [cfg, setCfg] = useState<SuperAgentConfig>({});
  const [endpoint, setEndpoint] = useState<string | null>(null);
  const [feishuHasSecret, setFeishuHasSecret] = useState(false);
  const [appId, setAppId] = useState('');
  const [appSecret, setAppSecret] = useState('');
  const [botOpenId, setBotOpenId] = useState('');
  const [apiBase, setApiBase] = useState('');
  const [a2aEnabled, setA2aEnabled] = useState(true);
  const [httpProxy, setHttpProxy] = useState('');
  const [activeProxyInfo, setActiveProxyInfo] = useState<{ source: string; proxyUrl: string | null } | null>(null);
  const [verifyMode, setVerifyMode] = useState<VerifyMode>('auto');
  const [verifyCommandsText, setVerifyCommandsText] = useState('');
  const [verifyMaxBounces, setVerifyMaxBounces] = useState(2);
  const [saving, setSaving] = useState(false);
  const [testMsg, setTestMsg] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await window.cth.superagentGetConfig();
      const c = res.config ?? {};
      setCfg(c);
      setEndpoint(res.endpoint ?? null);
      setFeishuHasSecret(Boolean(res.feishuHasSecret));
      setAppId(c.feishu?.appId ?? '');
      setBotOpenId(c.feishu?.botOpenId ?? '');
      setApiBase(c.feishu?.apiBase ?? '');
      setA2aEnabled(c.a2a?.enabled !== false);
      setHttpProxy(res.httpProxy ?? '');
      setActiveProxyInfo(res.proxy ? { source: res.proxy.source, proxyUrl: res.proxy.proxyUrl } : null);
      const vc = c.verify ?? {};
      setVerifyMode(vc.enabled === false || vc.mode === 'off' ? 'off' : (vc.mode ?? 'auto'));
      setVerifyCommandsText((vc.commands ?? []).join('\n'));
      setVerifyMaxBounces(typeof vc.maxBounces === 'number' ? vc.maxBounces : 2);
      const configuredCount = 2 + (c.feishu?.appId ? 1 : 0) + (c.a2a?.enabled !== false ? 1 : 0);
      onSummary?.(`${configuredCount} active`);
    } catch { /* best-effort */ }
  }, [onSummary]);

  useEffect(() => { void load(); }, [load]);

  const setPolicyMode = async (channel: SuperAgentChannel, mode: RoutingPolicyMode, target?: string) => {
    const nextPolicies = {
      ...(cfg.routingPolicies ?? {}),
      [channel]: mode === 'pinned' ? { mode, target: target || 'temp' } : { mode }
    };
    const nextCfg: SuperAgentConfig = { ...cfg, routingPolicies: nextPolicies };
    setCfg(nextCfg);
    await window.cth.superagentSaveConfig({ config: nextCfg });
  };

  const saveFeishuAndA2a = async () => {
    setSaving(true);
    setTestMsg(null);
    try {
      const nextCfg: SuperAgentConfig = {
        ...cfg,
        feishu: {
          ...(cfg.feishu ?? {}),
          enabled: Boolean(appId.trim()),
          appId: appId.trim() || undefined,
          botOpenId: botOpenId.trim() || undefined,
          apiBase: apiBase.trim() || undefined
        },
        a2a: {
          ...(cfg.a2a ?? {}),
          enabled: a2aEnabled
        },
        verify: {
          ...(cfg.verify ?? {}),
          enabled: verifyMode !== 'off',
          mode: verifyMode,
          commands: verifyCommandsText.split(/\r?\n/).map((s) => s.trim()).filter(Boolean),
          maxBounces: Math.max(0, Math.min(5, Math.floor(Number(verifyMaxBounces) || 0)))
        }
      };
      await window.cth.superagentSaveConfig({
        config: nextCfg,
        ...(appSecret.trim() ? { feishuSecrets: { appSecret: appSecret.trim() } } : {})
      });
      await window.cth.updateConfig({ httpProxy: httpProxy.trim() || undefined });
      setAppSecret('');
      await load();
      setTestMsg('Saved');
    } finally {
      setSaving(false);
    }
  };

  const testFeishu = async () => {
    setTestMsg(null);
    const res = await window.cth.superagentFeishuTest();
    setTestMsg(res.ok ? `OK (${res.botName ?? res.openId ?? 'connected'})` : `Error: ${res.error ?? 'failed'}`);
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 10, fontFamily: 'var(--cth-font-ui)', fontSize: 'var(--cth-text-base)' }}>
      {/* Universal CLI Network Proxy (agy / claude / codex) */}
      <div style={{ display: 'flex', flexDirection: 'column', gap: 4, paddingBottom: 6, borderBottom: '1px solid var(--cth-ink-200)' }}>
        <div style={{ fontFamily: 'var(--cth-font-label)', fontSize: 'var(--cth-text-xs)', color: 'var(--cth-ink-700)' }}>
          CLI PROXY (AGY / CLAUDE / CODEX)
        </div>
        <div style={{ fontSize: 'var(--cth-text-sm)', color: 'var(--cth-ink-500)', fontFamily: 'var(--cth-font-mono)' }}>
          Active: {activeProxyInfo?.proxyUrl ? `${activeProxyInfo.proxyUrl} (${activeProxyInfo.source})` : `none (${activeProxyInfo?.source ?? 'auto'})`} · NO_PROXY: 127.0.0.1,localhost,::1
        </div>
        <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
          <input
            type="text"
            value={httpProxy}
            onChange={(e) => setHttpProxy(e.target.value)}
            placeholder="Auto (env / Windows proxy) or e.g. http://127.0.0.1:7890 (or 'direct')"
            style={{ flex: 1, padding: '4px 6px', background: 'var(--cth-paper-100)', border: 'none', boxShadow: 'inset 0 0 0 1px var(--cth-ink-300)', fontFamily: 'var(--cth-font-mono)', fontSize: 'var(--cth-text-sm)', color: 'var(--cth-ink-900)' }}
          />
          <PixelButton size="sm" variant="secondary" disabled={saving} onClick={() => void saveFeishuAndA2a()}>
            {t('common.save')}
          </PixelButton>
        </div>
      </div>

      {/* Verify-on-Stop Delivery Gate */}
      <div style={{ display: 'flex', flexDirection: 'column', gap: 5, paddingBottom: 6, borderBottom: '1px solid var(--cth-ink-200)' }}>
        <div style={{ fontFamily: 'var(--cth-font-label)', fontSize: 'var(--cth-text-xs)', color: 'var(--cth-ink-700)' }}>
          {t('superagent.verifyConfig.title')}
        </div>
        <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
          <select
            value={verifyMode}
            onChange={(e) => setVerifyMode(e.target.value as VerifyMode)}
            style={{
              flex: 1, minWidth: 150, padding: '3px 6px', background: 'var(--cth-paper-100)',
              border: 'none', boxShadow: 'inset 0 0 0 1px var(--cth-ink-300)',
              fontFamily: 'var(--cth-font-ui)', fontSize: 'var(--cth-text-sm)', color: 'var(--cth-ink-900)'
            }}
          >
            <option value="auto">{t('superagent.verifyConfig.modeAuto')}</option>
            <option value="custom">{t('superagent.verifyConfig.modeCustom')}</option>
            <option value="off">{t('superagent.verifyConfig.modeOff')}</option>
          </select>
          <label style={{ display: 'flex', alignItems: 'center', gap: 4, fontSize: 'var(--cth-text-sm)', color: 'var(--cth-ink-700)' }}>
            <span>{t('superagent.verifyConfig.maxBounces')}</span>
            <input
              type="number"
              min={0}
              max={5}
              value={verifyMaxBounces}
              onChange={(e) => setVerifyMaxBounces(Number(e.target.value))}
              style={{
                width: 44, padding: '3px 5px', background: 'var(--cth-paper-100)',
                border: 'none', boxShadow: 'inset 0 0 0 1px var(--cth-ink-300)',
                fontFamily: 'var(--cth-font-mono)', fontSize: 'var(--cth-text-sm)', color: 'var(--cth-ink-900)'
              }}
            />
          </label>
          <PixelButton size="sm" variant="secondary" disabled={saving} onClick={() => void saveFeishuAndA2a()}>
            {t('common.save')}
          </PixelButton>
        </div>
        {verifyMode !== 'off' && (
          <textarea
            rows={2}
            value={verifyCommandsText}
            onChange={(e) => setVerifyCommandsText(e.target.value)}
            placeholder={t('superagent.verifyConfig.commandsPlaceholder')}
            style={{
              width: '100%', boxSizing: 'border-box', padding: '4px 6px',
              background: 'var(--cth-paper-100)', border: 'none',
              boxShadow: 'inset 0 0 0 1px var(--cth-ink-300)',
              fontFamily: 'var(--cth-font-mono)', fontSize: 'var(--cth-text-sm)', color: 'var(--cth-ink-900)',
              resize: 'vertical'
            }}
          />
        )}
      </div>

      {/* Per-channel Routing Policy (ADR-002) */}
      <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
        <div style={{ fontFamily: 'var(--cth-font-label)', fontSize: 'var(--cth-text-xs)', color: 'var(--cth-ink-700)' }}>
          {t('superagent.routing.label')}
        </div>
        {POLICY_CHANNELS.map((ch) => {
          const policy = cfg.routingPolicies?.[ch] ?? { mode: 'router' as RoutingPolicyMode };
          return (
            <div key={ch} style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
              <span style={{ width: 68, fontFamily: 'var(--cth-font-mono)', fontSize: 'var(--cth-text-sm)', color: 'var(--cth-ink-900)' }}>
                {ch.toUpperCase()}
              </span>
              <select
                value={policy.mode}
                onChange={(e) => void setPolicyMode(ch, e.target.value as RoutingPolicyMode, policy.target)}
                style={{
                  flex: 1, minWidth: 140, padding: '3px 6px', background: 'var(--cth-paper-100)',
                  border: 'none', boxShadow: 'inset 0 0 0 1px var(--cth-ink-300)',
                  fontFamily: 'var(--cth-font-ui)', fontSize: 'var(--cth-text-sm)', color: 'var(--cth-ink-900)'
                }}
              >
                <option value="router">{t('superagent.routing.router')}</option>
                <option value="observe">{t('superagent.routing.observe')}</option>
                <option value="pinned">{t('superagent.routing.pinned')}</option>
              </select>
              {policy.mode === 'pinned' && (
                <input
                  type="text"
                  value={policy.target ?? 'temp'}
                  onChange={(e) => void setPolicyMode(ch, 'pinned', e.target.value)}
                  placeholder="temp / agentId"
                  style={{
                    width: 100, padding: '3px 6px', background: 'var(--cth-paper-100)',
                    border: 'none', boxShadow: 'inset 0 0 0 1px var(--cth-ink-300)',
                    fontFamily: 'var(--cth-font-mono)', fontSize: 'var(--cth-text-sm)', color: 'var(--cth-ink-900)'
                  }}
                />
              )}
            </div>
          );
        })}
      </div>

      {/* Feishu (ADR-009) */}
      <div style={{ display: 'flex', flexDirection: 'column', gap: 6, paddingTop: 6, borderTop: '1px solid var(--cth-ink-200)' }}>
        <div style={{ fontFamily: 'var(--cth-font-label)', fontSize: 'var(--cth-text-xs)', color: 'var(--cth-ink-700)' }}>
          {t('superagent.routing.feishu')}
        </div>
        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
          <input
            type="text"
            value={appId}
            onChange={(e) => setAppId(e.target.value)}
            placeholder="App ID (cli_...)"
            style={{ flex: 1, minWidth: 120, padding: '4px 6px', background: 'var(--cth-paper-100)', border: 'none', boxShadow: 'inset 0 0 0 1px var(--cth-ink-300)', fontFamily: 'var(--cth-font-mono)', fontSize: 'var(--cth-text-sm)', color: 'var(--cth-ink-900)' }}
          />
          <input
            type="password"
            value={appSecret}
            onChange={(e) => setAppSecret(e.target.value)}
            placeholder={feishuHasSecret ? '•••••••• (saved)' : 'App Secret'}
            style={{ flex: 1, minWidth: 120, padding: '4px 6px', background: 'var(--cth-paper-100)', border: 'none', boxShadow: 'inset 0 0 0 1px var(--cth-ink-300)', fontFamily: 'var(--cth-font-mono)', fontSize: 'var(--cth-text-sm)', color: 'var(--cth-ink-900)' }}
          />
        </div>
        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
          <input
            type="text"
            value={botOpenId}
            onChange={(e) => setBotOpenId(e.target.value)}
            placeholder="Bot Open ID (ou_...)"
            style={{ flex: 1, minWidth: 120, padding: '4px 6px', background: 'var(--cth-paper-100)', border: 'none', boxShadow: 'inset 0 0 0 1px var(--cth-ink-300)', fontFamily: 'var(--cth-font-mono)', fontSize: 'var(--cth-text-sm)', color: 'var(--cth-ink-900)' }}
          />
          <input
            type="text"
            value={apiBase}
            onChange={(e) => setApiBase(e.target.value)}
            placeholder="API Base (default open.feishu.cn)"
            style={{ flex: 1, minWidth: 140, padding: '4px 6px', background: 'var(--cth-paper-100)', border: 'none', boxShadow: 'inset 0 0 0 1px var(--cth-ink-300)', fontFamily: 'var(--cth-font-mono)', fontSize: 'var(--cth-text-sm)', color: 'var(--cth-ink-900)' }}
          />
        </div>

        {/* A2A + CLI + iMessage status */}
        <label style={{ display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer', fontSize: 'var(--cth-text-sm)', color: 'var(--cth-ink-900)' }}>
          <input type="checkbox" checked={a2aEnabled} onChange={(e) => setA2aEnabled(e.target.checked)} />
          <span>{t('superagent.routing.a2a')} ({endpoint ? `${endpoint}/.well-known/agent.json` : 'local loopback'})</span>
        </label>
        <div style={{ fontSize: 'var(--cth-text-sm)', color: 'var(--cth-ink-500)', fontFamily: 'var(--cth-font-mono)' }}>
          {t('superagent.routing.cli')}: {endpoint ?? 'starting…'} · {t('superagent.routing.imessage')}
        </div>

        <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
          <PixelButton size="sm" variant="primary" disabled={saving} onClick={() => void saveFeishuAndA2a()}>
            {t('common.save')}
          </PixelButton>
          <PixelButton size="sm" variant="secondary" onClick={() => void testFeishu()}>
            Test Feishu
          </PixelButton>
          {testMsg && <span style={{ fontSize: 'var(--cth-text-sm)', color: 'var(--cth-ink-700)' }}>{testMsg}</span>}
        </div>
      </div>
    </div>
  );
}
