/**
 * Network Interface Classification for Web Access (Localhost / LAN / Tailscale / EasyTier).
 *
 * Pure Node (injectable `interfaces` map for deterministic unit tests).
 */
import { networkInterfaces, type NetworkInterfaceInfo } from 'node:os';
import type { WebAccessHost, WebBindMode, WebHostKind } from '../../shared/webAccess';

export type NetworkInterfacesMap = NodeJS.Dict<NetworkInterfaceInfo[]>;

function isTailscaleIp(ip: string): boolean {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  // Tailscale uses CGNAT 100.64.0.0/10 (100.64.0.0 - 100.127.255.255)
  return parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127;
}

function isPrivateLanIp(ip: string): boolean {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  if (parts[0] === 192 && parts[1] === 168) return true;
  if (parts[0] === 10) return true;
  if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true;
  return false;
}

export function classifyHostKind(ifaceName: string, ip: string): WebHostKind {
  if (ip === '127.0.0.1') return 'localhost';
  const name = ifaceName.toLowerCase();
  if (name.includes('easytier') || /(^|[^a-z0-9])et(\d+|[_-][a-z0-9_]+)($|[^a-z0-9])/.test(name)) {
    return 'easytier';
  }
  if (name.includes('tailscale') || isTailscaleIp(ip)) {
    return 'tailscale';
  }
  if (isPrivateLanIp(ip)) return 'lan';
  return 'other';
}

function labelForKind(kind: WebHostKind, ifaceName: string): string {
  switch (kind) {
    case 'tailscale': return `Tailscale (${ifaceName})`;
    case 'easytier': return `EasyTier (${ifaceName})`;
    case 'lan': return `LAN (${ifaceName})`;
    case 'localhost': return 'Localhost';
    default: return `Network (${ifaceName})`;
  }
}

const KIND_ORDER: Record<WebHostKind, number> = {
  tailscale: 0,
  easytier: 1,
  lan: 2,
  other: 3,
  localhost: 4
};

export function detectWebAccessHosts(opts: {
  port: number;
  bindMode: WebBindMode;
  token?: string;
  interfaces?: NetworkInterfacesMap;
}): WebAccessHost[] {
  const { port, bindMode, token } = opts;
  const makeEntry = (ip: string, iface: string, kind: WebHostKind): WebAccessHost => {
    const url = `http://${ip}:${port}`;
    return {
      ip,
      iface,
      kind,
      label: labelForKind(kind, iface),
      url,
      ...(token ? { tokenUrl: `${url}/#token=${encodeURIComponent(token)}` } : {})
    };
  };

  if (bindMode === 'loopback') {
    return [makeEntry('127.0.0.1', 'loopback', 'localhost')];
  }

  const ifaces = opts.interfaces ?? networkInterfaces();
  const seen = new Set<string>();
  const found: WebAccessHost[] = [];

  for (const [ifaceName, entries] of Object.entries(ifaces)) {
    if (!entries) continue;
    for (const info of entries) {
      if (info.family !== 'IPv4' || info.internal) continue;
      const ip = info.address;
      if (!ip || ip.startsWith('169.254.') || seen.has(ip)) continue;
      seen.add(ip);
      const kind = classifyHostKind(ifaceName, ip);
      found.push(makeEntry(ip, ifaceName, kind));
    }
  }

  found.push(makeEntry('127.0.0.1', 'loopback', 'localhost'));
  found.sort((a, b) => KIND_ORDER[a.kind] - KIND_ORDER[b.kind] || a.ip.localeCompare(b.ip));
  return found;
}
