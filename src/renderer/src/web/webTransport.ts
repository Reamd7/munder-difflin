/**
 * Browser WebSocket RPC Transport implementing `CthTransport` for Route 2.
 *
 * Fixes from audit:
 *   - Correct external link channel name (`app:openExternal` + `shell:openExternal`).
 *   - Browser-local clipboard (`app:copyToClipboard` with non-HTTPS `execCommand`
 *     fallback + `app:readClipboard` via browser Clipboard API) — never touches
 *     the host PC's clipboard!
 *   - `ready` promise rejects cleanly on initial connect failure or 10s timeout
 *     instead of hanging forever.
 */
import type { CthIpcEvent, CthIpcTransport, CthTransport } from '@shared/cthBridge';
import type { WebBootstrapPayload, WebRpcClientMessage, WebRpcServerMessage } from '@shared/webAccess';

const BYTES_TAG = '__cthBytes';
const INVOKE_TIMEOUT_MS = 60_000;
const INITIAL_CONNECT_TIMEOUT_MS = 10_000;

/** Copy text in a browser even over plain HTTP (LAN / Tailscale / EasyTier),
 *  where `navigator.clipboard` is undefined in non-secure contexts. */
export async function copyTextInBrowser(text: string): Promise<boolean> {
  if (!text) return false;
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch { /* fall back to textarea */ }
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.cssText = 'position:fixed;left:-9999px;top:-9999px;opacity:0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function base64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

export function encodeClientWire(value: unknown, seen = new WeakSet<object>()): unknown {
  if (value === null || value === undefined || typeof value !== 'object') return value;
  if (value instanceof Uint8Array) return { [BYTES_TAG]: bytesToBase64(value) };
  if (value instanceof ArrayBuffer) return { [BYTES_TAG]: bytesToBase64(new Uint8Array(value)) };
  if (value instanceof Date) return value.toISOString();
  if (seen.has(value)) return undefined;
  seen.add(value);
  if (Array.isArray(value)) return value.map((v) => encodeClientWire(v, seen));
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (typeof v === 'function' || typeof v === 'symbol') continue;
    out[k] = encodeClientWire(v, seen);
  }
  return out;
}

export function decodeClientWire(value: unknown): unknown {
  if (value === null || value === undefined || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((v) => decodeClientWire(v));
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj);
  if (keys.length === 1 && keys[0] === BYTES_TAG && typeof obj[BYTES_TAG] === 'string') {
    return base64ToBytes(obj[BYTES_TAG]);
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    out[k] = decodeClientWire(v);
  }
  return out;
}

export type WebConnectionState = 'connecting' | 'connected' | 'reconnecting' | 'kicked';

interface PendingInvoke {
  resolve: (v: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export interface WebTransportController {
  transport: CthTransport;
  ready: Promise<void>;
  onStateChange: (cb: (state: WebConnectionState, reason?: string) => void) => () => void;
  getState: () => WebConnectionState;
  close: () => void;
}

export function createWebTransport(bootstrap: WebBootstrapPayload): WebTransportController {
  let ws: WebSocket | null = null;
  let closed = false;
  let state: WebConnectionState = 'connecting';
  let kickedReason: string | undefined;
  let nextId = 1;
  let reconnectAttempt = 0;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let pingTimer: ReturnType<typeof setInterval> | null = null;

  const pending = new Map<number, PendingInvoke>();
  const outboundQueue: string[] = [];
  const listeners = new Map<string, Set<(event: CthIpcEvent, ...args: any[]) => void>>();
  const stateListeners = new Set<(s: WebConnectionState, reason?: string) => void>();

  let cachedRoster: unknown = bootstrap.roster ?? null;
  let cachedHome: string | null = bootstrap.harnessHome ?? null;

  let resolveInitialReady!: () => void;
  let rejectInitialReady!: (err: Error) => void;
  let initialSettled = false;
  const ready = new Promise<void>((res, rej) => {
    resolveInitialReady = res;
    rejectInitialReady = rej;
  });
  const initialTimer = setTimeout(() => {
    if (!initialSettled) {
      initialSettled = true;
      rejectInitialReady(new Error('Timed out connecting WebSocket to company floor'));
    }
  }, INITIAL_CONNECT_TIMEOUT_MS);

  const settleReadyOk = () => {
    if (initialSettled) return;
    initialSettled = true;
    clearTimeout(initialTimer);
    resolveInitialReady();
  };

  const settleReadyErr = (msg: string) => {
    if (initialSettled) return;
    initialSettled = true;
    clearTimeout(initialTimer);
    rejectInitialReady(new Error(msg));
  };

  const setState = (next: WebConnectionState, reason?: string) => {
    state = next;
    for (const cb of stateListeners) {
      try { cb(next, reason); } catch { /* ignore */ }
    }
  };

  const wsUrl = () => {
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    return `${proto}//${window.location.host}/api/ws?company=${encodeURIComponent(bootstrap.companyId)}`;
  };

  const sendRaw = (msg: WebRpcClientMessage) => {
    const text = JSON.stringify(msg);
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(text);
    } else {
      outboundQueue.push(text);
    }
  };

  const dispatchEvent = (channel: string, args: unknown[]) => {
    if (channel === 'config:changed' && args[0] && typeof args[0] === 'object') {
      const h = (args[0] as { harnessHome?: unknown }).harnessHome;
      if (typeof h === 'string') cachedHome = h;
    }
    const set = listeners.get(channel);
    if (!set || set.size === 0) return;
    for (const fn of [...set]) {
      try { fn(null, ...args); } catch { /* isolate listener errors */ }
    }
  };

  const connect = () => {
    if (closed || state === 'kicked') return;
    setState(initialSettled ? 'reconnecting' : 'connecting');

    const sock = new WebSocket(wsUrl());
    ws = sock;

    sock.onopen = () => {
      reconnectAttempt = 0;
      setState('connected');
      settleReadyOk();
      while (outboundQueue.length > 0 && sock.readyState === WebSocket.OPEN) {
        const next = outboundQueue.shift();
        if (next) sock.send(next);
      }
      // On reconnect, `<App />` stays mounted so re-announce probe capability.
      if ((listeners.get('terminal:probe')?.size ?? 0) > 0 && sock.readyState === WebSocket.OPEN) {
        sock.send(JSON.stringify({ type: 'send', channel: 'terminal:probe:ready', args: [{ ready: true }] }));
      }
      if (pingTimer) clearInterval(pingTimer);
      pingTimer = setInterval(() => {
        if (sock.readyState === WebSocket.OPEN) {
          sock.send(JSON.stringify({ type: 'ping', ts: Date.now() }));
        }
      }, 25_000);
    };

    sock.onmessage = (ev) => {
      let msg: WebRpcServerMessage;
      try {
        msg = JSON.parse(String(ev.data)) as WebRpcServerMessage;
      } catch {
        return;
      }
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'result') {
        const entry = pending.get(msg.id);
        if (!entry) return;
        pending.delete(msg.id);
        clearTimeout(entry.timer);
        if (msg.ok) {
          entry.resolve(decodeClientWire(msg.value));
        } else {
          entry.reject(new Error(msg.error || 'RPC error'));
        }
        return;
      }
      if (msg.type === 'event') {
        const decoded = Array.isArray(msg.args) ? msg.args.map((a) => decodeClientWire(a)) : [];
        dispatchEvent(msg.channel, decoded);
        return;
      }
      if (msg.type === 'kicked') {
        kickedReason = msg.reason || 'Disconnected by host';
        setState('kicked', kickedReason);
        settleReadyErr(kickedReason);
        sock.close();
      }
    };

    sock.onclose = (ev) => {
      if (pingTimer) { clearInterval(pingTimer); pingTimer = null; }
      for (const [id, entry] of pending) {
        clearTimeout(entry.timer);
        entry.reject(new Error('WebSocket disconnected'));
        pending.delete(id);
      }
      if (!initialSettled) {
        settleReadyErr(ev.reason || `WebSocket connection failed (code ${ev.code})`);
        return;
      }
      if (closed || state === 'kicked' || ev.code === 4001) {
        if (!closed && state !== 'kicked') {
          setState('kicked', ev.reason || 'Session ended');
        }
        return;
      }
      const delay = Math.min(5000, 500 * Math.pow(1.6, reconnectAttempt++));
      setState('reconnecting');
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        connect();
      }, delay);
    };

    sock.onerror = () => {
      /* handled by onclose */
    };
  };

  connect();

  const ipc: CthIpcTransport = {
    invoke: (channel: string, ...args: unknown[]): Promise<any> => {
      // Browser-native overrides for desktop-only actions:
      if (channel === 'app:openExternal' || channel === 'shell:openExternal') {
        const url = typeof args[0] === 'string' ? args[0] : '';
        if (url && /^https?:\/\//i.test(url)) {
          window.open(url, '_blank', 'noopener,noreferrer');
        }
        return Promise.resolve({ ok: true });
      }
      if (channel === 'app:copyToClipboard') {
        const text = typeof args[0] === 'string' ? args[0] : '';
        return copyTextInBrowser(text).then((ok) => ({ ok }));
      }
      if (channel === 'app:readClipboard') {
        if (typeof navigator !== 'undefined' && navigator.clipboard?.readText) {
          return navigator.clipboard.readText().catch(() => '');
        }
        return Promise.resolve('');
      }
      if (channel === 'dialog:chooseFolder') {
        const entered = window.prompt('Enter an absolute folder path on the host machine:', cachedHome ?? '');
        if (!entered || !entered.trim()) {
          return Promise.resolve({ ok: false, error: 'cancelled' });
        }
        return Promise.resolve({ ok: true, path: entered.trim() });
      }
      if (channel === 'roster:write' && args[0] !== undefined) {
        cachedRoster = args[0];
      }

      return new Promise((resolve, reject) => {
        const id = nextId++;
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`RPC timeout on '${channel}'`));
        }, INVOKE_TIMEOUT_MS);
        pending.set(id, { resolve, reject, timer });
        sendRaw({
          type: 'invoke',
          id,
          channel,
          args: args.map((a) => encodeClientWire(a))
        });
      });
    },

    on: (channel: string, listener: (event: CthIpcEvent, ...args: any[]) => void) => {
      let set = listeners.get(channel);
      if (!set) {
        set = new Set();
        listeners.set(channel, set);
      }
      set.add(listener);
    },

    removeListener: (channel: string, listener: (event: CthIpcEvent, ...args: any[]) => void) => {
      listeners.get(channel)?.delete(listener);
    },

    send: (channel: string, ...args: unknown[]) => {
      sendRaw({
        type: 'send',
        channel,
        args: args.map((a) => encodeClientWire(a))
      });
    },

    sendSync: (channel: string) => {
      if (channel === 'roster:readSync') return cachedRoster;
      if (channel === 'config:homeSync') return cachedHome;
      if (channel === 'app:readClipboardSync') return null;
      return null;
    }
  };

  const transport: CthTransport = {
    ipc,
    pathForFile: () => '',
    platform: bootstrap.platform || 'win32',
    isWeb: true,
    appVersion: bootstrap.appVersion
  };

  return {
    transport,
    ready,
    onStateChange: (cb) => {
      stateListeners.add(cb);
      return () => { stateListeners.delete(cb); };
    },
    getState: () => state,
    close: () => {
      closed = true;
      clearTimeout(initialTimer);
      if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
      if (pingTimer) { clearInterval(pingTimer); pingTimer = null; }
      try { ws?.close(1000, 'Client closed'); } catch { /* ignore */ }
    }
  };
}
