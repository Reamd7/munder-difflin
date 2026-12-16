import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { holdBootSplash, releaseBootSplash } from './components/bootSplash';
import brandLogo from '@brand/logo.png?url';
import './design/global.css';
import './i18n';

const favicon = document.createElement('link');
favicon.rel = 'icon';
favicon.type = 'image/png';
favicon.href = brandLogo;
document.head.appendChild(favicon);

const splashMark = document.querySelector('#cth-splash .mk');
if (splashMark) {
  const img = document.createElement('img');
  img.src = brandLogo;
  img.alt = 'Munder Difflin';
  img.style.cssText = 'height:56px;width:auto;display:block';
  splashMark.replaceWith(img);
}

const root = document.getElementById('root');
if (!root) throw new Error('No root element');

function renderFatalMountError(err: unknown): void {
  releaseBootSplash('error');
  const msg = err instanceof Error ? err.message : String(err);
  root!.innerHTML = `<div style="padding:32px;font-family:system-ui,sans-serif;color:#991b1b"><h2>Failed to load Munder Difflin</h2><pre>${msg.replace(/[<>&]/g, '')}</pre><button onclick="location.reload()" style="padding:8px 14px;cursor:pointer">Reload</button></div>`;
}

if (typeof window !== 'undefined' && window.cth) {
  // Desktop Electron path: preload already injected `window.cth`.
  holdBootSplash();
  void import('./webAppMount')
    .then(({ mountDesktopApp }) => mountDesktopApp(root))
    .catch(renderFatalMountError);
} else {
  // Browser Web Access path (Route 2): authenticate, fetch /api/bootstrap,
  // connect WebSocket RPC bridge, hydrate `window.cth`, then mount App.
  void import('./web/WebShell')
    .then(({ WebShell }) => {
      createRoot(root).render(
        <StrictMode>
          <WebShell />
        </StrictMode>
      );
    })
    .catch(renderFatalMountError);
}
