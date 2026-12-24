/**
 * Procedural Architectural Textures & Cross-Backend TSL Shaders (WebGPU WGSL + WebGL2 GLSL).
 */
import * as THREE from 'three';
import {
  MeshBasicNodeMaterial,
  abs,
  cameraPosition,
  clamp,
  cos,
  dot,
  float,
  length,
  max,
  mix,
  normalize,
  positionWorld,
  pow,
  sin,
  smoothstep,
  time,
  uniform,
  vec2,
  vec3
} from 'three/webgpu';

let cachedTravertine: { map: THREE.CanvasTexture; bump: THREE.CanvasTexture } | null = null;
let cachedCedar: THREE.CanvasTexture | null = null;
let cachedGlowSprite: THREE.CanvasTexture | null = null;

export function getTravertineTextures(): { map: THREE.CanvasTexture; bump: THREE.CanvasTexture } {
  if (cachedTravertine) return cachedTravertine;

  const size = 256;
  const colCanvas = document.createElement('canvas');
  colCanvas.width = size;
  colCanvas.height = size;
  const cg = colCanvas.getContext('2d')!;

  const bumpCanvas = document.createElement('canvas');
  bumpCanvas.width = size;
  bumpCanvas.height = size;
  const bg = bumpCanvas.getContext('2d')!;

  cg.fillStyle = '#ebe1d0';
  cg.fillRect(0, 0, size, size);
  bg.fillStyle = '#c8c8c8';
  bg.fillRect(0, 0, size, size);

  const rows = 8;
  const rowH = size / rows;
  for (let r = 0; r < rows; r++) {
    const y = r * rowH;
    const cols = 4;
    const colW = size / cols;
    const offset = (r % 2) * (colW * 0.5);
    for (let c = -1; c <= cols; c++) {
      const x = c * colW + offset;
      const hash = ((r * 37 + c * 73 + 19) & 15) - 7;
      cg.fillStyle = `rgb(${235 + hash}, ${225 + hash}, ${208 + hash})`;
      cg.fillRect(x + 1, y + 1, colW - 2, rowH - 2);
      cg.fillStyle = 'rgba(130, 112, 88, 0.22)';
      cg.fillRect(x, y, colW, 1.5);
      cg.fillRect(x, y, 1.5, rowH);

      bg.fillStyle = '#6a6a6a';
      bg.fillRect(x, y, colW, 2);
      bg.fillRect(x, y, 2, rowH);
    }
  }

  for (let i = 0; i < 420; i++) {
    const px = (i * 97) % size;
    const py = (i * 53) % size;
    const w = 2 + (i % 7);
    cg.fillStyle = i % 2 === 0 ? 'rgba(165, 145, 118, 0.14)' : 'rgba(255, 252, 244, 0.16)';
    cg.fillRect(px, py, w, 1.2);
    bg.fillStyle = i % 2 === 0 ? 'rgba(90,90,90,0.22)' : 'rgba(220,220,220,0.18)';
    bg.fillRect(px, py, w, 1.2);
  }

  const map = new THREE.CanvasTexture(colCanvas);
  map.colorSpace = THREE.SRGBColorSpace;
  map.wrapS = THREE.RepeatWrapping;
  map.wrapT = THREE.RepeatWrapping;
  map.repeat.set(3, 2);

  const bump = new THREE.CanvasTexture(bumpCanvas);
  bump.wrapS = THREE.RepeatWrapping;
  bump.wrapT = THREE.RepeatWrapping;
  bump.repeat.set(3, 2);

  cachedTravertine = { map, bump };
  return cachedTravertine;
}

export function getCedarDeckTexture(): THREE.CanvasTexture {
  if (cachedCedar) return cachedCedar;
  const c = document.createElement('canvas');
  c.width = 256;
  c.height = 256;
  const g = c.getContext('2d')!;
  g.fillStyle = '#cfa06b';
  g.fillRect(0, 0, 256, 256);

  for (let r = 0; r < 10; r++) {
    const y = r * 25.6;
    const delta = ((r * 29) % 13) - 6;
    g.fillStyle = `rgb(${208 + delta}, ${162 + delta}, ${109 + delta})`;
    g.fillRect(0, y + 1, 256, 24);
    g.fillStyle = 'rgba(90, 58, 30, 0.24)';
    g.fillRect(0, y, 256, 1.4);
    const seam = ((r * 83) % 210) + 22;
    g.fillRect(seam, y, 1.2, 25.6);
  }

  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(2, 4);
  cachedCedar = tex;
  return tex;
}

export function getSoftGlowTexture(): THREE.CanvasTexture {
  if (cachedGlowSprite) return cachedGlowSprite;
  const c = document.createElement('canvas');
  c.width = 128;
  c.height = 128;
  const g = c.getContext('2d')!;
  const grad = g.createRadialGradient(64, 64, 2, 64, 64, 62);
  grad.addColorStop(0, 'rgba(255, 245, 210, 0.95)');
  grad.addColorStop(0.28, 'rgba(255, 206, 120, 0.45)');
  grad.addColorStop(0.65, 'rgba(255, 176, 84, 0.10)');
  grad.addColorStop(1, 'rgba(255, 176, 84, 0.0)');
  g.fillStyle = grad;
  g.fillRect(0, 0, 128, 128);
  cachedGlowSprite = new THREE.CanvasTexture(c);
  cachedGlowSprite.colorSpace = THREE.SRGBColorSpace;
  return cachedGlowSprite;
}

/** Dispose cached procedural CanvasTextures cleanly when leaving 3D mode. */
export function releaseSolarisTextureCache(): void {
  if (cachedTravertine) {
    cachedTravertine.map.dispose();
    cachedTravertine.bump.dispose();
    cachedTravertine = null;
  }
  if (cachedCedar) {
    cachedCedar.dispose();
    cachedCedar = null;
  }
  if (cachedGlowSprite) {
    cachedGlowSprite.dispose();
    cachedGlowSprite = null;
  }
}

export interface SkyDomeHandle {
  mesh: THREE.Mesh;
  topColor: { value: THREE.Color };
  midColor: { value: THREE.Color };
  horizonColor: { value: THREE.Color };
}

export function createTSLSkyDome(): SkyDomeHandle {
  const topColor = uniform(new THREE.Color(0x4a92d8));
  const midColor = uniform(new THREE.Color(0x9ed2f5));
  const horizonColor = uniform(new THREE.Color(0xeae6da));

  const dirY = clamp(normalize(positionWorld).y, float(0.0), float(1.0));
  const lower = mix(horizonColor, midColor, smoothstep(float(0.0), float(0.28), dirY));
  const fullSky = mix(lower, topColor, smoothstep(float(0.28), float(0.84), dirY));

  const mat = new MeshBasicNodeMaterial({
    side: THREE.BackSide,
    depthWrite: false,
    fog: false
  });
  mat.colorNode = fullSky;

  const mesh = new THREE.Mesh(new THREE.SphereGeometry(265, 32, 20), mat);
  return { mesh, topColor, midColor, horizonColor };
}

export interface AegeanWaterHandle {
  mesh: THREE.Mesh;
  shallowColor: { value: THREE.Color };
  deepColor: { value: THREE.Color };
  foamColor: { value: THREE.Color };
  sunDir: { value: THREE.Vector3 };
  sunColor: { value: THREE.Color };
}

export function createTSLAegeanWater(): AegeanWaterHandle {
  const shallowColor = uniform(new THREE.Color(0x63d0d6));
  const deepColor = uniform(new THREE.Color(0x287ea3));
  const foamColor = uniform(new THREE.Color(0xf6fbfc));
  const sunDir = uniform(new THREE.Vector3(0.4, 0.5, -0.7).normalize());
  const sunColor = uniform(new THREE.Color(0xfff2cc));

  const wp = positionWorld;
  const xz = vec2(wp.x, wp.z);
  const distCenter = length(xz);

  const w1 = sin(wp.x.mul(0.42).add(time.mul(1.15))).mul(cos(wp.z.mul(0.36).sub(time.mul(0.85))));
  const w2 = sin(wp.x.mul(0.78).sub(wp.z.mul(0.62)).add(time.mul(1.65)));
  const wave = w1.mul(0.55).add(w2.mul(0.45));

  const pierDist = length(vec2(wp.x.mul(1.25), wp.z.sub(14.5).mul(0.55)));
  const nearCoast = smoothstep(float(28.0), float(7.5), distCenter)
    .max(smoothstep(float(9.5), float(3.2), pierDist));

  const baseWater = mix(deepColor, shallowColor, nearCoast).add(vec3(0.03, 0.04, 0.05).mul(wave));

  const islandFoam = float(1.0).sub(smoothstep(float(0.0), float(0.68), abs(distCenter.sub(float(6.65).add(wave.mul(0.18))))));
  const moatFoam = float(1.0).sub(smoothstep(float(0.0), float(0.55), abs(distCenter.sub(float(9.55).add(wave.mul(0.14))))));
  const pierFoam = float(1.0).sub(smoothstep(float(0.0), float(0.60), abs(pierDist.sub(float(3.4).add(wave.mul(0.15))))));
  const foamAmt = clamp(max(islandFoam, max(moatFoam.mul(0.65), pierFoam.mul(0.75))), float(0.0), float(0.85));

  const viewDir = normalize(cameraPosition.sub(wp));
  const halfVec = normalize(viewDir.add(sunDir));
  const perturbedN = normalize(vec3(wave.mul(0.12), float(1.0), w2.mul(0.12)));
  const spec = pow(max(dot(perturbedN, halfVec), float(0.0)), float(42.0)).mul(0.85);

  const waterCol = mix(baseWater, foamColor, foamAmt).add(sunColor.mul(spec));

  const mat = new MeshBasicNodeMaterial();
  mat.colorNode = waterCol;

  const mesh = new THREE.Mesh(new THREE.CircleGeometry(215, 56), mat);
  mesh.rotation.x = -Math.PI / 2;
  mesh.position.y = 0.0;
  mesh.receiveShadow = false;

  return { mesh, shallowColor, deepColor, foamColor, sunDir, sunColor };
}
