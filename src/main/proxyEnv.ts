/**
 * Universal proxy environment resolution for CLI children (`agy`, `claude`, `codex`, etc.).
 *
 * Priority:
 *  1. Explicit `configuredProxy` from HarnessConfig.httpProxy (`direct`/`off`/`none` disables proxy).
 *  2. Existing process env (`HTTPS_PROXY` / `HTTP_PROXY` / `https_proxy` / `http_proxy` / `ALL_PROXY`).
 *  3. Windows System Proxy auto-detection from `HKCU\Software\Microsoft\Windows\CurrentVersion\Internet Settings`.
 *
 * Whenever a proxy is active, `NO_PROXY` / `no_proxy` ALWAYS includes `127.0.0.1,localhost,::1`
 * so loopback hooks, `MD_WORK_ENDPOINT`, `IntegrationBroker`, and local MCP servers never route
 * through an external proxy.
 *
 * Zero Electron imports.
 */
import { spawnSync } from 'node:child_process';

export type ProxySource = 'disabled' | 'config' | 'env' | 'windows-system' | 'none';

export interface WindowsSystemProxy {
  proxyUrl: string | null;
  bypass: string[];
}

export interface ResolvedProxySettings {
  source: ProxySource;
  proxyUrl: string | null;
  noProxy: string;
}

const DISABLE_WORDS = new Set(['off', 'none', 'direct', 'false', '0']);
const WIN_PROXY_CACHE_TTL_MS = 15_000;

let cachedWinProxy: { at: number; value: WindowsSystemProxy } | null = null;

export function normalizeProxyUrl(raw: string | null | undefined): string | null {
  const s = (raw ?? '').trim();
  if (!s) return null;
  if (DISABLE_WORDS.has(s.toLowerCase())) return null;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(s)) return s;
  return `http://${s}`;
}

/**
 * Parse `reg.exe query "HKCU\Software\Microsoft\Windows\CurrentVersion\Internet Settings"` output.
 * Handles both single host (`127.0.0.1:7890`) and protocol map (`http=127.0.0.1:7890;https=127.0.0.1:7890`).
 */
export function parseWindowsRegProxyOutput(stdout: string): {
  enabled: boolean;
  proxyUrl: string | null;
  bypass: string[];
} {
  let enabled = false;
  let serverRaw = '';
  let overrideRaw = '';

  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const enableMatch = /^ProxyEnable\s+REG_DWORD\s+(0x[0-9a-fA-F]+|\d+)/i.exec(line);
    if (enableMatch) {
      enabled = Number(enableMatch[1]) === 1;
      continue;
    }
    const serverMatch = /^ProxyServer\s+REG_\w+\s+(.+)$/i.exec(line);
    if (serverMatch) {
      serverRaw = serverMatch[1].trim();
      continue;
    }
    const overrideMatch = /^ProxyOverride\s+REG_\w+\s+(.+)$/i.exec(line);
    if (overrideMatch) {
      overrideRaw = overrideMatch[1].trim();
    }
  }

  const bypass = overrideRaw
    ? overrideRaw
        .split(/[;,]/)
        .map((s) => s.trim())
        .filter((s) => Boolean(s) && s.toLowerCase() !== '<local>')
    : [];

  if (!enabled || !serverRaw) {
    return { enabled, proxyUrl: null, bypass };
  }

  let picked = serverRaw;
  if (serverRaw.includes('=')) {
    const entries = new Map<string, string>();
    for (const part of serverRaw.split(';')) {
      const eq = part.indexOf('=');
      if (eq <= 0) continue;
      const k = part.slice(0, eq).trim().toLowerCase();
      const v = part.slice(eq + 1).trim();
      if (k && v) entries.set(k, v);
    }
    picked = entries.get('https') ?? entries.get('http') ?? entries.get('socks') ?? '';
    if (picked && !picked.includes('://') && entries.has('socks') && !entries.has('https') && !entries.has('http')) {
      picked = `socks5://${picked}`;
    }
  }

  return {
    enabled: true,
    proxyUrl: normalizeProxyUrl(picked),
    bypass
  };
}

/** Auto-detect active Windows system proxy (cached 15s, never throws). */
export function detectWindowsSystemProxy(force = false): WindowsSystemProxy {
  if (process.platform !== 'win32') return { proxyUrl: null, bypass: [] };
  const now = Date.now();
  if (!force && cachedWinProxy && now - cachedWinProxy.at < WIN_PROXY_CACHE_TTL_MS) {
    return cachedWinProxy.value;
  }
  try {
    const res = spawnSync(
      'reg.exe',
      ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'],
      { encoding: 'utf8', windowsHide: true, timeout: 1500 }
    );
    if (res.status === 0 && typeof res.stdout === 'string') {
      const parsed = parseWindowsRegProxyOutput(res.stdout);
      const value: WindowsSystemProxy = {
        proxyUrl: parsed.enabled ? parsed.proxyUrl : null,
        bypass: parsed.bypass
      };
      cachedWinProxy = { at: now, value };
      return value;
    }
  } catch {
    // Registry unavailable; fail open with no proxy.
  }
  const empty: WindowsSystemProxy = { proxyUrl: null, bypass: [] };
  cachedWinProxy = { at: now, value: empty };
  return empty;
}

/** Merge loopback addresses (`127.0.0.1`, `localhost`, `::1`) into NO_PROXY without duplicates. */
export function withLoopbackBypass(existing?: string, extraBypass: readonly string[] = []): string {
  const seen = new Set<string>();
  const out: string[] = [];
  const add = (entry: string): void => {
    const t = entry.trim();
    if (!t) return;
    const key = t.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    out.push(t);
  };
  for (const part of (existing ?? '').split(',')) add(part);
  for (const host of ['127.0.0.1', 'localhost', '::1']) add(host);
  for (const part of extraBypass) {
    if (part.includes('*')) continue; // keep NO_PROXY safe for strict parsers (Go/Node/curl)
    add(part);
  }
  return out.join(',');
}

export function resolveProxySettings(opts: {
  configuredProxy?: string | null;
  parentEnv?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  winSystemProxy?: WindowsSystemProxy;
} = {}): ResolvedProxySettings {
  const parentEnv = opts.parentEnv ?? process.env;
  const platform = opts.platform ?? process.platform;
  const existingNoProxy = parentEnv.NO_PROXY ?? parentEnv.no_proxy;

  const rawCfg = (opts.configuredProxy ?? '').trim();
  if (rawCfg) {
    if (DISABLE_WORDS.has(rawCfg.toLowerCase())) {
      return {
        source: 'disabled',
        proxyUrl: null,
        noProxy: withLoopbackBypass(existingNoProxy)
      };
    }
    const url = normalizeProxyUrl(rawCfg);
    if (url) {
      return {
        source: 'config',
        proxyUrl: url,
        noProxy: withLoopbackBypass(existingNoProxy)
      };
    }
  }

  const fromEnv = normalizeProxyUrl(
    parentEnv.HTTPS_PROXY
      || parentEnv.HTTP_PROXY
      || parentEnv.https_proxy
      || parentEnv.http_proxy
      || parentEnv.ALL_PROXY
      || parentEnv.all_proxy
  );
  if (fromEnv) {
    return {
      source: 'env',
      proxyUrl: fromEnv,
      noProxy: withLoopbackBypass(existingNoProxy)
    };
  }

  if (platform === 'win32') {
    const win = opts.winSystemProxy ?? detectWindowsSystemProxy();
    if (win.proxyUrl) {
      return {
        source: 'windows-system',
        proxyUrl: win.proxyUrl,
        noProxy: withLoopbackBypass(existingNoProxy, win.bypass)
      };
    }
  }

  return {
    source: 'none',
    proxyUrl: null,
    noProxy: withLoopbackBypass(existingNoProxy)
  };
}

/** Build the environment patch merged into PTY spawns and CLI probes (`agy`, `claude`, `codex`, etc.). */
export function buildProxyEnvPatch(opts: {
  configuredProxy?: string | null;
  parentEnv?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  winSystemProxy?: WindowsSystemProxy;
} = {}): Record<string, string> {
  const resolved = resolveProxySettings(opts);
  if (resolved.source === 'disabled') {
    return {
      HTTP_PROXY: '',
      HTTPS_PROXY: '',
      http_proxy: '',
      https_proxy: '',
      NO_PROXY: resolved.noProxy,
      no_proxy: resolved.noProxy
    };
  }
  if (resolved.proxyUrl) {
    return {
      HTTP_PROXY: resolved.proxyUrl,
      HTTPS_PROXY: resolved.proxyUrl,
      http_proxy: resolved.proxyUrl,
      https_proxy: resolved.proxyUrl,
      NO_PROXY: resolved.noProxy,
      no_proxy: resolved.noProxy
    };
  }
  return {};
}
