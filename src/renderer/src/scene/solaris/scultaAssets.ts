/**
 * Async loader, module-level cache & static mesh merger for all 24 Sculta `.glb` assets.
 * Resolves model URLs via `new URL('models/...', document.baseURI)` so BOTH Vite dev (`http://`)
 * AND packaged Electron ASAR (`file:///.../out/renderer/index.html`) load cleanly!
 */
import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';

export interface ScultaAssetPack {
  deskWorkstation: THREE.Group;
  bossDesk: THREE.Group;
  officeChair: THREE.Group;
  agentFigurine: THREE.Group;
  bossFigurine: THREE.Group;
  sleepDaybed: THREE.Group;
  macStudio: THREE.Group;
  linuxTower: THREE.Group;
  pottedPlant: THREE.Group;
  bookshelf: THREE.Group;
  hqRotundaCupola: THREE.Group;
  terracePavilionArch: THREE.Group;
  archedFootbridge: THREE.Group;
  spiralStairTower: THREE.Group;
  cypressTree: THREE.Group;
  umbrellaCanopyTree: THREE.Group;
  harborStreetlamp: THREE.Group;
  hqRevolvingArch: THREE.Group;
  baySailboat: THREE.Group;
  harborLighthouse: THREE.Group;
  harborFountain: THREE.Group;
  bistroCafeSet: THREE.Group;
  coastalBoulder: THREE.Group;
  seagullGlider: THREE.Group;
}

const ASSET_FILES: Record<keyof ScultaAssetPack, string> = {
  deskWorkstation: 'desk_workstation.glb',
  bossDesk: 'boss_desk.glb',
  officeChair: 'office_chair.glb',
  agentFigurine: 'agent_figurine.glb',
  bossFigurine: 'boss_figurine.glb',
  sleepDaybed: 'sleep_daybed.glb',
  macStudio: 'mac_studio.glb',
  linuxTower: 'linux_tower.glb',
  pottedPlant: 'potted_plant.glb',
  bookshelf: 'bookshelf.glb',
  hqRotundaCupola: 'hq_rotunda_cupola.glb',
  terracePavilionArch: 'terrace_pavilion_arch.glb',
  archedFootbridge: 'arched_footbridge.glb',
  spiralStairTower: 'spiral_stair_tower.glb',
  cypressTree: 'cypress_tree.glb',
  umbrellaCanopyTree: 'umbrella_canopy_tree.glb',
  harborStreetlamp: 'harbor_streetlamp.glb',
  hqRevolvingArch: 'hq_revolving_arch.glb',
  baySailboat: 'bay_sailboat.glb',
  harborLighthouse: 'harbor_lighthouse.glb',
  harborFountain: 'harbor_fountain.glb',
  bistroCafeSet: 'bistro_cafe_set.glb',
  coastalBoulder: 'coastal_boulder.glb',
  seagullGlider: 'seagull_glider.glb'
};

const NO_CAST_SHADOW = new Set([
  'eyes', 'cheeks', 'ears', 'hands', 'collar', 'shirt_collar', 'tie', 'crown', 'glasses',
  'keyboard', 'mouse', 'desk_mat', 'blotter', 'mug', 'cups', 'drawer_pulls', 'lamp_bulb',
  'status_led', 'remote_led', 'monitor_screen', 'screen_glow', 'boss_screen',
  'cove_light', 'pergola_cove', 'cupola_cove', 'lamp_globe', 'lanterns', 'portholes',
  'water_pool', 'fountain_water', 'beak', 'balustrade', 'brass_ring', 'finial', 'brass_finial'
]);

const KEEP_SEPARATE = new Set([
  'monitor_screen', 'screen_glow', 'boss_screen', 'status_led', 'remote_led',
  'torso', 'arm_l', 'arm_r', 'agent_outfit', 'hair', 'agent_hair', 'headphones', 'headphone_accent',
  'seat', 'backrest', 'chair_fabric', 'accent_band', 'dept_accent', 'wood_deck', 'honey_cedar',
  'cove_light', 'pergola_cove', 'cupola_cove', 'lamp_globe', 'lanterns', 'revolving_vanes',
  'beacon_core', 'lighthouse_beacon'
]);

function optimizePrototype(root: THREE.Group): THREE.Group {
  root.updateMatrixWorld(true);
  const buckets = new Map<string, { name: string; material: THREE.Material; geos: THREE.BufferGeometry[]; castShadow: boolean }>();

  root.traverse((obj) => {
    if (!(obj as THREE.Mesh).isMesh) return;
    const mesh = obj as THREE.Mesh;
    const mat = Array.isArray(mesh.material) ? mesh.material[0] : mesh.material;
    if (!mat || !mesh.geometry) return;

    const nodeName = (mesh.name ?? '').toLowerCase();
    const parentName = (mesh.parent?.name ?? '').toLowerCase();
    const matName = (mat.name ?? '').toLowerCase();
    const cast = !NO_CAST_SHADOW.has(nodeName) && !NO_CAST_SHADOW.has(parentName) && !NO_CAST_SHADOW.has(matName);
    const isDynamic = KEEP_SEPARATE.has(nodeName) || KEEP_SEPARATE.has(parentName) || KEEP_SEPARATE.has(matName);
    const dynTag = isDynamic ? (matName || nodeName || parentName) : 'static';
    const bucketKey = `${dynTag}::${mat.uuid}::${cast ? '1' : '0'}`;

    let bucket = buckets.get(bucketKey);
    if (!bucket) {
      bucket = {
        name: isDynamic ? (matName || nodeName || parentName) : '',
        material: mat,
        geos: [],
        castShadow: cast
      };
      buckets.set(bucketKey, bucket);
    }

    const g = mesh.geometry.index ? mesh.geometry.toNonIndexed() : mesh.geometry.clone();
    g.applyMatrix4(mesh.matrixWorld);
    for (const attr of Object.keys(g.attributes)) {
      if (attr !== 'position' && attr !== 'normal') g.deleteAttribute(attr);
    }
    if (!g.attributes.normal) g.computeVertexNormals();
    bucket.geos.push(g);
  });

  const optimized = new THREE.Group();
  for (const [, bucket] of buckets) {
    const geo = bucket.geos.length === 1 ? bucket.geos[0] : mergeGeometries(bucket.geos, false);
    if (!geo) continue;
    const m = new THREE.Mesh(geo, bucket.material);
    if (bucket.name) m.name = bucket.name;
    m.castShadow = bucket.castShadow;
    m.receiveShadow = true;
    optimized.add(m);
  }
  return optimized;
}

let cachedPackPromise: Promise<ScultaAssetPack> | null = null;

export function loadScultaAssets(): Promise<ScultaAssetPack> {
  if (!cachedPackPromise) {
    const loader = new GLTFLoader();
    cachedPackPromise = Promise.all(
      (Object.keys(ASSET_FILES) as (keyof ScultaAssetPack)[]).map(async (key) => {
        const url = new URL(`models/${ASSET_FILES[key]}`, document.baseURI).href;
        const gltf = await loader.loadAsync(url);
        return [key, optimizePrototype(gltf.scene)] as const;
      })
    )
      .then((entries) => Object.fromEntries(entries) as unknown as ScultaAssetPack)
      .catch((err) => {
        cachedPackPromise = null;
        throw err;
      });
  }
  return cachedPackPromise;
}

/** Release all cached Sculta GLB prototype geometries & materials (called on unmount to free VRAM/RAM). */
export function releaseScultaAssetCache(): void {
  const pending = cachedPackPromise;
  cachedPackPromise = null;
  if (!pending) return;
  void pending.then((pack) => {
    const disposedMats = new Set<THREE.Material>();
    for (const grp of Object.values(pack)) {
      grp.traverse((obj: THREE.Object3D) => {
        if (!(obj as THREE.Mesh).isMesh) return;
        const m = obj as THREE.Mesh;
        try { m.geometry?.dispose(); } catch { /* ignore */ }
        const mats = Array.isArray(m.material) ? m.material : [m.material];
        for (const mat of mats) {
          if (mat && !disposedMats.has(mat)) {
            disposedMats.add(mat);
            try { mat.dispose(); } catch { /* ignore */ }
          }
        }
      });
    }
  }).catch(() => { /* ignore */ });
}

export function cloneAssetShared(proto: THREE.Group): THREE.Group {
  return proto.clone(true);
}

export function cloneAssetWithMaterials(proto: THREE.Group): THREE.Group {
  const clone = proto.clone(true);
  clone.traverse((obj) => {
    if (!(obj as THREE.Mesh).isMesh) return;
    const mesh = obj as THREE.Mesh;
    const name = (mesh.name ?? '').toLowerCase();
    const matName = !Array.isArray(mesh.material) ? (mesh.material?.name ?? '').toLowerCase() : '';
    if (KEEP_SEPARATE.has(name) || KEEP_SEPARATE.has(matName)) {
      if (Array.isArray(mesh.material)) {
        mesh.material = mesh.material.map((m) => m.clone());
      } else if (mesh.material) {
        mesh.material = mesh.material.clone();
      }
    }
  });
  return clone;
}

export function findPartsByName(root: THREE.Object3D, names: string[]): THREE.Mesh[] {
  const wanted = new Set(names.map((n) => n.toLowerCase()));
  const out: THREE.Mesh[] = [];
  root.traverse((obj) => {
    if (!(obj as THREE.Mesh).isMesh) return;
    const mesh = obj as THREE.Mesh;
    const matName = !Array.isArray(mesh.material) ? (mesh.material?.name ?? '').toLowerCase() : '';
    const nodeName = (mesh.name ?? '').toLowerCase();
    const parentName = (mesh.parent?.name ?? '').toLowerCase();
    if (wanted.has(nodeName) || wanted.has(parentName) || wanted.has(matName)) {
      out.push(mesh);
    }
  });
  return out;
}
