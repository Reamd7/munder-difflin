/**
 * Orchestrator (`god`) Organization Control — department CRUD and existing-agent
 * reassignment executed synchronously through the authenticated control-plane RPC
 * (`POST /work/org/departments`, `POST /work/org/assign`, `GET /work/org`).
 *
 * Strictly orchestrator-only (enforced by SuperAgentRuntime scoped-token auth).
 * All mutations validate fail-closed BEFORE writing to `registry.json` and
 * broadcast `hive:orgChanged` so the desktop/web UI updates immediately.
 *
 * Zero Electron imports.
 */
import {
  isWithinSubtree,
  validateAgentOrgPatch,
  validateDepartments,
  type AgentTier,
  type HiveDepartment,
  type HiveLeadConfig,
  type OrgAgentLike
} from '../../shared/orgHierarchy';

export interface OrgAgentPatchBroadcast {
  id: string;
  parentId?: string | null;
  departmentId?: string | null;
  tier?: AgentTier;
  leadConfig?: HiveLeadConfig | null;
}

export interface OrgChangedPayload {
  departments: HiveDepartment[];
  agents: OrgAgentPatchBroadcast[];
}

export interface OrgControlDeps {
  isHiveEnabled: () => boolean;
  getRegistry: () => {
    godId?: string | null;
    departments?: HiveDepartment[];
    agents: Record<string, OrgAgentLike & { id: string; name: string; remoteMachineId?: string; status?: string }>;
  };
  saveDepartments: (departments: HiveDepartment[]) => { ok: boolean; error?: string };
  setAgentOrg: (
    agentId: string,
    patch: { parentId?: string | null; departmentId?: string | null; tier?: AgentTier; leadConfig?: HiveLeadConfig | null }
  ) => { ok: boolean; error?: string };
  broadcastOrgChanged?: (payload: OrgChangedPayload) => void;
  appendHiveLog?: (entry: Record<string, unknown>) => void;
}

export interface OrgDepartmentRequest {
  action?: 'list' | 'upsert' | 'create' | 'update' | 'delete' | string;
  id?: unknown;
  name?: unknown;
  description?: unknown;
  leadId?: unknown;
  repoPath?: unknown;
  repoPaths?: unknown;
  presetId?: unknown;
  presetTier?: unknown;
  baseBranch?: unknown;
  worktreePrefix?: unknown;
  writeScopes?: unknown;
  childDefaults?: unknown;
  executionMode?: unknown;
  rsiCanary?: unknown;
  /** Optional list of existing agent IDs to assign into this department upon upsert/create/update. */
  members?: unknown;
  /** Required (`true`) when `action === 'delete'`. */
  confirm?: unknown;
  /** Required (`true`) when moving an agent who currently leads another department. */
  force?: unknown;
}

export interface OrgAssignItem {
  agentId?: unknown;
  departmentId?: unknown;
  parentId?: unknown;
  tier?: unknown;
  leadConfig?: unknown;
  force?: unknown;
}

export interface OrgAssignRequest extends OrgAssignItem {
  agentIds?: unknown;
  updates?: unknown;
}

const VALID_DEPT_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;

function slugifyDeptId(name: string): string {
  const s = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return s || '';
}

function isRootAgent(id: string, agents: Record<string, OrgAgentLike>, godId?: string | null): boolean {
  const a = agents[id];
  return Boolean(a?.isGod || (godId && id === godId));
}

function findDept(departments: readonly HiveDepartment[], query: string): HiveDepartment | undefined {
  const low = query.trim().toLowerCase();
  return departments.find(
    (d) => d.id === query.trim() || d.id.toLowerCase() === low || d.name.trim().toLowerCase() === low
  );
}

function primaryDeptOf(
  agentId: string,
  agents: Record<string, OrgAgentLike>,
  departments: readonly HiveDepartment[]
): string | undefined {
  const led = departments.find((d) => d.leadId === agentId);
  if (led) return led.id;
  const a = agents[agentId];
  if (!a?.departmentId) return undefined;
  if (departments.length === 0) return a.departmentId;
  return findDept(departments, a.departmentId)?.id;
}

/** Read-only summary of current departments and active agents' org assignments. */
export function listOrgState(deps: OrgControlDeps): {
  ok: boolean;
  godId?: string | null;
  departments?: HiveDepartment[];
  agents?: Array<{
    id: string;
    name: string;
    tier?: AgentTier;
    parentId?: string | null;
    departmentId?: string | null;
    remoteMachineId?: string;
    status?: string;
    isGod?: boolean;
  }>;
  error?: string;
} {
  if (!deps.isHiveEnabled()) {
    return { ok: false, error: 'Hive is not enabled' };
  }
  const reg = deps.getRegistry();
  const agents = Object.values(reg.agents)
    .filter((a) => !a.archived && a.visibility !== 'dept_private' && a.tier !== 'rsi_worker')
    .map((a) => ({
      id: a.id,
      name: a.name,
      ...(a.isGod ? { isGod: true } : {}),
      ...(a.tier ? { tier: a.tier } : {}),
      ...(a.parentId ? { parentId: a.parentId } : {}),
      ...(a.departmentId ? { departmentId: a.departmentId } : {}),
      ...(a.remoteMachineId ? { remoteMachineId: a.remoteMachineId } : {}),
      ...(a.status ? { status: a.status } : {})
    }));
  return {
    ok: true,
    godId: reg.godId ?? 'god',
    departments: reg.departments ?? [],
    agents
  };
}

/** Create, update, upsert, or delete a department (orchestrator-only). */
export function executeOrgDepartmentOp(
  req: OrgDepartmentRequest,
  deps: OrgControlDeps
): {
  ok: boolean;
  department?: HiveDepartment;
  deletedId?: string;
  departments?: HiveDepartment[];
  updatedAgents?: OrgAgentPatchBroadcast[];
  error?: string;
} {
  if (!deps.isHiveEnabled()) {
    return { ok: false, error: 'Hive is not enabled' };
  }
  const action = typeof req.action === 'string' ? req.action.trim().toLowerCase() : 'upsert';
  if (action === 'list') {
    const state = listOrgState(deps);
    return state.ok ? { ok: true, departments: state.departments } : { ok: false, error: state.error };
  }

  const reg = deps.getRegistry();
  const godId = reg.godId ?? 'god';
  const currentDepts = [...(reg.departments ?? [])];

  if (action === 'delete') {
    if (typeof req.id !== 'string' || !req.id.trim()) {
      return { ok: false, error: 'Department "id" is required to delete a department' };
    }
    if (req.confirm !== true) {
      return { ok: false, error: `Deleting department "${req.id.trim()}" requires "confirm": true` };
    }
    const matched = findDept(currentDepts, req.id);
    if (!matched) {
      return { ok: false, error: `Unknown department "${req.id.trim()}"` };
    }
    const clearedAgents: OrgAgentPatchBroadcast[] = Object.values(reg.agents)
      .filter((a) => !a.archived && a.departmentId === matched.id)
      .map((a) => ({ id: a.id, departmentId: null }));

    const nextDepts = currentDepts.filter((d) => d.id !== matched.id);
    const saveRes = deps.saveDepartments(nextDepts);
    if (!saveRes.ok) {
      return { ok: false, error: saveRes.error ?? 'Failed to save departments' };
    }
    deps.broadcastOrgChanged?.({ departments: nextDepts, agents: clearedAgents });
    deps.appendHiveLog?.({ kind: 'org-dept-delete', id: matched.id, clearedCount: clearedAgents.length });
    return {
      ok: true,
      deletedId: matched.id,
      departments: nextDepts,
      updatedAgents: clearedAgents
    };
  }

  if (action !== 'upsert' && action !== 'create' && action !== 'update') {
    return { ok: false, error: `Invalid department action "${action}" (expected list, create, update, upsert, or delete)` };
  }

  // Strict field type validation
  if (req.id !== undefined && req.id !== null && typeof req.id !== 'string') {
    return { ok: false, error: '"id" must be a string' };
  }
  if (req.name !== undefined && req.name !== null && typeof req.name !== 'string') {
    return { ok: false, error: '"name" must be a string' };
  }
  if (req.description !== undefined && req.description !== null && typeof req.description !== 'string') {
    return { ok: false, error: '"description" must be a string' };
  }
  if (req.leadId !== undefined && req.leadId !== null && typeof req.leadId !== 'string') {
    return { ok: false, error: '"leadId" must be a string or null' };
  }
  if (req.repoPath !== undefined && req.repoPath !== null && typeof req.repoPath !== 'string') {
    return { ok: false, error: '"repoPath" must be a string or null' };
  }
  if (req.presetId !== undefined && req.presetId !== null && typeof req.presetId !== 'string') {
    return { ok: false, error: '"presetId" must be a string or null' };
  }
  if (req.presetTier !== undefined && req.presetTier !== null && typeof req.presetTier !== 'string') {
    return { ok: false, error: '"presetTier" must be a string or null' };
  }
  if (req.baseBranch !== undefined && req.baseBranch !== null && typeof req.baseBranch !== 'string') {
    return { ok: false, error: '"baseBranch" must be a string or null' };
  }
  if (req.worktreePrefix !== undefined && req.worktreePrefix !== null && typeof req.worktreePrefix !== 'string') {
    return { ok: false, error: '"worktreePrefix" must be a string or null' };
  }
  if (req.force !== undefined && typeof req.force !== 'boolean') {
    return { ok: false, error: '"force" must be a boolean' };
  }

  const rawId = typeof req.id === 'string' ? req.id.trim().toLowerCase() : '';
  const rawName = typeof req.name === 'string' ? req.name.trim() : '';
  const existing = rawId ? currentDepts.find((d) => d.id.toLowerCase() === rawId) : undefined;

  if (action === 'create' && existing) {
    return { ok: false, error: `Department "${existing.id}" already exists (use action "update" or "upsert")` };
  }
  if (action === 'update' && !existing) {
    return { ok: false, error: `Unknown department "${rawId || '(missing id)'}"` };
  }

  const resolvedId = existing ? existing.id : (rawId || slugifyDeptId(rawName));
  if (!resolvedId || !VALID_DEPT_ID_RE.test(resolvedId)) {
    return { ok: false, error: `Invalid department id "${resolvedId}" (use lowercase letters, digits, hyphens, e.g. "nsh-refactor")` };
  }
  const resolvedName = rawName || existing?.name || '';
  if (!resolvedName) {
    return { ok: false, error: 'Department "name" is required' };
  }

  // Merge optional fields cleanly (`null` or `""` clears an existing optional field; `undefined` preserves on update).
  const mergeOptStr = (incoming: unknown, prev: string | undefined): string | undefined => {
    if (incoming === undefined) return prev;
    if (incoming === null) return undefined;
    const trimmed = String(incoming).trim();
    return trimmed || undefined;
  };

  const leadId = mergeOptStr(req.leadId, existing?.leadId);
  if (leadId) {
    const lead = reg.agents[leadId];
    if (!lead) return { ok: false, error: `Unknown leadId "${leadId}"` };
    if (lead.archived) return { ok: false, error: `Archived agent "${leadId}" cannot be a department lead` };
    if (isRootAgent(leadId, reg.agents, godId) || lead.isAssistant || lead.tier === 'temp') {
      return { ok: false, error: `Agent "${leadId}" cannot be a department lead` };
    }
  }

  let writeScopes: string[] | undefined = existing?.writeScopes;
  if (req.writeScopes !== undefined) {
    if (req.writeScopes === null) {
      writeScopes = undefined;
    } else if (Array.isArray(req.writeScopes)) {
      if (req.writeScopes.some((s) => typeof s !== 'string')) {
        return { ok: false, error: '"writeScopes" must be an array of strings' };
      }
      writeScopes = req.writeScopes.map((s) => s.trim()).filter(Boolean);
      if (writeScopes.length === 0) writeScopes = undefined;
    } else {
      return { ok: false, error: '"writeScopes" must be an array of strings or null' };
    }
  }

  let repoPaths: string[] | undefined = existing?.repoPaths;
  if (req.repoPaths !== undefined) {
    if (req.repoPaths === null) {
      repoPaths = undefined;
    } else if (Array.isArray(req.repoPaths)) {
      if (req.repoPaths.some((s) => typeof s !== 'string')) {
        return { ok: false, error: '"repoPaths" must be an array of strings' };
      }
      repoPaths = Array.from(new Set(req.repoPaths.map((s) => s.trim()).filter(Boolean)));
      if (repoPaths.length === 0) repoPaths = undefined;
    } else {
      return { ok: false, error: '"repoPaths" must be an array of strings or null' };
    }
  }

  const candidateDept: Record<string, unknown> = {
    id: resolvedId,
    name: resolvedName,
    description: mergeOptStr(req.description, existing?.description),
    leadId,
    repoPath: mergeOptStr(req.repoPath, existing?.repoPath),
    repoPaths,
    presetId: mergeOptStr(req.presetId, existing?.presetId),
    presetTier: mergeOptStr(req.presetTier, existing?.presetTier),
    baseBranch: mergeOptStr(req.baseBranch, existing?.baseBranch),
    worktreePrefix: mergeOptStr(req.worktreePrefix, existing?.worktreePrefix),
    writeScopes,
    childDefaults: req.childDefaults === undefined ? existing?.childDefaults : req.childDefaults,
    executionMode: req.executionMode === undefined ? existing?.executionMode : req.executionMode,
    rsiCanary: req.rsiCanary === undefined ? existing?.rsiCanary : req.rsiCanary
  };

  const rawNextList = existing
    ? currentDepts.map((d) => (d.id === existing.id ? candidateDept : d))
    : [...currentDepts, candidateDept];
  const validated = validateDepartments(rawNextList, reg.agents);
  if (!validated.ok) {
    return { ok: false, error: validated.error };
  }
  const savedDept = validated.departments.find((d) => d.id === resolvedId)!;

  // Validate optional initial `members` list and collect any force-demoted leads BEFORE persisting anything.
  const memberIds: string[] = [];
  const clearedOtherLeadDepts = new Set<string>();
  const clearedOtherLeadPairs: Array<{ deptId: string; oldLeadId: string }> = [];
  if (req.members !== undefined && req.members !== null) {
    if (!Array.isArray(req.members) || req.members.some((m) => typeof m !== 'string')) {
      return { ok: false, error: '"members" must be an array of agent id strings' };
    }
    const seen = new Set<string>();
    for (const rawM of req.members) {
      const mid = rawM.trim();
      if (!mid || mid === leadId || seen.has(mid)) continue;
      seen.add(mid);
      const a = reg.agents[mid];
      if (!a) return { ok: false, error: `Unknown member agent "${mid}"` };
      if (a.archived) return { ok: false, error: `Archived agent "${mid}" cannot be assigned to a department` };
      if (isRootAgent(mid, reg.agents, godId)) return { ok: false, error: `Root god agent "${mid}" cannot be a department member` };
      if (a.isAssistant) return { ok: false, error: `Assistant "${mid}" cannot be a department member` };
      if (a.tier === 'rsi_worker' || a.visibility === 'dept_private') {
        return { ok: false, error: `Department-private RSI worker "${mid}" cannot be assigned via global org control` };
      }
      if (a.tier === 'temp') return { ok: false, error: `Temp worker "${mid}" cannot be reassigned as a permanent department member` };
      const leadsOthers = validated.departments.filter((od) => od.id !== resolvedId && od.leadId === mid);
      if (leadsOthers.length > 0) {
        if (req.force !== true) {
          return {
            ok: false,
            error: `Agent "${mid}" leads department "${leadsOthers[0].id}"; pass force: true or reassign that department's lead first`
          };
        }
        for (const od of leadsOthers) {
          clearedOtherLeadDepts.add(od.id);
          clearedOtherLeadPairs.push({ deptId: od.id, oldLeadId: mid });
        }
      }
      memberIds.push(mid);
    }
  }

  // If `force: true` moved another department's lead into `members`, clear their dangling `leadId` on that department.
  const finalDepts: HiveDepartment[] = clearedOtherLeadDepts.size > 0
    ? validated.departments.map((d) => {
        if (!clearedOtherLeadDepts.has(d.id)) return d;
        const { leadId: _removed, ...rest } = d;
        return rest;
      })
    : validated.departments;

  // Simulate ALL agent org mutations (lead promotion, old-lead replacement/reparenting, members)
  // BEFORE writing departments or registry so partial commits / cycles are impossible.
  const simAgents: Record<string, OrgAgentLike> = {};
  for (const [k, v] of Object.entries(reg.agents)) {
    simAgents[k] = { ...v };
  }

  const plannedAgentPatches: Array<{
    id: string;
    patch: { parentId?: string | null; departmentId?: string | null; tier?: AgentTier; leadConfig?: HiveLeadConfig | null };
  }> = [];

  const stagePatch = (
    agentId: string,
    patch: { parentId?: string | null; departmentId?: string | null; tier?: AgentTier; leadConfig?: HiveLeadConfig | null }
  ): { ok: true } | { ok: false; error: string } => {
    const v = validateAgentOrgPatch(simAgents, agentId, patch, godId);
    if (!v.ok) return { ok: false, error: `Invalid org patch for "${agentId}": ${v.error}` };
    if ('parentId' in v.clean) simAgents[agentId].parentId = v.clean.parentId ?? undefined;
    if ('departmentId' in v.clean) simAgents[agentId].departmentId = v.clean.departmentId ?? undefined;
    if ('tier' in v.clean) simAgents[agentId].tier = v.clean.tier;
    if ('leadConfig' in v.clean) simAgents[agentId].leadConfig = v.clean.leadConfig ?? undefined;
    plannedAgentPatches.push({ id: agentId, patch: v.clean });
    return { ok: true };
  };

  // 1) Lead promotion patch
  const memberIdSet = new Set(memberIds);
  const replacedLeadId = existing?.leadId && existing.leadId !== leadId ? existing.leadId : undefined;
  if (leadId) {
    const existingLead = simAgents[leadId];
    const leadsAnother = finalDepts.some((od) => od.id !== resolvedId && od.leadId === leadId);
    const leadPatch: { tier: AgentTier; departmentId?: string; parentId?: string } = { tier: 'lead' };
    if (!leadsAnother) {
      leadPatch.departmentId = resolvedId;
    }
    const curParentId = existingLead?.parentId ?? undefined;
    const curParent = curParentId ? simAgents[curParentId] : undefined;
    const curParentDept = curParentId ? primaryDeptOf(curParentId, simAgents, finalDepts) : undefined;
    // Reset parentId to godId if unset, archived/invalid, pointing to the predecessor lead or any member
    // of this department (prevents cycle when promoting an existing member), or pointing to a non-god
    // manager when this lead heads only this department (prevents cross-department governance leak).
    const needsRootParent = !curParentId
      || !curParent
      || Boolean(curParent.archived)
      || curParentId === replacedLeadId
      || memberIdSet.has(curParentId)
      || curParentDept === resolvedId
      || (!leadsAnother && curParentId !== godId);
    if (needsRootParent) {
      leadPatch.parentId = godId;
    }
    const staged = stagePatch(leadId, leadPatch);
    if (!staged.ok) return staged;
  }

  // 2) If updating an existing department and replacing/clearing its previous leadId,
  //    reparent existing department members who reported to the old lead, and demote old lead if it heads no other dept.
  const memberParent = leadId ?? godId;
  if (replacedLeadId && simAgents[replacedLeadId] && !simAgents[replacedLeadId].archived) {
    const oldLeadLeadsAnother = finalDepts.some((od) => od.id !== resolvedId && od.leadId === replacedLeadId);
    if (!oldLeadLeadsAnother && !memberIdSet.has(replacedLeadId)) {
      const staged = stagePatch(replacedLeadId, {
        tier: 'member',
        parentId: memberParent,
        departmentId: resolvedId,
        leadConfig: null
      });
      if (!staged.ok) return staged;
    }
    for (const [cid, ca] of Object.entries(simAgents)) {
      if (cid === leadId || cid === replacedLeadId || memberIdSet.has(cid)) continue;
      if (ca.archived || ca.isGod || ca.isAssistant) continue;
      if (ca.departmentId === resolvedId && ca.parentId === replacedLeadId) {
        const staged = stagePatch(cid, { parentId: memberParent });
        if (!staged.ok) return staged;
      }
    }
  }

  // 3) Requested initial/added members
  for (const mid of memberIds) {
    const patch = {
      departmentId: resolvedId,
      parentId: memberParent,
      tier: 'member' as const,
      ...(simAgents[mid]?.leadConfig ? { leadConfig: null } : {})
    };
    const staged = stagePatch(mid, patch);
    if (!staged.ok) return staged;
  }

  // 4) If force: true pulled another department's lead into `members`, reparent remaining members of that
  //    vacated department to godId so they are not dragged under the departed lead in the org tree.
  for (const { deptId, oldLeadId } of clearedOtherLeadPairs) {
    for (const [cid, ca] of Object.entries(simAgents)) {
      if (cid === leadId || cid === oldLeadId || memberIdSet.has(cid)) continue;
      if (ca.archived || ca.isGod || ca.isAssistant) continue;
      if (ca.departmentId === deptId && ca.parentId === oldLeadId) {
        const staged = stagePatch(cid, { parentId: godId });
        if (!staged.ok) return staged;
      }
    }
  }

  // Commit department list (only after every agent patch has pre-validated cleanly!)
  const saveRes = deps.saveDepartments(finalDepts);
  if (!saveRes.ok) {
    return { ok: false, error: saveRes.error ?? 'Failed to save departments' };
  }

  const appliedPatches: OrgAgentPatchBroadcast[] = [];
  for (const item of plannedAgentPatches) {
    const r = deps.setAgentOrg(item.id, item.patch);
    if (!r.ok) {
      deps.broadcastOrgChanged?.({ departments: finalDepts, agents: appliedPatches });
      return { ok: false, error: `Department saved, but failed to update agent "${item.id}": ${r.error}` };
    }
    appliedPatches.push({ id: item.id, ...item.patch });
  }

  deps.broadcastOrgChanged?.({ departments: finalDepts, agents: appliedPatches });
  deps.appendHiveLog?.({
    kind: 'org-dept-upsert',
    action,
    id: resolvedId,
    name: savedDept.name,
    ...(leadId ? { leadId } : {}),
    membersAssigned: memberIds.length
  });

  return {
    ok: true,
    department: finalDepts.find((d) => d.id === resolvedId) ?? savedDept,
    departments: finalDepts,
    updatedAgents: appliedPatches
  };
}

/** Reassign one or more existing agents' `departmentId`, `parentId`, `tier`, or `leadConfig` (orchestrator-only). */
export function executeOrgAssign(
  req: OrgAssignRequest,
  deps: OrgControlDeps
): {
  ok: boolean;
  updated?: OrgAgentPatchBroadcast[];
  error?: string;
} {
  if (!deps.isHiveEnabled()) {
    return { ok: false, error: 'Hive is not enabled' };
  }

  let items: OrgAssignItem[];
  if (req.updates !== undefined) {
    if (!Array.isArray(req.updates) || req.updates.length === 0) {
      return { ok: false, error: '"updates" must be a non-empty array' };
    }
    if (req.updates.some((u) => !u || typeof u !== 'object' || Array.isArray(u))) {
      return { ok: false, error: 'each item in "updates" must be an object' };
    }
    items = req.updates as OrgAssignItem[];
  } else if (req.agentIds !== undefined) {
    if (!Array.isArray(req.agentIds) || req.agentIds.length === 0 || req.agentIds.some((id) => typeof id !== 'string')) {
      return { ok: false, error: '"agentIds" must be a non-empty array of strings' };
    }
    items = req.agentIds.map((agentId) => ({
      agentId,
      departmentId: req.departmentId,
      parentId: req.parentId,
      tier: req.tier,
      leadConfig: req.leadConfig,
      force: req.force
    }));
  } else {
    items = [req];
  }

  const reg = deps.getRegistry();
  const godId = reg.godId ?? 'god';
  const departments = reg.departments ?? [];

  // Simulate mutations sequentially so cross-item cycle checks, dept lead clearing, and pre-validation are atomic.
  const simAgents: Record<string, OrgAgentLike> = {};
  for (const [k, v] of Object.entries(reg.agents)) {
    simAgents[k] = { ...v };
  }
  const simDepts: HiveDepartment[] = departments.map((d) => ({ ...d }));
  let deptsMutated = false;

  const planned: Array<{
    agentId: string;
    patch: { parentId?: string | null; departmentId?: string | null; tier?: AgentTier; leadConfig?: HiveLeadConfig | null };
  }> = [];

  for (const item of items) {
    if (typeof item.agentId !== 'string' || !item.agentId.trim()) {
      return { ok: false, error: '"agentId" must be a non-empty string' };
    }
    const agentId = item.agentId.trim();
    const target = simAgents[agentId];
    if (!target) {
      return { ok: false, error: `Unknown agent "${agentId}"` };
    }
    if (target.archived) {
      return { ok: false, error: `Archived agent "${agentId}" cannot be reassigned` };
    }
    if (isRootAgent(agentId, simAgents, godId)) {
      return { ok: false, error: `Root god agent "${agentId}" cannot be reassigned` };
    }
    if (target.isAssistant) {
      return { ok: false, error: `Assistant "${agentId}" cannot be reassigned to a department` };
    }
    if (item.departmentId !== undefined && item.departmentId !== null && typeof item.departmentId !== 'string') {
      return { ok: false, error: `"departmentId" for "${agentId}" must be a string or null` };
    }
    if (item.parentId !== undefined && item.parentId !== null && typeof item.parentId !== 'string') {
      return { ok: false, error: `"parentId" for "${agentId}" must be a string or null` };
    }
    if (item.tier !== undefined && typeof item.tier !== 'string') {
      return { ok: false, error: `"tier" for "${agentId}" must be a string` };
    }
    if (item.force !== undefined && typeof item.force !== 'boolean') {
      return { ok: false, error: `"force" for "${agentId}" must be a boolean` };
    }

    const hasDeptField = item.departmentId !== undefined;
    const hasParentField = item.parentId !== undefined;
    const hasTierField = item.tier !== undefined;
    const hasLeadConfigField = item.leadConfig !== undefined;
    if (!hasDeptField && !hasParentField && !hasTierField && !hasLeadConfigField) {
      return { ok: false, error: `Assignment for "${agentId}" requires at least one of departmentId, parentId, tier, or leadConfig` };
    }

    let nextDeptId: string | null | undefined = undefined;
    let matchedDept: HiveDepartment | undefined;
    if (hasDeptField) {
      const rawD = item.departmentId === null ? '' : String(item.departmentId).trim();
      if (!rawD || rawD.toLowerCase() === 'none') {
        nextDeptId = null;
      } else {
        matchedDept = findDept(simDepts, rawD);
        if (!matchedDept) {
          return { ok: false, error: `Unknown department "${rawD}" (create it first with "md-work org dept create")` };
        }
        nextDeptId = matchedDept.id;
      }
    }

    let nextParentId: string | null | undefined = undefined;
    if (hasParentField) {
      const rawP = item.parentId === null ? '' : String(item.parentId).trim();
      if (!rawP || rawP.toLowerCase() === 'none') {
        nextParentId = null;
      } else {
        nextParentId = rawP;
      }
    }

    // Auto-infer complementary field when only one of departmentId / parentId is specified.
    if (nextDeptId && nextParentId === undefined) {
      if (matchedDept?.leadId && matchedDept.leadId !== agentId) {
        const leadRec = simAgents[matchedDept.leadId];
        if (leadRec && !leadRec.archived && !leadRec.isAssistant && leadRec.tier !== 'temp') {
          nextParentId = matchedDept.leadId;
        }
      } else if (matchedDept && !matchedDept.leadId && target.tier !== 'lead') {
        nextParentId = godId;
      }
    } else if (nextDeptId === null && nextParentId === undefined) {
      // Returning an agent to Boss direct reports clears stale department-lead parentId.
      if (target.parentId && target.parentId !== godId) {
        nextParentId = godId;
      }
    } else if (nextParentId === null && !hasDeptField && target.tier !== 'lead') {
      // Explicitly clearing parentId (`--parent none`) on a non-lead member also clears stale departmentId
      // so the agent does not end up split-brain inside its old department.
      if (target.departmentId) nextDeptId = null;
    } else if (nextParentId && nextDeptId === undefined && !isRootAgent(nextParentId, simAgents, godId)) {
      const inferred = primaryDeptOf(nextParentId, simAgents, simDepts);
      if (inferred) nextDeptId = inferred;
    }

    let nextTier: AgentTier | undefined = undefined;
    if (hasTierField) {
      const tStr = String(item.tier).trim();
      if (tStr !== 'member' && tStr !== 'lead') {
        return { ok: false, error: `Invalid tier "${tStr}" for "${agentId}" (must be "member" or "lead")` };
      }
      nextTier = tStr;
    } else if (!target.tier && (nextDeptId || nextParentId)) {
      nextTier = 'member';
    }

    // Check lead demotion / cross-department move foolproofing (and clear dangling departments[].leadId on force: true)
    const ownedDepts = simDepts.filter((d) => d.leadId === agentId);
    const effectiveTier = nextTier ?? target.tier;
    const effectiveDept = nextDeptId !== undefined ? nextDeptId : (target.departmentId ?? null);
    let clearStaleLeadConfig = false;
    const vacatedDeptIds: string[] = [];
    if (ownedDepts.length > 0) {
      const isDemoting = Boolean(effectiveTier && effectiveTier !== 'lead');
      const departingDepts = isDemoting
        ? ownedDepts
        : (nextDeptId !== undefined ? ownedDepts.filter((d) => d.id !== effectiveDept) : []);
      if (departingDepts.length > 0) {
        if (item.force !== true) {
          return {
            ok: false,
            error: isDemoting
              ? `Agent "${agentId}" leads department "${departingDepts[0].id}"; pass force: true or update the department's leadId first`
              : `Agent "${agentId}" leads department "${departingDepts[0].id}" and cannot be moved to "${effectiveDept ?? 'none'}" without force: true`
          };
        }
        for (const dd of departingDepts) {
          delete dd.leadId;
          deptsMutated = true;
          vacatedDeptIds.push(dd.id);
        }
      }
    }
    if (effectiveTier !== 'lead' && target.leadConfig && !hasLeadConfigField) {
      clearStaleLeadConfig = true;
    }

    if (hasLeadConfigField && item.leadConfig !== null && effectiveTier !== 'lead') {
      return { ok: false, error: `"leadConfig" for "${agentId}" can only be set on a tier "lead" agent` };
    }

    // Check parentId <-> departmentId consistency when both are active and non-root
    const effectiveParent = nextParentId !== undefined ? nextParentId : (target.parentId ?? null);
    if (effectiveParent && effectiveDept && !isRootAgent(effectiveParent, simAgents, godId)) {
      const deptRec = simDepts.find((d) => d.id === effectiveDept);
      const pDept = primaryDeptOf(effectiveParent, simAgents, simDepts);
      const parentIsLead = deptRec?.leadId === effectiveParent;
      const parentSameDept = pDept === effectiveDept;
      const parentContradicts = Boolean(pDept && pDept !== effectiveDept);
      const parentInDeptTree = Boolean(
        deptRec?.leadId
        && (isWithinSubtree(simAgents, deptRec.leadId, effectiveParent, simDepts, godId)
          || (!pDept && isWithinSubtree(simAgents, effectiveParent, deptRec.leadId, simDepts, godId)))
      );
      if (!parentIsLead && !parentSameDept && (parentContradicts || (deptRec?.leadId && !parentInDeptTree))) {
        return {
          ok: false,
          error: `Contradictory org assignment for "${agentId}": parentId "${effectiveParent}" does not match departmentId "${effectiveDept}"`
        };
      }
    }

    const patch: { parentId?: string | null; departmentId?: string | null; tier?: AgentTier; leadConfig?: HiveLeadConfig | null } = {
      ...(nextParentId !== undefined ? { parentId: nextParentId } : {}),
      ...(nextDeptId !== undefined ? { departmentId: nextDeptId } : {}),
      ...(nextTier !== undefined ? { tier: nextTier } : {}),
      ...(hasLeadConfigField
        ? { leadConfig: item.leadConfig as HiveLeadConfig | null }
        : (clearStaleLeadConfig ? { leadConfig: null } : {}))
    };

    const validated = validateAgentOrgPatch(simAgents, agentId, patch, godId);
    if (!validated.ok) {
      return { ok: false, error: `Invalid org patch for "${agentId}": ${validated.error}` };
    }

    // Apply onto simulated map so subsequent batch items validate against updated parent/dept links
    if ('parentId' in validated.clean) simAgents[agentId].parentId = validated.clean.parentId ?? undefined;
    if ('departmentId' in validated.clean) simAgents[agentId].departmentId = validated.clean.departmentId ?? undefined;
    if ('tier' in validated.clean) simAgents[agentId].tier = validated.clean.tier;
    if ('leadConfig' in validated.clean) simAgents[agentId].leadConfig = validated.clean.leadConfig ?? undefined;

    planned.push({ agentId, patch: validated.clean });

    // If force: true vacated any departments' leadId, reparent remaining members of those departments
    // who still pointed at the departed lead to godId so they stay inside their department in the org tree.
    for (const vacatedId of vacatedDeptIds) {
      for (const [cid, ca] of Object.entries(simAgents)) {
        if (cid === agentId || ca.archived || ca.isGod || ca.isAssistant) continue;
        if (ca.departmentId === vacatedId && ca.parentId === agentId) {
          const reparentValidated = validateAgentOrgPatch(simAgents, cid, { parentId: godId }, godId);
          if (!reparentValidated.ok) {
            return { ok: false, error: `Invalid org reparent for "${cid}": ${reparentValidated.error}` };
          }
          simAgents[cid].parentId = reparentValidated.clean.parentId ?? undefined;
          planned.push({ agentId: cid, patch: reparentValidated.clean });
        }
      }
    }
  }

  if (deptsMutated) {
    const saveRes = deps.saveDepartments(simDepts);
    if (!saveRes.ok) {
      return { ok: false, error: saveRes.error ?? 'Failed to update department leads before reassigning agent' };
    }
  }

  const appliedById = new Map<string, OrgAgentPatchBroadcast>();
  for (const p of planned) {
    const res = deps.setAgentOrg(p.agentId, p.patch);
    if (!res.ok) {
      const partial = Array.from(appliedById.values());
      if (deptsMutated || partial.length > 0) {
        deps.broadcastOrgChanged?.({ departments: simDepts, agents: partial });
      }
      return { ok: false, error: `Failed to assign "${p.agentId}": ${res.error ?? 'unknown error'}` };
    }
    appliedById.set(p.agentId, { ...(appliedById.get(p.agentId) ?? { id: p.agentId }), ...p.patch });
  }

  const applied = Array.from(appliedById.values());
  deps.broadcastOrgChanged?.({ departments: simDepts, agents: applied });
  deps.appendHiveLog?.({ kind: 'org-assign', count: applied.length, agents: applied.map((a) => a.id) });

  return { ok: true, updated: applied };
}
