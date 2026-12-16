/**
 * Multi-Client PTY Coordinator (Desktop + N simultaneous Web clients).
 *
 * Solves two classic multi-client PTY failure modes when Desktop + multiple
 * browsers/phones view the same live PTY at once:
 *
 *  1. **Duplicate terminal query replies** (`DA1`, `CPR` `\x1b[1;1R`, `OSC 10/11`,
 *     DEC 2031): xterm.js sends these with `wake = false`. With 3 attached xterms,
 *     all 3 would reply to the same TUI query and leak garbage escape replies into
 *     the agent prompt. Only ONE elected responder (Desktop when open, else the
 *     single primary Web client) is allowed to forward `wake === false` replies.
 *
 *  2. **Resize tug-of-war** (e.g. 180-col Desktop vs 48-col Phone): passive
 *     viewers opening a tab must NOT shrink the active operator's PTY and force
 *     full-screen TUI redraw storms. Each client's viewport `(cols, rows)` is
 *     remembered; ownership follows the active writer (or Desktop by default when
 *     open) and transfers cleanly when the owner disconnects or enters headless.
 */

export interface PtyViewport {
  cols: number;
  rows: number;
}

export interface PtyCoordinatorDeps {
  hasDesktopWindow: () => boolean;
  applyResize: (ptyId: string, cols: number, rows: number) => void;
}

export const DESKTOP_CLIENT_ID = 'desktop';

export class PtyClientCoordinator {
  private readonly deps: PtyCoordinatorDeps;
  /** Ordered list of connected Web client IDs (index 0 = elected headless responder). */
  private readonly webClients: string[] = [];
  /** ptyId -> (clientId -> last reported viewport). */
  private readonly viewports = new Map<string, Map<string, PtyViewport>>();
  /** ptyId -> current resize owner clientId. */
  private readonly owners = new Map<string, string>();
  /** ptyId -> last applied PTY size so we skip redundant resizes. */
  private readonly appliedSize = new Map<string, PtyViewport>();

  constructor(deps: PtyCoordinatorDeps) {
    this.deps = deps;
  }

  attachWebClient(clientId: string): void {
    if (!this.webClients.includes(clientId)) {
      this.webClients.push(clientId);
    }
  }

  detachWebClient(clientId: string): void {
    const idx = this.webClients.indexOf(clientId);
    if (idx !== -1) this.webClients.splice(idx, 1);

    for (const [ptyId, map] of this.viewports) {
      map.delete(clientId);
      if (this.owners.get(ptyId) === clientId) {
        this.transferOwner(ptyId);
      }
      if (map.size === 0) {
        this.viewports.delete(ptyId);
        this.owners.delete(ptyId);
        this.appliedSize.delete(ptyId);
      }
    }
  }

  /** Call when Desktop transitions into Headless mode (zero windows open). */
  onDesktopClosed(): void {
    for (const [ptyId, map] of this.viewports) {
      map.delete(DESKTOP_CLIENT_ID);
      if (this.owners.get(ptyId) === DESKTOP_CLIENT_ID) {
        this.transferOwner(ptyId);
      }
    }
  }

  /** Clean up tracking when a PTY exits/is killed. */
  forgetPty(ptyId: string): void {
    this.viewports.delete(ptyId);
    this.owners.delete(ptyId);
    this.appliedSize.delete(ptyId);
  }

  /** Which single client is authorized to answer automatic TUI queries (`wake === false`). */
  isReportResponder(clientId: string): boolean {
    if (this.deps.hasDesktopWindow()) {
      return clientId === DESKTOP_CLIENT_ID;
    }
    return this.webClients.length > 0 && this.webClients[0] === clientId;
  }

  /** Check whether a `pty:write` from `clientId` should be forwarded.
   *  - Automatic terminal reports (`wake === false`): only the single responder passes.
   *  - Real user input (`wake !== false`): always passes AND promotes `clientId` to
   *    active resize owner for `ptyId` (syncing PTY geometry to the active writer). */
  onWrite(clientId: string, ptyId: string, wake: boolean): boolean {
    if (!wake) {
      return this.isReportResponder(clientId);
    }
    const prevOwner = this.owners.get(ptyId);
    if (prevOwner !== clientId) {
      this.owners.set(ptyId, clientId);
      const vp = this.viewports.get(ptyId)?.get(clientId);
      if (vp) this.applyIfChanged(ptyId, vp);
    }
    return true;
  }

  /** Record `clientId`'s viewport for `ptyId` and apply resize if `clientId` owns it. */
  onResize(clientId: string, ptyId: string, cols: number, rows: number): boolean {
    if (!Number.isFinite(cols) || !Number.isFinite(rows) || cols <= 0 || rows <= 0) return false;
    let map = this.viewports.get(ptyId);
    if (!map) {
      map = new Map();
      this.viewports.set(ptyId, map);
    }
    const vp: PtyViewport = { cols: Math.round(cols), rows: Math.round(rows) };
    map.set(clientId, vp);

    let owner = this.owners.get(ptyId);
    if (!owner || !this.isClientPresent(owner, ptyId)) {
      owner = this.pickDefaultOwner(ptyId, clientId);
      this.owners.set(ptyId, owner);
    }

    if (owner === clientId) {
      this.applyIfChanged(ptyId, vp);
      return true;
    }
    return false;
  }

  getOwner(ptyId: string): string | undefined {
    return this.owners.get(ptyId);
  }

  private isClientPresent(clientId: string, ptyId: string): boolean {
    if (clientId === DESKTOP_CLIENT_ID) return this.deps.hasDesktopWindow();
    return this.webClients.includes(clientId) && (this.viewports.get(ptyId)?.has(clientId) ?? false);
  }

  private pickDefaultOwner(ptyId: string, requester: string): string {
    if (this.deps.hasDesktopWindow() && this.viewports.get(ptyId)?.has(DESKTOP_CLIENT_ID)) {
      return DESKTOP_CLIENT_ID;
    }
    return requester;
  }

  private transferOwner(ptyId: string): void {
    const map = this.viewports.get(ptyId);
    if (!map || map.size === 0) {
      this.owners.delete(ptyId);
      return;
    }
    if (this.deps.hasDesktopWindow() && map.has(DESKTOP_CLIENT_ID)) {
      this.owners.set(ptyId, DESKTOP_CLIENT_ID);
      this.applyIfChanged(ptyId, map.get(DESKTOP_CLIENT_ID)!);
      return;
    }
    // Prefer the first connected web client that has a known viewport for this PTY.
    for (const cid of this.webClients) {
      const vp = map.get(cid);
      if (vp) {
        this.owners.set(ptyId, cid);
        this.applyIfChanged(ptyId, vp);
        return;
      }
    }
    this.owners.delete(ptyId);
  }

  private applyIfChanged(ptyId: string, vp: PtyViewport): void {
    const cur = this.appliedSize.get(ptyId);
    if (cur && cur.cols === vp.cols && cur.rows === vp.rows) return;
    this.appliedSize.set(ptyId, vp);
    try {
      this.deps.applyResize(ptyId, vp.cols, vp.rows);
    } catch { /* ignore dead PTY */ }
  }
}
