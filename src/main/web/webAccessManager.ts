/**
 * WebAccessManager — lifecycle coordinator for Route 2 (Full Web Access).
 *
 * Improvements from audit:
 *   - Registers even before onboarding (`harnessHome === null`, using `'onboarding'`
 *     company id) so `--headless` before onboarding can still reach the onboarding
 *     wizard in a browser instead of 503.
 *   - Forwards `getStatus`, `saveConfig`, `rotateToken`, and `kickClients` from
 *     secondary floors to the live Hub owner over `/internal/hub/*` so Kick Clients
 *     really revokes Hub cookies, port changes apply immediately, and EADDRINUSE
 *     errors + live connectedClients count show accurately in every company window!
 *   - Triggers `onTrayFailoverNeeded` when the primary process dies EVEN IF Web
 *     Access is disabled, so a headless secondary floor never becomes an unreachable
 *     zombie process!
 */
import { request as httpRequest } from 'node:http';
import type { WebAccessConfigPatch, WebAccessStatus } from '../../shared/webAccess';
import {
  companyDisplayName,
  companyIdForHome,
  listLiveWebFloors,
  readWebHubOwner,
  registerWebFloor,
  unregisterWebFloor,
  type WebFloorRecord,
  type WebHubOwner
} from './floorRegistry';
import { FloorInternalBridge } from './floorInternalBridge';
import type { IpcTapRegistry } from './ipcTap';
import type { PtyClientCoordinator } from './ptyClientCoordinator';
import { readWebAccessConfig, rotateWebAccessToken, writeWebAccessConfig } from './webConfig';
import { WebAccessHub } from './webHub';

export interface FloorHealthSnapshot {
  hasDesktopWindow: boolean;
  ptyCount: number;
  clients: number;
}

export interface WebAccessManagerDeps {
  tap: IpcTapRegistry;
  ptyCoordinator?: PtyClientCoordinator;
  sharedDir: () => string;
  rendererDistDir: string;
  devRendererUrl?: string;
  isPrimary: () => boolean;
  getOfficeNumber: () => number;
  getHarnessHome: () => string | null;
  getRecentHives: () => string[];
  getRoster: () => unknown;
  getAppVersion: () => string;
  hasDesktopWindow?: () => boolean;
  getRunningPtyCount?: () => number;
  openDesktopWindow?: () => void;
  closeToHeadless?: () => void;
  requestQuit?: () => void;
  openCompany?: (harnessHome: string) => Promise<{ ok: boolean; error?: string }>;
  /** Called when this secondary floor needs to take over the unified System Tray
   *  (either because it became Hub leader OR because the primary exited while
   *  this floor is still alive!). */
  onTrayTakeoverNeeded?: () => void;
  log?: (line: string) => void;
}

function hubInternalCall<T = Record<string, unknown>>(
  owner: WebHubOwner,
  method: 'GET' | 'POST',
  path: string,
  timeoutMs = 3000
): Promise<T | null> {
  if (!owner.secret || !owner.port) return Promise.resolve(null);
  return new Promise((resolve) => {
    const req = httpRequest({
      hostname: '127.0.0.1',
      port: owner.port,
      path,
      method,
      headers: {
        'x-hub-secret': owner.secret,
        ...(method === 'POST' ? { 'content-length': '0' } : {})
      },
      timeout: timeoutMs
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => {
        if ((res.statusCode ?? 500) >= 400) { resolve(null); return; }
        try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')) as T); }
        catch { resolve(null); }
      });
    });
    req.on('error', () => resolve(null));
    req.on('timeout', () => { req.destroy(); resolve(null); });
    req.end();
  });
}

export class WebAccessManager {
  private readonly deps: WebAccessManagerDeps;
  private readonly internalBridge: FloorInternalBridge;
  private readonly hub: WebAccessHub;
  private reconcileTimer: ReturnType<typeof setInterval> | null = null;
  private started = false;

  constructor(deps: WebAccessManagerDeps) {
    this.deps = deps;
    this.internalBridge = new FloorInternalBridge({
      tap: deps.tap,
      ptyCoordinator: deps.ptyCoordinator,
      getCompanyId: () => {
        const home = deps.getHarnessHome();
        return home ? companyIdForHome(home) : 'onboarding';
      },
      getCompanyName: () => {
        const home = deps.getHarnessHome();
        return home ? companyDisplayName(home) : 'Setup';
      },
      getHarnessHome: deps.getHarnessHome,
      getRoster: deps.getRoster,
      getAppVersion: deps.getAppVersion,
      hasDesktopWindow: deps.hasDesktopWindow,
      getRunningPtyCount: deps.getRunningPtyCount,
      openDesktopWindow: deps.openDesktopWindow,
      closeToHeadless: deps.closeToHeadless,
      requestQuit: deps.requestQuit,
      log: deps.log
    });
    this.hub = new WebAccessHub({
      sharedDir: deps.sharedDir(),
      rendererDistDir: deps.rendererDistDir,
      devRendererUrl: deps.devRendererUrl,
      getRecentHives: deps.getRecentHives,
      openCompany: deps.openCompany,
      log: deps.log
    });
  }

  emitPtyEvent(channel: string, payload: unknown): boolean {
    return this.internalBridge.emitPtyEvent(channel, payload);
  }

  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    try {
      await this.internalBridge.start();
      this.syncFloorRegistration();
      await this.reconcileHub();
    } catch (err) {
      this.deps.log?.(`[web-access] start failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    this.reconcileTimer = setInterval(() => {
      this.syncFloorRegistration();
      void this.reconcileHub();
      this.checkTrayFailover();
    }, 3000);
    if (typeof this.reconcileTimer.unref === 'function') this.reconcileTimer.unref();
  }

  /** Refresh this floor's own `<pid>.json` record in `web-floors/`. */
  syncFloorRegistration(): void {
    const info = this.internalBridge.getInfo();
    if (!info) return;
    const home = this.deps.getHarnessHome();
    registerWebFloor(this.deps.sharedDir(), {
      id: home ? companyIdForHome(home) : 'onboarding',
      pid: process.pid,
      officeNumber: this.deps.getOfficeNumber(),
      name: home ? companyDisplayName(home) : 'Setup',
      harnessHome: home ?? '',
      port: info.port,
      secret: info.secret,
      isPrimary: this.deps.isPrimary(),
      startedAt: new Date().toISOString()
    });
  }

  /** Ensure a headless secondary floor never becomes an unreachable zombie when
   *  the primary process exits — even if Web Access is disabled! */
  private checkTrayFailover(): void {
    if (this.deps.isPrimary()) return;
    const live = listLiveWebFloors(this.deps.sharedDir());
    const hasPrimary = live.some((f) => f.isPrimary);
    if (!hasPrimary && live.length > 0 && live[0].pid === process.pid) {
      this.deps.onTrayTakeoverNeeded?.();
    }
  }

  private async reconcileHub(): Promise<void> {
    const sharedDir = this.deps.sharedDir();
    const cfg = readWebAccessConfig(sharedDir);
    if (!cfg.enabled) {
      this.hub.clearError();
      if (this.hub.isRunning()) {
        await this.hub.applyConfig(cfg);
      }
      return;
    }

    const owner = readWebHubOwner(sharedDir);
    if (owner && owner.pid !== process.pid) {
      this.hub.clearError();
      if (this.hub.isRunning()) {
        await this.hub.stop();
      }
      return;
    }

    const wasRunning = this.hub.isRunning();
    await this.hub.applyConfig(cfg);
    if (!wasRunning && this.hub.isRunning() && !this.deps.isPrimary()) {
      this.deps.onTrayTakeoverNeeded?.();
    }
  }

  listLiveFloors(): WebFloorRecord[] {
    return listLiveWebFloors(this.deps.sharedDir());
  }

  async getFloorHealth(floor: WebFloorRecord): Promise<FloorHealthSnapshot | null> {
    if (floor.pid === process.pid) {
      return {
        hasDesktopWindow: this.deps.hasDesktopWindow?.() ?? false,
        ptyCount: this.deps.getRunningPtyCount?.() ?? 0,
        clients: this.internalBridge.clientCount()
      };
    }
    return new Promise((resolve) => {
      const req = httpRequest({
        hostname: '127.0.0.1',
        port: floor.port,
        path: '/internal/health',
        method: 'GET',
        headers: { 'x-floor-secret': floor.secret },
        timeout: 1500
      }, (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          try {
            const d = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Partial<FloorHealthSnapshot>;
            resolve({
              hasDesktopWindow: Boolean(d.hasDesktopWindow),
              ptyCount: typeof d.ptyCount === 'number' ? d.ptyCount : 0,
              clients: typeof d.clients === 'number' ? d.clients : 0
            });
          } catch { resolve(null); }
        });
      });
      req.on('error', () => resolve(null));
      req.on('timeout', () => { req.destroy(); resolve(null); });
      req.end();
    });
  }

  async controlFloor(floor: WebFloorRecord, action: 'show' | 'hide' | 'quit'): Promise<boolean> {
    if (floor.pid === process.pid) {
      if (action === 'show') this.deps.openDesktopWindow?.();
      else if (action === 'hide') this.deps.closeToHeadless?.();
      else if (action === 'quit') this.deps.requestQuit?.();
      return true;
    }
    const path = action === 'show' ? '/internal/window/show'
      : action === 'hide' ? '/internal/window/hide'
      : '/internal/quit';
    return new Promise((resolve) => {
      const req = httpRequest({
        hostname: '127.0.0.1',
        port: floor.port,
        path,
        method: 'POST',
        headers: { 'x-floor-secret': floor.secret, 'content-length': '0' },
        timeout: 2500
      }, (res) => {
        res.resume();
        resolve((res.statusCode ?? 500) < 400);
      });
      req.on('error', () => resolve(false));
      req.on('timeout', () => { req.destroy(); resolve(false); });
      req.end();
    });
  }

  getStatusSync(): WebAccessStatus {
    return this.hub.getStatus();
  }

  /** Fetch authoritative status (querying the live Hub owner if another floor owns it). */
  async getStatus(): Promise<WebAccessStatus> {
    const sharedDir = this.deps.sharedDir();
    const owner = readWebHubOwner(sharedDir);
    if (owner && owner.pid !== process.pid) {
      const remote = await hubInternalCall<{ ok?: boolean; status?: WebAccessStatus }>(owner, 'GET', '/internal/hub/status', 2000);
      if (remote?.ok && remote.status) return remote.status;
    }
    return this.hub.getStatus();
  }

  async saveConfig(patch: WebAccessConfigPatch): Promise<{ ok: boolean; status?: WebAccessStatus; error?: string }> {
    const sharedDir = this.deps.sharedDir();
    const prev = readWebAccessConfig(sharedDir);
    const next = writeWebAccessConfig(sharedDir, patch);
    const owner = readWebHubOwner(sharedDir);
    if (owner && owner.pid !== process.pid) {
      const remote = await hubInternalCall<{ ok?: boolean; error?: string; status?: WebAccessStatus }>(
        owner, 'POST', '/internal/hub/apply', 4000
      );
      if (remote) {
        if (remote.ok === false && patch.port !== undefined && patch.port !== prev.port) {
          writeWebAccessConfig(sharedDir, { port: prev.port });
        }
        return {
          ok: remote.ok !== false,
          status: remote.status ?? await this.getStatus(),
          ...(remote.error ? { error: remote.error } : {})
        };
      }
    }
    const res = await this.hub.applyConfig(next);
    if (!res.ok && patch.port !== undefined && patch.port !== prev.port) {
      writeWebAccessConfig(sharedDir, { port: prev.port });
    }
    return { ok: res.ok, status: this.hub.getStatus(), ...(res.error ? { error: res.error } : {}) };
  }

  async rotateToken(): Promise<{ ok: boolean; status?: WebAccessStatus; error?: string }> {
    const sharedDir = this.deps.sharedDir();
    const next = rotateWebAccessToken(sharedDir);
    const owner = readWebHubOwner(sharedDir);
    if (owner && owner.pid !== process.pid) {
      const remote = await hubInternalCall<{ ok?: boolean; error?: string; status?: WebAccessStatus }>(
        owner, 'POST', '/internal/hub/apply', 4000
      );
      if (remote) {
        return { ok: remote.ok !== false, status: remote.status ?? await this.getStatus(), ...(remote.error ? { error: remote.error } : {}) };
      }
    }
    await this.hub.applyConfig(next);
    return { ok: true, status: this.hub.getStatus() };
  }

  async kickClients(): Promise<{ ok: boolean; kicked: number }> {
    const sharedDir = this.deps.sharedDir();
    const owner = readWebHubOwner(sharedDir);
    let hubKicked = 0;
    if (owner && owner.pid !== process.pid) {
      const remote = await hubInternalCall<{ ok?: boolean; kicked?: number }>(owner, 'POST', '/internal/hub/kick', 3000);
      if (typeof remote?.kicked === 'number') hubKicked = remote.kicked;
    } else {
      hubKicked = await this.hub.kickAllClients();
    }
    const localKicked = this.internalBridge.kickAll('Disconnected by host');
    return { ok: true, kicked: Math.max(hubKicked, localKicked) };
  }

  async stop(): Promise<void> {
    if (this.reconcileTimer) {
      clearInterval(this.reconcileTimer);
      this.reconcileTimer = null;
    }
    unregisterWebFloor(this.deps.sharedDir(), process.pid);
    await this.hub.stop();
    await this.internalBridge.stop();
    this.started = false;
  }
}
