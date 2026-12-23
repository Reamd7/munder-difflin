/**
 * Unified Floor Viewport switcher:
 *   - `'solaris'` (default, also migrates legacy `'tower'`): 日光螺旋梯田总部 (Solaris Rotunda 3D WebGPU)
 *   - `'classic'`: Classic single-floor Dunder Mifflin office (`OfficeFloor.tsx`)
 *
 * Both scenes are lazy-loaded so classic 2D mode never pays Three.js bundle cost
 * and 3D mode stays cleanly decoupled from the PixiJS Tiled engine.
 */
import { lazy, Suspense, useState } from 'react';

const SolarisFloor = lazy(async () => ({
  default: (await import('./solaris/SolarisFloor')).SolarisFloor
}));

const OfficeFloor = lazy(async () => ({
  default: (await import('./office/OfficeFloor')).OfficeFloor
}));

export type FloorSceneMode = 'solaris' | 'classic';
const MODE_KEY = 'cth.floorSceneMode';

function readFloorSceneMode(): FloorSceneMode {
  try {
    const raw = localStorage.getItem(MODE_KEY);
    if (raw === 'classic') return 'classic';
  } catch { /* ignore private storage */ }
  return 'solaris';
}

function saveFloorSceneMode(mode: FloorSceneMode): void {
  try {
    localStorage.setItem(MODE_KEY, mode);
  } catch { /* ignore */ }
}

export function FloorViewport() {
  const [mode, setMode] = useState<FloorSceneMode>(readFloorSceneMode);

  const switchMode = (next: FloorSceneMode) => {
    saveFloorSceneMode(next);
    setMode(next);
  };

  if (mode === 'solaris') {
    return (
      <Suspense fallback={<div style={{ width: '100%', height: '100%', background: '#e5eef5' }} />}>
        <SolarisFloor onSwitchToClassic={() => switchMode('classic')} />
      </Suspense>
    );
  }

  return (
    <div style={{ position: 'relative', width: '100%', height: '100%' }}>
      <Suspense fallback={<div style={{ width: '100%', height: '100%', background: 'var(--cth-cream-50)' }} />}>
        <OfficeFloor />
      </Suspense>
      <button
        type="button"
        onClick={() => switchMode('solaris')}
        title="切换至日光螺旋梯田 3D 总部（Solaris Rotunda WebGPU）"
        style={{
          position: 'absolute',
          top: 14,
          right: 14,
          zIndex: 25,
          display: 'inline-flex',
          alignItems: 'center',
          gap: 5,
          padding: '3px 8px',
          fontFamily: 'var(--cth-font-mono, monospace)',
          fontSize: 11,
          fontWeight: 700,
          color: 'var(--cth-ink-900)',
          background: '#fff4cf',
          border: '1px solid var(--cth-ink-900)',
          boxShadow: '1px 1px 0 var(--cth-ink-900)',
          cursor: 'pointer'
        }}
      >
        🏛 日光梯田 3D
      </button>
    </div>
  );
}
