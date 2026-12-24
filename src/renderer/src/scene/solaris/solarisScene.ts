/**
 * "The Solaris Rotunda & Terraced Amphitheater" — Zero-Leak O(1) Instanced WebGPU Scene
 *
 * Memory & GPU Architecture:
 * 1. `buildCoastalEnvironment()` builds TSL Aegean Water, headlands, clouds, seabirds, pier,
 *    fountain, cafes, boulders, lighthouse, sailboat & streetlamps ONCE per mount (ZERO TSL shader leaks!).
 * 2. `buildSolarisCampus()` builds ONLY the HQ island + amphitheater terraces + instanced agents;
 *    rebuilt ONLY on structural topology changes (`computeTopologySignature`).
 * 3. `syncCampusLiveStatus()` updates `working/idle/blocked/remoteOnline` in-place via `InstancedMesh`
 *    colors (monitor screens, floor rings, remote LEDs, blocked diamonds) with ZERO GPU allocations!
 * 4. `disposeSolarisCampus()` explicitly calls `.dispose()` on EVERY `InstancedMesh`, geometry, and material.
 * 5. `createGoldenMail()` / `createArrivalRipple()` reuse shared module geometries & materials (zero mail leaks!).
 */
import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import type { CircadianState } from './circadian';
import {
  computeDepartmentSlots,
  type SolarisAgentModel,
  type SolarisCampusModel,
  type SolarisFloorModel
} from './solarisAdapter';
import { cloneAssetShared, cloneAssetWithMaterials, findPartsByName, type ScultaAssetPack } from './scultaAssets';
import {
  createTSLAegeanWater,
  getCedarDeckTexture,
  getSoftGlowTexture,
  getTravertineTextures,
  type AegeanWaterHandle
} from './solarisTextures';

export interface ProjectedLabel {
  kind: 'floor' | 'agent';
  id: string;
  worldPos: THREE.Vector3;
  floor?: SolarisFloorModel;
  agent?: SolarisAgentModel;
}

export interface FlyingEnvelope3D {
  mesh: THREE.Group;
  trail: THREE.Points;
  trailPositions: Float32Array;
  from: THREE.Vector3;
  to: THREE.Vector3;
  elapsed: number;
  duration: number;
}

export interface ArrivalRipple3D {
  mesh: THREE.Mesh;
  elapsed: number;
  duration: number;
}

export interface AgentHandle {
  agent: SolarisAgentModel;
  anchorWorld: THREE.Vector3;
  pickCenter: THREE.Vector3;
  pickRadius: number;
  instanceIdx: number;
  ringIdx: number;
  screenIdx: number;
  remoteLedIdx: number;
  beaconIdx: number;
  basePos: THREE.Vector3;
  baseRotY: number;
  isSleeping: boolean;
  phase: number;
}

export interface RoomHandle {
  floor: SolarisFloorModel;
  center: THREE.Vector3;
  radius: number;
  allSleeping: boolean;
}

export interface StreetlampHandle {
  globeMesh: THREE.Mesh;
  haloSprite: THREE.Sprite;
  orderIndex: number;
}

export interface SeabirdHandle {
  mesh: THREE.Group;
  orbitRadius: number;
  altitude: number;
  speed: number;
  phase: number;
}

interface InstancedFigurinePart {
  mesh: THREE.InstancedMesh;
  isHeadphones: boolean;
}

/** Permanent Coastal World built ONCE per mount — never recreated on org/status changes! */
export interface CoastalEnvironment {
  group: THREE.Group;
  water: AegeanWaterHandle;
  hqLight: THREE.PointLight;
  pierLight: THREE.PointLight;
  lighthouseBeamPivot: THREE.Group;
  lighthouseBeamMat: THREE.MeshBasicMaterial;
  lighthouseHalo: THREE.Sprite;
  fountainDrops: THREE.Points;
  fountainDropData: Float32Array;
  sailboat: THREE.Group;
  seabirds: SeabirdHandle[];
  cloudsGroup: THREE.Group;
  villageLightsMat: THREE.PointsMaterial;
  streetlamps: StreetlampHandle[];
  ownedGeometries: THREE.BufferGeometry[];
  ownedMaterials: THREE.Material[];
}

export interface CampusBuildResult {
  group: THREE.Group;
  rooms: RoomHandle[];
  agents: Map<string, AgentHandle>;
  labels: ProjectedLabel[];
  instFigurineParts: InstancedFigurinePart[];
  instBands: THREE.InstancedMesh | null;
  instRings: THREE.InstancedMesh | null;
  instScreens: THREE.InstancedMesh | null;
  instRemoteLeds: THREE.InstancedMesh | null;
  instBlockedBeacons: THREE.InstancedMesh | null;
  sleepZSprites: Array<{ sprite: THREE.Sprite; baseX: number; baseY: number; baseZ: number; phase: number }>;
  activeCoveMat: THREE.MeshStandardMaterial;
  sleepCoveMat: THREE.MeshStandardMaterial;
  activeWoodMat: THREE.MeshStandardMaterial;
  sleepWoodMat: THREE.MeshStandardMaterial;
  bossFigurine: THREE.Group | null;
  bossBaseY: number;
  hqHalo: THREE.Sprite;
  revolvingVanes: THREE.Object3D[];
  activeMaxTier: number;
  hasActiveTemp: boolean;
  wakeFlashTimer: number;
  ownedGeometries: THREE.BufferGeometry[];
  ownedMaterials: THREE.Material[];
}

const HAIR_PALETTE = [0x241d1b, 0x3b2820, 0x5c3e2b, 0x1e222b, 0x6e4f3a, 0x2f2523];

function statusHex(agent: SolarisAgentModel): number {
  if (agent.remoteMachineId && !agent.remoteOnline) return 0xff4d6d;
  switch (agent.status) {
    case 'working': return 0x2ec476;
    case 'idle': return 0x56a8e8;
    case 'sleeping': return 0x8a9ec2;
    case 'blocked': return 0xff5a5f;
  }
}

let cachedZTexture: THREE.CanvasTexture | null = null;
function getSleepZTexture(): THREE.CanvasTexture {
  if (cachedZTexture) return cachedZTexture;
  const c = document.createElement('canvas');
  c.width = 64;
  c.height = 64;
  const g = c.getContext('2d')!;
  g.font = 'bold 34px system-ui, sans-serif';
  g.textAlign = 'center';
  g.textBaseline = 'middle';
  g.fillStyle = '#d4e2ff';
  g.strokeStyle = 'rgba(20, 32, 58, 0.75)';
  g.lineWidth = 5;
  g.strokeText('Zzz', 32, 34);
  g.fillText('Zzz', 32, 34);
  cachedZTexture = new THREE.CanvasTexture(c);
  cachedZTexture.colorSpace = THREE.SRGBColorSpace;
  return cachedZTexture;
}

export function releaseSceneSharedTextures(): void {
  if (cachedZTexture) {
    cachedZTexture.dispose();
    cachedZTexture = null;
  }
}

function createGlowSprite(colorHex: number, scale: number, ownedMaterials: THREE.Material[]): THREE.Sprite {
  const mat = new THREE.SpriteMaterial({
    map: getSoftGlowTexture(),
    color: colorHex,
    transparent: true,
    opacity: 0,
    blending: THREE.AdditiveBlending,
    depthWrite: false
  });
  ownedMaterials.push(mat);
  const s = new THREE.Sprite(mat);
  s.scale.set(scale, scale, 1);
  return s;
}

function batchStaticGroup(container: THREE.Group, ownedGeometries: THREE.BufferGeometry[]): THREE.Group {
  container.updateMatrixWorld(true);
  const buckets = new Map<string, { material: THREE.Material; geos: THREE.BufferGeometry[]; castShadow: boolean }>();

  container.traverse((obj) => {
    if (!(obj as THREE.Mesh).isMesh) return;
    const mesh = obj as THREE.Mesh;
    const mat = Array.isArray(mesh.material) ? mesh.material[0] : mesh.material;
    if (!mat || !mesh.geometry) return;
    const key = `${mat.uuid}::${mesh.castShadow ? '1' : '0'}`;
    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = { material: mat, geos: [], castShadow: mesh.castShadow };
      buckets.set(key, bucket);
    }
    const g = mesh.geometry.index ? mesh.geometry.toNonIndexed() : mesh.geometry.clone();
    g.applyMatrix4(mesh.matrixWorld);
    const hasMap = Boolean((mat as THREE.MeshStandardMaterial).map);
    const hasUv = Boolean(g.attributes.uv);
    for (const attr of Object.keys(g.attributes)) {
      if (attr !== 'position' && attr !== 'normal' && !(hasMap && attr === 'uv')) {
        g.deleteAttribute(attr);
      }
    }
    if (!g.attributes.normal) g.computeVertexNormals();
    if (hasMap && !hasUv) {
      g.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(g.attributes.position.count * 2), 2));
    }
    bucket.geos.push(g);
  });

  const out = new THREE.Group();
  for (const [, bucket] of buckets) {
    const geo = bucket.geos.length === 1 ? bucket.geos[0] : mergeGeometries(bucket.geos, false);
    if (bucket.geos.length > 1) {
      for (const temp of bucket.geos) temp.dispose();
    }
    if (!geo) continue;
    ownedGeometries.push(geo);
    const m = new THREE.Mesh(geo, bucket.material);
    m.castShadow = bucket.castShadow;
    m.receiveShadow = true;
    out.add(m);
  }
  return out;
}

function buildAmphitheaterCliffRing(
  innerR: number,
  outerR: number,
  topY: number,
  stoneMat: THREE.MeshStandardMaterial,
  turfMat: THREE.MeshStandardMaterial,
  ownedGeometries: THREE.BufferGeometry[]
): THREE.Group {
  const g = new THREE.Group();
  const startAngle = (-132 * Math.PI) / 180;
  const endAngle = (132 * Math.PI) / 180;
  const segs = 36;

  const shape = new THREE.Shape();
  for (let i = 0; i <= segs; i++) {
    const a = startAngle + (i / segs) * (endAngle - startAngle);
    const x = outerR * Math.sin(a);
    const y = outerR * Math.cos(a);
    if (i === 0) shape.moveTo(x, y);
    else shape.lineTo(x, y);
  }
  for (let i = segs; i >= 0; i--) {
    const a = startAngle + (i / segs) * (endAngle - startAngle);
    shape.lineTo(innerR * Math.sin(a), innerR * Math.cos(a));
  }
  shape.closePath();

  const stoneGeo = new THREE.ExtrudeGeometry(shape, {
    depth: topY + 0.55,
    bevelEnabled: true,
    bevelThickness: 0.14,
    bevelSize: 0.14,
    bevelSegments: 2
  });
  stoneGeo.rotateX(-Math.PI / 2);
  ownedGeometries.push(stoneGeo);
  const cliffMesh = new THREE.Mesh(stoneGeo, stoneMat);
  cliffMesh.position.y = -0.55;
  cliffMesh.receiveShadow = true;
  cliffMesh.castShadow = true;
  g.add(cliffMesh);

  const turfGeo = new THREE.ExtrudeGeometry(shape, { depth: 0.14, bevelEnabled: false });
  turfGeo.rotateX(-Math.PI / 2);
  ownedGeometries.push(turfGeo);
  const turfMesh = new THREE.Mesh(turfGeo, turfMat);
  turfMesh.position.y = topY + 0.06;
  turfMesh.scale.set(0.985, 1, 0.985);
  turfMesh.receiveShadow = true;
  g.add(turfMesh);

  return g;
}

/**
 * Build the permanent Solaris Bay coastal world ONCE per mount:
 * TSL Aegean Water, headlands, village lights, clouds, seabirds, harbor pier,
 * fountain + spray, bistro cafes, coastal boulders, lighthouse + sweep beam, sailboat & streetlamps.
 */
export function buildCoastalEnvironment(assets: ScultaAssetPack): CoastalEnvironment {
  const group = new THREE.Group();
  const staticEnv = new THREE.Group();
  const ownedGeometries: THREE.BufferGeometry[] = [];
  const ownedMaterials: THREE.Material[] = [];
  const streetlamps: StreetlampHandle[] = [];

  const trav = getTravertineTextures();
  const cedarTex = getCedarDeckTexture();
  const sharedStoneMat = new THREE.MeshStandardMaterial({
    map: trav.map,
    bumpMap: trav.bump,
    bumpScale: 0.07,
    color: 0xf7efe4,
    roughness: 0.78
  });
  const sharedCedarMat = new THREE.MeshStandardMaterial({ map: cedarTex, roughness: 0.52 });
  ownedMaterials.push(sharedStoneMat, sharedCedarMat);

  // 1. TSL Aegean Water (created ONCE -> zero shader recompilation leak!)
  const water = createTSLAegeanWater();
  ownedGeometries.push(water.mesh.geometry);
  ownedMaterials.push(water.mesh.material as THREE.Material);
  group.add(water.mesh);

  // 2. Coastal Headlands & Distant Village Lights
  const ridgeConfigs = [
    { angleDeg: -56, dist: 94, rx: 32, ry: 12.5, rz: 18 },
    { angleDeg: -14, dist: 112, rx: 42, ry: 16.5, rz: 22 },
    { angleDeg: 28, dist: 100, rx: 36, ry: 14, rz: 20 },
    { angleDeg: 74, dist: 90, rx: 28, ry: 10.5, rz: 16 },
    { angleDeg: -98, dist: 88, rx: 26, ry: 9.5, rz: 15 }
  ];
  const villagePts: number[] = [];
  const hillMat = new THREE.MeshStandardMaterial({ color: 0x648575, roughness: 0.92, metalness: 0.0 });
  ownedMaterials.push(hillMat);
  const hillGeos: THREE.BufferGeometry[] = [];
  const baseSphere = new THREE.SphereGeometry(1, 16, 12);
  for (const r of ridgeConfigs) {
    const rad = (r.angleDeg * Math.PI) / 180;
    const hx = r.dist * Math.sin(rad);
    const hz = -r.dist * Math.cos(rad);
    const geo = baseSphere.clone();
    geo.scale(r.rx, r.ry, r.rz);
    geo.translate(hx, -1.8, hz);
    hillGeos.push(geo);
    for (let k = 0; k < 7; k++) {
      villagePts.push(hx + ((k * 37) % 24) - 12, 0.8 + ((k * 13) % 4) * 0.85, hz + r.rz * 0.72);
    }
  }
  baseSphere.dispose();
  const mergedHills = mergeGeometries(hillGeos, false);
  for (const hg of hillGeos) hg.dispose();
  if (mergedHills) {
    ownedGeometries.push(mergedHills);
    group.add(new THREE.Mesh(mergedHills, hillMat));
  }
  const vGeo = new THREE.BufferGeometry();
  vGeo.setAttribute('position', new THREE.Float32BufferAttribute(villagePts, 3));
  const villageLightsMat = new THREE.PointsMaterial({ color: 0xffd282, size: 0.85, transparent: true, opacity: 0 });
  ownedGeometries.push(vGeo);
  ownedMaterials.push(villageLightsMat);
  group.add(new THREE.Points(vGeo, villageLightsMat));

  // 3. Soft Drifting Cloud Banks
  const cloudsGroup = new THREE.Group();
  const cloudMat = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.95, transparent: true, opacity: 0.82 });
  ownedMaterials.push(cloudMat);
  const cBase = new THREE.SphereGeometry(1, 12, 8);
  const cGeos: THREE.BufferGeometry[] = [];
  for (const cl of [{ x: -46, y: 34, z: -68, s: 1.35 }, { x: 18, y: 39, z: -82, s: 1.65 }, { x: 64, y: 32, z: -58, s: 1.2 }]) {
    for (const [px, py, pz, sx, sy, sz] of [
      [0, 0, 0, 6.2, 2.2, 3.4], [-4.6, -0.4, 0.8, 4.4, 1.8, 2.8],
      [4.8, -0.3, -0.6, 4.8, 1.9, 2.9], [1.2, 1.2, -0.4, 3.8, 1.7, 2.5]
    ]) {
      const g = cBase.clone();
      g.scale(sx * cl.s, sy * cl.s, sz * cl.s);
      g.translate(cl.x + px * cl.s, cl.y + py * cl.s, cl.z + pz * cl.s);
      cGeos.push(g);
    }
  }
  cBase.dispose();
  const mergedClouds = mergeGeometries(cGeos, false);
  for (const cg of cGeos) cg.dispose();
  if (mergedClouds) {
    ownedGeometries.push(mergedClouds);
    cloudsGroup.add(new THREE.Mesh(mergedClouds, cloudMat));
  }
  group.add(cloudsGroup);

  // 4. Gliding Coastal Seabirds
  const seabirds: SeabirdHandle[] = [];
  for (let i = 0; i < 3; i++) {
    const bird = cloneAssetShared(assets.seagullGlider);
    bird.scale.setScalar(1.15);
    group.add(bird);
    seabirds.push({ mesh: bird, orbitRadius: 24 + i * 9, altitude: 17 + i * 3.5, speed: 0.24 + i * 0.05, phase: i * 2.1 });
  }

  // 5. Harbor Pier, Fountain Plaza, Bistro Cafes, Boulders, Lighthouse
  const pierGeo = new THREE.BoxGeometry(6.8, 1.35, 8.2);
  ownedGeometries.push(pierGeo);
  const harborPier = new THREE.Mesh(pierGeo, sharedStoneMat);
  harborPier.position.set(0, 0.25, 13.8);
  harborPier.castShadow = true;
  staticEnv.add(harborPier);

  const deckGeo = new THREE.BoxGeometry(3.2, 0.05, 7.6);
  ownedGeometries.push(deckGeo);
  const pierDeck = new THREE.Mesh(deckGeo, sharedCedarMat);
  pierDeck.position.set(0, 0.94, 13.6);
  staticEnv.add(pierDeck);

  const headGeo = new THREE.CylinderGeometry(4.2, 4.6, 1.35, 32);
  ownedGeometries.push(headGeo);
  const pierHead = new THREE.Mesh(headGeo, sharedStoneMat);
  pierHead.position.set(0, 0.25, 18.2);
  pierHead.castShadow = true;
  staticEnv.add(pierHead);

  const fountain = cloneAssetShared(assets.harborFountain);
  fountain.position.set(0, 0.92, 18.2);
  fountain.scale.setScalar(0.95);
  staticEnv.add(fountain);

  const dropCount = 24;
  const dropPos = new Float32Array(dropCount * 3);
  const fountainDropData = new Float32Array(dropCount * 3);
  for (let i = 0; i < dropCount; i++) {
    fountainDropData[i * 3] = (i / dropCount) * Math.PI * 2;
    fountainDropData[i * 3 + 1] = 0.28 + (i % 4) * 0.16;
    fountainDropData[i * 3 + 2] = (i * 0.37) % 1;
    dropPos[i * 3 + 1] = 2.6;
    dropPos[i * 3 + 2] = 18.2;
  }
  const dropGeo = new THREE.BufferGeometry();
  dropGeo.setAttribute('position', new THREE.BufferAttribute(dropPos, 3));
  const dropMat = new THREE.PointsMaterial({ color: 0xdff8ff, size: 0.14, transparent: true, opacity: 0.85 });
  ownedGeometries.push(dropGeo);
  ownedMaterials.push(dropMat);
  const fountainDrops = new THREE.Points(dropGeo, dropMat);
  group.add(fountainDrops);

  for (const [bx, bz, rot] of [[-2.35, 13.9, 0.35], [2.35, 13.9, -0.35]]) {
    const cafe = cloneAssetShared(assets.bistroCafeSet);
    cafe.position.set(bx, 0.92, bz);
    cafe.rotation.y = rot;
    cafe.scale.setScalar(0.86);
    staticEnv.add(cafe);
  }

  for (const [rx, ry, rz, s, rot] of [
    [-4.8, -0.15, 17.6, 0.92, 0.6],
    [4.7, -0.2, 18.9, 0.85, -1.1],
    [-13.5, -0.1, 8.8, 1.35, 0.4],
    [13.8, -0.1, 8.6, 1.28, -0.7],
    [-22.5, 0.1, 15.8, 2.2, 0.3]
  ]) {
    const rock = cloneAssetShared(assets.coastalBoulder);
    rock.position.set(rx, ry, rz);
    rock.scale.setScalar(s);
    rock.rotation.y = rot;
    staticEnv.add(rock);
  }

  const lighthouse = cloneAssetShared(assets.harborLighthouse);
  lighthouse.position.set(-22.5, 1.95, 15.8);
  lighthouse.scale.setScalar(1.05);
  staticEnv.add(lighthouse);

  group.add(batchStaticGroup(staticEnv, ownedGeometries));

  const lighthouseHalo = createGlowSprite(0xffd57a, 4.8, ownedMaterials);
  lighthouseHalo.position.set(-22.5, 8.8, 15.8);
  group.add(lighthouseHalo);

  const lighthouseBeamPivot = new THREE.Group();
  lighthouseBeamPivot.position.set(-22.5, 8.8, 15.8);
  const beamGeo = new THREE.ConeGeometry(4.2, 26, 18, 1, true);
  beamGeo.translate(0, -13, 0);
  beamGeo.rotateX(Math.PI / 2);
  ownedGeometries.push(beamGeo);
  const lighthouseBeamMat = new THREE.MeshBasicMaterial({
    color: 0xffe49e,
    transparent: true,
    opacity: 0,
    side: THREE.DoubleSide,
    blending: THREE.AdditiveBlending,
    depthWrite: false
  });
  ownedMaterials.push(lighthouseBeamMat);
  const beamA = new THREE.Mesh(beamGeo, lighthouseBeamMat);
  const beamB = new THREE.Mesh(beamGeo, lighthouseBeamMat);
  beamB.rotation.y = Math.PI;
  lighthouseBeamPivot.add(beamA, beamB);
  group.add(lighthouseBeamPivot);

  const sailboat = cloneAssetShared(assets.baySailboat);
  sailboat.position.set(6.9, 0.08, 16.0);
  sailboat.rotation.y = -0.58;
  sailboat.scale.setScalar(1.18);
  group.add(sailboat);

  const hqLight = new THREE.PointLight(0xffd280, 0.8, 22, 1.3);
  hqLight.position.set(0, 4.6, -0.3);
  group.add(hqLight);

  const pierLight = new THREE.PointLight(0xffcb78, 0, 24, 1.35);
  pierLight.position.set(0, 4.5, 16.2);
  group.add(pierLight);

  let lampIdx = 0;
  const addStreetlamp = (x: number, y: number, z: number, rotY: number) => {
    const lamp = cloneAssetWithMaterials(assets.harborStreetlamp);
    lamp.position.set(x, y, z);
    lamp.rotation.y = rotY;
    group.add(lamp);
    const globeMesh = findPartsByName(lamp, ['lamp_globe'])[0];
    if (globeMesh) {
      ownedMaterials.push(globeMesh.material as THREE.Material);
      const gx = x + Math.cos(-rotY) * 0.52;
      const gz = z + Math.sin(-rotY) * 0.52;
      const haloSprite = createGlowSprite(0xffd07a, 2.2, ownedMaterials);
      haloSprite.position.set(gx, y + 2.34, gz);
      group.add(haloSprite);
      streetlamps.push({ globeMesh, haloSprite, orderIndex: lampIdx++ });
    }
  };
  addStreetlamp(-2.85, 0.92, 11.4, 0.0);
  addStreetlamp(2.85, 0.92, 11.4, Math.PI);
  addStreetlamp(-3.15, 0.92, 16.4, 0.25);
  addStreetlamp(3.15, 0.92, 16.4, Math.PI - 0.25);
  addStreetlamp(-10.5, 1.32, 3.8, -0.5);
  addStreetlamp(10.5, 1.32, 3.8, Math.PI + 0.5);

  return {
    group,
    water,
    hqLight,
    pierLight,
    lighthouseBeamPivot,
    lighthouseBeamMat,
    lighthouseHalo,
    fountainDrops,
    fountainDropData,
    sailboat,
    seabirds,
    cloudsGroup,
    villageLightsMat,
    streetlamps,
    ownedGeometries,
    ownedMaterials
  };
}

export function disposeCoastalEnvironment(env: CoastalEnvironment): void {
  for (const g of env.ownedGeometries) { try { g.dispose(); } catch { /* ignore */ } }
  for (const m of env.ownedMaterials) { try { m.dispose(); } catch { /* ignore */ } }
  env.ownedGeometries.length = 0;
  env.ownedMaterials.length = 0;
}

/**
 * Build the structural HQ + Department Terraces + O(1) Instanced Agents layer.
 * Only called when structural topology changes (NOT on working <-> idle flips!).
 */
export function buildSolarisCampus(model: SolarisCampusModel, assets: ScultaAssetPack): CampusBuildResult {
  const group = new THREE.Group();
  const staticWorld = new THREE.Group();
  const ownedGeometries: THREE.BufferGeometry[] = [];
  const ownedMaterials: THREE.Material[] = [];

  const rooms: RoomHandle[] = [];
  const agentsMap = new Map<string, AgentHandle>();
  const labels: ProjectedLabel[] = [];
  const revolvingVanes: THREE.Object3D[] = [];
  const sleepZSprites: Array<{ sprite: THREE.Sprite; baseX: number; baseY: number; baseZ: number; phase: number }> = [];

  const activeCoveMat = new THREE.MeshStandardMaterial({ color: 0xffefc2, emissive: 0xffc46b, emissiveIntensity: 0.35, roughness: 0.25 });
  const sleepCoveMat = new THREE.MeshStandardMaterial({ color: 0xaabbe0, emissive: 0x6e88c9, emissiveIntensity: 0.1, roughness: 0.35 });
  const activeWoodMat = new THREE.MeshStandardMaterial({ color: 0xcfa06b, emissive: 0x6b4118, emissiveIntensity: 0.0, roughness: 0.50 });
  const sleepWoodMat = new THREE.MeshStandardMaterial({ color: 0x6e7b94, emissive: 0x162238, emissiveIntensity: 0.0, roughness: 0.62 });
  const trav = getTravertineTextures();
  const sharedCliffStoneMat = new THREE.MeshStandardMaterial({ map: trav.map, bumpMap: trav.bump, bumpScale: 0.07, color: 0xf7efe4, roughness: 0.78 });
  const sharedTurfMat = new THREE.MeshStandardMaterial({ color: 0x5f8860, roughness: 0.86 });
  const sharedBrassMat = new THREE.MeshStandardMaterial({ color: 0xdec078, metalness: 0.86, roughness: 0.24 });
  ownedMaterials.push(activeCoveMat, sleepCoveMat, activeWoodMat, sleepWoodMat, sharedCliffStoneMat, sharedTurfMat, sharedBrassMat);

  const ringEntries: Array<{ pos: THREE.Vector3; isBoss: boolean; color: number }> = [];
  const screenEntries: Array<{ worldMat: THREE.Matrix4; color: number }> = [];
  const figurineEntries: Array<{
    pos: THREE.Vector3;
    rotY: number;
    sleeping: boolean;
    outfitColor: number;
    hairColor: number;
    headphoneColor: number;
  }> = [];
  const remoteLedEntries: Array<{ worldMat: THREE.Matrix4; color: number }> = [];
  const accentBandEntries: Array<{ worldMat: THREE.Matrix4; color: number }> = [];
  let awakeAgentCount = 0;

  const deptSlots = computeDepartmentSlots(model.departments.length);
  const activeMaxTier = deptSlots.reduce((m, s) => Math.max(m, s.tier), 1);

  for (let t = 1; t <= activeMaxTier; t++) {
    const innerR = t === 1 ? 9.4 : 16.8 + (t - 2) * 12.6 + 4.4;
    const outerR = 16.8 + (t - 1) * 12.6 + 5.6;
    const benchY = t === 1 ? 1.15 : 3.2 + (t - 2) * 4.0 + 0.85;
    staticWorld.add(buildAmphitheaterCliffRing(innerR, outerR, benchY, sharedCliffStoneMat, sharedTurfMat, ownedGeometries));
  }

  let screenProtoGeo: THREE.BufferGeometry | null = null;
  for (const sm of findPartsByName(assets.deskWorkstation, ['monitor_screen', 'screen_glow'])) {
    screenProtoGeo = sm.geometry;
    break;
  }

  const placeRegularEmployee = (
    agent: SolarisAgentModel,
    parentWorldMat: THREE.Matrix4,
    localX: number,
    localY: number,
    localZ: number,
    localRotY: number,
    phase: number
  ) => {
    const unitDummy = new THREE.Object3D();
    unitDummy.position.set(localX, localY, localZ);
    unitDummy.rotation.y = localRotY;
    unitDummy.updateMatrix();
    const worldMat = new THREE.Matrix4().multiplyMatrices(parentWorldMat, unitDummy.matrix);

    const worldPos = new THREE.Vector3();
    const worldQuat = new THREE.Quaternion();
    const worldScale = new THREE.Vector3();
    worldMat.decompose(worldPos, worldQuat, worldScale);
    const worldRotY = new THREE.Euler().setFromQuaternion(worldQuat, 'YXZ').y;

    const offline = Boolean(agent.remoteMachineId && !agent.remoteOnline);
    const ringIdx = ringEntries.length;
    ringEntries.push({ pos: worldPos.clone(), isBoss: false, color: statusHex(agent) });

    let screenIdx = -1;
    let remoteLedIdx = -1;
    let beaconIdx = -1;

    if (agent.status === 'sleeping') {
      const bed = cloneAssetShared(assets.sleepDaybed);
      bed.position.copy(worldPos);
      bed.rotation.y = worldRotY;
      bed.scale.setScalar(0.98);
      staticWorld.add(bed);

      const zMat = new THREE.SpriteMaterial({
        map: getSleepZTexture(),
        transparent: true,
        opacity: 0.85,
        depthWrite: false
      });
      ownedMaterials.push(zMat);
      const zSprite = new THREE.Sprite(zMat);
      zSprite.scale.set(0.62, 0.62, 1);
      const zx = worldPos.x - 0.35 * Math.cos(worldRotY);
      const zz = worldPos.z + 0.35 * Math.sin(worldRotY);
      zSprite.position.set(zx, worldPos.y + 1.12, zz);
      group.add(zSprite);
      sleepZSprites.push({ sprite: zSprite, baseX: zx, baseY: worldPos.y + 0.92, baseZ: zz, phase });
    } else {
      beaconIdx = awakeAgentCount++;
      const desk = cloneAssetShared(assets.deskWorkstation);
      const deskLocal = new THREE.Object3D();
      deskLocal.position.set(0, 0, 0.50);
      deskLocal.rotation.y = Math.PI;
      deskLocal.updateMatrix();
      const deskWorldMat = new THREE.Matrix4().multiplyMatrices(worldMat, deskLocal.matrix);
      desk.applyMatrix4(deskWorldMat);
      // Extract monitor screen into O(1) instScreens so working <-> idle color updates NEVER rebuild 3D!
      for (const sm of findPartsByName(desk, ['monitor_screen', 'screen_glow'])) {
        sm.parent?.remove(sm);
      }
      staticWorld.add(desk);

      screenIdx = screenEntries.length;
      screenEntries.push({ worldMat: deskWorldMat, color: statusHex(agent) });

      const chair = cloneAssetShared(assets.officeChair);
      const chairLocal = new THREE.Object3D();
      chairLocal.position.set(0, 0, -0.06);
      chairLocal.rotation.y = Math.PI;
      chairLocal.updateMatrix();
      chair.applyMatrix4(new THREE.Matrix4().multiplyMatrices(worldMat, chairLocal.matrix));
      staticWorld.add(chair);

      if (agent.remoteMachineId) {
        const isMac = agent.remotePlatform !== 'linux';
        const prop = cloneAssetShared(isMac ? assets.macStudio : assets.linuxTower);
        const pLocal = new THREE.Object3D();
        pLocal.position.set(isMac ? -0.52 : -0.54, 0.75, 0.44);
        pLocal.rotation.y = isMac ? 0.32 : -0.35;
        pLocal.scale.setScalar(isMac ? 1.08 : 0.88);
        pLocal.updateMatrix();
        const propWorldMat = new THREE.Matrix4().multiplyMatrices(worldMat, pLocal.matrix);
        prop.applyMatrix4(propWorldMat);
        for (const lm of findPartsByName(prop, ['status_led', 'remote_led'])) lm.parent?.remove(lm);
        staticWorld.add(prop);

        const ledPos = new THREE.Vector3(isMac ? 0.08 : 0, isMac ? 0.05 : 0.35, isMac ? 0.13 : 0.18).applyMatrix4(propWorldMat);
        remoteLedIdx = remoteLedEntries.length;
        remoteLedEntries.push({
          worldMat: new THREE.Matrix4().makeTranslation(ledPos.x, ledPos.y, ledPos.z),
          color: offline ? 0xff2e4c : (isMac ? 0x56e0ff : 0x38f29c)
        });
      }
    }

    const instanceIdx = figurineEntries.length;
    const hairColor = HAIR_PALETTE[(agent.id.charCodeAt(0) + agent.id.length) % HAIR_PALETTE.length];
    figurineEntries.push({
      pos: worldPos.clone(),
      rotY: worldRotY,
      sleeping: agent.status === 'sleeping',
      outfitColor: agent.robeColor,
      hairColor,
      headphoneColor: agent.role === 'lead' ? 0xedc967 : 0xf0ede6
    });

    const anchorWorld = new THREE.Vector3(worldPos.x, worldPos.y + 1.52, worldPos.z);
    agentsMap.set(agent.id, {
      agent,
      anchorWorld,
      pickCenter: new THREE.Vector3(worldPos.x, worldPos.y + 0.85, worldPos.z),
      pickRadius: 0.95,
      instanceIdx,
      ringIdx,
      screenIdx,
      remoteLedIdx,
      beaconIdx,
      basePos: worldPos.clone(),
      baseRotY: worldRotY,
      isSleeping: agent.status === 'sleeping',
      phase
    });
    labels.push({ kind: 'agent', id: agent.id, worldPos: anchorWorld.clone(), agent });
  };

  // HQ Central Rotunda Island
  const hqIslandGeo = new THREE.CylinderGeometry(6.3, 6.75, 1.75, 40);
  ownedGeometries.push(hqIslandGeo);
  const hqIsland = new THREE.Mesh(hqIslandGeo, sharedCliffStoneMat);
  hqIsland.position.y = 0.375;
  hqIsland.castShadow = true;
  staticWorld.add(hqIsland);

  const trimGeo = new THREE.TorusGeometry(6.35, 0.08, 10, 40);
  ownedGeometries.push(trimGeo);
  const hqBrassTrim = new THREE.Mesh(trimGeo, sharedBrassMat);
  hqBrassTrim.rotation.x = Math.PI / 2;
  hqBrassTrim.position.y = 1.24;
  staticWorld.add(hqBrassTrim);

  const cupola = cloneAssetShared(assets.hqRotundaCupola);
  cupola.position.set(0, 1.25, -0.55);
  for (const cm of findPartsByName(cupola, ['cupola_cove'])) cm.material = activeCoveMat;
  for (const wm of findPartsByName(cupola, ['wood_inlay', 'honey_cedar'])) wm.material = activeWoodMat;
  staticWorld.add(cupola);

  const hqHalo = createGlowSprite(0xffd47a, 5.5, ownedMaterials);
  hqHalo.position.set(0, 4.9, -0.55);
  group.add(hqHalo);

  const bossDesk = cloneAssetShared(assets.bossDesk);
  bossDesk.position.set(0, 1.72, 0.07);
  bossDesk.rotation.y = Math.PI;
  staticWorld.add(bossDesk);

  const bossChair = cloneAssetWithMaterials(assets.officeChair);
  bossChair.position.set(0, 1.72, -0.61);
  bossChair.rotation.y = Math.PI;
  for (const fab of findPartsByName(bossChair, ['chair_fabric'])) {
    (fab.material as THREE.MeshStandardMaterial).color.setHex(0x4b2e26);
    ownedMaterials.push(fab.material as THREE.Material);
  }
  staticWorld.add(bossChair);

  let bossFigurine: THREE.Group | null = null;
  if (model.god) {
    bossFigurine = cloneAssetShared(assets.bossFigurine);
    bossFigurine.position.set(0, 1.73, -0.59);
    group.add(bossFigurine);

    const bossRingIdx = ringEntries.length;
    ringEntries.push({ pos: new THREE.Vector3(0, 1.72, -0.55), isBoss: true, color: statusHex(model.god) });
    const bossAnchor = new THREE.Vector3(0, 3.35, -0.55);
    agentsMap.set(model.god.id, {
      agent: model.god,
      anchorWorld: bossAnchor,
      pickCenter: new THREE.Vector3(0, 2.55, -0.55),
      pickRadius: 1.35,
      instanceIdx: -1,
      ringIdx: bossRingIdx,
      screenIdx: -1,
      remoteLedIdx: -1,
      beaconIdx: -1,
      basePos: new THREE.Vector3(0, 1.73, -0.59),
      baseRotY: 0,
      isSleeping: model.god.status === 'sleeping',
      phase: 0
    });
    labels.push({ kind: 'agent', id: model.god.id, worldPos: bossAnchor.clone(), agent: model.god });
  }

  const revArch = cloneAssetShared(assets.hqRevolvingArch);
  revArch.position.set(0, 1.25, 5.65);
  revArch.updateMatrixWorld(true);
  for (const vane of findPartsByName(revArch, ['revolving_vanes'])) {
    vane.parent?.remove(vane);
    const vWrap = new THREE.Group();
    vWrap.position.set(0, 1.25, 5.65);
    vWrap.add(vane);
    group.add(vWrap);
    revolvingVanes.push(vWrap);
  }
  staticWorld.add(revArch);

  const identityMat = new THREE.Matrix4();
  model.hqFloor.agents.forEach((agent, i) => {
    const ring = i < 6 ? 0 : 1;
    const angles = [-54, 54, -22, 22, -82, 82];
    const deg = angles[i % 6] + (ring > 0 ? 12 : 0);
    const rad = (deg * Math.PI) / 180;
    const dist = ring === 0 ? 4.65 : 3.25;
    placeRegularEmployee(agent, identityMat, dist * Math.sin(rad), 1.25, dist * Math.cos(rad), rad * 0.55, (i + 1) * 1.15);
  });

  for (const bs of [
    { x: 0, y: 0.48, z: 8.6, rotY: 0 },
    { x: -7.6, y: 0.48, z: -2.4, rotY: 1.22 },
    { x: 7.6, y: 0.48, z: -2.4, rotY: -1.22 }
  ]) {
    const br = cloneAssetShared(assets.archedFootbridge);
    br.position.set(bs.x, bs.y, bs.z);
    br.rotation.y = bs.rotY;
    for (const lg of findPartsByName(br, ['lanterns', 'lamp_globe'])) lg.material = activeCoveMat;
    staticWorld.add(br);
  }

  for (const [cx, cz] of [[-4.8, -2.9], [4.8, -2.9]]) {
    const cyp = cloneAssetShared(assets.cypressTree);
    cyp.position.set(cx, 1.25, cz);
    cyp.scale.setScalar(0.88);
    staticWorld.add(cyp);
  }

  rooms.push({ floor: model.hqFloor, center: new THREE.Vector3(0, 1.72, 0), radius: 6.5, allSleeping: model.hqFloor.allSleeping });
  labels.push({ kind: 'floor', id: model.hqFloor.id, worldPos: new THREE.Vector3(0, 6.95, -0.55), floor: model.hqFloor });

  // Department Terraces
  let accentBandProtoGeo: THREE.BufferGeometry | null = null;
  for (const ab of findPartsByName(assets.terracePavilionArch, ['accent_band', 'dept_accent'])) {
    accentBandProtoGeo = ab.geometry;
    break;
  }

  model.departments.forEach((floor, idx) => {
    const slot = deptSlots[idx];
    const team = floor.agents;
    const allSleeping = floor.allSleeping;
    const thetaRad = (slot.angleDeg * Math.PI) / 180;
    const tx = slot.radius * Math.sin(thetaRad);
    const tz = -slot.radius * Math.cos(thetaRad);
    const ty = slot.elevation;

    const scaleX = team.length >= 9 ? 1.24 : team.length >= 5 ? 1.04 : 0.86;
    const scaleZ = team.length >= 9 ? 1.22 : team.length >= 5 ? 1.02 : 0.88;

    const terraceObj = new THREE.Object3D();
    terraceObj.position.set(tx, ty, tz);
    terraceObj.rotation.y = -thetaRad;
    terraceObj.updateMatrix();
    const terraceWorldMat = terraceObj.matrix.clone();

    const pavMat = new THREE.Matrix4().multiplyMatrices(
      terraceWorldMat,
      new THREE.Matrix4().makeScale(scaleX, 1.0, scaleZ)
    );
    accentBandEntries.push({ worldMat: pavMat, color: allSleeping ? 0x627494 : floor.accentColor });

    const pavilion = cloneAssetShared(assets.terracePavilionArch);
    pavilion.applyMatrix4(pavMat);
    for (const ab of findPartsByName(pavilion, ['accent_band', 'dept_accent'])) ab.parent?.remove(ab);
    for (const cm of findPartsByName(pavilion, ['cove_light', 'pergola_cove'])) {
      cm.material = allSleeping ? sleepCoveMat : activeCoveMat;
    }
    for (const wd of findPartsByName(pavilion, ['wood_deck', 'honey_cedar'])) {
      wd.material = allSleeping ? sleepWoodMat : activeWoodMat;
    }
    staticWorld.add(pavilion);

    const shelf = cloneAssetShared(assets.bookshelf);
    shelf.applyMatrix4(new THREE.Matrix4().multiplyMatrices(terraceWorldMat, new THREE.Matrix4().makeTranslation(-3.25 * scaleX, 0, -2.25 * scaleZ)));
    staticWorld.add(shelf);

    const plant = cloneAssetShared(assets.pottedPlant);
    plant.applyMatrix4(
      new THREE.Matrix4()
        .multiplyMatrices(terraceWorldMat, new THREE.Matrix4().makeTranslation(3.45 * scaleX, 0, -2.15 * scaleZ))
        .multiply(new THREE.Matrix4().makeScale(1.05, 1.05, 1.05))
    );
    staticWorld.add(plant);

    const aCols = Math.min(5, Math.max(2, Math.ceil(Math.sqrt(team.length * 1.35))));
    const aRows = Math.max(1, Math.ceil(team.length / aCols));
    const usableW = 7.4 * scaleX;
    const usableD = 4.4 * scaleZ;
    const stepX = aCols > 1 ? usableW / (aCols - 0.15) : 0;
    const stepZ = aRows > 1 ? usableD / (aRows - 0.15) : 0;

    team.forEach((agent, ai) => {
      const ac = ai % aCols;
      const ar = Math.floor(ai / aCols);
      const rowItems = Math.min(aCols, team.length - ar * aCols);
      const rowOffset = (rowItems - 1) * 0.5;
      const lx = (ac - rowOffset) * Math.min(2.25, stepX);
      const curveZ = (lx * lx) * 0.024;
      const lz = (ar - (aRows - 1) * 0.5) * Math.min(2.20, stepZ) - 0.25 + curveZ;
      placeRegularEmployee(agent, terraceWorldMat, lx, 0, lz, -lx * 0.055, ai * 1.13 + idx * 0.85);
    });

    const labelPos = new THREE.Vector3(0, 3.65, -2.65 * scaleZ).applyMatrix4(terraceWorldMat);
    labels.push({ kind: 'floor', id: floor.id, worldPos: labelPos, floor });
    rooms.push({ floor, center: new THREE.Vector3(tx, ty + 0.6, tz), radius: 5.5 * scaleX, allSleeping });

    const treeAngle = thetaRad + (idx % 2 === 0 ? 0.26 : -0.26);
    const treeR = slot.radius + 1.2;
    const tree = cloneAssetShared(idx % 2 === 0 ? assets.umbrellaCanopyTree : assets.cypressTree);
    tree.position.set(treeR * Math.sin(treeAngle), Math.max(1.2, ty - 2.05), -treeR * Math.cos(treeAngle));
    tree.rotation.y = idx * 1.4;
    tree.scale.setScalar(idx % 2 === 0 ? 1.08 : 1.15);
    staticWorld.add(tree);
  });

  // Spiral Stair Towers & Groves
  const stairPlacements: Array<{ angleDeg: number; r: number; y: number }> = [
    { angleDeg: -64, r: 14.2, y: 1.18 },
    { angleDeg: 64, r: 14.2, y: 1.18 }
  ];
  for (let t = 2; t <= activeMaxTier; t++) {
    const r = 16.8 + (t - 2) * 12.6 + 6.2;
    const y = 3.2 + (t - 2) * 4.0 + 0.05;
    stairPlacements.push({ angleDeg: -22, r, y }, { angleDeg: 22, r, y });
  }
  stairPlacements.forEach((sp, i) => {
    const rad = (sp.angleDeg * Math.PI) / 180;
    const stair = cloneAssetShared(assets.spiralStairTower);
    stair.position.set(sp.r * Math.sin(rad), sp.y, -sp.r * Math.cos(rad));
    stair.rotation.y = -rad + (i % 2 === 0 ? 0.6 : -0.6);
    staticWorld.add(stair);
  });

  for (const gt of [
    { kind: 'umbrella' as const, deg: -120, r: 15.8, y: 1.18, s: 1.15 },
    { kind: 'umbrella' as const, deg: 120, r: 15.8, y: 1.18, s: 1.15 },
    { kind: 'cypress' as const, deg: 0, r: 13.6, y: 1.18, s: 1.1 },
    { kind: 'cypress' as const, deg: -10, r: 14.4, y: 1.18, s: 0.92 },
    { kind: 'cypress' as const, deg: 10, r: 14.4, y: 1.18, s: 0.92 }
  ]) {
    const rad = (gt.deg * Math.PI) / 180;
    const m = cloneAssetShared(gt.kind === 'umbrella' ? assets.umbrellaCanopyTree : assets.cypressTree);
    m.position.set(gt.r * Math.sin(rad), gt.y, -gt.r * Math.cos(rad));
    m.scale.setScalar(gt.s);
    staticWorld.add(m);
  }

  // Merge Static World + Build O(1) InstancedMeshes
  group.add(batchStaticGroup(staticWorld, ownedGeometries));

  const dummy = new THREE.Object3D();
  const tmpColor = new THREE.Color();

  let instBands: THREE.InstancedMesh | null = null;
  if (accentBandProtoGeo && accentBandEntries.length > 0) {
    const bandMat = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.36, metalness: 0.25 });
    ownedMaterials.push(bandMat);
    instBands = new THREE.InstancedMesh(accentBandProtoGeo, bandMat, accentBandEntries.length);
    accentBandEntries.forEach((e, i) => {
      instBands!.setMatrixAt(i, e.worldMat);
      instBands!.setColorAt(i, tmpColor.setHex(e.color));
    });
    instBands.instanceMatrix.needsUpdate = true;
    if (instBands.instanceColor) instBands.instanceColor.needsUpdate = true;
    group.add(instBands);
  }

  let instRings: THREE.InstancedMesh | null = null;
  if (ringEntries.length > 0) {
    const ringGeo = new THREE.RingGeometry(0.72, 0.79, 28);
    ringGeo.rotateX(-Math.PI / 2);
    const ringMat = new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.78, side: THREE.DoubleSide });
    ownedGeometries.push(ringGeo);
    ownedMaterials.push(ringMat);
    instRings = new THREE.InstancedMesh(ringGeo, ringMat, ringEntries.length);
    ringEntries.forEach((re, i) => {
      dummy.position.set(re.pos.x, re.pos.y + 0.02, re.pos.z);
      dummy.rotation.set(0, 0, 0);
      dummy.scale.setScalar(re.isBoss ? 1.42 : 1.0);
      dummy.updateMatrix();
      instRings!.setMatrixAt(i, dummy.matrix);
      instRings!.setColorAt(i, tmpColor.setHex(re.color));
    });
    instRings.instanceMatrix.needsUpdate = true;
    if (instRings.instanceColor) instRings.instanceColor.needsUpdate = true;
    group.add(instRings);
  }

  // O(1) Instanced Monitor Screens (enables live working <-> idle <-> blocked tinting with ZERO rebuilds!)
  let instScreens: THREE.InstancedMesh | null = null;
  if (screenProtoGeo && screenEntries.length > 0) {
    const scrMat = new THREE.MeshBasicMaterial({ color: 0xffffff });
    ownedMaterials.push(scrMat);
    instScreens = new THREE.InstancedMesh(screenProtoGeo, scrMat, screenEntries.length);
    screenEntries.forEach((se, i) => {
      instScreens!.setMatrixAt(i, se.worldMat);
      instScreens!.setColorAt(i, tmpColor.setHex(se.color));
    });
    instScreens.instanceMatrix.needsUpdate = true;
    if (instScreens.instanceColor) instScreens.instanceColor.needsUpdate = true;
    group.add(instScreens);
  }

  const instFigurineParts: InstancedFigurinePart[] = [];
  if (figurineEntries.length > 0) {
    assets.agentFigurine.traverse((obj) => {
      if (!(obj as THREE.Mesh).isMesh) return;
      const protoMesh = obj as THREE.Mesh;
      const partName = (protoMesh.name ?? '').toLowerCase();
      const baseMat = (Array.isArray(protoMesh.material) ? protoMesh.material[0] : protoMesh.material) as THREE.MeshStandardMaterial;
      const mat = baseMat.clone();
      ownedMaterials.push(mat);
      const isOutfit = partName === 'agent_outfit';
      const isHair = partName === 'agent_hair';
      const isHeadphones = partName === 'headphone_accent';
      if (isOutfit || isHair || isHeadphones) mat.color.setHex(0xffffff);

      const inst = new THREE.InstancedMesh(protoMesh.geometry, mat, figurineEntries.length);
      inst.castShadow = protoMesh.castShadow;
      inst.receiveShadow = true;

      figurineEntries.forEach((fe, i) => {
        if (fe.sleeping) {
          if (isHeadphones) {
            dummy.scale.setScalar(0.0001);
          } else {
            dummy.position.set(
              fe.pos.x - 0.20 * Math.cos(fe.rotY),
              fe.pos.y + 0.34,
              fe.pos.z + 0.20 * Math.sin(fe.rotY)
            );
            dummy.rotation.set(0, fe.rotY + Math.PI / 2, -Math.PI / 2.08, 'YXZ');
            dummy.scale.setScalar(0.80);
          }
        } else {
          dummy.position.set(
            fe.pos.x - 0.04 * Math.sin(fe.rotY),
            fe.pos.y + 0.01,
            fe.pos.z - 0.04 * Math.cos(fe.rotY)
          );
          dummy.rotation.set(0, fe.rotY, 0, 'YXZ');
          dummy.scale.setScalar(1.0);
        }
        dummy.updateMatrix();
        inst.setMatrixAt(i, dummy.matrix);
        if (isOutfit) inst.setColorAt(i, tmpColor.setHex(fe.outfitColor));
        else if (isHair) inst.setColorAt(i, tmpColor.setHex(fe.hairColor));
        else if (isHeadphones) inst.setColorAt(i, tmpColor.setHex(fe.headphoneColor));
      });
      inst.instanceMatrix.needsUpdate = true;
      if (inst.instanceColor) inst.instanceColor.needsUpdate = true;
      group.add(inst);
      instFigurineParts.push({ mesh: inst, isHeadphones });
    });
  }

  let instRemoteLeds: THREE.InstancedMesh | null = null;
  if (remoteLedEntries.length > 0) {
    const ledGeo = new THREE.SphereGeometry(0.024, 10, 8);
    const ledMat = new THREE.MeshBasicMaterial({ color: 0xffffff });
    ownedGeometries.push(ledGeo);
    ownedMaterials.push(ledMat);
    instRemoteLeds = new THREE.InstancedMesh(ledGeo, ledMat, remoteLedEntries.length);
    remoteLedEntries.forEach((le, i) => {
      instRemoteLeds!.setMatrixAt(i, le.worldMat);
      instRemoteLeds!.setColorAt(i, tmpColor.setHex(le.color));
    });
    instRemoteLeds.instanceMatrix.needsUpdate = true;
    if (instRemoteLeds.instanceColor) instRemoteLeds.instanceColor.needsUpdate = true;
    group.add(instRemoteLeds);
  }

  // Fixed-capacity Blocked Diamond Beacon pool sized to awake agents (toggle via scale=0/1 with ZERO rebuilds!)
  let instBlockedBeacons: THREE.InstancedMesh | null = null;
  if (awakeAgentCount > 0) {
    const bGeo = new THREE.OctahedronGeometry(0.18, 0);
    const bMat = new THREE.MeshStandardMaterial({ color: 0xff5a5f, emissive: 0xff4550, emissiveIntensity: 0.78, roughness: 0.22 });
    ownedGeometries.push(bGeo);
    ownedMaterials.push(bMat);
    instBlockedBeacons = new THREE.InstancedMesh(bGeo, bMat, awakeAgentCount);
    dummy.scale.setScalar(0.0001);
    dummy.updateMatrix();
    for (let i = 0; i < awakeAgentCount; i++) instBlockedBeacons.setMatrixAt(i, dummy.matrix);
    instBlockedBeacons.instanceMatrix.needsUpdate = true;
    group.add(instBlockedBeacons);
  }

  return {
    group,
    rooms,
    agents: agentsMap,
    labels,
    instFigurineParts,
    instBands,
    instRings,
    instScreens,
    instRemoteLeds,
    instBlockedBeacons,
    sleepZSprites,
    activeCoveMat,
    sleepCoveMat,
    activeWoodMat,
    sleepWoodMat,
    bossFigurine,
    bossBaseY: 1.73,
    hqHalo,
    revolvingVanes,
    activeMaxTier,
    hasActiveTemp: model.allAgents.some((a) => a.role === 'temp' && a.status === 'working'),
    wakeFlashTimer: 0,
    ownedGeometries,
    ownedMaterials
  };
}

/**
 * In-place O(1) live status update when agents flip `working <-> idle <-> blocked` or `remoteOnline` changes.
 * Allocates ZERO GPU buffers and triggers ZERO 3D scene rebuilds!
 */
export function syncCampusLiveStatus(campus: CampusBuildResult, model: SolarisCampusModel): void {
  const byId = new Map<string, SolarisAgentModel>();
  for (const a of model.allAgents) byId.set(a.id, a);
  const floorById = new Map<string, SolarisFloorModel>();
  for (const f of model.allFloors) floorById.set(f.id, f);

  const tmpColor = new THREE.Color();
  let screensDirty = false;
  let ledsDirty = false;

  for (const handle of campus.agents.values()) {
    const fresh = byId.get(handle.agent.id);
    if (!fresh) continue;
    handle.agent = fresh;

    if (handle.screenIdx >= 0 && campus.instScreens) {
      campus.instScreens.setColorAt(handle.screenIdx, tmpColor.setHex(statusHex(fresh)));
      screensDirty = true;
    }
    if (handle.remoteLedIdx >= 0 && campus.instRemoteLeds) {
      const offline = Boolean(fresh.remoteMachineId && !fresh.remoteOnline);
      const col = offline ? 0xff2e4c : (fresh.remotePlatform === 'linux' ? 0x38f29c : 0x56e0ff);
      campus.instRemoteLeds.setColorAt(handle.remoteLedIdx, tmpColor.setHex(col));
      ledsDirty = true;
    }
  }

  // Refresh projected label payload references so HTML labels show latest stats without 3D rebuild!
  for (const item of campus.labels) {
    if (item.kind === 'agent') {
      const fresh = byId.get(item.id);
      if (fresh) item.agent = fresh;
    } else if (item.kind === 'floor') {
      const fresh = floorById.get(item.id);
      if (fresh) item.floor = fresh;
    }
  }

  campus.hasActiveTemp = model.allAgents.some((a) => a.role === 'temp' && a.status === 'working');

  if (screensDirty && campus.instScreens?.instanceColor) {
    campus.instScreens.instanceColor.needsUpdate = true;
  }
  if (ledsDirty && campus.instRemoteLeds?.instanceColor) {
    campus.instRemoteLeds.instanceColor.needsUpdate = true;
  }
}

/** Dispose ALL GPU buffers including InstancedMesh storage buffers so WebGPU VRAM never leaks! */
export function disposeSolarisCampus(campus: CampusBuildResult): void {
  try { campus.instBands?.dispose(); } catch { /* ignore */ }
  try { campus.instRings?.dispose(); } catch { /* ignore */ }
  try { campus.instScreens?.dispose(); } catch { /* ignore */ }
  try { campus.instRemoteLeds?.dispose(); } catch { /* ignore */ }
  try { campus.instBlockedBeacons?.dispose(); } catch { /* ignore */ }
  for (const p of campus.instFigurineParts) {
    try { p.mesh.dispose(); } catch { /* ignore */ }
  }
  for (const g of campus.ownedGeometries) {
    try { g.dispose(); } catch { /* ignore */ }
  }
  for (const m of campus.ownedMaterials) {
    try { m.dispose(); } catch { /* ignore */ }
  }
  campus.ownedGeometries.length = 0;
  campus.ownedMaterials.length = 0;
}

export function pickCampusTarget(
  ray: THREE.Ray,
  campus: CampusBuildResult
): { kind: 'agent' | 'floor'; id: string } | null {
  const sphere = new THREE.Sphere();
  const hitPt = new THREE.Vector3();
  let bestAgent: { id: string; dist: number } | null = null;

  for (const handle of campus.agents.values()) {
    sphere.set(handle.pickCenter, handle.pickRadius);
    if (ray.intersectSphere(sphere, hitPt)) {
      const d = ray.origin.distanceToSquared(hitPt);
      if (!bestAgent || d < bestAgent.dist) bestAgent = { id: handle.agent.id, dist: d };
    }
  }
  if (bestAgent) return { kind: 'agent', id: bestAgent.id };

  let bestRoom: { id: string; dist: number } | null = null;
  for (const room of campus.rooms) {
    sphere.set(room.center, room.radius);
    if (ray.intersectSphere(sphere, hitPt)) {
      const d = ray.origin.distanceToSquared(hitPt);
      if (!bestRoom || d < bestRoom.dist) bestRoom = { id: room.floor.id, dist: d };
    }
  }
  return bestRoom ? { kind: 'floor', id: bestRoom.id } : null;
}

const _animDummy = new THREE.Object3D();
const _animColor = new THREE.Color();

export function updateSolarisAtmosphere(
  env: CoastalEnvironment,
  campus: CampusBuildResult | null,
  circadian: CircadianState,
  elapsed: number,
  dt: number,
  selectedAgentId: string | null,
  sunPos: THREE.Vector3
): void {
  const n = circadian.nightness;
  const g = circadian.goldenHour;

  if (circadian.phase === 'day') {
    env.water.shallowColor.value.setHex(0x63d0d6);
    env.water.deepColor.value.setHex(0x287ea3);
    env.water.foamColor.value.setHex(0xf5fbfc);
    env.water.sunColor.value.setHex(0xfff4d6);
  } else if (circadian.phase === 'dawn') {
    env.water.shallowColor.value.setHex(0x7fb4ba);
    env.water.deepColor.value.setHex(0x416080);
    env.water.foamColor.value.setHex(0xfae2d4);
    env.water.sunColor.value.setHex(0xffc994);
  } else if (circadian.phase === 'dusk') {
    env.water.shallowColor.value.setHex(0x6d7ea1);
    env.water.deepColor.value.setHex(0x3a486b);
    env.water.foamColor.value.setHex(0xf5c8ad);
    env.water.sunColor.value.setHex(0xffaa66);
  } else {
    env.water.shallowColor.value.setHex(0x234c6b);
    env.water.deepColor.value.setHex(0x112442);
    env.water.foamColor.value.setHex(0x88b2d6);
    env.water.sunColor.value.setHex(0xb8d4ff);
  }
  env.water.sunDir.value.copy(sunPos).normalize();

  env.hqLight.intensity = 0.6 + g * 1.4 + n * 2.8;
  env.pierLight.intensity = g * 1.0 + n * 2.2;

  const nightGlow = Math.max(0, Math.min(1, n + g * 0.55));
  env.lighthouseBeamPivot.rotation.y = elapsed * 0.55;
  env.lighthouseBeamMat.opacity = nightGlow * 0.22;
  (env.lighthouseHalo.material as THREE.SpriteMaterial).opacity = nightGlow * 0.78;
  env.villageLightsMat.opacity = Math.max(0, (n - 0.25) * 1.25);

  const fPos = env.fountainDrops.geometry.attributes.position as THREE.BufferAttribute;
  const fArr = fPos.array as Float32Array;
  const fMeta = env.fountainDropData;
  for (let i = 0; i < fMeta.length / 3; i++) {
    const ang = fMeta[i * 3];
    const rad = fMeta[i * 3 + 1];
    const cyc = (elapsed * 0.95 + fMeta[i * 3 + 2]) % 1;
    fArr[i * 3] = Math.cos(ang) * rad * cyc;
    fArr[i * 3 + 1] = 2.62 + Math.sin(cyc * Math.PI) * 0.68 - cyc * 1.15;
    fArr[i * 3 + 2] = 18.2 + Math.sin(ang) * rad * cyc;
  }
  fPos.needsUpdate = true;

  env.sailboat.position.y = 0.08 + Math.sin(elapsed * 1.4) * 0.06;
  env.sailboat.rotation.z = Math.sin(elapsed * 1.1) * 0.038;
  env.sailboat.rotation.x = Math.cos(elapsed * 0.9) * 0.025;

  const showBirds = !circadian.isNightMode;
  for (const sb of env.seabirds) {
    sb.mesh.visible = showBirds;
    if (!showBirds) continue;
    const ang = elapsed * sb.speed + sb.phase;
    sb.mesh.position.set(Math.cos(ang) * sb.orbitRadius, sb.altitude + Math.sin(elapsed * 1.4 + sb.phase) * 0.9, Math.sin(ang) * sb.orbitRadius - 6);
    sb.mesh.rotation.y = -ang;
    sb.mesh.rotation.z = 0.22;
  }
  env.cloudsGroup.visible = n < 0.72;
  env.cloudsGroup.position.x = Math.sin(elapsed * 0.03) * 14;

  const lampPower = Math.max(0, Math.min(1, (n + g * 0.65 - 0.15) * 1.4));
  for (const sl of env.streetlamps) {
    const threshold = (sl.orderIndex / Math.max(1, env.streetlamps.length)) * 0.45;
    const onAmt = Math.max(0, Math.min(1, (lampPower - threshold) * 2.5));
    const gMat = sl.globeMesh.material as THREE.MeshStandardMaterial;
    gMat.emissive.setHex(0xffc970);
    gMat.emissiveIntensity = 0.08 + onAmt * 1.15;
    (sl.haloSprite.material as THREE.SpriteMaterial).opacity = onAmt * 0.68;
  }

  if (!campus) return;

  if (campus.wakeFlashTimer > 0) campus.wakeFlashTimer = Math.max(0, campus.wakeFlashTimer - dt * 1.15);
  const waveBoost = Math.sin(campus.wakeFlashTimer * Math.PI) * 1.35;

  campus.activeCoveMat.emissiveIntensity = 0.24 + g * 0.60 + n * 1.10 + waveBoost;
  campus.activeWoodMat.emissiveIntensity = g * 0.14 + n * 0.44 + waveBoost * 0.35;
  campus.sleepCoveMat.emissiveIntensity = 0.05 + n * 0.24;
  campus.sleepWoodMat.emissiveIntensity = n * 0.22;
  (campus.hqHalo.material as THREE.SpriteMaterial).opacity = Math.min(0.85, g * 0.35 + n * 0.62 + waveBoost * 0.4);

  if (campus.hasActiveTemp) {
    for (const vane of campus.revolvingVanes) vane.rotation.y += 0.012;
  }

  if (campus.bossFigurine) {
    campus.bossFigurine.position.y = campus.bossBaseY + Math.abs(Math.sin(elapsed * 4.5)) * 0.028;
    campus.bossFigurine.rotation.y = Math.sin(elapsed * 1.9) * 0.07;
  }

  let figsDirty = false;
  let beaconsDirty = false;
  let ledsDirty = false;

  for (const handle of campus.agents.values()) {
    const { agent, instanceIdx, ringIdx, remoteLedIdx, beaconIdx, basePos, baseRotY, isSleeping, phase } = handle;
    const isSel = selectedAgentId === agent.id;
    const offline = Boolean(agent.remoteMachineId && !agent.remoteOnline);

    if (campus.instRings) {
      _animDummy.position.set(basePos.x, basePos.y + 0.02, basePos.z);
      _animDummy.rotation.set(0, 0, 0);
      const baseS = agent.role === 'god' ? 1.42 : 1.0;
      _animDummy.scale.setScalar(isSel ? baseS * (1.10 + Math.sin(elapsed * 5.2) * 0.05) : baseS);
      _animDummy.updateMatrix();
      campus.instRings.setMatrixAt(ringIdx, _animDummy.matrix);
      campus.instRings.setColorAt(ringIdx, _animColor.setHex(isSel ? 0xffd24c : statusHex(agent)));
    }

    if (instanceIdx >= 0 && !isSleeping) {
      const bob = agent.status === 'working'
        ? Math.abs(Math.sin(elapsed * 5.2 + phase)) * 0.032
        : agent.status === 'blocked'
          ? Math.abs(Math.sin(elapsed * 7.5 + phase)) * 0.042
          : Math.sin(elapsed * 1.6 + phase) * 0.012;
      const sway = agent.status === 'working'
        ? Math.sin(elapsed * 2.3 + phase) * 0.07
        : Math.sin(elapsed * 0.8 + phase) * 0.12;

      _animDummy.position.set(
        basePos.x - 0.04 * Math.sin(baseRotY),
        basePos.y + 0.01 + bob,
        basePos.z - 0.04 * Math.cos(baseRotY)
      );
      _animDummy.rotation.set(0, baseRotY + sway, 0, 'YXZ');
      _animDummy.scale.setScalar(1.0);
      _animDummy.updateMatrix();
      for (const part of campus.instFigurineParts) {
        part.mesh.setMatrixAt(instanceIdx, _animDummy.matrix);
      }
      figsDirty = true;
    }

    if (beaconIdx >= 0 && campus.instBlockedBeacons) {
      if (agent.status === 'blocked') {
        _animDummy.position.set(basePos.x, basePos.y + 1.88 + Math.sin(elapsed * 3.8 + phase) * 0.12, basePos.z);
        _animDummy.rotation.set(0, elapsed * 2.2, 0);
        _animDummy.scale.setScalar(1.0);
      } else {
        _animDummy.position.set(0, -100, 0);
        _animDummy.rotation.set(0, 0, 0);
        _animDummy.scale.setScalar(0.0001);
      }
      _animDummy.updateMatrix();
      campus.instBlockedBeacons.setMatrixAt(beaconIdx, _animDummy.matrix);
      beaconsDirty = true;
    }

    if (remoteLedIdx >= 0 && campus.instRemoteLeds && offline) {
      const on = Math.sin(elapsed * 9) > 0;
      campus.instRemoteLeds.setColorAt(remoteLedIdx, _animColor.setHex(on ? 0xff2e4c : 0x550814));
      ledsDirty = true;
    }
  }

  if (campus.instRings) {
    campus.instRings.instanceMatrix.needsUpdate = true;
    if (campus.instRings.instanceColor) campus.instRings.instanceColor.needsUpdate = true;
  }
  if (figsDirty) {
    for (const part of campus.instFigurineParts) part.mesh.instanceMatrix.needsUpdate = true;
  }
  if (beaconsDirty && campus.instBlockedBeacons) {
    campus.instBlockedBeacons.instanceMatrix.needsUpdate = true;
  }
  if (ledsDirty && campus.instRemoteLeds?.instanceColor) {
    campus.instRemoteLeds.instanceColor.needsUpdate = true;
  }

  for (const z of campus.sleepZSprites) {
    const cyc = (elapsed * 0.45 + z.phase) % 1;
    z.sprite.position.set(z.baseX + Math.sin(cyc * Math.PI * 2) * 0.10, z.baseY + cyc * 0.65, z.baseZ);
    (z.sprite.material as THREE.SpriteMaterial).opacity = Math.sin(cyc * Math.PI) * 0.88;
  }
}

// =========================================================================
// ZERO-LEAK SHARED GEOMETRIES & MATERIALS FOR FLYING MAIL + ARRIVAL RIPPLES
// =========================================================================
let mailShared: {
  bodyGeo: THREE.BoxGeometry;
  sealGeo: THREE.CylinderGeometry;
  sealMat: THREE.MeshStandardMaterial;
  trailMat: THREE.PointsMaterial;
  bodyMats: Map<number, THREE.MeshStandardMaterial>;
  rippleGeo: THREE.RingGeometry;
} | null = null;

function getMailShared() {
  if (!mailShared) {
    const rippleGeo = new THREE.RingGeometry(0.45, 0.62, 24);
    rippleGeo.rotateX(-Math.PI / 2);
    mailShared = {
      bodyGeo: new THREE.BoxGeometry(0.46, 0.06, 0.30),
      sealGeo: new THREE.CylinderGeometry(0.065, 0.065, 0.08, 12),
      sealMat: new THREE.MeshStandardMaterial({ color: 0xe03e4f, roughness: 0.35 }),
      trailMat: new THREE.PointsMaterial({ color: 0xffe082, size: 0.32, transparent: true, opacity: 0.78 }),
      bodyMats: new Map(),
      rippleGeo
    };
  }
  return mailShared;
}

export function releaseMailSharedResources(): void {
  if (!mailShared) return;
  mailShared.bodyGeo.dispose();
  mailShared.sealGeo.dispose();
  mailShared.sealMat.dispose();
  mailShared.trailMat.dispose();
  mailShared.rippleGeo.dispose();
  for (const m of mailShared.bodyMats.values()) m.dispose();
  mailShared = null;
}

export function createGoldenMail(from: THREE.Vector3, to: THREE.Vector3, delay: number, colorHex: number): FlyingEnvelope3D {
  const sh = getMailShared();
  let bodyMat = sh.bodyMats.get(colorHex);
  if (!bodyMat) {
    bodyMat = new THREE.MeshStandardMaterial({
      color: colorHex,
      emissive: colorHex,
      emissiveIntensity: 0.55,
      roughness: 0.28,
      metalness: 0.25
    });
    sh.bodyMats.set(colorHex, bodyMat);
  }
  const mesh = new THREE.Group();
  mesh.add(new THREE.Mesh(sh.bodyGeo, bodyMat), new THREE.Mesh(sh.sealGeo, sh.sealMat));
  mesh.position.copy(from);

  const count = 16;
  const trailPositions = new Float32Array(count * 3);
  for (let i = 0; i < count; i++) {
    trailPositions[i * 3] = from.x;
    trailPositions[i * 3 + 1] = from.y;
    trailPositions[i * 3 + 2] = from.z;
  }
  const trailGeo = new THREE.BufferGeometry();
  trailGeo.setAttribute('position', new THREE.BufferAttribute(trailPositions, 3));
  const trail = new THREE.Points(trailGeo, sh.trailMat);

  return { mesh, trail, trailPositions, from: from.clone(), to: to.clone(), elapsed: -delay, duration: 1.55 };
}

export function disposeGoldenMail(mail: FlyingEnvelope3D): void {
  try { mail.trail.geometry.dispose(); } catch { /* ignore */ }
}

export function createArrivalRipple(at: THREE.Vector3): ArrivalRipple3D {
  const sh = getMailShared();
  const mat = new THREE.MeshBasicMaterial({ color: 0xffd966, transparent: true, opacity: 0.92, side: THREE.DoubleSide });
  const mesh = new THREE.Mesh(sh.rippleGeo, mat);
  mesh.position.set(at.x, at.y - 1.35, at.z);
  return { mesh, elapsed: 0, duration: 0.85 };
}

export function disposeArrivalRipple(rp: ArrivalRipple3D): void {
  try { (rp.mesh.material as THREE.Material).dispose(); } catch { /* ignore */ }
}
