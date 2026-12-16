/**
 * Unified Multi-Company System Tray & Headless Mode Controller.
 *
 * Keeps Munder Difflin alive in the system tray even when desktop windows are
 * closed (true headless mode: zero renderer/GPU processes while agents, hive,
 * and the unified Web Access Hub keep running).
 *
 * Uses `setContextMenu` kept fresh by a lightweight 5s interval + explicit
 * event refreshes (no competing `right-click -> popUpContextMenu` double-popup
 * on Windows, and works cleanly on macOS / Linux AppIndicator too).
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { app, clipboard, dialog, Menu, nativeImage, shell, Tray, type MenuItemConstructorOptions } from 'electron';
import type { WebAccessStatus } from '../shared/webAccess';
import type { WebFloorRecord } from './web/floorRegistry';
import type { FloorHealthSnapshot } from './web/webAccessManager';

export interface AppTrayDeps {
  hasDesktopWindow: () => boolean;
  openDesktopWindow: () => void;
  closeToHeadless: () => void;
  getRunningPtyCount: () => number;
  getWebStatus: () => WebAccessStatus;
  ensureWebRunning: () => Promise<WebAccessStatus>;
  listLiveFloors: () => WebFloorRecord[];
  getFloorHealth: (floor: WebFloorRecord) => Promise<FloorHealthSnapshot | null>;
  controlFloor: (floor: WebFloorRecord, action: 'show' | 'hide' | 'quit') => Promise<boolean>;
  requestQuit: () => void;
  log?: (line: string) => void;
}

const FALLBACK_ICON_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAOklEQVR42mNgGAWjYBSMAggw/P//H4+48P//fxjGJ4Yv5P///zCMTwxfyP///2EYnxihGAWjYBQMIAAAKJ8R8x4y2kEAAAAASUVORK5CYII=';

function resolveTrayIcon(): Electron.NativeImage {
  const candidates: string[] = [];
  if (app.isPackaged) {
    if (process.platform === 'win32') candidates.push(join(process.resourcesPath, 'tray-icon.ico'));
    candidates.push(join(process.resourcesPath, 'tray-icon.png'));
  }
  const appPath = app.getAppPath();
  if (process.platform === 'win32') candidates.push(join(appPath, 'build', 'icon.ico'));
  candidates.push(join(appPath, 'build', 'icon.png'));

  for (const p of candidates) {
    if (!existsSync(p)) continue;
    const img = nativeImage.createFromPath(p);
    if (!img.isEmpty()) {
      return process.platform === 'darwin' ? img.resize({ width: 18, height: 18 }) : img;
    }
  }
  return nativeImage.createFromDataURL(FALLBACK_ICON_DATA_URL);
}

function preferredWebLoginUrl(status: WebAccessStatus, companyId?: string): string {
  const base = status.hosts.find((h) => h.kind === 'localhost')?.url ?? `http://127.0.0.1:${status.port}`;
  const qs = companyId ? `/?company=${encodeURIComponent(companyId)}` : '/';
  return `${base}${qs}#token=${encodeURIComponent(status.token)}`;
}

function preferredShareableLoginUrl(status: WebAccessStatus): string {
  const remote = status.hosts.find((h) => h.kind === 'tailscale' || h.kind === 'easytier' || h.kind === 'lan');
  if (remote?.tokenUrl) return remote.tokenUrl;
  return preferredWebLoginUrl(status);
}

export class AppTrayController {
  private readonly deps: AppTrayDeps;
  private tray: Tray | null = null;
  private refreshTimer: ReturnType<typeof setInterval> | null = null;
  private balloonShown = false;

  constructor(deps: AppTrayDeps) {
    this.deps = deps;
  }

  isActive(): boolean {
    return this.tray !== null && !this.tray.isDestroyed();
  }

  start(): boolean {
    if (this.isActive()) return true;
    try {
      const icon = resolveTrayIcon();
      const tray = new Tray(icon);
      tray.setToolTip('Munder Difflin');
      tray.on('double-click', () => {
        this.deps.openDesktopWindow();
      });
      this.tray = tray;
      this.refreshMenu();
      this.refreshTimer = setInterval(() => { this.refreshMenu(); }, 5000);
      if (typeof this.refreshTimer.unref === 'function') this.refreshTimer.unref();
      return true;
    } catch (err) {
      this.deps.log?.(`[tray] failed to create system tray: ${err instanceof Error ? err.message : String(err)}`);
      return false;
    }
  }

  notifyHiddenToTray(): void {
    this.refreshMenu();
    if (this.balloonShown || !this.tray || this.tray.isDestroyed()) return;
    this.balloonShown = true;
    if (process.platform === 'win32') {
      try {
        this.tray.displayBalloon({
          title: 'Munder Difflin (Headless)',
          content: 'Running in background. Right-click tray icon to open Desktop or Web UI.'
        });
      } catch { /* balloon is best-effort */ }
    }
  }

  refreshMenu(): void {
    if (!this.tray || this.tray.isDestroyed()) return;
    const hasDesktop = this.deps.hasDesktopWindow();
    const ptyCount = this.deps.getRunningPtyCount();
    const web = this.deps.getWebStatus();
    const floors = this.deps.listLiveFloors();
    const multi = floors.length > 1;
    const modeLabel = hasDesktop ? 'Desktop' : 'Headless';
    const webBadge = web.running ? `:${web.port}` : 'off';

    this.tray.setToolTip(
      multi
        ? `Munder Difflin (${floors.length} Companies · Web ${webBadge})`
        : `Munder Difflin (${modeLabel} · ${ptyCount} agent${ptyCount === 1 ? '' : 's'} · Web ${webBadge})`
    );

    const template: MenuItemConstructorOptions[] = [
      {
        label: multi
          ? `Munder Difflin · ${floors.length} Companies running`
          : `Munder Difflin · ${modeLabel} (${ptyCount} running)`,
        enabled: false
      },
      { type: 'separator' },
      {
        label: web.running ? `Open Web UI (:${web.port})` : 'Start & Open Web UI',
        click: () => { void this.openWebInBrowser(); }
      },
      {
        label: 'Copy Web Login Link',
        enabled: web.running,
        click: () => {
          const latest = this.deps.getWebStatus();
          clipboard.writeText(preferredShareableLoginUrl(latest));
        }
      },
      { type: 'separator' }
    ];

    if (multi) {
      for (const floor of floors) {
        template.push({
          label: `#${floor.officeNumber} ${floor.name}`,
          submenu: [
            {
              label: 'Open / Focus Desktop Window',
              click: () => { void this.deps.controlFloor(floor, 'show').then(() => this.refreshMenu()); }
            },
            {
              label: 'Open in Web UI',
              click: () => { void this.openWebInBrowser(floor.id); }
            },
            {
              label: 'Switch to Headless (Hide Window)',
              click: () => { void this.deps.controlFloor(floor, 'hide').then(() => this.refreshMenu()); }
            },
            { type: 'separator' },
            {
              label: `Stop ${floor.name}…`,
              click: () => { void this.confirmAndStopFloor(floor); }
            }
          ]
        });
      }
      template.push(
        { type: 'separator' },
        {
          label: 'Hide All Windows (All Headless)',
          click: () => {
            void Promise.all(floors.map((f) => this.deps.controlFloor(f, 'hide'))).then(() => this.refreshMenu());
          }
        },
        {
          label: 'Quit All Companies…',
          click: () => { void this.confirmAndQuitAll(floors); }
        }
      );
    } else {
      template.push(
        {
          label: hasDesktop ? 'Focus Desktop Window' : 'Open Desktop Window',
          click: () => {
            this.deps.openDesktopWindow();
            this.refreshMenu();
          }
        },
        ...(hasDesktop ? [{
          label: 'Switch to Headless (Hide Window)',
          click: () => {
            this.deps.closeToHeadless();
            this.refreshMenu();
          }
        }] : []),
        { type: 'separator' },
        {
          label: 'Quit Munder Difflin',
          click: () => { this.confirmAndQuit(); }
        }
      );
    }

    this.tray.setContextMenu(Menu.buildFromTemplate(template));
  }

  private async openWebInBrowser(companyId?: string): Promise<void> {
    try {
      const status = await this.deps.ensureWebRunning();
      this.refreshMenu();
      if (!status.running) {
        dialog.showErrorBox('Web Access', status.error || 'Could not start Web Access Hub.');
        return;
      }
      await shell.openExternal(preferredWebLoginUrl(status, companyId));
    } catch (err) {
      dialog.showErrorBox('Web Access', err instanceof Error ? err.message : String(err));
    }
  }

  private async confirmAndStopFloor(floor: WebFloorRecord): Promise<void> {
    const health = await this.deps.getFloorHealth(floor);
    const ptys = health?.ptyCount ?? 0;
    const choice = dialog.showMessageBoxSync({
      type: 'warning',
      title: `Stop ${floor.name}`,
      message: ptys > 0
        ? `Stop "${floor.name}"? ${ptys} running agent terminal${ptys === 1 ? '' : 's'} will be stopped.`
        : `Stop "${floor.name}"?`,
      buttons: ['Stop Company', 'Cancel'],
      defaultId: 1,
      cancelId: 1
    });
    if (choice !== 0) return;
    await this.deps.controlFloor(floor, 'quit');
    this.refreshMenu();
  }

  private confirmAndQuit(): void {
    const count = this.deps.getRunningPtyCount();
    if (count > 0) {
      const choice = dialog.showMessageBoxSync({
        type: 'warning',
        title: 'Quit Munder Difflin',
        message: `Quit Munder Difflin? ${count} running agent terminal${count === 1 ? '' : 's'} will be stopped.`,
        detail: 'Closing the window instead keeps agents and Web Access running in the tray.',
        buttons: ['Quit', 'Cancel'],
        defaultId: 1,
        cancelId: 1
      });
      if (choice !== 0) return;
    }
    this.deps.requestQuit();
  }

  private async confirmAndQuitAll(floors: WebFloorRecord[]): Promise<void> {
    const choice = dialog.showMessageBoxSync({
      type: 'warning',
      title: 'Quit All Munder Difflin Companies',
      message: `Quit all ${floors.length} running companies? All running agent terminals will be stopped.`,
      buttons: ['Quit All', 'Cancel'],
      defaultId: 1,
      cancelId: 1
    });
    if (choice !== 0) return;
    const others = floors.filter((f) => f.pid !== process.pid);
    await Promise.all(others.map((f) => this.deps.controlFloor(f, 'quit')));
    this.deps.requestQuit();
  }

  destroy(): void {
    if (this.refreshTimer) {
      clearInterval(this.refreshTimer);
      this.refreshTimer = null;
    }
    if (this.tray && !this.tray.isDestroyed()) {
      try { this.tray.destroy(); } catch { /* ignore */ }
    }
    this.tray = null;
  }
}
