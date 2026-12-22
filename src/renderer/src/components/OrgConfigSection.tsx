import { useEffect, useState, type CSSProperties } from 'react';
import { useTranslation } from 'react-i18next';
import { useStore, type Agent } from '@/store/store';
import { PixelButton } from './PixelButton';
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
  // Exclude self AND descendants to prevent creating parentId cycles in the UI.
  const parentCandidates = agents.filter((cand) => cand.id !== agent.id && cand.tier !== 'temp' && !descendants.has(cand.id));
  const deptName = departmentId ? (departments.find((d) => d.id === departmentId)?.name ?? departmentId) : null;

  const save = async () => {
    setMsg(null);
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
              <select value={tier} onChange={(e) => setTier(e.target.value as AgentTier)} style={INPUT_STYLE}>
                <option value="member">{t('orgConfig.tierMember')}</option>
                <option value="lead">{t('orgConfig.tierLead')}</option>
                <option value="temp">{t('orgConfig.tierTemp')}</option>
              </select>
            </label>
            <label style={{ display: 'flex', alignItems: 'center', gap: 4, flex: 1, minWidth: 130 }}>
              <span style={LABEL_STYLE}>{t('orgConfig.parent')}</span>
              <select value={parentId} onChange={(e) => setParentId(e.target.value)} style={{ ...INPUT_STYLE, flex: 1 }}>
                <option value="">{t('orgConfig.bossDefault')}</option>
                {parentId && !parentCandidates.some((p) => p.id === parentId) && (
                  <option value={parentId}>{parentId}</option>
                )}
                {parentCandidates.map((p) => (
                  <option key={p.id} value={p.id}>{p.name}{p.isGod ? ' (BOSS)' : ''}</option>
                ))}
              </select>
            </label>
            <label style={{ display: 'flex', alignItems: 'center', gap: 4, flex: 1, minWidth: 130 }}>
              <span style={LABEL_STYLE}>{t('orgConfig.department')}</span>
              <select value={departmentId} onChange={(e) => setDepartmentId(e.target.value)} style={{ ...INPUT_STYLE, flex: 1 }}>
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

          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <PixelButton size="sm" variant="secondary" disabled={saving} onClick={() => { void save(); }}>
              {t('common.save')}
            </PixelButton>
            {msg && <span style={{ fontSize: 'var(--cth-text-xs)', color: msg.bad ? 'var(--cth-status-blocked)' : 'var(--cth-ink-700)' }}>{msg.text}</span>}
          </div>
        </div>
      )}
    </div>
  );
}

/** Department Manager bar for creating/editing/removing departments and adopting inferred legacy groups. */
export function DepartmentsManager({
  agents,
  departments,
  godId,
  onChanged
}: {
  agents: Agent[];
  departments: HiveDepartment[];
  godId: string;
  onChanged: () => void;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState('');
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
  const [msg, setMsg] = useState<{ bad?: boolean; text: string } | null>(null);

  const preview = departments.length === 0 ? buildOrgView(agents, [], godId) : null;
  const hasInferred = Boolean(preview?.usedInference && preview.departments.length > 0);
  const leadCandidates = agents.filter((a) => !a.isGod && a.tier !== 'temp');

  const resetForm = () => {
    setEditingId(null);
    setAdding(false);
    setName('');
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
    setOpen(true);
    setAdding(true);
    setEditingId(d.id);
    setName(d.name);
    setLeadId(d.leadId ?? '');
    setRepoPath(d.repoPath ?? '');
    setBaseBranch(d.baseBranch ?? '');
    setWorktreePrefix(d.worktreePrefix ?? '');
    setWriteScopes((d.writeScopes ?? []).join(', '));
    setDefProvider(d.childDefaults?.defaultChildProvider ?? '');
    setDefModel(d.childDefaults?.defaultChildModel ?? '');
    setDefMaxConc(d.childDefaults?.maxConcurrentChildren ? String(d.childDefaults.maxConcurrentChildren) : '');
    setDefTokenCap(d.childDefaults?.childTokenCap ? String(d.childDefaults.childTokenCap) : '');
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
        ...(leadId ? { leadId } : {}),
        ...(repoPath.trim() ? { repoPath: repoPath.trim() } : {}),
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
          ...(d.lead ? { leadId: d.lead.id } : {}),
          ...(d.repoPath ? { repoPath: d.repoPath } : {})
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
    <div style={{ marginBottom: 8, padding: 6, background: 'var(--cth-cream-100)', boxShadow: 'inset 0 0 0 1px var(--cth-ink-300)' }}>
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
        <PixelButton size="sm" variant="secondary" disabled={busy} onClick={() => { if (adding) resetForm(); else { setOpen(true); setAdding(true); } }}>
          {adding ? t('common.cancel') : t('orgConfig.addDept')}
        </PixelButton>
      </div>

      {open && (
        <div style={{ marginTop: 6, display: 'flex', flexDirection: 'column', gap: 6 }}>
          {departments.length === 0 && !adding && (
            <div style={{ fontSize: 'var(--cth-text-xs)', color: 'var(--cth-ink-500)' }}>
              {t('orgConfig.noDepartmentsYet')}
            </div>
          )}
          {departments.map((d) => {
            const lead = d.leadId ? agents.find((a) => a.id === d.leadId)?.name ?? d.leadId : '—';
            const defBits = [
              d.childDefaults?.defaultChildProvider,
              d.childDefaults?.defaultChildModel,
              d.childDefaults?.maxConcurrentChildren ? `max ${d.childDefaults.maxConcurrentChildren}` : '',
              d.childDefaults?.childTokenCap ? `cap ${d.childDefaults.childTokenCap}` : ''
            ].filter(Boolean).join('/');
            const meta = [d.baseBranch, d.worktreePrefix ? `.worktrees/${d.worktreePrefix}*` : '', d.writeScopes?.join(', '), defBits].filter(Boolean).join(' · ');
            return (
              <div key={d.id} style={{ display: 'flex', alignItems: 'center', gap: 6, padding: '4px 6px', background: 'var(--cth-paper-100)', boxShadow: 'inset 0 0 0 1px var(--cth-ink-200)' }}>
                <span style={{ fontFamily: 'var(--cth-font-label)', fontSize: 'var(--cth-text-xs)', color: 'var(--cth-ink-900)' }}>{d.name}</span>
                <span style={{ fontSize: '10px', color: 'var(--cth-ink-500)' }}>{t('orgRoster.leadBadge')}: {lead}</span>
                {meta && <span style={{ fontFamily: 'var(--cth-font-mono)', fontSize: '10px', color: 'var(--cth-ink-500)', flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{meta}</span>}
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => beginEdit(d)}
                  style={{ marginLeft: 'auto', border: 'none', background: 'transparent', cursor: 'pointer', color: 'var(--cth-ink-700)', fontSize: '10px', fontFamily: 'var(--cth-font-label)' }}
                >
                  {t('orgConfig.editDept')}
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => { void removeDepartment(d.id); }}
                  style={{ border: 'none', background: 'transparent', cursor: 'pointer', color: 'var(--cth-ink-500)', fontSize: 'var(--cth-text-xs)' }}
                >
                  ✕
                </button>
              </div>
            );
          })}

          {adding && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 5, padding: 6, background: 'var(--cth-paper-100)', boxShadow: 'inset 0 0 0 1px var(--cth-ink-300)' }}>
              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                <input type="text" value={name} onChange={(e) => setName(e.target.value)} placeholder={t('orgConfig.deptNamePlaceholder')} style={{ ...INPUT_STYLE, flex: 1, minWidth: 120 }} />
                <select value={leadId} onChange={(e) => setLeadId(e.target.value)} style={{ ...INPUT_STYLE, minWidth: 120 }}>
                  <option value="">{t('orgConfig.pickLead')}</option>
                  {leadId && !leadCandidates.some((a) => a.id === leadId) && (
                    <option value={leadId}>{leadId}</option>
                  )}
                  {leadCandidates.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
                </select>
              </div>
              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                <input type="text" value={repoPath} onChange={(e) => setRepoPath(e.target.value)} placeholder={t('orgConfig.repoPlaceholder')} style={{ ...INPUT_STYLE, flex: 1, minWidth: 140, fontFamily: 'var(--cth-font-mono)' }} />
                <input type="text" value={baseBranch} onChange={(e) => setBaseBranch(e.target.value)} placeholder="develop / main" style={{ ...INPUT_STYLE, width: 108, fontFamily: 'var(--cth-font-mono)' }} />
                <input type="text" value={worktreePrefix} onChange={(e) => setWorktreePrefix(e.target.value)} placeholder="cli-" style={{ ...INPUT_STYLE, width: 76, fontFamily: 'var(--cth-font-mono)' }} />
              </div>
              <input type="text" value={writeScopes} onChange={(e) => setWriteScopes(e.target.value)} placeholder={t('orgConfig.writeScopesPlaceholder')} style={{ ...INPUT_STYLE, fontFamily: 'var(--cth-font-mono)' }} />
              <div style={{ display: 'flex', flexDirection: 'column', gap: 4, paddingTop: 4, borderTop: '1px solid var(--cth-ink-200)' }}>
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
              <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <PixelButton size="sm" variant="primary" disabled={busy || !name.trim()} onClick={() => { void saveDepartment(); }}>
                  {t('common.save')}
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
