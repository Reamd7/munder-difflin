/**
 * Pure Data Adapter: converts real Munder Difflin `Agent[]`, `HiveDepartment[]`,
 * and `RemoteMachineView[]` via `buildOrgView()` into the 3D Solaris Rotunda &
 * Terraced Amphitheater data model + stable non-overlapping amphitheater slots.
 *
 * Zero React/Three/Electron imports so it can be thoroughly unit-tested in Node!
 */
import {
  buildOrgView,
  isAgentActiveStatus,
  type HiveDepartment,
  type OrgAgentLike
} from '@shared/orgHierarchy';
import type { RemoteMachineView } from '@shared/remoteMachines';

export type SolarisStatus = 'working' | 'idle' | 'sleeping' | 'blocked';
export type SolarisRole = 'god' | 'lead' | 'member' | 'direct' | 'temp';

export interface SolarisAgentInput extends OrgAgentLike {
  action?: string;
  accent?: string;
  remoteMachineId?: string | null;
}

export interface SolarisAgentModel {
  id: string;
  name: string;
  role: SolarisRole;
  floorId: string;
  status: SolarisStatus;
  action: string;
  robeColor: number;
  remoteMachineId?: string;
  remoteMachineName?: string;
  remotePlatform?: 'darwin' | 'linux' | 'win32';
  remoteOnline: boolean;
}

export interface SolarisFloorModel {
  id: string;
  code: string;
  name: string;
  kind: 'hq' | 'department';
  accentColor: number;
  leadId?: string;
  agents: SolarisAgentModel[];
  stats: {
    total: number;
    working: number;
    idle: number;
    sleeping: number;
    blocked: number;
    offlineRemotes: number;
  };
  allSleeping: boolean;
}

export interface SolarisCampusModel {
  god: SolarisAgentModel | null;
  hqFloor: SolarisFloorModel;
  departments: SolarisFloorModel[];
  allFloors: SolarisFloorModel[];
  allAgents: SolarisAgentModel[];
  totals: {
    total: number;
    working: number;
    idle: number;
    sleeping: number;
    blocked: number;
    offlineRemotes: number;
  };
}

export interface TierSlot {
  tier: number;
  radius: number;
  elevation: number;
  angleDeg: number; // 0° = North (-Z), negative = West (-X), positive = East (+X)
}

const DEPT_ACCENT_PALETTE = [
  0x3bd48a, // Emerald
  0xa678ff, // Lavender
  0xffb84d, // Amber Gold
  0xff708a, // Coral Rose
  0x52b8ff, // Aegean Sky
  0x45d9c8, // Turquoise
  0xeb8c54, // Terracotta
  0x84c95b  // Olive Sage
];

const ACCENT_TO_HEX: Record<string, number> = {
  amber: 0xd9a043,
  gold: 0xd4a438,
  blue: 0x3b78b8,
  sky: 0x4a90cc,
  teal: 0x2e8575,
  green: 0x3a8c5c,
  emerald: 0x2e856e,
  purple: 0x7052a8,
  violet: 0x6b54a3,
  pink: 0xb86684,
  rose: 0xb0546b,
  red: 0xa64949,
  coral: 0xc2654c,
  orange: 0xc47a35,
  slate: 0x546880
};

const OUTFIT_FALLBACK_PALETTE = [
  0x2e856e, 0x3b72ad, 0x7052a8, 0xb86684, 0xc27a38, 0x4b8a99, 0x5d7850, 0x8f5b4a
];

function hashString(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function normalizeStatus(a: SolarisAgentInput): SolarisStatus {
  const s = String(a.status ?? '').toLowerCase();
  if (a.sleeping || a.stopped || s === 'sleeping' || s === 'stopped') return 'sleeping';
  if (s === 'blocked' || s === 'waiting') return 'blocked';
  if (isAgentActiveStatus(a)) return 'working';
  return 'idle';
}

function outfitColorFor(a: SolarisAgentInput, role: SolarisRole): number {
  if (role === 'god') return 0x243354;
  if (role === 'temp') return 0x4ca65c;
  const acc = String(a.accent ?? '').toLowerCase();
  if (acc && ACCENT_TO_HEX[acc]) return ACCENT_TO_HEX[acc];
  return OUTFIT_FALLBACK_PALETTE[hashString(a.id || a.name) % OUTFIT_FALLBACK_PALETTE.length];
}

function remotePlatformOf(raw?: string): 'darwin' | 'linux' | 'win32' | undefined {
  const p = String(raw ?? '').toLowerCase();
  if (p.includes('darwin') || p.includes('mac')) return 'darwin';
  if (p.includes('linux') || p.includes('ubuntu')) return 'linux';
  if (p.includes('win')) return 'win32';
  return undefined;
}

function toAgentModel(
  a: SolarisAgentInput,
  role: SolarisRole,
  floorId: string,
  remoteById: Map<string, RemoteMachineView>
): SolarisAgentModel {
  const rmId = a.remoteMachineId ? String(a.remoteMachineId) : undefined;
  const rm = rmId ? remoteById.get(rmId) : undefined;
  const remoteOnline = rm ? rm.status === 'online' : true;
  return {
    id: a.id,
    name: a.name || a.id,
    role,
    floorId,
    status: normalizeStatus(a),
    action: String(a.action ?? a.description ?? '').trim(),
    robeColor: outfitColorFor(a, role),
    remoteMachineId: rmId,
    remoteMachineName: rm?.name,
    remotePlatform: rm ? (remotePlatformOf(rm.platform ?? undefined) ?? 'darwin') : undefined,
    remoteOnline
  };
}

function computeStats(list: SolarisAgentModel[]) {
  let working = 0;
  let idle = 0;
  let sleeping = 0;
  let blocked = 0;
  let offlineRemotes = 0;
  for (const a of list) {
    if (a.remoteMachineId && !a.remoteOnline) offlineRemotes++;
    if (a.status === 'working') working++;
    else if (a.status === 'idle') idle++;
    else if (a.status === 'sleeping') sleeping++;
    else if (a.status === 'blocked') blocked++;
  }
  return { total: list.length, working, idle, sleeping, blocked, offlineRemotes };
}

/**
 * Build the complete Solaris Rotunda & Amphitheater model from live Munder Difflin state.
 * Archived agents are excluded; boss sits at HQ Rotunda; direct reports & temps sit on HQ veranda;
 * every department from `buildOrgView()` becomes an amphitheater terrace!
 */
export function buildSolarisModel(
  agentsInput: readonly SolarisAgentInput[],
  departmentsInput: readonly HiveDepartment[],
  remoteMachines: readonly RemoteMachineView[],
  godId?: string | null
): SolarisCampusModel {
  const liveAgents = agentsInput.filter((a) => !a.archived);
  const remoteById = new Map<string, RemoteMachineView>();
  for (const m of remoteMachines) remoteById.set(m.id, m);

  const org = buildOrgView(liveAgents, departmentsInput, godId, { inferWhenFlat: true });

  const god = org.boss ? toAgentModel(org.boss, 'god', 'hq', remoteById) : null;
  const hqMembers: SolarisAgentModel[] = org.directReports.map((a) =>
    toAgentModel(a, a.tier === 'temp' ? 'temp' : 'direct', 'hq', remoteById)
  );
  const hqAll = god ? [god, ...hqMembers] : hqMembers;
  const hqStats = computeStats(hqAll);

  const hqFloor: SolarisFloorModel = {
    id: 'hq',
    code: 'HQ',
    name: '金穹总办',
    kind: 'hq',
    accentColor: 0xdec078,
    leadId: god?.id,
    agents: hqMembers, // Boss placed separately on upper dais; veranda holds direct reports & temps
    stats: hqStats,
    allSleeping: hqAll.length > 0 && hqStats.sleeping === hqAll.length
  };

  const departments: SolarisFloorModel[] = org.departments.map((d, idx) => {
    const floorId = d.id;
    const team: SolarisAgentModel[] = [];
    if (d.lead) {
      team.push(toAgentModel(d.lead, 'lead', floorId, remoteById));
    }
    for (const m of d.members) {
      team.push(toAgentModel(m, m.tier === 'temp' ? 'temp' : 'member', floorId, remoteById));
    }
    const stats = computeStats(team);
    return {
      id: floorId,
      code: `B${idx + 1}`,
      name: d.name || floorId,
      kind: 'department',
      accentColor: DEPT_ACCENT_PALETTE[idx % DEPT_ACCENT_PALETTE.length],
      leadId: d.lead?.id,
      agents: team,
      stats,
      allSleeping: team.length > 0 && stats.sleeping === team.length
    };
  });

  const allFloors = [hqFloor, ...departments];
  const allAgents = [
    ...(god ? [god] : []),
    ...hqMembers,
    ...departments.flatMap((d) => d.agents)
  ];

  return {
    god,
    hqFloor,
    departments,
    allFloors,
    allAgents,
    totals: computeStats(allAgents)
  };
}

/**
 * Compute a strict structural topology signature that ONLY changes when 3D geometry
 * actually needs to be rebuilt (department add/remove/rename, agent add/remove/move,
 * sleeping <-> awake daybed swap, or remote hardware attach/detach).
 *
 * High-frequency status flips (`working <-> idle <-> blocked`), `remoteOnline` blinks,
 * `action` text, and `selectedId` MUST NOT alter this signature — they update in-place
 * via O(1) InstancedMesh colors with ZERO GPU buffer allocations!
 */
export function computeTopologySignature(model: SolarisCampusModel): string {
  const dPart = model.departments.map((d) => `${d.id}:${d.accentColor}:${d.allSleeping ? 1 : 0}`).join('|');
  const aPart = model.allAgents
    .map((a) => `${a.id}:${a.role}:${a.floorId}:${a.status === 'sleeping' ? 1 : 0}:${a.robeColor}:${a.remoteMachineId ? (a.remotePlatform ?? 'm') : ''}`)
    .join('|');
  return `${dPart}#${aPart}`;
}

/**
 * Append-only stable horseshoe amphitheater slot generator.
 * Guarantees:
 *   - Adding new departments NEVER shifts existing terraces
 *   - Southern Harbor Vista Corridor (|angle| > 124°) stays permanently unobstructed
 *   - Minimum inter-slot chord >= 16.0m and radial tier step = 12.6m (zero overlap for 1..60+ depts!)
 *   - Vertical tier rise = +4.0m > pergola height (2.9m) so inner tiers NEVER occlude outer tiers!
 */
export function computeDepartmentSlots(count: number): TierSlot[] {
  const slots: TierSlot[] = [];
  for (const a of [-94, -34, 34, 94]) {
    slots.push({ tier: 1, radius: 16.8, elevation: 3.2, angleDeg: a });
  }
  for (const a of [0, -38, 38, -76, 76, -114, 114]) {
    slots.push({ tier: 2, radius: 29.4, elevation: 7.2, angleDeg: a });
  }
  let tier = 3;
  while (slots.length < count) {
    const r = 16.8 + (tier - 1) * 12.6;
    const elev = 3.2 + (tier - 1) * 4.0;
    const sweepRad = (248 * Math.PI) / 180;
    const stepRad = 2 * Math.asin(Math.min(0.95, 17.8 / (2 * r)));
    const nSlots = Math.max(8, Math.floor(sweepRad / stepRad) + 1);
    const raw: number[] = [];
    for (let i = 0; i < nSlots; i++) {
      const frac = nSlots === 1 ? 0.5 : i / (nSlots - 1);
      raw.push(-124 + frac * 248);
    }
    raw.sort((a, b) => Math.abs(a) - Math.abs(b) || a - b);
    for (const a of raw) slots.push({ tier, radius: r, elevation: elev, angleDeg: a });
    tier++;
  }
  return slots.slice(0, count);
}
