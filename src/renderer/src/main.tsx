import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { holdBootSplash } from './components/bootSplash';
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

if (typeof window !== 'undefined' && window.cth) {
  // Desktop Electron path: preload already injected `window.cth`.
  // Keep #cth-splash over the window until App signals first data.
  holdBootSplash();
  void import('./webAppMount').then(({ mountDesktopApp }) => {
    mountDesktopApp(root);
  });
} else {
  // Browser Web Access path (Route 2): authenticate, fetch /api/bootstrap,
  // connect WebSocket RPC bridge, hydrate `window.cth`, then mount App.
  void import('./web/WebShell').then(({ WebShell }) => {
    createRoot(root).render(
      <StrictMode>
        <WebShell />
      </StrictMode>
    );
  });
}
