/**
 * WebAccessManager — lifecycle coordinator for Route 2 (Full Web Access).
 *
 * Every company process runs:
 *   1. `FloorInternalBridge` on `127.0.0.1:0` (registered in `web-floors.json`).
 *   2. A lightweight 3s reconcile loop that reads `sharedDataDir()/web-access.json`
 *      and claims/maintains the unified `WebAccessHub` if enabled and no other
 *      live process owns `web-hub.lock` (so if Main Office 1 exits while Main
 *      Office 2 stays open, Main Office 2 seamlessly takes over the unified port!).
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
  type WebFloorRecord
} from './floorRegistry';
import { FloorInternalBridge } from './floorInternalBridge';
import type { IpcTapRegistry } from './ipcTap';
import type { PtyClientCoordinator } from './ptyClientCoordinator';
import { readWebAccessConfig, rotateWebAccessToken, writeWebAccessConfig } from './webConfig';
import { WebAccessHub } from './webHub';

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
  onHubLeadershipChange?: (isHubHost: boolean) => void;
  log?: (line: string) => void;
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
        return home ? companyIdForHome(home) : 'default';
      },
      getCompanyName: () => {
        const home = deps.getHarnessHome();
        return home ? companyDisplayName(home) : 'Munder Difflin';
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

  /** Forward a direct PTY broadcast even if the desktop window is closed/hidden. */
  emitPtyEvent(channel: string, payload: unknown): void {
    this.internalBridge.emitPtyEvent(channel, payload);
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
    }, 3000);
    if (typeof this.reconcileTimer.unref === 'function') this.reconcileTimer.unref();
  }

  /** Refresh this floor's entry in `web-floors.json` (e.g. after onboarding sets harnessHome). */
  syncFloorRegistration(): void {
    const info = this.internalBridge.getInfo();
    if (!info) return;
    const home = this.deps.getHarnessHome();
    if (!home) return;
    registerWebFloor(this.deps.sharedDir(), {
      id: companyIdForHome(home),
      pid: process.pid,
      officeNumber: this.deps.getOfficeNumber(),
      name: companyDisplayName(home),
      harnessHome: home,
      port: info.port,
      secret: info.secret,
      isPrimary: this.deps.isPrimary(),
      startedAt: new Date().toISOString()
    });
  }

  private async reconcileHub(): Promise<void> {
    const sharedDir = this.deps.sharedDir();
    const cfg = readWebAccessConfig(sharedDir);
    if (!cfg.enabled) {
      if (this.hub.isRunning()) {
        await this.hub.applyConfig(cfg);
      }
      return;
    }

    const owner = readWebHubOwner(sharedDir);
    // If another live process already owns the unified Hub, let it keep hosting.
    if (owner && owner.pid !== process.pid) {
      if (this.hub.isRunning()) {
        await this.hub.stop();
        this.deps.onHubLeadershipChange?.(false);
      }
      return;
    }

    // Either we already own the Hub, or no live owner exists (primary or failover).
    const wasRunning = this.hub.isRunning();
    await this.hub.applyConfig(cfg);
    if (!wasRunning && this.hub.isRunning()) {
      this.deps.onHubLeadershipChange?.(true);
    }
  }

  listLiveFloors(): WebFloorRecord[] {
    return listLiveWebFloors(this.deps.sharedDir());
  }

  /** Control another (or this) running company floor's desktop window or lifecycle. */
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

  getStatus(): WebAccessStatus {
    return this.hub.getStatus();
  }

  async saveConfig(patch: WebAccessConfigPatch): Promise<{ ok: boolean; status?: WebAccessStatus; error?: string }> {
    const sharedDir = this.deps.sharedDir();
    const next = writeWebAccessConfig(sharedDir, patch);
    const owner = readWebHubOwner(sharedDir);
    if (!owner || owner.pid === process.pid) {
      const res = await this.hub.applyConfig(next);
      if (!res.ok) {
        return { ok: false, status: this.hub.getStatus(), error: res.error };
      }
    }
    return { ok: true, status: this.hub.getStatus() };
  }

  async rotateToken(): Promise<{ ok: boolean; status?: WebAccessStatus; error?: string }> {
    const sharedDir = this.deps.sharedDir();
    const next = rotateWebAccessToken(sharedDir);
    const owner = readWebHubOwner(sharedDir);
    if (!owner || owner.pid === process.pid) {
      await this.hub.applyConfig(next);
    }
    return { ok: true, status: this.hub.getStatus() };
  }

  async kickClients(): Promise<{ ok: boolean; kicked: number }> {
    const hubKicked = await this.hub.kickAllClients();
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
