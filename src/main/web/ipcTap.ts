/**
 * Main-process IPC Tap & Wire Serialization for Route 2 (Full Web Access).
 *
 * Captures every `ipcMain.handle` and `ipcMain.on` handler registered in this
 * floor process, and mirrors `webContents.send` broadcasts to Web listeners —
 * so all 279+ invoke channels and 49+ push channels work over WebSocket with
 * zero per-endpoint duplication.
 *
 * Pure Node types (no direct `electron` runtime import) so unit tests can run
 * under plain `node --test`.
 */

export type IpcInvokeHandler = (event: unknown, ...args: unknown[]) => unknown;
export type IpcOnHandler = (event: unknown, ...args: unknown[]) => void;

export interface IpcMainLike {
  handle(channel: string, listener: IpcInvokeHandler): void;
  removeHandler?(channel: string): void;
  on(channel: string, listener: IpcOnHandler): unknown;
}

export interface WebContentsLike {
  send(channel: string, ...args: unknown[]): void;
  isDestroyed?: () => boolean;
}

export type BroadcastListener = (channel: string, args: unknown[]) => void;

const BYTES_TAG = '__cthBytes';

/** Encode binary buffers (`Uint8Array` / `Buffer`) into JSON-safe tagged objects. */
export function encodeWireValue(value: unknown, seen = new WeakSet<object>()): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value !== 'object') return value;
  if (value instanceof Uint8Array) {
    return { [BYTES_TAG]: Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString('base64') };
  }
  if (value instanceof ArrayBuffer) {
    return { [BYTES_TAG]: Buffer.from(value).toString('base64') };
  }
  if (value instanceof Date) return value.toISOString();
  if (seen.has(value)) return undefined;
  seen.add(value);
  if (Array.isArray(value)) {
    return value.map((item) => encodeWireValue(item, seen));
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (typeof v === 'function' || typeof v === 'symbol') continue;
    out[k] = encodeWireValue(v, seen);
  }
  return out;
}

/** Decode tagged binary objects back into `Uint8Array` instances. */
export function decodeWireValue(value: unknown): unknown {
  if (value === null || value === undefined || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((item) => decodeWireValue(item));
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj);
  if (keys.length === 1 && keys[0] === BYTES_TAG && typeof obj[BYTES_TAG] === 'string') {
    const buf = Buffer.from(obj[BYTES_TAG], 'base64');
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    out[k] = decodeWireValue(v);
  }
  return out;
}

export class IpcTapRegistry {
  private readonly handlers = new Map<string, IpcInvokeHandler>();
  private readonly listeners = new Map<string, Set<IpcOnHandler>>();
  private readonly broadcastSinks = new Set<BroadcastListener>();
  private readonly hookedWebContents = new WeakSet<object>();
  private installed = false;
  private senderFactory: () => unknown = () => ({ sender: null });

  /** Provide a factory returning a synthetic `IpcMainInvokeEvent` (typically
   *  pointing `sender` at the primary `BrowserWindow.webContents` if alive so
   *  handlers like `pty:spawn` route owner streams cleanly). */
  setEventFactory(factory: () => unknown): void {
    this.senderFactory = factory;
  }

  /** Wrap `ipcMain.handle`, `ipcMain.removeHandler`, and `ipcMain.on` once. */
  install(ipc: IpcMainLike): void {
    if (this.installed) return;
    this.installed = true;

    const origHandle = ipc.handle.bind(ipc);
    ipc.handle = (channel: string, listener: IpcInvokeHandler): void => {
      this.handlers.set(channel, listener);
      origHandle(channel, listener);
    };

    if (typeof ipc.removeHandler === 'function') {
      const origRemove = ipc.removeHandler.bind(ipc);
      ipc.removeHandler = (channel: string): void => {
        this.handlers.delete(channel);
        origRemove(channel);
      };
    }

    const origOn = ipc.on.bind(ipc);
    ipc.on = (channel: string, listener: IpcOnHandler): unknown => {
      let set = this.listeners.get(channel);
      if (!set) {
        set = new Set();
        this.listeners.set(channel, set);
      }
      set.add(listener);
      return origOn(channel, listener);
    };
  }

  /** Wrap `wc.send` on a `BrowserWindow.webContents` so all main->renderer
   *  pushes mirror to Web clients automatically (idempotent per webContents). */
  hookWebContents(wc: WebContentsLike | null | undefined): void {
    if (!wc || typeof wc.send !== 'function') return;
    if (this.hookedWebContents.has(wc as object)) return;
    this.hookedWebContents.add(wc as object);

    const origSend = wc.send.bind(wc);
    wc.send = (channel: string, ...args: unknown[]): void => {
      this.emitBroadcast(channel, args);
      origSend(channel, ...args);
    };
  }

  /** Subscribe to mirrored broadcasts (used by `FloorInternalBridge`). */
  onBroadcast(fn: BroadcastListener): () => void {
    this.broadcastSinks.add(fn);
    return () => { this.broadcastSinks.delete(fn); };
  }

  /** Directly emit a broadcast event to Web sinks (e.g. from `PtyManager` even
   *  when no desktop window is open). */
  emitBroadcast(channel: string, args: unknown[]): void {
    if (this.broadcastSinks.size === 0) return;
    for (const sink of this.broadcastSinks) {
      try { sink(channel, args); } catch { /* never break main process */ }
    }
  }

  hasHandler(channel: string): boolean {
    return this.handlers.has(channel);
  }

  listChannels(): string[] {
    return [...this.handlers.keys()].sort();
  }

  async invoke(channel: string, args: unknown[], extraEventProps?: Record<string, unknown>): Promise<unknown> {
    const handler = this.handlers.get(channel);
    if (!handler) {
      throw new Error(`No handler registered for '${channel}'`);
    }
    const base = this.senderFactory();
    const syntheticEvent = extraEventProps && base && typeof base === 'object'
      ? { ...(base as Record<string, unknown>), ...extraEventProps }
      : base;
    return await handler(syntheticEvent, ...args);
  }

  dispatchSend(channel: string, args: unknown[], extraEventProps?: Record<string, unknown>): boolean {
    const set = this.listeners.get(channel);
    if (!set || set.size === 0) return false;
    const base = this.senderFactory();
    const syntheticEvent = extraEventProps && base && typeof base === 'object'
      ? { ...(base as Record<string, unknown>), ...extraEventProps }
      : base;
    for (const fn of set) {
      try { fn(syntheticEvent, ...args); } catch { /* best effort */ }
    }
    return true;
  }
}

export const ipcTap = new IpcTapRegistry();
