import { useEffect, useState, type CSSProperties } from 'react';
import { useTranslation } from 'react-i18next';
import { useStore, type Agent } from '@/store/store';
import { PixelButton } from './PixelButton';
import { TeamPresetModal } from './TeamPresetModal';
import { RsiCanaryDeptModal } from './rsi/RsiCanaryDeptModal';
import {
  buildOrgView,
  descendantIdsOf,
  isWithinSubtree,
  type AgentTier,
  type HiveDepartment,
  type HiveLeadConfig
} from '@shared/orgHierarchy';

const REGISTRY_CHANGED_EVENT = 'cth:hive-registry-changed';

export function emitHiveRegistryChanged(): void {
  try { window.dispatchEvent(new CustomEvent(REGISTRY_CHANGED_EVENT)); } catch { /* noop */ }
}

const INPUT_STYLE: CSSProperties = {
  padding: '3px 6px',
  background: 'var(--cth-paper-100)',
  border: 'none',
  boxShadow: 'inset 0 0 0 1px var(--cth-ink-300)',
  fontFamily: 'var(--cth-font-ui)',
  fontSize: 'var(--cth-text-sm)',
  color: 'var(--cth-ink-900)',
  minWidth: 0
};

const LABEL_STYLE: CSSProperties = {
  fontFamily: 'var(--cth-font-label)',
  fontSize: '10px',
  color: 'var(--cth-ink-500)'
};

const CHILD_PROVIDERS = ['', 'claude', 'codex', 'agy', 'omp', 'opencode', 'pi', 'gemini', 'cursor', 'grok', 'copilot'];

function slugifyDept(name: string): string {
  const s = name.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  return s || `dept-${Date.now().toString(36).slice(-4)}`;
}

/** Per-agent Org & Lead configuration row mounted inside CommandCenterPanel agent cards. */
export function AgentOrgEditor({
  agent,
  agents,
  departments,
  godId,
  onSaved,
  defaultOpen = false
}: {
  agent: Agent;
  agents: Agent[];
  departments: HiveDepartment[];
  godId: string;
  onSaved: () => void;
  defaultOpen?: boolean;
}) {
  const { t } = useTranslation();
  const select = useStore((s) => s.select);
  const [open, setOpen] = useState(defaultOpen);
  const [parentId, setParentId] = useState<string>(agent.parentId ?? '');
  const [tier, setTier] = useState<AgentTier>(agent.tier ?? 'member');
  const [departmentId, setDepartmentId] = useState<string>(agent.departmentId ?? '');
  const [defProvider, setDefProvider] = useState<string>(agent.leadConfig?.defaultChildProvider ?? '');
  const [defModel, setDefModel] = useState<string>(agent.leadConfig?.defaultChildModel ?? '');
  const [maxConc, setMaxConc] = useState<string>(agent.leadConfig?.maxConcurrentChildren ? String(agent.leadConfig.maxConcurrentChildren) : '');
  const [tokenCap, setTokenCap] = useState<string>(agent.leadConfig?.childTokenCap ? String(agent.leadConfig.childTokenCap) : '');
  const [saving, setSaving] = useState(false);
  const [confirmDemote, setConfirmDemote] = useState(false);
  const [parentAutoFromDept, setParentAutoFromDept] = useState<string | null>(null);
  const [deptAutoFromParent, setDeptAutoFromParent] = useState<string | null>(null);
  const [msg, setMsg] = useState<{ bad?: boolean; text: string } | null>(null);

  // Resync local draft state whenever external/department changes update this agent.
  useEffect(() => {
    setParentId(agent.parentId ?? '');
    setTier(agent.tier ?? 'member');
    setDepartmentId(agent.departmentId ?? '');
    setDefProvider(agent.leadConfig?.defaultChildProvider ?? '');
    setDefModel(agent.leadConfig?.defaultChildModel ?? '');
    setMaxConc(agent.leadConfig?.maxConcurrentChildren ? String(agent.leadConfig.maxConcurrentChildren) : '');
    setTokenCap(agent.leadConfig?.childTokenCap ? String(agent.leadConfig.childTokenCap) : '');
    setConfirmDemote(false);
    setParentAutoFromDept(null);
    setDeptAutoFromParent(null);
  }, [
    agent.id,
    agent.parentId,
    agent.tier,
    agent.departmentId,
    agent.leadConfig?.defaultChildProvider,
    agent.leadConfig?.defaultChildModel,
    agent.leadConfig?.maxConcurrentChildren,
    agent.leadConfig?.childTokenCap
  ]);

  if (agent.isGod) return null;

  const byId = Object.fromEntries(agents.map((a) => [a.id, a]));
  const descendants = descendantIdsOf(byId, agent.id);
  const subtreeMembers = agents.filter((cand) => isWithinSubtree(byId, agent.id, cand.id, departments));
  // Exclude self, archived/assistant agents, temps, AND descendants to prevent cycles or invalid parents.
  const parentCandidates = agents.filter(
    (cand) => cand.id !== agent.id && !cand.archived && !cand.isAssistant && cand.tier !== 'temp' && !descendants.has(cand.id)
  );
  const deptName = departmentId ? (departments.find((d) => d.id === departmentId)?.name ?? departmentId) : null;
  const ownedDepts = departments.filter((d) => d.leadId === agent.id);
  const isCurrentLead = agent.tier === 'lead' || ownedDepts.length > 0;
  const demotingLead = isCurrentLead && (
    tier !== 'lead'
    || (ownedDepts.length > 0 && !ownedDepts.some((d) => d.id === departmentId))
    || (ownedDepts.length > 0 && Boolean(parentId) && parentId !== godId && parentId !== (agent.parentId ?? ''))
  );
  const ownedDeptLabel = ownedDepts.map((d) => d.name).join(', ') || (agent.departmentId ?? t('orgRoster.leadBadge'));

  const save = async (confirmed = false) => {
    setMsg(null);
    if (demotingLead && !confirmed) {
      setConfirmDemote(true);
      return;
    }
    setConfirmDemote(false);
    let parsedMaxConc: number | undefined;
    if (maxConc.trim() !== '') {
      const n = Number(maxConc);
      if (!Number.isInteger(n) || n < 1 || n > 10) {
        setMsg({ bad: true, text: t('orgConfig.invalidMaxConc') });
        return;
      }
      parsedMaxConc = n;
    }
    let parsedTokenCap: number | undefined;
    if (tokenCap.trim() !== '') {
      const n = Number(tokenCap);
      if (!Number.isInteger(n) || n < 0) {
        setMsg({ bad: true, text: t('orgConfig.invalidTokenCap') });
        return;
      }
      if (n > 0) parsedTokenCap = n;
    }
    setSaving(true);
    try {
      const leadConfig: HiveLeadConfig | null = tier === 'lead'
        ? {
            ...(defProvider.trim() ? { defaultChildProvider: defProvider.trim() } : {}),
            ...(defModel.trim() ? { defaultChildModel: defModel.trim() } : {}),
            ...(parsedMaxConc !== undefined ? { maxConcurrentChildren: parsedMaxConc } : {}),
            ...(parsedTokenCap !== undefined ? { childTokenCap: parsedTokenCap } : {})
          }
        : null;
      const patch = {
        parentId: parentId || null,
        tier,
        departmentId: departmentId || null,
        leadConfig: leadConfig && Object.keys(leadConfig).length > 0 ? leadConfig : null
      };
      const res = await window.cth.hiveSetAgentOrg(agent.id, patch);
      if (!res.ok) {
        setMsg({ bad: true, text: res.error ?? t('orgConfig.saveFailed') });
        return;
      }
      useStore.getState().updateAgent(agent.id, {
        parentId: patch.parentId ?? undefined,
        tier: patch.tier,
        departmentId: patch.departmentId ?? undefined,
        leadConfig: patch.leadConfig ?? undefined
      });
      setMsg({ text: t('orgConfig.saved') });
      emitHiveRegistryChanged();
      onSaved();
    } finally {
      setSaving(false);
    }
  };

  return (
    <div style={{ borderTop: '1px solid var(--cth-ink-200)', paddingTop: 4 }}>
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        style={{
          border: 'none', background: 'transparent', padding: 0, cursor: 'pointer',
          display: 'flex', alignItems: 'center', gap: 6, width: '100%', textAlign: 'left',
          fontSize: 'var(--cth-text-xs)', color: 'var(--cth-ink-700)', fontFamily: 'var(--cth-font-label)'
        }}
      >
        <span>{open ? '▾' : '▸'}</span>
        <span>{t('orgConfig.sectionLabel')}</span>
        {tier === 'lead' && (
          <span style={{ padding: '0 4px', background: 'var(--cth-sky-light)', boxShadow: 'inset 0 0 0 1px var(--cth-sky)', fontSize: '10px', color: 'var(--cth-ink-900)' }}>
            {t('orgRoster.leadBadge')}
          </span>
        )}
        {deptName && <span style={{ color: 'var(--cth-ink-500)' }}>· {deptName}</span>}
        {!deptName && (parentId === godId || !parentId) && (
          <span style={{ color: 'var(--cth-ink-500)' }}>· {t('orgRoster.directReports')}</span>
        )}
        {subtreeMembers.length > 0 && (
          <span style={{ marginLeft: 'auto', fontFamily: 'var(--cth-font-mono)', color: 'var(--cth-ink-500)' }}>
            {t('orgRoster.memberCount', { count: subtreeMembers.length })}
          </span>
        )}
      </button>

      {open && (
        <div style={{ marginTop: 6, display: 'flex', flexDirection: 'column', gap: 6, padding: 6, background: 'var(--cth-cream-100)', boxShadow: 'inset 0 0 0 1px var(--cth-ink-200)' }}>
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
            <label style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
              <span style={LABEL_STYLE}>{t('orgConfig.tier')}</span>
              <select
                value={tier}
                onChange={(e) => { setTier(e.target.value as AgentTier); setConfirmDemote(false); }}
                style={INPUT_STYLE}
              >
                <option value="member">{t('orgConfig.tierMember')}</option>
                <option value="lead">{t('orgConfig.tierLead')}</option>
                <option value="temp">{t('orgConfig.tierTemp')}</option>
              </select>
            </label>
            <label style={{ display: 'flex', alignItems: 'center', gap: 4, flex: 1, minWidth: 130 }}>
              <span style={LABEL_STYLE}>{t('orgConfig.parent')}</span>
              <select
                value={parentId}
                onChange={(e) => {
                  const nextParent = e.target.value;
                  setParentId(nextParent);
                  setParentAutoFromDept(null);
                  setConfirmDemote(false);
                  if (!nextParent) {
                    if (deptAutoFromParent && departmentId === deptAutoFromParent) setDepartmentId('');
                    setDeptAutoFromParent(null);
                  } else if (!isCurrentLead && (!departmentId || departmentId === deptAutoFromParent)) {
                    const inferred = departments.find((d) => d.leadId === nextParent)?.id
                      || parentCandidates.find((p) => p.id === nextParent)?.departmentId
                      || '';
                    if (inferred) {
                      setDepartmentId(inferred);
                      setDeptAutoFromParent(inferred);
                    } else if (deptAutoFromParent) {
                      setDepartmentId('');
                      setDeptAutoFromParent(null);
                    }
                  }
                }}
                style={{ ...INPUT_STYLE, flex: 1 }}
              >
                <option value="">{t('orgConfig.bossDefault')}</option>
                {parentId && !parentCandidates.some((p) => p.id === parentId) && (
                  <option value={parentId}>{parentId}</option>
                )}
                {parentCandidates.map((p) => (
                  <option key={p.id} value={p.id}>{p.name}{p.isGod ? ' (BOSS)' : p.tier === 'lead' ? ' (Lead)' : ''}</option>
                ))}
              </select>
            </label>
            <label style={{ display: 'flex', alignItems: 'center', gap: 4, flex: 1, minWidth: 130 }}>
              <span style={LABEL_STYLE}>{t('orgConfig.department')}</span>
              <select
                value={departmentId}
                onChange={(e) => {
                  const nextDept = e.target.value;
                  setDepartmentId(nextDept);
                  setDeptAutoFromParent(null);
                  setConfirmDemote(false);
                  if (!isCurrentLead) {
                    const dept = departments.find((d) => d.id === nextDept);
                    const validLead = dept?.leadId && parentCandidates.some((p) => p.id === dept.leadId)
                      ? dept.leadId
                      : null;
                    if (!nextDept || !validLead) {
                      if (parentAutoFromDept && parentId === parentAutoFromDept) setParentId('');
                      setParentAutoFromDept(null);
                    } else if (!parentId || parentId === parentAutoFromDept || parentId === godId) {
                      setParentId(validLead);
                      setParentAutoFromDept(validLead);
                    }
                  }
                }}
                style={{ ...INPUT_STYLE, flex: 1 }}
              >
                <option value="">{t('orgConfig.noDepartment')}</option>
                {departmentId && !departments.some((d) => d.id === departmentId) && (
                  <option value={departmentId}>{departmentId}</option>
                )}
                {departments.map((d) => (
                  <option key={d.id} value={d.id}>{d.name}</option>
                ))}
              </select>
            </label>
          </div>

          {tier === 'lead' && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 5, paddingTop: 5, borderTop: '1px solid var(--cth-ink-200)' }}>
              <div style={LABEL_STYLE}>{t('orgConfig.leadDefaults')}</div>
              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                <select value={defProvider} onChange={(e) => setDefProvider(e.target.value)} style={INPUT_STYLE}>
                  {CHILD_PROVIDERS.map((p) => (
                    <option key={p || 'auto'} value={p}>{p || t('orgConfig.inheritDefault')}</option>
                  ))}
                </select>
                <input
                  type="text"
                  value={defModel}
                  onChange={(e) => setDefModel(e.target.value)}
                  placeholder={t('orgConfig.modelPlaceholder')}
                  style={{ ...INPUT_STYLE, flex: 1, minWidth: 130, fontFamily: 'var(--cth-font-mono)' }}
                />
                <input
                  type="number"
                  min={1}
                  max={10}
                  value={maxConc}
                  onChange={(e) => setMaxConc(e.target.value)}
                  placeholder={t('orgConfig.maxConcPlaceholder')}
                  title={t('orgConfig.maxConcHint')}
                  style={{ ...INPUT_STYLE, width: 92, fontFamily: 'var(--cth-font-mono)' }}
                />
                <input
                  type="number"
                  min={0}
                  step={10000}
                  value={tokenCap}
                  onChange={(e) => setTokenCap(e.target.value)}
                  placeholder={t('orgConfig.tokenCapPlaceholder')}
                  style={{ ...INPUT_STYLE, width: 108, fontFamily: 'var(--cth-font-mono)' }}
                />
              </div>
              {subtreeMembers.length > 0 && (
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4, paddingTop: 2 }}>
                  {subtreeMembers.map((m) => (
                    <button
                      key={m.id}
                      type="button"
                      onClick={() => select(m.id)}
                      style={{
                        border: 'none', padding: '1px 5px', cursor: 'pointer',
                        background: 'var(--cth-paper-100)', boxShadow: 'inset 0 0 0 1px var(--cth-ink-300)',
                        fontFamily: 'var(--cth-font-mono)', fontSize: '10px', color: 'var(--cth-ink-900)'
                      }}
                    >
                      {m.name} · {m.status}
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}

          {demotingLead && (
            <div style={{ padding: '4px 6px', background: 'var(--cth-lemon-light, var(--cth-paper-100))', boxShadow: 'inset 0 0 0 1px var(--cth-status-blocked)', fontSize: 'var(--cth-text-xs)', color: 'var(--cth-status-blocked)' }}>
              {t('orgConfig.demoteLeadWarn', { name: agent.name, dept: ownedDeptLabel, count: subtreeMembers.length })}
            </div>
          )}

          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
            {confirmDemote ? (
              <>
                <PixelButton size="sm" variant="primary" disabled={saving} onClick={() => { void save(true); }}>
                  {t('orgConfig.confirmDemoteBtn')}
                </PixelButton>
                <PixelButton size="sm" variant="ghost" disabled={saving} onClick={() => setConfirmDemote(false)}>
                  {t('common.cancel')}
                </PixelButton>
              </>
            ) : (
              <PixelButton size="sm" variant="secondary" disabled={saving} onClick={() => { void save(false); }}>
                {t('common.save')}
              </PixelButton>
            )}
            {msg && <span style={{ fontSize: 'var(--cth-text-xs)', color: msg.bad ? 'var(--cth-status-blocked)' : 'var(--cth-ink-700)' }}>{msg.text}</span>}
          </div>
        </div>
      )}
    </div>
  );
}

/** Department Manager bar for creating/editing/removing departments, managing members,
 *  and adopting inferred legacy groups. Keeps organization fields (name, lead, charter, members)
 *  front-and-center while folding optional single-repo hints into an Advanced section so
 *  multi-machine departments never look locked to one local path. */
export function DepartmentsManager({
  agents,
  departments,
  godId,
  onChanged,
  defaultOpen = false
}: {
  agents: Agent[];
  departments: HiveDepartment[];
  godId: string;
  onChanged: () => void;
  defaultOpen?: boolean;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(defaultOpen);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [leadId, setLeadId] = useState('');
  const [repoPath, setRepoPath] = useState('');
  const [baseBranch, setBaseBranch] = useState('');
  const [worktreePrefix, setWorktreePrefix] = useState('');
  const [writeScopes, setWriteScopes] = useState('');
  const [defProvider, setDefProvider] = useState('');
  const [defModel, setDefModel] = useState('');
  const [defMaxConc, setDefMaxConc] = useState('');
  const [defTokenCap, setDefTokenCap] = useState('');
  const [busy, setBusy] = useState(false);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [managingMembersDeptId, setManagingMembersDeptId] = useState<string | null>(null);
  const [selectedToAdd, setSelectedToAdd] = useState<Set<string>>(() => new Set());
  const [presetModalOpen, setPresetModalOpen] = useState(false);
  const [canaryModalOpen, setCanaryModalOpen] = useState(false);
  const [editingCanaryDept, setEditingCanaryDept] = useState<HiveDepartment | null>(null);
  const [msg, setMsg] = useState<{ bad?: boolean; text: string } | null>(null);
  const selectAgent = useStore((s) => s.select);

  const preview = departments.length === 0 ? buildOrgView(agents, [], godId) : null;
  const hasInferred = Boolean(preview?.usedInference && preview.departments.length > 0);
  const leadCandidates = agents.filter((a) => !a.isGod && !a.archived && !a.isAssistant && a.tier !== 'temp');
  const activeNonGod = agents.filter((a) => !a.isGod && !a.archived && !a.isAssistant && a.tier !== 'temp');

  const resetForm = () => {
    setEditingId(null);
    setAdding(false);
    setShowAdvanced(false);
    setName('');
    setDescription('');
    setLeadId('');
    setRepoPath('');
    setBaseBranch('');
    setWorktreePrefix('');
    setWriteScopes('');
    setDefProvider('');
    setDefModel('');
    setDefMaxConc('');
    setDefTokenCap('');
  };

  const beginEdit = (d: HiveDepartment) => {
    if (d.executionMode === 'rsi_canary' && d.rsiCanary) {
      setConfirmDeleteId(null);
      setManagingMembersDeptId(null);
      setEditingCanaryDept(d);
      setCanaryModalOpen(true);
      return;
    }
    setOpen(true);
    setAdding(true);
    setEditingId(d.id);
    setConfirmDeleteId(null);
    setManagingMembersDeptId(null);
    setName(d.name);
    setDescription(d.description ?? '');
    setLeadId(d.leadId ?? '');
    setRepoPath(d.repoPath ?? '');
    setBaseBranch(d.baseBranch ?? '');
    setWorktreePrefix(d.worktreePrefix ?? '');
    setWriteScopes((d.writeScopes ?? []).join(', '));
    setDefProvider(d.childDefaults?.defaultChildProvider ?? '');
    setDefModel(d.childDefaults?.defaultChildModel ?? '');
    setDefMaxConc(d.childDefaults?.maxConcurrentChildren ? String(d.childDefaults.maxConcurrentChildren) : '');
    setDefTokenCap(d.childDefaults?.childTokenCap ? String(d.childDefaults.childTokenCap) : '');
    setShowAdvanced(Boolean(
      d.repoPath || d.baseBranch || d.worktreePrefix || d.writeScopes?.length
      || d.childDefaults?.defaultChildProvider || d.childDefaults?.defaultChildModel
      || d.childDefaults?.maxConcurrentChildren || d.childDefaults?.childTokenCap
    ));
  };

  const toggleManageMembers = (deptId: string) => {
    setSelectedToAdd(new Set());
    setConfirmDeleteId(null);
    setManagingMembersDeptId((cur) => (cur === deptId ? null : deptId));
  };

  const addMembersToDept = async (dept: HiveDepartment) => {
    const ids = [...selectedToAdd];
    if (ids.length === 0) return;
    setBusy(true);
    setMsg(null);
    try {
      const targetParent = dept.leadId || godId;
      const failed: string[] = [];
      for (const id of ids) {
        const patch = { departmentId: dept.id, parentId: targetParent, tier: 'member' as const };
        const r = await window.cth.hiveSetAgentOrg(id, patch);
        if (r.ok) {
          useStore.getState().updateAgent(id, patch);
        } else {
          failed.push(id);
        }
      }
      setSelectedToAdd(new Set());
      setManagingMembersDeptId(null);
      emitHiveRegistryChanged();
      onChanged();
      if (failed.length > 0) {
        setMsg({ bad: true, text: t('orgConfig.partialSaveFailed', { count: failed.length }) });
      } else {
        setMsg({ text: t('orgConfig.membersAdded', { count: ids.length, dept: dept.name }) });
      }
    } finally {
      setBusy(false);
    }
  };

  const removeMemberFromDept = async (agentId: string) => {
    setBusy(true);
    setMsg(null);
    try {
      const patch = { departmentId: null, parentId: godId, tier: 'member' as const };
      const r = await window.cth.hiveSetAgentOrg(agentId, patch);
      if (!r.ok) {
        setMsg({ bad: true, text: r.error ?? t('orgConfig.saveFailed') });
        return;
      }
      useStore.getState().updateAgent(agentId, { departmentId: undefined, parentId: godId, tier: 'member' });
      emitHiveRegistryChanged();
      onChanged();
    } finally {
      setBusy(false);
    }
  };

  const saveDepartment = async () => {
    const trimmed = name.trim();
    if (!trimmed) return;
    setMsg(null);
    let parsedMaxConc: number | undefined;
    if (defMaxConc.trim() !== '') {
      const n = Number(defMaxConc);
      if (!Number.isInteger(n) || n < 1 || n > 10) {
        setMsg({ bad: true, text: t('orgConfig.invalidMaxConc') });
        return;
      }
      parsedMaxConc = n;
    }
    let parsedTokenCap: number | undefined;
    if (defTokenCap.trim() !== '') {
      const n = Number(defTokenCap);
      if (!Number.isInteger(n) || n < 0) {
        setMsg({ bad: true, text: t('orgConfig.invalidTokenCap') });
        return;
      }
      if (n > 0) parsedTokenCap = n;
    }
    const childDefaults: HiveLeadConfig = {
      ...(defProvider.trim() ? { defaultChildProvider: defProvider.trim() } : {}),
      ...(defModel.trim() ? { defaultChildModel: defModel.trim() } : {}),
      ...(parsedMaxConc !== undefined ? { maxConcurrentChildren: parsedMaxConc } : {}),
      ...(parsedTokenCap !== undefined ? { childTokenCap: parsedTokenCap } : {})
    };
    setBusy(true);
    try {
      const existing = editingId ? departments.find((d) => d.id === editingId) : undefined;
      const baseId = editingId ?? slugifyDept(trimmed);
      const id = existing
        ? existing.id
        : (departments.some((d) => d.id === baseId) ? `${baseId}-${Date.now().toString(36).slice(-3)}` : baseId);
      const next: HiveDepartment = {
        id,
        name: trimmed,
        ...(description.trim() ? { description: description.trim() } : {}),
        ...(leadId ? { leadId } : {}),
        ...(repoPath.trim() ? { repoPath: repoPath.trim() } : {}),
        ...(existing?.repoPaths?.length ? { repoPaths: existing.repoPaths } : {}),
        ...(existing?.presetId ? { presetId: existing.presetId } : {}),
        ...(existing?.presetTier ? { presetTier: existing.presetTier } : {}),
        ...(existing?.executionMode ? { executionMode: existing.executionMode } : {}),
        ...(existing?.rsiCanary ? { rsiCanary: existing.rsiCanary } : {}),
        ...(baseBranch.trim() ? { baseBranch: baseBranch.trim() } : {}),
        ...(worktreePrefix.trim() ? { worktreePrefix: worktreePrefix.trim() } : {}),
        ...(writeScopes.trim() ? { writeScopes: writeScopes.split(',').map((s) => s.trim()).filter(Boolean) } : {}),
        ...(Object.keys(childDefaults).length > 0 ? { childDefaults } : {})
      };
      const nextList = existing
        ? departments.map((d) => (d.id === existing.id ? next : d))
        : [...departments, next];
      const res = await window.cth.hiveSaveDepartments(nextList);
      if (!res.ok) {
        setMsg({ bad: true, text: res.error ?? t('orgConfig.saveFailed') });
        return;
      }
      let orgErr: string | null = null;
      if (next.leadId) {
        const existingLead = agents.find((a) => a.id === next.leadId);
        // Preserve multi-department lead assignments and nested sub-lead parents instead of clobbering them.
        const leadPatch: { tier: AgentTier; departmentId?: string; parentId?: string } = { tier: 'lead' };
        if (!existingLead?.departmentId) leadPatch.departmentId = next.id;
        if (!existingLead?.parentId) leadPatch.parentId = godId;
        const orgRes = await window.cth.hiveSetAgentOrg(next.leadId, leadPatch);
        if (orgRes.ok) {
          useStore.getState().updateAgent(next.leadId, leadPatch);
        } else {
          orgErr = orgRes.error ?? t('orgConfig.saveFailed');
        }
      }
      emitHiveRegistryChanged();
      onChanged();
      if (orgErr) {
        setMsg({ bad: true, text: orgErr });
        return;
      }
      resetForm();
      setMsg({ text: t('orgConfig.deptSaved') });
    } finally {
      setBusy(false);
    }
  };

  const removeDepartment = async (deptId: string) => {
    setBusy(true);
    setMsg(null);
    try {
      const res = await window.cth.hiveSaveDepartments(departments.filter((d) => d.id !== deptId));
      if (!res.ok) {
        setMsg({ bad: true, text: res.error ?? t('orgConfig.saveFailed') });
        return;
      }
      // Clear local Zustand copies immediately so the removed dept doesn't briefly resurrect.
      for (const a of useStore.getState().agents) {
        if (a.departmentId === deptId) {
          useStore.getState().updateAgent(a.id, { departmentId: undefined });
        }
      }
      if (editingId === deptId) resetForm();
      setConfirmDeleteId(null);
      if (managingMembersDeptId === deptId) setManagingMembersDeptId(null);
      emitHiveRegistryChanged();
      onChanged();
    } finally {
      setBusy(false);
    }
  };

  const adoptInferred = async () => {
    if (!preview?.departments.length) return;
    setBusy(true);
    setMsg(null);
    try {
      const usedIds = new Set<string>();
      const nextDepts: HiveDepartment[] = [];
      const pendingOrgUpdates: Array<{ id: string; patch: { tier?: AgentTier; departmentId: string; parentId: string } }> = [];

      for (const d of preview.departments) {
        let cleanId = slugifyDept(d.lead ? d.lead.id : d.name);
        let n = 2;
        while (usedIds.has(cleanId)) {
          cleanId = `${slugifyDept(d.lead ? d.lead.id : d.name)}-${n++}`;
        }
        usedIds.add(cleanId);
        nextDepts.push({
          id: cleanId,
          name: d.name,
          ...(d.lead ? { leadId: d.lead.id } : {})
        });
        if (d.lead) {
          pendingOrgUpdates.push({ id: d.lead.id, patch: { tier: 'lead', departmentId: cleanId, parentId: godId } });
        }
        for (const m of d.members) {
          pendingOrgUpdates.push({
            id: m.id,
            patch: { departmentId: cleanId, parentId: d.lead ? d.lead.id : godId }
          });
        }
      }

      const saveRes = await window.cth.hiveSaveDepartments(nextDepts);
      if (!saveRes.ok) {
        setMsg({ bad: true, text: saveRes.error ?? t('orgConfig.saveFailed') });
        return;
      }
      const failedIds: string[] = [];
      for (const u of pendingOrgUpdates) {
        const r = await window.cth.hiveSetAgentOrg(u.id, u.patch);
        if (r.ok) {
          useStore.getState().updateAgent(u.id, u.patch);
        } else {
          failedIds.push(u.id);
        }
      }
      emitHiveRegistryChanged();
      onChanged();
      if (failedIds.length > 0) {
        setMsg({ bad: true, text: t('orgConfig.partialSaveFailed', { count: failedIds.length }) });
        return;
      }
      setMsg({ text: t('orgConfig.adopted') });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div style={{ marginBottom: 8, padding: 8, background: 'var(--cth-cream-100)', boxShadow: 'inset 0 0 0 1px var(--cth-ink-300)' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          style={{
            border: 'none', background: 'transparent', padding: 0, cursor: 'pointer', flex: 1, textAlign: 'left',
            fontFamily: 'var(--cth-font-label)', fontSize: 'var(--cth-text-xs)', color: 'var(--cth-ink-900)',
            display: 'flex', alignItems: 'center', gap: 5
          }}
        >
          <span>{open ? '▾' : '▸'}</span>
          <span>{t('orgConfig.departmentsTitle')} ({departments.length})</span>
        </button>
        {hasInferred && (
          <PixelButton size="sm" variant="secondary" disabled={busy} onClick={() => { void adoptInferred(); }}>
            {t('orgConfig.adoptPreview')}
          </PixelButton>
        )}
        <PixelButton size="sm" variant="primary" disabled={busy} onClick={() => setPresetModalOpen(true)}>
          ✦ {t('teamPresets.openBtn')}
        </PixelButton>
        <PixelButton size="sm" variant="secondary" disabled={busy} onClick={() => { setEditingCanaryDept(null); setCanaryModalOpen(true); }}>
          ⚗ {t('rsiCanary.openBtn')}
        </PixelButton>
        <PixelButton size="sm" variant="secondary" disabled={busy} onClick={() => { if (adding) resetForm(); else { setOpen(true); setAdding(true); } }}>
          {adding ? t('common.cancel') : t('orgConfig.addDept')}
        </PixelButton>
      </div>

      <RsiCanaryDeptModal
        open={canaryModalOpen}
        agents={agents}
        departments={departments}
        godId={godId}
        editDept={editingCanaryDept}
        onClose={() => { setCanaryModalOpen(false); setEditingCanaryDept(null); }}
        onCreated={(dept) => {
          setMsg({ text: editingCanaryDept ? t('orgConfig.deptSaved') : t('rsiCanary.createdNotice', { name: dept.name }) });
          emitHiveRegistryChanged();
          onChanged();
        }}
      />

      <TeamPresetModal
        open={presetModalOpen}
        onClose={() => setPresetModalOpen(false)}
        onLaunched={(res) => {
          setMsg({ text: t('teamPresets.launchedNotice', { name: res.architectName || res.architectId || 'Architect' }) });
          emitHiveRegistryChanged();
          onChanged();
          if (res.architectId) {
            setTimeout(() => { selectAgent(res.architectId!); }, 150);
          }
        }}
      />

      {open && (
        <div style={{ marginTop: 8, display: 'flex', flexDirection: 'column', gap: 8 }}>
          {departments.length === 0 && !adding && (
            <div style={{ fontSize: 'var(--cth-text-xs)', color: 'var(--cth-ink-500)' }}>
              {t('orgConfig.noDepartmentsYet')}
            </div>
          )}
          {departments.map((d) => {
            const lead = d.leadId ? agents.find((a) => a.id === d.leadId)?.name ?? d.leadId : '—';
            const deptMembers = activeNonGod.filter((a) => a.departmentId === d.id || a.id === d.leadId);
            const nonLeadMembers = deptMembers.filter((a) => a.id !== d.leadId);
            const defBits = [
              d.childDefaults?.defaultChildProvider,
              d.childDefaults?.defaultChildModel,
              d.childDefaults?.maxConcurrentChildren ? `max ${d.childDefaults.maxConcurrentChildren}` : '',
              d.childDefaults?.childTokenCap ? `cap ${d.childDefaults.childTokenCap}` : ''
            ].filter(Boolean).join('/');
            const meta = [d.description, d.writeScopes?.join(', '), defBits].filter(Boolean).join(' · ');
            const confirmingDelete = confirmDeleteId === d.id;
            const managingMembers = managingMembersDeptId === d.id;
            // Candidates to add: active non-god agents not already in this department, direct reports first.
            const addCandidates = activeNonGod
              .filter((a) => a.departmentId !== d.id && a.id !== d.leadId)
              .sort((a, b) => Number(Boolean(a.departmentId)) - Number(Boolean(b.departmentId)));
            return (
              <div key={d.id} style={{ display: 'flex', flexDirection: 'column', gap: 6, padding: '8px 10px', background: 'var(--cth-paper-100)', boxShadow: confirmingDelete ? 'inset 0 0 0 1px var(--cth-status-blocked)' : 'inset 0 0 0 1px var(--cth-ink-200)' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                  <span style={{ fontFamily: 'var(--cth-font-label)', fontSize: 'var(--cth-text-sm)', color: 'var(--cth-ink-900)' }}>{d.name}</span>
                  <span style={{ padding: '1px 5px', background: 'var(--cth-sky-light)', boxShadow: 'inset 0 0 0 1px var(--cth-sky)', fontSize: '10px', color: 'var(--cth-ink-900)' }}>
                    {t('orgRoster.leadBadge')}: {lead}
                  </span>
                  <span style={{ fontFamily: 'var(--cth-font-mono)', fontSize: '10px', color: 'var(--cth-ink-500)' }}>
                    {t('orgRoster.memberCount', { count: nonLeadMembers.length })}
                  </span>
                  {d.executionMode === 'rsi_canary' && (
                    <span style={{ padding: '1px 5px', background: 'var(--cth-lilac)', boxShadow: 'inset 0 0 0 1px var(--cth-ink-400)', fontSize: '10px', fontFamily: 'var(--cth-font-mono)', color: 'var(--cth-ink-900)' }}>
                      ⚗ rsi_canary{d.rsiCanary?.autonomyLevel ? `·${d.rsiCanary.autonomyLevel}` : ''}
                    </span>
                  )}
                  {d.presetId && (
                    <span style={{ padding: '1px 5px', background: 'var(--cth-lemon)', boxShadow: 'inset 0 0 0 1px var(--cth-ink-300)', fontSize: '10px', fontFamily: 'var(--cth-font-mono)', color: 'var(--cth-ink-900)' }}>
                      {d.presetId}{d.presetTier ? `·${d.presetTier}` : ''}
                    </span>
                  )}
                  {d.repoPaths && d.repoPaths.length > 0 && (
                    <span
                      title={d.repoPaths.join('\n')}
                      style={{ padding: '1px 5px', background: 'var(--cth-cream-100)', boxShadow: 'inset 0 0 0 1px var(--cth-ink-200)', fontSize: '10px', fontFamily: 'var(--cth-font-mono)', color: 'var(--cth-ink-600)' }}
                    >
                      {d.repoPaths.length === 1
                        ? d.repoPaths[0].replace(/\\/g, '/').split('/').filter(Boolean).pop()
                        : t('teamPresets.repoCountBadge', { count: d.repoPaths.length })}
                    </span>
                  )}
                  {meta && <span style={{ fontSize: '10px', color: 'var(--cth-ink-500)', flex: 1, minWidth: 100, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{meta}</span>}
                  <div style={{ marginLeft: 'auto', display: 'flex', alignItems: 'center', gap: 8 }}>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => toggleManageMembers(d.id)}
                      style={{ border: 'none', background: 'transparent', cursor: 'pointer', color: managingMembers ? 'var(--cth-ink-900)' : 'var(--cth-ink-700)', fontSize: '10px', fontFamily: 'var(--cth-font-label)', textDecoration: managingMembers ? 'underline' : 'none' }}
                    >
                      {managingMembers ? t('common.cancel') : t('orgConfig.manageMembers')}
                    </button>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => beginEdit(d)}
                      style={{ border: 'none', background: 'transparent', cursor: 'pointer', color: 'var(--cth-ink-700)', fontSize: '10px', fontFamily: 'var(--cth-font-label)' }}
                    >
                      {t('orgConfig.editDept')}
                    </button>
                    <button
                      type="button"
                      disabled={busy}
                      title={t('orgConfig.deleteDept')}
                      onClick={() => { setManagingMembersDeptId(null); setConfirmDeleteId(confirmingDelete ? null : d.id); }}
                      style={{ border: 'none', background: 'transparent', cursor: 'pointer', color: confirmingDelete ? 'var(--cth-status-blocked)' : 'var(--cth-ink-500)', fontSize: 'var(--cth-text-xs)' }}
                    >
                      ✕
                    </button>
                  </div>
                </div>

                {/* Live member chips with local/remote indicator and one-click unassign */}
                {nonLeadMembers.length > 0 && (
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
                    {nonLeadMembers.map((m) => (
                      <span
                        key={m.id}
                        style={{
                          display: 'inline-flex', alignItems: 'center', gap: 4,
                          padding: '2px 6px', background: 'var(--cth-cream-100)',
                          boxShadow: 'inset 0 0 0 1px var(--cth-ink-200)',
                          fontSize: '10px', color: 'var(--cth-ink-900)'
                        }}
                      >
                        <span>{m.name}</span>
                        {m.remoteMachineId && (
                          <span style={{ color: 'var(--cth-ink-500)', fontFamily: 'var(--cth-font-mono)' }}>
                            [{m.remoteMachineName || t('remoteMachines.targetRemote')}]
                          </span>
                        )}
                        <button
                          type="button"
                          disabled={busy}
                          title={t('orgConfig.removeFromDept')}
                          onClick={() => { void removeMemberFromDept(m.id); }}
                          style={{ border: 'none', background: 'transparent', padding: 0, cursor: 'pointer', color: 'var(--cth-ink-500)', fontSize: '10px', lineHeight: 1 }}
                        >
                          ×
                        </button>
                      </span>
                    ))}
                  </div>
                )}

                {/* Batch-add member picker */}
                {managingMembers && (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 6, padding: 8, background: 'var(--cth-cream-100)', boxShadow: 'inset 0 0 0 1px var(--cth-ink-300)' }}>
                    <div style={LABEL_STYLE}>{t('orgConfig.addMembersTitle', { dept: d.name })}</div>
                    {addCandidates.length === 0 ? (
                      <div style={{ fontSize: 'var(--cth-text-xs)', color: 'var(--cth-ink-500)' }}>{t('orgConfig.noMembersToAdd')}</div>
                    ) : (
                      <>
                        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, maxHeight: 160, overflowY: 'auto' }}>
                          {addCandidates.map((cand) => {
                            const leadsOther = departments.some((od) => od.id !== d.id && od.leadId === cand.id);
                            const checked = selectedToAdd.has(cand.id);
                            const currentDeptName = cand.departmentId
                              ? (departments.find((od) => od.id === cand.departmentId)?.name ?? cand.departmentId)
                              : null;
                            return (
                              <label
                                key={cand.id}
                                style={{
                                  display: 'inline-flex', alignItems: 'center', gap: 5,
                                  padding: '3px 7px', cursor: leadsOther ? 'not-allowed' : 'pointer',
                                  opacity: leadsOther ? 0.5 : 1,
                                  background: checked ? 'var(--cth-sky-light)' : 'var(--cth-paper-100)',
                                  boxShadow: checked ? 'inset 0 0 0 1px var(--cth-sky)' : 'inset 0 0 0 1px var(--cth-ink-200)',
                                  fontSize: 'var(--cth-text-xs)', color: 'var(--cth-ink-900)'
                                }}
                              >
                                <input
                                  type="checkbox"
                                  disabled={leadsOther || busy}
                                  checked={checked}
                                  onChange={(e) => {
                                    setSelectedToAdd((prev) => {
                                      const nextSet = new Set(prev);
                                      if (e.target.checked) nextSet.add(cand.id);
                                      else nextSet.delete(cand.id);
                                      return nextSet;
                                    });
                                  }}
                                />
                                <span>{cand.name}</span>
                                {cand.remoteMachineId && (
                                  <span style={{ fontSize: '10px', color: 'var(--cth-ink-500)', fontFamily: 'var(--cth-font-mono)' }}>
                                    [{cand.remoteMachineName || t('remoteMachines.targetRemote')}]
                                  </span>
                                )}
                                {currentDeptName && (
                                  <span style={{ fontSize: '10px', color: 'var(--cth-ink-500)' }}>
                                    ({leadsOther ? t('orgConfig.otherDeptLead') : currentDeptName})
                                  </span>
                                )}
                              </label>
                            );
                          })}
                        </div>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                          <PixelButton size="sm" variant="primary" disabled={busy || selectedToAdd.size === 0} onClick={() => { void addMembersToDept(d); }}>
                            {t('orgConfig.addSelectedBtn', { count: selectedToAdd.size })}
                          </PixelButton>
                          <PixelButton size="sm" variant="ghost" disabled={busy} onClick={() => setManagingMembersDeptId(null)}>
                            {t('common.cancel')}
                          </PixelButton>
                        </div>
                      </>
                    )}
                  </div>
                )}

                {confirmingDelete && (
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', paddingTop: 4, borderTop: '1px solid var(--cth-ink-200)' }}>
                    <span style={{ fontSize: 'var(--cth-text-xs)', color: 'var(--cth-status-blocked)', flex: 1, minWidth: 160 }}>
                      {t('orgConfig.confirmDeleteDept', { name: d.name, count: deptMembers.length })}
                    </span>
                    <PixelButton size="sm" variant="primary" disabled={busy} onClick={() => { void removeDepartment(d.id); }}>
                      {t('orgConfig.confirmDeleteBtn')}
                    </PixelButton>
                    <PixelButton size="sm" variant="ghost" disabled={busy} onClick={() => setConfirmDeleteId(null)}>
                      {t('common.cancel')}
                    </PixelButton>
                  </div>
                )}
              </div>
            );
          })}

          {adding && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8, padding: 8, background: 'var(--cth-paper-100)', boxShadow: 'inset 0 0 0 1px var(--cth-ink-300)' }}>
              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                <input type="text" value={name} onChange={(e) => setName(e.target.value)} placeholder={t('orgConfig.deptNamePlaceholder')} style={{ ...INPUT_STYLE, flex: 1, minWidth: 140 }} />
                <select value={leadId} onChange={(e) => setLeadId(e.target.value)} style={{ ...INPUT_STYLE, minWidth: 140 }}>
                  <option value="">{t('orgConfig.pickLead')}</option>
                  {leadId && !leadCandidates.some((a) => a.id === leadId) && (
                    <option value={leadId}>{leadId}</option>
                  )}
                  {leadCandidates.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
                </select>
              </div>
              <input
                type="text"
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                placeholder={t('orgConfig.deptDescPlaceholder')}
                style={INPUT_STYLE}
              />

              <div style={{ borderTop: '1px solid var(--cth-ink-200)', paddingTop: 6 }}>
                <button
                  type="button"
                  onClick={() => setShowAdvanced((v) => !v)}
                  style={{
                    border: 'none', background: 'transparent', padding: 0, cursor: 'pointer',
                    fontFamily: 'var(--cth-font-label)', fontSize: '10px', color: 'var(--cth-ink-600)',
                    display: 'flex', alignItems: 'center', gap: 4
                  }}
                >
                  <span>{showAdvanced ? '▾' : '▸'}</span>
                  <span>{t('orgConfig.advancedToggle')}</span>
                </button>
                {showAdvanced && (
                  <div style={{ marginTop: 6, display: 'flex', flexDirection: 'column', gap: 6 }}>
                    <div style={{ fontSize: '10px', color: 'var(--cth-ink-500)', lineHeight: '14px' }}>
                      {t('orgConfig.crossMachineHint')}
                    </div>
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                      <div style={LABEL_STYLE}>{t('orgConfig.deptDefaults')}</div>
                      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                        <select value={defProvider} onChange={(e) => setDefProvider(e.target.value)} style={INPUT_STYLE}>
                          {CHILD_PROVIDERS.map((p) => (
                            <option key={p || 'auto'} value={p}>{p || t('orgConfig.inheritDefault')}</option>
                          ))}
                        </select>
                        <input
                          type="text"
                          value={defModel}
                          onChange={(e) => setDefModel(e.target.value)}
                          placeholder={t('orgConfig.modelPlaceholder')}
                          style={{ ...INPUT_STYLE, flex: 1, minWidth: 120, fontFamily: 'var(--cth-font-mono)' }}
                        />
                        <input
                          type="number"
                          min={1}
                          max={10}
                          value={defMaxConc}
                          onChange={(e) => setDefMaxConc(e.target.value)}
                          placeholder={t('orgConfig.maxConcPlaceholder')}
                          title={t('orgConfig.maxConcHint')}
                          style={{ ...INPUT_STYLE, width: 90, fontFamily: 'var(--cth-font-mono)' }}
                        />
                        <input
                          type="number"
                          min={0}
                          step={10000}
                          value={defTokenCap}
                          onChange={(e) => setDefTokenCap(e.target.value)}
                          placeholder={t('orgConfig.tokenCapPlaceholder')}
                          style={{ ...INPUT_STYLE, width: 106, fontFamily: 'var(--cth-font-mono)' }}
                        />
                      </div>
                    </div>
                    <input type="text" value={writeScopes} onChange={(e) => setWriteScopes(e.target.value)} placeholder={t('orgConfig.writeScopesPlaceholder')} style={{ ...INPUT_STYLE, fontFamily: 'var(--cth-font-mono)' }} />
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                      <div style={LABEL_STYLE}>{t('orgConfig.singleRepoHintsLabel')}</div>
                      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                        <input type="text" value={repoPath} onChange={(e) => setRepoPath(e.target.value)} placeholder={t('orgConfig.repoPlaceholder')} style={{ ...INPUT_STYLE, flex: 1, minWidth: 140, fontFamily: 'var(--cth-font-mono)' }} />
                        <input type="text" value={baseBranch} onChange={(e) => setBaseBranch(e.target.value)} placeholder="develop / main" style={{ ...INPUT_STYLE, width: 108, fontFamily: 'var(--cth-font-mono)' }} />
                        <input type="text" value={worktreePrefix} onChange={(e) => setWorktreePrefix(e.target.value)} placeholder="dev-" style={{ ...INPUT_STYLE, width: 76, fontFamily: 'var(--cth-font-mono)' }} />
                      </div>
                    </div>
                  </div>
                )}
              </div>

              <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <PixelButton size="sm" variant="primary" disabled={busy || !name.trim()} onClick={() => { void saveDepartment(); }}>
                  {t('common.save')}
                </PixelButton>
                <PixelButton size="sm" variant="ghost" disabled={busy} onClick={resetForm}>
                  {t('common.cancel')}
                </PixelButton>
                {msg && <span style={{ fontSize: 'var(--cth-text-xs)', color: msg.bad ? 'var(--cth-status-blocked)' : 'var(--cth-ink-700)' }}>{msg.text}</span>}
              </div>
            </div>
          )}
          {!adding && msg && <div style={{ fontSize: 'var(--cth-text-xs)', color: msg.bad ? 'var(--cth-status-blocked)' : 'var(--cth-ink-700)' }}>{msg.text}</div>}
        </div>
      )}
    </div>
  );
}

/** Dedicated Organization Management tab (Departments + Direct Reports quick-assign). */
export function OrgManagementTab() {
  const { t } = useTranslation();
  const agents = useStore((s) => s.agents);
  const [departments, setDepartments] = useState<HiveDepartment[]>([]);
  const [godId, setGodId] = useState<string>('god');
  const [busyId, setBusyId] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);

  const reload = () => {
    window.cth.hiveRegistry?.().then((reg) => {
      if (!reg) return;
      setDepartments(Array.isArray(reg.departments) ? reg.departments : []);
      if (reg.godId) setGodId(reg.godId);
    }).catch(() => { /* ignore */ });
  };

  useEffect(() => {
    reload();
    const onChanged = () => reload();
    window.addEventListener(REGISTRY_CHANGED_EVENT, onChanged);
    return () => window.removeEventListener(REGISTRY_CHANGED_EVENT, onChanged);
  }, []);

  const directReports = agents.filter(
    (a) => !a.isGod && !a.archived && !a.isAssistant && a.tier !== 'temp'
      && !a.departmentId
      && !departments.some((d) => d.leadId === a.id)
  );

  const quickAssign = async (agent: Agent, nextDeptId: string) => {
    if (!nextDeptId) return;
    const dept = departments.find((d) => d.id === nextDeptId);
    if (!dept) return;
    setBusyId(agent.id);
    setErr(null);
    try {
      const patch = {
        departmentId: dept.id,
        parentId: dept.leadId || godId,
        tier: 'member' as const
      };
      const res = await window.cth.hiveSetAgentOrg(agent.id, patch);
      if (!res.ok) {
        setErr(res.error ?? t('orgConfig.saveFailed'));
        return;
      }
      useStore.getState().updateAgent(agent.id, patch);
      emitHiveRegistryChanged();
      reload();
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div style={{ flex: 1, minHeight: 0, overflowY: 'auto', padding: 10, display: 'flex', flexDirection: 'column', gap: 10 }}>
      <DepartmentsManager
        agents={agents}
        departments={departments}
        godId={godId}
        onChanged={reload}
        defaultOpen
      />

      <div style={{ padding: 8, background: 'var(--cth-cream-100)', boxShadow: 'inset 0 0 0 1px var(--cth-ink-300)', display: 'flex', flexDirection: 'column', gap: 6 }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
          <span style={{ fontFamily: 'var(--cth-font-label)', fontSize: 'var(--cth-text-xs)', color: 'var(--cth-ink-900)' }}>
            {t('orgConfig.unassignedTitle')} ({directReports.length})
          </span>
          <span style={{ fontSize: '10px', color: 'var(--cth-ink-500)' }}>
            {t('orgConfig.unassignedHint')}
          </span>
        </div>

        {err && <div style={{ fontSize: 'var(--cth-text-xs)', color: 'var(--cth-status-blocked)' }}>{err}</div>}

        {directReports.length === 0 ? (
          <div style={{ fontSize: 'var(--cth-text-xs)', color: 'var(--cth-ink-500)', padding: '4px 0' }}>
            {t('orgConfig.allAssigned')}
          </div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
            {directReports.map((a) => (
              <div
                key={a.id}
                style={{
                  display: 'flex', alignItems: 'center', gap: 8, padding: '5px 8px',
                  background: 'var(--cth-paper-100)', boxShadow: 'inset 0 0 0 1px var(--cth-ink-200)',
                  flexWrap: 'wrap'
                }}
              >
                <span style={{ fontFamily: 'var(--cth-font-label)', fontSize: 'var(--cth-text-xs)', color: 'var(--cth-ink-900)', minWidth: 110 }}>
                  {a.name}
                </span>
                <span style={{ padding: '1px 5px', background: a.remoteMachineId ? 'var(--cth-sky-light)' : 'var(--cth-cream-200)', fontSize: '10px', color: 'var(--cth-ink-700)', fontFamily: 'var(--cth-font-mono)' }}>
                  {a.remoteMachineId ? (a.remoteMachineName || t('remoteMachines.targetRemote')) : t('remoteMachines.targetLocal')}
                </span>
                <span style={{ fontFamily: 'var(--cth-font-mono)', fontSize: '10px', color: 'var(--cth-ink-500)', flex: 1, minWidth: 120, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  {a.cwd}
                </span>
                {departments.length > 0 && (
                  <select
                    value=""
                    disabled={busyId === a.id}
                    onChange={(e) => { void quickAssign(a, e.target.value); }}
                    style={{ ...INPUT_STYLE, minWidth: 140 }}
                  >
                    <option value="">{t('orgConfig.moveToDeptPlaceholder')}</option>
                    {departments.map((d) => (
                      <option key={d.id} value={d.id}>{d.name}</option>
                    ))}
                  </select>
                )}
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
