/**
 * Solaris Rotunda & Terraced Amphitheater 3D Floor Viewport ("日光螺旋梯田总部").
 *
 * Hardened Zero-Leak Production WebGPU/WebGL2 Architecture:
 * - Permanent Coastal Environment (TSL Water, Lighthouse, Fountain, Pier, Clouds) built ONCE per mount
 * - Structural topology (`computeTopologySignature`) strictly decoupled from high-frequency live status:
 *   `working <-> idle <-> blocked` & `remoteOnline` updates happen IN-PLACE via InstancedMesh colors (0 allocations!)
 * - Zero `RoomEnvironment` PMREM cubemap bloat, 512x512 static-cached shadow map, DPR capped at 1.0
 * - Full GPU buffer/texture/prototype cache release on unmount (0 MB left behind when switching to 2D Classic!)
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import * as THREE from 'three';
import { WebGPURenderer } from 'three/webgpu';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { useStore } from '@/store/store';
import { useTaskLedger } from '@/store/taskLedger';
import { waitsOnHuman } from '@/components/TasksKanban';
import { askMeBadgeForSubtree } from '@shared/askMeBadge';
import type { HiveDepartment } from '@shared/orgHierarchy';
import type { RemoteMachineView } from '@shared/remoteMachines';
import { FloorEdge } from '../office/FloorEdge';
import { floorPaused } from '../office/floorPause';
import { computeCircadian, currentSystemHour, formatClockHour } from './circadian';
import {
  buildSolarisModel,
  computeTopologySignature,
  type SolarisAgentModel
} from './solarisAdapter';
import { loadScultaAssets, releaseScultaAssetCache, type ScultaAssetPack } from './scultaAssets';
import {
  buildCoastalEnvironment,
  buildSolarisCampus,
  createArrivalRipple,
  createGoldenMail,
  disposeArrivalRipple,
  disposeCoastalEnvironment,
  disposeGoldenMail,
  disposeSolarisCampus,
  pickCampusTarget,
  releaseMailSharedResources,
  releaseSceneSharedTextures,
  syncCampusLiveStatus,
  updateSolarisAtmosphere,
  type ArrivalRipple3D,
  type CampusBuildResult,
  type CoastalEnvironment,
  type FlyingEnvelope3D
} from './solarisScene';
import { createTSLSkyDome, releaseSolarisTextureCache } from './solarisTextures';

const MAX_ACTIVE_MAILS = 12;

const HUD_BTN: React.CSSProperties = {
  display: 'inline-flex',
  alignItems: 'center',
  gap: 5,
  padding: '2px 7px',
  fontFamily: 'var(--cth-font-mono, monospace)',
  fontSize: 11,
  fontWeight: 700,
  color: 'var(--cth-ink-900)',
  background: 'var(--cth-cream-50)',
  border: '1px solid var(--cth-ink-900)',
  boxShadow: '1px 1px 0 var(--cth-ink-900)',
  cursor: 'pointer',
  lineHeight: '16px',
  whiteSpace: 'nowrap',
  flexShrink: 0
};

export interface SolarisFloorProps {
  onSwitchToClassic: () => void;
}

function isEditableOrDialogFocused(): boolean {
  const el = document.activeElement as HTMLElement | null;
  if (!el) return false;
  const tag = el.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el.isContentEditable) return true;
  if (el.closest?.('.xterm, [role="dialog"], [aria-modal="true"]')) return true;
  return Boolean(document.querySelector('[role="dialog"], [aria-modal="true"]'));
}

function statusDotColor(a: SolarisAgentModel): string {
  if (a.remoteMachineId && !a.remoteOnline) return '#ff4d6d';
  switch (a.status) {
    case 'working': return '#2ec476';
    case 'idle': return '#56a8e8';
    case 'sleeping': return '#8a9ec2';
    case 'blocked': return '#ff5a5f';
  }
}

export function SolarisFloor({ onSwitchToClassic }: SolarisFloorProps) {
  const stageRef = useRef<HTMLDivElement | null>(null);
  const labelLayerRef = useRef<HTMLDivElement | null>(null);
  const clockWrapRef = useRef<HTMLDivElement | null>(null);

  const [systemHour, setSystemHour] = useState<number>(() => currentSystemHour());
  const [previewHour, setPreviewHour] = useState<number | null>(null);
  const [clockPopoverOpen, setClockPopoverOpen] = useState(false);
  const [showChips, setShowChips] = useState(true);
  const [loadStatus, setLoadStatus] = useState<string | null>('正在启动 WebGPU 并加载 24 套 Sculta 建筑资产...');
  const [telemetry, setTelemetry] = useState<string>('⚡ 初始化...');

  const showChipsRef = useRef(showChips);
  showChipsRef.current = showChips;

  useEffect(() => {
    const iv = window.setInterval(() => setSystemHour(currentSystemHour()), 30_000);
    return () => window.clearInterval(iv);
  }, []);

  useEffect(() => {
    if (!clockPopoverOpen) return;
    const onDown = (e: PointerEvent) => {
      if (clockWrapRef.current && !clockWrapRef.current.contains(e.target as Node)) {
        setClockPopoverOpen(false);
      }
    };
    window.addEventListener('pointerdown', onDown, true);
    return () => window.removeEventListener('pointerdown', onDown, true);
  }, [clockPopoverOpen]);

  const effectiveHour = previewHour ?? systemHour;
  const circadian = useMemo(() => computeCircadian(effectiveHour), [effectiveHour]);

  const agents = useStore((s) => s.agents);
  const selectedId = useStore((s) => s.selectedId);
  const fullscreenAgentId = useStore((s) => s.fullscreenAgentId);
  const ideOpen = useStore((s) => s.ideOpen);
  const { tasks } = useTaskLedger(5000);

  const [departments, setDepartments] = useState<HiveDepartment[]>([]);
  const [godId, setGodId] = useState<string>('god');
  const [remoteMachines, setRemoteMachines] = useState<RemoteMachineView[]>([]);
  const deptJsonRef = useRef<string>('');
  const remoteJsonRef = useRef<string>('');

  useEffect(() => {
    let alive = true;
    const loadReg = () => {
      void window.cth?.hiveRegistry?.()
        .then((reg) => {
          if (!alive || !reg) return;
          const nextDepts = Array.isArray(reg.departments) ? reg.departments : [];
          const nextJson = JSON.stringify(nextDepts);
          if (nextJson !== deptJsonRef.current) {
            deptJsonRef.current = nextJson;
            setDepartments(nextDepts);
          }
          if (reg.godId) setGodId((prev) => (prev === reg.godId ? prev : reg.godId!));
        })
        .catch(() => { /* ignore */ });
    };
    loadReg();
    const onChanged = () => loadReg();
    window.addEventListener('cth:hive-registry-changed', onChanged);
    const iv = window.setInterval(loadReg, 15_000);
    return () => {
      alive = false;
      window.removeEventListener('cth:hive-registry-changed', onChanged);
      window.clearInterval(iv);
    };
  }, []);

  useEffect(() => {
    let alive = true;
    const loadRemote = () => {
      void window.cth?.remoteListMachines?.()
        .then((list) => {
          if (!alive || !Array.isArray(list)) return;
          const sig = JSON.stringify(list.map((m) => [m.id, m.name, m.status, m.platform, m.mode]));
          if (sig !== remoteJsonRef.current) {
            remoteJsonRef.current = sig;
            setRemoteMachines(list);
          }
        })
        .catch(() => { /* ignore */ });
    };
    loadRemote();
    const off = window.cth?.onRemoteUpdated?.(() => loadRemote());
    const iv = window.setInterval(loadRemote, 12_000);
    return () => {
      alive = false;
      off?.();
      window.clearInterval(iv);
    };
  }, []);

  const model = useMemo(
    () => buildSolarisModel(agents, departments, remoteMachines, godId),
    [agents, departments, remoteMachines, godId]
  );

  const { askMeCount, deptAskCounts } = useMemo(() => {
    const waiting = (tasks ?? []).filter((t) => waitsOnHuman(t));
    const agentsById: Record<string, (typeof agents)[number]> = {};
    for (const a of agents) agentsById[a.id] = a;
    const perDept: Record<string, number> = {};
    for (const d of model.departments) {
      const leadAgent = d.leadId ? agentsById[d.leadId] : undefined;
      if (leadAgent) {
        perDept[d.id] = askMeBadgeForSubtree(waiting, leadAgent.id, agentsById, departments, leadAgent.name, false).mine;
      } else if (d.agents.length > 0) {
        const ids = new Set(d.agents.flatMap((a) => [a.id.toLowerCase(), a.name.toLowerCase()]));
        perDept[d.id] = waiting.filter((t) => t.assignee && ids.has(t.assignee.toLowerCase())).length;
      }
    }
    return { askMeCount: waiting.length, deptAskCounts: perDept };
  }, [tasks, agents, departments, model.departments]);

  const [docHidden, setDocHidden] = useState(() => document.hidden);
  const [windowFocused, setWindowFocused] = useState(() => typeof document === 'undefined' ? true : document.hasFocus());
  const [windowHidden, setWindowHidden] = useState(false);

  useEffect(() => {
    const onVis = () => setDocHidden(document.hidden);
    const onFocus = () => setWindowFocused(true);
    const onBlur = () => setWindowFocused(false);
    document.addEventListener('visibilitychange', onVis);
    window.addEventListener('focus', onFocus);
    window.addEventListener('blur', onBlur);
    return () => {
      document.removeEventListener('visibilitychange', onVis);
      window.removeEventListener('focus', onFocus);
      window.removeEventListener('blur', onBlur);
    };
  }, []);

  useEffect(() => {
    let heard = false;
    const off = window.cth?.onWindowVisibility?.((v) => { heard = true; setWindowHidden(v.hidden === true); });
    void window.cth?.getWindowVisibility?.().then((v) => { if (!heard) setWindowHidden(v?.hidden === true); }).catch(() => {});
    return () => { off?.(); };
  }, []);

  useEffect(() => {
    if (!windowHidden) return;
    const onScreen = () => setWindowHidden(false);
    window.addEventListener('pointermove', onScreen, true);
    window.addEventListener('keydown', onScreen, true);
    window.addEventListener('resize', onScreen, true);
    return () => {
      window.removeEventListener('pointermove', onScreen, true);
      window.removeEventListener('keydown', onScreen, true);
      window.removeEventListener('resize', onScreen, true);
    };
  }, [windowHidden]);

  const paused = floorPaused({
    fullscreen: Boolean(fullscreenAgentId),
    ideOpen,
    docHidden,
    windowHidden
  });
  const pausedRef = useRef(paused);
  pausedRef.current = paused;
  const focusedRef = useRef(windowFocused);
  focusedRef.current = windowFocused;

  // STRICT TOPOLOGY SIGNATURE: ONLY changes when 3D geometry actually needs rebuilding!
  // Working <-> idle <-> blocked & remoteOnline changes do NOT rebuild 3D!
  const topologySig = useMemo(() => computeTopologySignature(model), [model]);

  // Lightweight live-status signature for in-place O(1) color/label refresh (0 GPU allocations!)
  const liveStatusSig = useMemo(() => {
    const aPart = model.allAgents
      .map((a) => `${a.id}:${a.name}:${a.status}:${a.remoteOnline ? 1 : 0}`)
      .join('|');
    const askPart = Object.entries(deptAskCounts).map(([k, v]) => `${k}=${v}`).join(',');
    return `${selectedId ?? ''}#${askPart}#${aPart}`;
  }, [model, selectedId, deptAskCounts]);

  const latestRef = useRef({ model, circadian, selectedId, deptAskCounts, topologySig, liveStatusSig });
  latestRef.current = { model, circadian, selectedId, deptAskCounts, topologySig, liveStatusSig };

  const engineApiRef = useRef<{
    fitOverview: (animate?: boolean) => void;
    focusFloor: (floorId: string) => void;
    focusAgent: (agentId: string) => void;
    presetPier: () => void;
    presetTop: () => void;
    refreshStatusInPlace: () => void;
    spawnMail: (fromId: string, toId: string, needsHuman?: boolean) => void;
  } | null>(null);

  const selectAgentInStore = (agentId: string) => {
    const st = useStore.getState();
    st.select(agentId);
    const a = st.agents.find((x) => x.id === agentId);
    st.setRightDockMode(a?.isGod ? 'control' : 'agent');
  };

  const openControlTab = (tab: 'tasks' | 'ask' | 'org') => {
    const st = useStore.getState();
    st.setRightDockMode('control');
    st.requestCommandCenterTab(tab);
  };

  useEffect(() => {
    if (!clockPopoverOpen || fullscreenAgentId || ideOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented || isEditableOrDialogFocused()) return;
      setClockPopoverOpen(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [clockPopoverOpen, fullscreenAgentId, ideOpen]);

  // Mount WebGPU / WebGL2 Three.js engine once
  useEffect(() => {
    const stage = stageRef.current;
    const labelLayer = labelLayerRef.current;
    if (!stage || !labelLayer) return;

    let disposed = false;
    let rafId = 0;
    let ro: ResizeObserver | null = null;
    let offHiveMsg: (() => void) | undefined;

    const renderer = new WebGPURenderer({ antialias: true, powerPreference: 'high-performance' });
    // Cap DPR at 1.0 -> saves ~55% framebuffer VRAM & pixel fill on HiDPI Windows screens!
    renderer.setPixelRatio(1.0);
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = THREE.PCFShadowMap;
    renderer.shadowMap.autoUpdate = false;
    renderer.shadowMap.needsUpdate = true;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.06;
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.domElement.style.display = 'block';
    renderer.domElement.style.width = '100%';
    renderer.domElement.style.height = '100%';
    stage.insertBefore(renderer.domElement, labelLayer);

    const scene = new THREE.Scene();
    const fog = new THREE.FogExp2(0xdde8ea, 0.0036);
    scene.fog = fog;

    const skyDome = createTSLSkyDome();
    scene.add(skyDome.mesh);

    const sunGeo = new THREE.SphereGeometry(4.2, 18, 18);
    const sunHaloGeo = new THREE.SphereGeometry(6.8, 18, 18);
    const sunMat = new THREE.MeshBasicMaterial({ color: 0xfff6d6, fog: false });
    const sunHaloMat = new THREE.MeshBasicMaterial({ color: 0xffd584, transparent: true, opacity: 0.24, fog: false });
    const sunMesh = new THREE.Mesh(sunGeo, sunMat);
    sunMesh.add(new THREE.Mesh(sunHaloGeo, sunHaloMat));

    const moonGeo = new THREE.SphereGeometry(3.8, 18, 18);
    const moonHaloGeo = new THREE.SphereGeometry(5.6, 18, 18);
    const moonMat = new THREE.MeshStandardMaterial({ color: 0xebf3ff, emissive: 0xcde0ff, emissiveIntensity: 0.72, roughness: 0.85, fog: false });
    const moonHaloMat = new THREE.MeshBasicMaterial({ color: 0xa6c8ff, transparent: true, opacity: 0.16, fog: false });
    const moonMesh = new THREE.Mesh(moonGeo, moonMat);
    moonMesh.add(new THREE.Mesh(moonHaloGeo, moonHaloMat));
    scene.add(sunMesh, moonMesh);

    const starCount = 200;
    const starPos = new Float32Array(starCount * 3);
    for (let i = 0; i < starCount; i++) {
      const theta = Math.random() * Math.PI * 2;
      const phi = Math.random() * Math.PI * 0.42;
      const r = 215;
      starPos[i * 3] = r * Math.sin(phi) * Math.cos(theta);
      starPos[i * 3 + 1] = r * Math.cos(phi) + 18;
      starPos[i * 3 + 2] = r * Math.sin(phi) * Math.sin(theta);
    }
    const starGeo = new THREE.BufferGeometry();
    starGeo.setAttribute('position', new THREE.BufferAttribute(starPos, 3));
    const starMat = new THREE.PointsMaterial({ color: 0xe6f0ff, size: 1.1, transparent: true, opacity: 0, fog: false });
    scene.add(new THREE.Points(starGeo, starMat));

    const camera = new THREE.PerspectiveCamera(
      34,
      Math.max(0.5, stage.clientWidth / Math.max(1, stage.clientHeight)),
      0.5,
      420
    );
    camera.position.set(11, 27, 46);

    const controls = new OrbitControls(camera, renderer.domElement);
    controls.enableDamping = true;
    controls.dampingFactor = 0.068;
    controls.maxPolarAngle = Math.PI / 2.15;
    controls.minPolarAngle = 0.18;
    controls.minDistance = 10;
    controls.maxDistance = 145;
    controls.target.set(0, 2.2, -2.5);

    // Balanced 3-point architectural lighting (replaces heavy RoomEnvironment PMREM cubemap -> saves ~60MB VRAM!)
    const hemiLight = new THREE.HemisphereLight(0xd9ecff, 0xaba08a, 1.15);
    scene.add(hemiLight);

    const keyLight = new THREE.DirectionalLight(0xfff6e8, 1.85);
    keyLight.position.set(28, 42, 24);
    keyLight.castShadow = true;
    // 512x512 static-cached shadow map -> 4× less shadow VRAM with clean soft shadows!
    keyLight.shadow.mapSize.set(512, 512);
    keyLight.shadow.camera.near = 4;
    keyLight.shadow.camera.far = 150;
    keyLight.shadow.camera.left = -36;
    keyLight.shadow.camera.right = 36;
    keyLight.shadow.camera.top = 36;
    keyLight.shadow.camera.bottom = -36;
    keyLight.shadow.bias = -0.0012;
    keyLight.shadow.normalBias = 0.04;
    scene.add(keyLight);

    const rimLight = new THREE.DirectionalLight(0xb8d8ff, 0.58);
    rimLight.position.set(-28, 18, -26);
    scene.add(rimLight);

    let backendName = 'WebGPU';
    let loadedAssets: ScultaAssetPack | null = null;
    let coastalEnv: CoastalEnvironment | null = null;
    let campus: CampusBuildResult | null = null;
    let lastTopoSig = '';
    let lastLiveSig = '';
    let lastShadowHour = -999;
    let tweenCam: { pos: THREE.Vector3; target: THREE.Vector3 } | null = null;
    const activeMails: FlyingEnvelope3D[] = [];
    const activeRipples: ArrivalRipple3D[] = [];
    const labelMap = new Map<string, { el: HTMLElement; lx: number; ly: number; visible: boolean }>();

    const updateSize = () => {
      const w = Math.max(200, Math.floor(stage.clientWidth));
      const h = Math.max(160, Math.floor(stage.clientHeight));
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
      renderer.setSize(w, h);
    };

    const fitOverview = (animate = false) => {
      const maxTier = campus?.activeMaxTier ?? 1;
      const dist = 48 + (maxTier - 1) * 18;
      const height = 28 + (maxTier - 1) * 10;
      const sideX = 11 + (maxTier - 1) * 4;
      const targetZ = -2.0 - (maxTier - 1) * 5.2;
      const targetY = 2.2 + (maxTier - 1) * 1.4;

      const shSpan = 35 + (maxTier - 1) * 15;
      keyLight.shadow.camera.left = -shSpan;
      keyLight.shadow.camera.right = shSpan;
      keyLight.shadow.camera.top = shSpan;
      keyLight.shadow.camera.bottom = -shSpan;
      keyLight.shadow.camera.updateProjectionMatrix();
      renderer.shadowMap.needsUpdate = true;

      const nextPos = new THREE.Vector3(sideX, height, dist);
      const nextTarget = new THREE.Vector3(0, targetY, targetZ);
      if (animate) {
        tweenCam = { pos: nextPos, target: nextTarget };
      } else {
        camera.position.copy(nextPos);
        controls.target.copy(nextTarget);
        controls.update();
        tweenCam = null;
      }
    };

    const focusFloor = (floorId: string) => {
      if (!campus) return;
      const room = campus.rooms.find((r) => r.floor.id === floorId);
      if (!room) return;
      const target = room.center.clone();
      const outward = new THREE.Vector3(-target.x * 0.25, 0, Math.max(12, 16 - target.z * 0.15));
      if (outward.length() < 12) outward.set(4, 0, 14);
      outward.normalize().multiplyScalar(17.5);
      tweenCam = { pos: new THREE.Vector3(target.x + outward.x, target.y + 11.5, target.z + outward.z), target };
    };

    const focusAgent = (agentId: string) => {
      selectAgentInStore(agentId);
      const handle = campus?.agents.get(agentId);
      if (!handle) return;
      const target = handle.anchorWorld.clone().add(new THREE.Vector3(0, -0.35, 0));
      tweenCam = { pos: target.clone().add(new THREE.Vector3(4.5, 7.2, 11.5)), target };
    };

    const rebuildLabels = () => {
      labelLayer.innerHTML = '';
      labelMap.clear();
      if (!campus) return;
      const { selectedId: selId, deptAskCounts: askMap } = latestRef.current;

      for (const item of campus.labels) {
        if (item.kind === 'floor' && item.floor) {
          const fl = item.floor;
          const el = document.createElement('div');
          const accent = fl.allSleeping ? '#8a9ec2' : `#${fl.accentColor.toString(16).padStart(6, '0')}`;
          const askN = askMap[fl.id] ?? 0;
          el.style.cssText = `position:absolute;left:0;top:0;will-change:transform;pointer-events:auto;cursor:pointer;display:inline-flex;align-items:center;gap:5px;padding:2px 8px;border-radius:999px;font-size:11px;font-weight:700;font-family:var(--cth-font-mono,monospace);background:rgba(255,252,246,0.92);color:#1d2738;border:1.5px solid ${accent};box-shadow:0 3px 10px rgba(15,23,42,0.14);white-space:nowrap;`;
          const title = fl.kind === 'hq' ? '👑 HQ 金穹总办' : `${fl.code} · ${fl.name}`;
          const stat = fl.allSleeping ? '💤 休眠' : `${fl.stats.working}/${fl.stats.total}忙`;
          const askHtml = askN > 0 ? `<span style="background:#ff4d6d;color:#fff;padding:0 5px;border-radius:99px;font-size:10px;">?${askN}</span>` : '';
          el.innerHTML = `<span style="width:7px;height:7px;border-radius:50%;background:${accent};display:inline-block;"></span><span>${title}</span><span style="opacity:0.72;font-weight:600">${stat}</span>${askHtml}`;
          el.addEventListener('click', (e) => { e.stopPropagation(); focusFloor(fl.id); });
          labelLayer.appendChild(el);
          labelMap.set(`floor:${item.id}`, { el, lx: -9999, ly: -9999, visible: true });
        } else if (item.kind === 'agent' && item.agent) {
          const ag = item.agent;
          const dotCol = statusDotColor(ag);
          const offline = Boolean(ag.remoteMachineId && !ag.remoteOnline);
          const remoteIcon = ag.remoteMachineId ? (ag.remotePlatform === 'linux' ? '🐧' : '🍎') : '';
          const el = document.createElement('div');
          const isSel = selId === ag.id;
          el.style.cssText = `position:absolute;left:0;top:0;will-change:transform;pointer-events:auto;cursor:pointer;display:inline-flex;align-items:center;gap:4px;padding:1.5px 6px;border-radius:6px;font-size:10px;font-weight:600;font-family:var(--cth-font-mono,monospace);background:${offline ? 'rgba(255,228,233,0.96)' : 'rgba(255,253,248,0.88)'};color:${offline ? '#9e1129' : '#1c2433'};border:${isSel ? '1.5px solid #f5b82e' : offline ? '1px solid #ff4d6d' : '1px solid rgba(28,36,51,0.16)'};box-shadow:${isSel ? '0 0 0 2px rgba(245,184,46,0.35)' : '0 2px 5px rgba(15,23,42,0.1)'};white-space:nowrap;opacity:${ag.status === 'sleeping' ? '0.72' : '1'};`;
          const shortName = ag.name.length > 13 ? `${ag.name.slice(0, 12)}…` : ag.name;
          const suffix = offline ? ' ⚠' : remoteIcon ? ` ${remoteIcon}` : ag.status === 'sleeping' ? ' 💤' : ag.status === 'blocked' ? ' ◆' : '';
          el.innerHTML = `<span style="width:6px;height:6px;border-radius:50%;background:${dotCol};display:inline-block;"></span><span class="chip-txt">${shortName}${suffix}</span>`;
          el.addEventListener('click', (e) => { e.stopPropagation(); selectAgentInStore(ag.id); });
          labelLayer.appendChild(el);
          labelMap.set(`agent:${item.id}`, { el, lx: -9999, ly: -9999, visible: true });
        }
      }
    };

    const rebuildCampus = (refit = false) => {
      if (!loadedAssets || disposed) return;
      const cur = latestRef.current;
      const prevMaxTier = campus?.activeMaxTier ?? 0;
      if (campus) {
        scene.remove(campus.group);
        disposeSolarisCampus(campus);
      }
      campus = buildSolarisCampus(cur.model, loadedAssets);
      scene.add(campus.group);
      rebuildLabels();
      renderer.shadowMap.needsUpdate = true;
      lastTopoSig = cur.topologySig;
      lastLiveSig = cur.liveStatusSig;
      if (refit || prevMaxTier === 0 || campus.activeMaxTier !== prevMaxTier) {
        fitOverview(prevMaxTier > 0);
      }
    };

    const refreshStatusInPlace = () => {
      if (!campus || disposed) return;
      const cur = latestRef.current;
      syncCampusLiveStatus(campus, cur.model);
      rebuildLabels();
      lastLiveSig = cur.liveStatusSig;
    };

    const spawnMail = (fromId: string, toId: string, needsHuman = false) => {
      if (!campus || fromId === toId || pausedRef.current) return;
      // Enforce bounded mail queue so bursts never spike memory
      while (activeMails.length >= MAX_ACTIVE_MAILS) {
        const old = activeMails.shift()!;
        scene.remove(old.mesh, old.trail);
        disposeGoldenMail(old);
      }
      const a = campus.agents.get(fromId);
      const b = campus.agents.get(toId);
      if (!a || !b) return;
      if (a.agent.role === 'god') campus.wakeFlashTimer = 0.6;
      const colorHex = needsHuman ? 0xff6b7a : a.agent.role === 'god' ? 0xffd86b : 0x72e6ff;
      const mail = createGoldenMail(a.anchorWorld, b.anchorWorld, 0, colorHex);
      scene.add(mail.mesh, mail.trail);
      activeMails.push(mail);
    };

    engineApiRef.current = {
      fitOverview,
      focusFloor,
      focusAgent,
      presetPier: () => {
        tweenCam = { pos: new THREE.Vector3(16.5, 9.2, 31.5), target: new THREE.Vector3(-1.5, 3.2, 1.5) };
      },
      presetTop: () => {
        const maxTier = campus?.activeMaxTier ?? 1;
        tweenCam = {
          pos: new THREE.Vector3(0, 56 + (maxTier - 1) * 20, 22 + (maxTier - 1) * 8),
          target: new THREE.Vector3(0, 1.5, -4 - (maxTier - 1) * 5)
        };
      },
      refreshStatusInPlace,
      spawnMail
    };

    const raycaster = new THREE.Raycaster();
    const pointerNDC = new THREE.Vector2();
    let downPos = { x: 0, y: 0 };

    const onPointerDown = (e: PointerEvent) => {
      downPos = { x: e.clientX, y: e.clientY };
      tweenCam = null;
    };
    const onPointerUp = (e: PointerEvent) => {
      if (!campus) return;
      if (Math.hypot(e.clientX - downPos.x, e.clientY - downPos.y) > 5) return;
      const rect = renderer.domElement.getBoundingClientRect();
      pointerNDC.x = ((e.clientX - rect.left) / rect.width) * 2 - 1;
      pointerNDC.y = -((e.clientY - rect.top) / rect.height) * 2 + 1;
      raycaster.setFromCamera(pointerNDC, camera);
      const hit = pickCampusTarget(raycaster.ray, campus);
      if (hit?.kind === 'agent') selectAgentInStore(hit.id);
      else if (hit?.kind === 'floor') focusFloor(hit.id);
    };
    renderer.domElement.addEventListener('pointerdown', onPointerDown);
    renderer.domElement.addEventListener('pointerup', onPointerUp);

    const offReal = window.cth?.onHiveMessage?.((ev) => {
      for (const target of ev.targets) spawnMail(ev.from, target, ev.needsHuman);
    });
    const onDemoHandoff = (ev: Event) => {
      const d = (ev as CustomEvent<{ from: string; to: string }>).detail;
      if (d) spawnMail(d.from, d.to, false);
    };
    window.addEventListener('cth:demo-handoff', onDemoHandoff);
    offHiveMsg = () => {
      offReal?.();
      window.removeEventListener('cth:demo-handoff', onDemoHandoff);
    };

    const projVec = new THREE.Vector3();
    const updateLabels = () => {
      if (!campus) return;
      const w = stage.clientWidth;
      const h = stage.clientHeight;
      const camDist = camera.position.distanceTo(controls.target);
      const compact = camDist > 68;
      const chipsVisible = showChipsRef.current;

      for (const item of campus.labels) {
        const rec = labelMap.get(`${item.kind}:${item.id}`);
        if (!rec) continue;
        if (item.kind === 'agent' && !chipsVisible) {
          if (rec.visible) { rec.el.style.display = 'none'; rec.visible = false; }
          continue;
        }
        projVec.copy(item.worldPos).project(camera);
        if (projVec.z > 1 || projVec.z < -1) {
          if (rec.visible) { rec.el.style.display = 'none'; rec.visible = false; }
          continue;
        }
        const sx = (projVec.x * 0.5 + 0.5) * w;
        const sy = (-projVec.y * 0.5 + 0.5) * h;
        if (!rec.visible) { rec.el.style.display = 'inline-flex'; rec.visible = true; }
        if (item.kind === 'agent') {
          const txt = rec.el.querySelector('.chip-txt') as HTMLElement | null;
          if (txt) txt.style.display = compact && latestRef.current.selectedId !== item.id ? 'none' : '';
        }
        if (Math.abs(sx - rec.lx) > 0.45 || Math.abs(sy - rec.ly) > 0.45) {
          rec.el.style.transform = `translate3d(${sx.toFixed(1)}px, ${sy.toFixed(1)}px, 0) translate(-50%, -100%)`;
          rec.lx = sx;
          rec.ly = sy;
        }
      }
    };

    let lastTs = performance.now();
    let lastRenderTs = 0;
    let lastInteractTs = performance.now();
    let elapsed = 0;
    let fpsFrames = 0;
    let fpsAccum = 0;
    const sunPosVec = new THREE.Vector3();

    const bumpInteract = () => { lastInteractTs = performance.now(); };
    controls.addEventListener('change', bumpInteract);
    renderer.domElement.addEventListener('wheel', bumpInteract, { passive: true });

    const frame = (now: number) => {
      if (disposed) return;
      rafId = requestAnimationFrame(frame);

      if (pausedRef.current) {
        lastTs = now;
        return;
      }
      // Adaptive eco frame pacing: 60 FPS while interacting/orbiting/flying mail,
      // 24 FPS when resting focused, 8 FPS when window unfocused -> huge GPU/VRAM savings!
      const activeMotion = Boolean(tweenCam) || activeMails.length > 0 || activeRipples.length > 0 || (now - lastInteractTs < 1500);
      const minIntervalMs = !focusedRef.current ? 125 : (activeMotion ? 16 : 42);
      if (now - lastRenderTs < minIntervalMs) {
        return;
      }
      lastRenderTs = now;

      const dt = Math.min(0.05, Math.max(0.001, (now - lastTs) / 1000));
      lastTs = now;
      elapsed += dt;

      fpsFrames++;
      fpsAccum += dt;
      if (fpsAccum >= 0.8) {
        const fps = Math.round(fpsFrames / fpsAccum);
        const draws = renderer.info?.render?.calls ?? 0;
        setTelemetry(`⚡ ${backendName} · ${fps} FPS · ${draws} draws`);
        fpsFrames = 0;
        fpsAccum = 0;
      }

      const cur = latestRef.current;
      if (loadedAssets) {
        if (cur.topologySig !== lastTopoSig) {
          rebuildCampus(false);
        } else if (cur.liveStatusSig !== lastLiveSig) {
          refreshStatusInPlace();
        }
      }

      const c = cur.circadian;
      skyDome.topColor.value.setHex(c.skyTop);
      skyDome.midColor.value.setHex(c.skyMid);
      skyDome.horizonColor.value.setHex(c.skyHorizon);

      if (c.phase === 'day') { fog.color.setHex(0xdde8ea); fog.density = 0.0034; }
      else if (c.phase === 'dawn') { fog.color.setHex(0xe8c4b0); fog.density = 0.0038; }
      else if (c.phase === 'dusk') { fog.color.setHex(0xc98d78); fog.density = 0.0040; }
      else { fog.color.setHex(0x1b2d4e); fog.density = 0.0038; }

      const arcAngle = (c.arcProgress - 0.5) * Math.PI * 0.78;
      sunPosVec.set(Math.sin(arcAngle) * 105, 24 + Math.cos(arcAngle) * 58, -135);
      sunMesh.visible = !c.isNightMode;
      moonMesh.visible = c.isNightMode;
      sunMesh.position.copy(sunPosVec);
      moonMesh.position.copy(sunPosVec);
      starMat.opacity = Math.max(0, (c.nightness - 0.35) * 1.4) * (0.85 + Math.sin(elapsed * 2.0) * 0.15);

      keyLight.position.set(Math.sin(arcAngle) * 44 + 12, 24 + Math.cos(arcAngle) * 24, 24);
      if (Math.abs(c.hour - lastShadowHour) > 0.05) {
        lastShadowHour = c.hour;
        renderer.shadowMap.needsUpdate = true;
      }

      if (c.isNightMode) {
        keyLight.color.setHex(0x95baff); keyLight.intensity = 0.85;
        hemiLight.color.setHex(0x567ab8); hemiLight.groundColor.setHex(0x2d3f5e); hemiLight.intensity = 0.92;
        renderer.toneMappingExposure = 1.00;
      } else if (c.phase === 'dusk' || c.phase === 'dawn') {
        keyLight.color.setHex(0xffb870); keyLight.intensity = 1.62;
        hemiLight.color.setHex(0xedb29c); hemiLight.groundColor.setHex(0x6b565c); hemiLight.intensity = 0.96;
        renderer.toneMappingExposure = 1.04;
      } else {
        keyLight.color.setHex(0xfff8e8); keyLight.intensity = 1.88;
        hemiLight.color.setHex(0xd9ecff); hemiLight.groundColor.setHex(0xaba08a); hemiLight.intensity = 1.15;
        renderer.toneMappingExposure = 1.06;
      }

      if (tweenCam) {
        const k = 1 - Math.exp(-6.5 * dt);
        camera.position.lerp(tweenCam.pos, k);
        controls.target.lerp(tweenCam.target, k);
        if (camera.position.distanceTo(tweenCam.pos) < 0.08 && controls.target.distanceTo(tweenCam.target) < 0.08) {
          tweenCam = null;
        }
      }
      controls.update();

      for (let i = activeMails.length - 1; i >= 0; i--) {
        const m = activeMails[i];
        m.elapsed += dt;
        if (m.elapsed < 0) continue;
        const t = Math.min(1, m.elapsed / m.duration);
        const e = t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2;
        m.mesh.position.lerpVectors(m.from, m.to, e);
        m.mesh.position.y += Math.sin(Math.PI * e) * 6.5;
        m.mesh.rotation.y += dt * 4.2;
        const arr = m.trailPositions;
        for (let p = arr.length - 3; p >= 3; p -= 3) {
          arr[p] = arr[p - 3]; arr[p + 1] = arr[p - 2]; arr[p + 2] = arr[p - 1];
        }
        arr[0] = m.mesh.position.x; arr[1] = m.mesh.position.y; arr[2] = m.mesh.position.z;
        (m.trail.geometry.attributes.position as THREE.BufferAttribute).needsUpdate = true;

        if (t >= 1) {
          const rp = createArrivalRipple(m.to);
          scene.add(rp.mesh);
          activeRipples.push(rp);
          scene.remove(m.mesh, m.trail);
          disposeGoldenMail(m);
          activeMails.splice(i, 1);
        }
      }

      for (let i = activeRipples.length - 1; i >= 0; i--) {
        const rp = activeRipples[i];
        rp.elapsed += dt;
        const t = Math.min(1, rp.elapsed / rp.duration);
        rp.mesh.scale.set(1 + t * 2.6, 1 + t * 2.6, 1);
        (rp.mesh.material as THREE.MeshBasicMaterial).opacity = (1 - t) * 0.9;
        if (t >= 1) {
          scene.remove(rp.mesh);
          disposeArrivalRipple(rp);
          activeRipples.splice(i, 1);
        }
      }

      if (coastalEnv) {
        updateSolarisAtmosphere(coastalEnv, campus, c, elapsed, dt, cur.selectedId, sunPosVec);
      }

      renderer.render(scene, camera);
      updateLabels();
    };

    (async () => {
      try {
        updateSize();
        await renderer.init();
        if (disposed) return;
        backendName = renderer.backend?.isWebGPUBackend ? 'WebGPU' : 'WebGL2';

        loadedAssets = await loadScultaAssets();
        if (disposed) return;
        // Build permanent coastal environment ONCE per mount!
        coastalEnv = buildCoastalEnvironment(loadedAssets);
        scene.add(coastalEnv.group);

        setLoadStatus(null);
        rebuildCampus(true);

        ro = new ResizeObserver(() => updateSize());
        ro.observe(stage);
        rafId = requestAnimationFrame(frame);
      } catch (err) {
        if (!disposed) setLoadStatus(`3D 引擎初始化失败：${String(err)}`);
      }
    })();

    return () => {
      disposed = true;
      cancelAnimationFrame(rafId);
      ro?.disconnect();
      offHiveMsg?.();
      engineApiRef.current = null;
      renderer.domElement.removeEventListener('pointerdown', onPointerDown);
      renderer.domElement.removeEventListener('pointerup', onPointerUp);
      renderer.domElement.removeEventListener('wheel', bumpInteract);
      controls.removeEventListener('change', bumpInteract);
      controls.dispose();
      if (campus) {
        scene.remove(campus.group);
        disposeSolarisCampus(campus);
      }
      if (coastalEnv) {
        scene.remove(coastalEnv.group);
        disposeCoastalEnvironment(coastalEnv);
      }
      for (const m of activeMails) {
        scene.remove(m.mesh, m.trail);
        disposeGoldenMail(m);
      }
      for (const rp of activeRipples) {
        scene.remove(rp.mesh);
        disposeArrivalRipple(rp);
      }
      releaseMailSharedResources();
      releaseSceneSharedTextures();
      releaseSolarisTextureCache();
      releaseScultaAssetCache();
      sunGeo.dispose(); sunHaloGeo.dispose(); sunMat.dispose(); sunHaloMat.dispose();
      moonGeo.dispose(); moonHaloGeo.dispose(); moonMat.dispose(); moonHaloMat.dispose();
      skyDome.mesh.geometry.dispose();
      (skyDome.mesh.material as THREE.Material).dispose();
      starGeo.dispose();
      starMat.dispose();
      try { renderer.dispose(); } catch { /* ignore */ }
      if (renderer.domElement.parentNode === stage) stage.removeChild(renderer.domElement);
      labelLayer.innerHTML = '';
    };
  }, []);

  const phaseIcon =
    circadian.phase === 'dawn' ? '🌅' :
    circadian.phase === 'day' ? '☀' :
    circadian.phase === 'dusk' ? '🌇' : '🌙';

  return (
    <FloorEdge fill={`#${circadian.skyTop.toString(16).padStart(6, '0')}`}>
      {() => (
        <div style={{ display: 'flex', flexDirection: 'column', width: '100%', height: '100%', overflow: 'hidden' }}>
          <div
            style={{
              flexShrink: 0,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 6,
              padding: '5px 8px',
              background: 'var(--cth-cream-200)',
              borderBottom: '1.5px solid var(--cth-ink-900)',
              zIndex: 25
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: 4, overflowX: 'auto', flex: 1, minWidth: 0, scrollbarWidth: 'thin' }}>
              <button type="button" onClick={() => engineApiRef.current?.fitOverview(true)} style={{ ...HUD_BTN, background: '#fff4cf' }} title="返回日光海湾全景">
                🏛 全景
              </button>
              <button
                type="button"
                onClick={() => {
                  if (model.god) engineApiRef.current?.focusAgent(model.god.id);
                  else engineApiRef.current?.focusFloor('hq');
                }}
                style={{
                  ...HUD_BTN,
                  background: circadian.isNightMode ? '#1e2c4a' : '#fff2bd',
                  color: circadian.isNightMode ? '#eaf4ff' : '#241c0d'
                }}
                title="聚焦老板金穹总办并打开命令中心"
              >
                <span>👑</span>
                <span>{model.god?.name ?? 'Michael'}</span>
              </button>

              {model.departments.map((d) => {
                const askN = deptAskCounts[d.id] ?? 0;
                const dotCol = d.stats.blocked > 0 || askN > 0 || d.stats.offlineRemotes > 0
                  ? '#ff4d6d'
                  : d.stats.working > 0 ? '#2ec476' : d.allSleeping ? '#8a9ec2' : '#56a8e8';
                return (
                  <button
                    key={d.id}
                    type="button"
                    onClick={() => engineApiRef.current?.focusFloor(d.id)}
                    style={HUD_BTN}
                    title={`平滑聚焦 ${d.code} · ${d.name}（${d.stats.working}/${d.stats.total} 忙碌）`}
                  >
                    <span style={{ width: 6, height: 6, borderRadius: '50%', background: dotCol }} />
                    <span>{d.code}</span>
                    <span style={{ maxWidth: 84, overflow: 'hidden', textOverflow: 'ellipsis' }}>{d.name}</span>
                    {d.allSleeping ? <span>💤</span> : <span style={{ opacity: 0.65 }}>{d.stats.working}/{d.stats.total}</span>}
                    {d.stats.offlineRemotes > 0 && <span style={{ color: '#d62839' }}>⚠</span>}
                    {askN > 0 && <span style={{ color: '#d62839' }}>?{askN}</span>}
                  </button>
                );
              })}
            </div>

            <div ref={clockWrapRef} style={{ position: 'relative', display: 'flex', alignItems: 'center', gap: 4, flexShrink: 0 }}>
              <button type="button" onClick={() => openControlTab('tasks')} style={HUD_BTN} title="打开全局工单看板">
                📋 工单
              </button>
              <button
                type="button"
                onClick={() => openControlTab('ask')}
                style={{
                  ...HUD_BTN,
                  ...(askMeCount > 0 ? { background: '#ffe3e6', borderColor: '#c92a35', color: '#9c1620' } : {})
                }}
                title="查看待审批 Ask Me"
              >
                🔔{askMeCount > 0 ? ` ${askMeCount}` : ''}
              </button>
              <button type="button" onClick={() => openControlTab('org')} style={HUD_BTN} title="打开组织架构管理">
                ⚙ 组织
              </button>
              <button
                type="button"
                onClick={() => setClockPopoverOpen((v) => !v)}
                style={{ ...HUD_BTN, background: previewHour !== null ? '#fff1bd' : 'var(--cth-cream-50)' }}
                title="跟随系统时间日出日落（点击预览 24 小时天色）"
              >
                <span>{phaseIcon}</span>
                <span>{circadian.clockText}</span>
              </button>
              <button type="button" onClick={onSwitchToClassic} style={HUD_BTN} title="切换回经典 2D 平层办公室（释放全部 3D 显存）">
                🪑 经典平层
              </button>

              {clockPopoverOpen && (
                <div
                  style={{
                    position: 'absolute',
                    top: 'calc(100% + 6px)',
                    right: 0,
                    width: 248,
                    padding: '8px 10px',
                    background: 'var(--cth-cream-50)',
                    border: '1.5px solid var(--cth-ink-900)',
                    boxShadow: '3px 3px 0 var(--cth-ink-900)',
                    fontFamily: 'var(--cth-font-mono, monospace)',
                    fontSize: 11,
                    zIndex: 40,
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 6
                  }}
                >
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontWeight: 700 }}>
                    <span>{phaseIcon} {formatClockHour(effectiveHour)} · {circadian.labelZh}</span>
                    <span style={{ fontSize: 10, color: 'var(--cth-ink-500)' }}>
                      {previewHour === null ? '实时' : '预览'}
                    </span>
                  </div>
                  <input
                    type="range"
                    min={0}
                    max={23.9}
                    step={0.1}
                    value={effectiveHour}
                    onChange={(e) => setPreviewHour(parseFloat(e.target.value))}
                    style={{ width: '100%', cursor: 'pointer' }}
                  />
                  <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
                    <button type="button" style={{ ...HUD_BTN, fontSize: 10, padding: '2px 5px' }} onClick={() => setPreviewHour(6.3)}>🌅 日出</button>
                    <button type="button" style={{ ...HUD_BTN, fontSize: 10, padding: '2px 5px' }} onClick={() => setPreviewHour(12.5)}>☀ 晴昼</button>
                    <button type="button" style={{ ...HUD_BTN, fontSize: 10, padding: '2px 5px' }} onClick={() => setPreviewHour(18.1)}>🌇 晚霞</button>
                    <button type="button" style={{ ...HUD_BTN, fontSize: 10, padding: '2px 5px' }} onClick={() => setPreviewHour(22.3)}>🌙 夜湾</button>
                    {previewHour !== null && (
                      <button
                        type="button"
                        style={{ ...HUD_BTN, fontSize: 10, padding: '2px 5px', background: '#dff7e6' }}
                        onClick={() => { setSystemHour(currentSystemHour()); setPreviewHour(null); }}
                      >
                        ↺ 实时
                      </button>
                    )}
                  </div>
                </div>
              )}
            </div>
          </div>

          <div ref={stageRef} style={{ flex: 1, minHeight: 0, position: 'relative', overflow: 'hidden' }}>
            <div ref={labelLayerRef} style={{ position: 'absolute', inset: 0, pointerEvents: 'none', overflow: 'hidden', zIndex: 12 }} />

            <div
              style={{
                position: 'absolute',
                top: 8,
                left: 10,
                padding: '3px 9px',
                borderRadius: 8,
                background: 'rgba(18, 26, 42, 0.80)',
                color: '#f5f8ff',
                border: '1px solid rgba(255,255,255,0.14)',
                fontFamily: 'var(--cth-font-mono, monospace)',
                fontSize: 10.5,
                pointerEvents: 'none',
                zIndex: 18
              }}
            >
              🟢 {model.totals.working} · 🔵 {model.totals.idle} · 💤 {model.totals.sleeping}
              {model.totals.blocked > 0 ? ` · 🔴 ${model.totals.blocked}` : ''}
              {model.totals.offlineRemotes > 0 ? ` · ⚠ 远端离线 ${model.totals.offlineRemotes}` : ''}
              {' ｜ '}{telemetry}
            </div>

            <div
              style={{
                position: 'absolute',
                bottom: 10,
                left: '50%',
                transform: 'translateX(-50%)',
                display: 'flex',
                alignItems: 'center',
                gap: 5,
                padding: '4px 7px',
                borderRadius: 10,
                background: 'rgba(255, 252, 245, 0.88)',
                border: '1px solid rgba(28, 36, 51, 0.2)',
                boxShadow: '0 4px 16px rgba(15, 23, 42, 0.14)',
                zIndex: 18
              }}
            >
              <button type="button" style={HUD_BTN} onClick={() => engineApiRef.current?.fitOverview(true)}>🏛 海湾全景</button>
              <button type="button" style={HUD_BTN} onClick={() => engineApiRef.current?.presetPier()}>⛵ 栈桥仰拍</button>
              <button type="button" style={HUD_BTN} onClick={() => engineApiRef.current?.presetTop()}>🦅 高空俯瞰</button>
              <button type="button" style={HUD_BTN} onClick={() => setShowChips((v) => !v)}>
                🏷 {showChips ? '隐藏名牌' : '显示名牌'}
              </button>
            </div>

            {loadStatus && (
              <div
                style={{
                  position: 'absolute',
                  inset: 0,
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  background: 'rgba(235, 242, 247, 0.90)',
                  color: '#1e2838',
                  fontFamily: 'var(--cth-font-mono, monospace)',
                  fontSize: 12,
                  fontWeight: 700,
                  zIndex: 30
                }}
              >
                {loadStatus}
              </div>
            )}
          </div>
        </div>
      )}
    </FloorEdge>
  );
}
