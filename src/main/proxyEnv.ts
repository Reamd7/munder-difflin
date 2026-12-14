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

export type ProxyEnvPatch = Record<string, string | undefined>;

export const PROXY_ENV_KEYS = [
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'http_proxy',
  'https_proxy',
  'all_proxy'
] as const;

function stripOuterQuotes(raw: string): string {
  let s = raw.trim();
  while (
    s.length >= 2 &&
    ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'")))
  ) {
    s = s.slice(1, -1).trim();
  }
  return s;
}

function collectCaseInsensitiveEnv(env: NodeJS.ProcessEnv, lowerName: string): string[] {
  const out: string[] = [];
  for (const [k, v] of Object.entries(env)) {
    if (k.toLowerCase() === lowerName && typeof v === 'string' && v.trim()) {
      out.push(v);
    }
  }
  return out;
}

function getEnvCaseInsensitive(env: NodeJS.ProcessEnv, names: readonly string[]): string | undefined {
  for (const name of names) {
    const exact = env[name];
    if (typeof exact === 'string' && exact.trim()) return exact;
  }
  const wanted = names.map((n) => n.toLowerCase());
  for (const w of wanted) {
    for (const [k, v] of Object.entries(env)) {
      if (k.toLowerCase() === w && typeof v === 'string' && v.trim()) return v;
    }
  }
  return undefined;
}

/** Merge loopback addresses (`127.0.0.1`, `localhost`, `::1`) into NO_PROXY without duplicates or stray quotes. */
export function withLoopbackBypass(existing?: string, extraBypass: readonly string[] = []): string {
  const seen = new Set<string>();
  const out: string[] = [];
  const add = (entry: string): void => {
    const t = stripOuterQuotes(entry).replace(/^["']+|["']+$/g, '').trim();
    if (!t) return;
    const key = t.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    out.push(t);
  };
  const whole = stripOuterQuotes(existing ?? '');
  for (const part of whole.split(',')) add(part);
  for (const host of ['127.0.0.1', 'localhost', '::1']) add(host);
  for (const part of extraBypass) {
    const cleaned = stripOuterQuotes(part).replace(/^["']+|["']+$/g, '').trim();
    if (!cleaned || cleaned.includes('*')) continue; // keep NO_PROXY safe for strict parsers (Go/Node/curl)
    add(cleaned);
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
  const existingNoProxy = collectCaseInsensitiveEnv(parentEnv, 'no_proxy').join(',');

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
    getEnvCaseInsensitive(parentEnv, [
      'HTTPS_PROXY',
      'HTTP_PROXY',
      'https_proxy',
      'http_proxy',
      'ALL_PROXY',
      'all_proxy'
    ])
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

/** Build the environment patch merged into PTY spawns and CLI probes (`agy`, `claude`, `codex`, etc.).
 *  When proxy is explicitly disabled (`off`/`direct`/`none`), proxy keys are marked `undefined`
 *  so downstream env builders (`buildPtyEnv` / `applyProxyEnvPatch`) genuinely delete inherited
 *  `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY` (and lowercase variants) instead of setting `""`. */
export function buildProxyEnvPatch(opts: {
  configuredProxy?: string | null;
  parentEnv?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  winSystemProxy?: WindowsSystemProxy;
} = {}): ProxyEnvPatch {
  const resolved = resolveProxySettings(opts);
  if (resolved.source === 'disabled') {
    return {
      HTTP_PROXY: undefined,
      HTTPS_PROXY: undefined,
      ALL_PROXY: undefined,
      http_proxy: undefined,
      https_proxy: undefined,
      all_proxy: undefined,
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

/** Merge a `ProxyEnvPatch` into a base environment object, genuinely deleting keys marked
 *  `undefined` (case-insensitively on Windows) and avoiding duplicate-case keys on `win32`. */
export function applyProxyEnvPatch(
  baseEnv: NodeJS.ProcessEnv,
  patch: ProxyEnvPatch,
  platform: NodeJS.Platform = process.platform
): Record<string, string> {
  const out: Record<string, string> = {};
  if (platform !== 'win32') {
    for (const [k, v] of Object.entries(baseEnv)) {
      if (v !== undefined) out[k] = v;
    }
    for (const [k, v] of Object.entries(patch)) {
      if (v === undefined) delete out[k];
      else out[k] = v;
    }
    return out;
  }

  const lowerToKey = new Map<string, string>();
  const setWin = (k: string, v: string | undefined, seenInLayer?: Set<string>): void => {
    const lower = k.toLowerCase();
    const prevKey = lowerToKey.get(lower);
    if (v === undefined) {
      if (prevKey !== undefined) {
        delete out[prevKey];
        lowerToKey.delete(lower);
      }
      return;
    }
    const alreadyInLayer = seenInLayer ? seenInLayer.has(lower) : false;
    if (prevKey !== undefined) {
      if (prevKey === k) {
        out[k] = v;
        seenInLayer?.add(lower);
        return;
      }
      if (alreadyInLayer && out[prevKey] === v) {
        return;
      }
      delete out[prevKey];
    }
    out[k] = v;
    lowerToKey.set(lower, k);
    seenInLayer?.add(lower);
  };

  for (const [k, v] of Object.entries(baseEnv)) {
    if (v !== undefined) setWin(k, v);
  }
  const seenPatch = new Set<string>();
  for (const [k, v] of Object.entries(patch)) {
    setWin(k, v, seenPatch);
  }
  return out;
}
