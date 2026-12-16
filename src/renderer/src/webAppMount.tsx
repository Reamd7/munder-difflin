import { StrictMode, useEffect, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { HalloweenLayer } from './components/HalloweenLayer';
import { ErrorBoundary } from './components/ErrorBoundary';
import { pixelAction } from './components/classicAction';
import { RecoveryNotice } from './components/RecoveryNotice';
import { IntegrityBanner } from './components/IntegrityBanner';
import { crashReloadAtBoot } from './components/crashReload';
import './design/season';
import { startWindowControls } from './design/windowChrome';
import { WindowDragStrip } from './components/WindowDragStrip';

function RootBoundary({ children }: { children: ReactNode }) {
  return <ErrorBoundary recover="reload" button={pixelAction}>{children}</ErrorBoundary>;
}

let auxiliaryRootsMounted = false;
function mountAuxiliaryRoots(): void {
  if (auxiliaryRootsMounted) return;
  auxiliaryRootsMounted = true;

  const noticeRoot = document.createElement('div');
  noticeRoot.id = 'cth-recovery';
  document.body.appendChild(noticeRoot);
  createRoot(noticeRoot).render(<><RecoveryNotice /><IntegrityBanner /></>);

  const seasonRoot = document.createElement('div');
  seasonRoot.id = 'cth-season';
  document.body.appendChild(seasonRoot);
  createRoot(seasonRoot).render(<HalloweenLayer />);
}

/** Electron synchronous mount (called directly from main.tsx when window.cth exists). */
export function mountDesktopApp(root: HTMLElement): void {
  crashReloadAtBoot();
  startWindowControls();
  createRoot(root).render(
    <StrictMode>
      <WindowDragStrip />
      <RootBoundary>
        <App />
      </RootBoundary>
    </StrictMode>
  );
  mountAuxiliaryRoots();
}

/** Browser dynamic mount (imported by WebShell AFTER window.cth is hydrated from /api/bootstrap). */
export function WebMountedApp() {
  useEffect(() => {
    mountAuxiliaryRoots();
  }, []);
  return (
    <RootBoundary>
      <App />
    </RootBoundary>
  );
}
