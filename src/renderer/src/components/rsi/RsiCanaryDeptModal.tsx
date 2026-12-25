import { useEffect, useState, type CSSProperties } from 'react';
import { useTranslation } from 'react-i18next';
import { PixelButton } from '../PixelButton';
import { useStore, type Agent } from '@/store/store';
import type { HiveDepartment } from '@shared/orgHierarchy';
import type { RemoteMachineView } from '@shared/remoteMachines';
import {
  RSI_TIER1_PROVIDERS,
  type RsiAutonomyLevel,
  type RsiLogicalRepo
} from '@shared/rsiCanary';

const INPUT_STYLE: CSSProperties = {
  padding: '4px 7px',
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
  color: 'var(--cth-ink-600)'
};

function slugify(raw: string): string {
  const s = raw.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
  return s || `rsi-canary-${Date.now().toString(36).slice(-4)}`;
}

interface RepoDraft {
  repoId: string;
  displayName: string;
  baseBranch: string;
  pathsByNode: Record<string, string>;
}

export interface RsiCanaryDeptModalProps {
  open: boolean;
  agents: Agent[];
  departments: HiveDepartment[];
  godId: string;
  editDept?: HiveDepartment | null;
  onClose: () => void;
  onCreated: (dept: HiveDepartment) => void;
}

export function RsiCanaryDeptModal({
  open,
  agents,
  departments,
  godId,
  editDept,
  onClose,
  onCreated
}: RsiCanaryDeptModalProps) {
  const { t } = useTranslation();
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [leadId, setLeadId] = useState('');
  const [autonomyLevel, setAutonomyLevel] = useState<RsiAutonomyLevel>('L1_propose_hitl');
  const [maxConcurrent, setMaxConcurrent] = useState('4');
  const [dailyTokenCap, setDailyTokenCap] = useState('');
  const [selectedNodes, setSelectedNodes] = useState<string[]>(['local']);
  const [selectedProviders, setSelectedProviders] = useState<string[]>([...RSI_TIER1_PROVIDERS]);
  const [remoteMachines, setRemoteMachines] = useState<RemoteMachineView[]>([]);
  const [repos, setRepos] = useState<RepoDraft[]>([
    { repoId: 'main-repo', displayName: 'main-repo', baseBranch: 'main', pathsByNode: { local: '' } }
  ]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    if (editDept && editDept.rsiCanary) {
      setName(editDept.name);
      setDescription(editDept.description ?? '');
      setLeadId(editDept.leadId ?? '');
      setAutonomyLevel(editDept.rsiCanary.autonomyLevel);
      setMaxConcurrent(String(editDept.rsiCanary.computePool.maxConcurrentWorkers));
      setDailyTokenCap(editDept.rsiCanary.computePool.dailyTokenCap ? String(editDept.rsiCanary.computePool.dailyTokenCap) : '');
      setSelectedNodes([...editDept.rsiCanary.computePool.allowedNodeIds]);
      setSelectedProviders([...(editDept.rsiCanary.computePool.allowedProviders ?? RSI_TIER1_PROVIDERS)]);
      setRepos(
        editDept.rsiCanary.repoMatrix.map((r) => ({
          repoId: r.repoId,
          displayName: r.displayName,
          baseBranch: r.baseBranch,
          pathsByNode: Object.fromEntries(r.nodeBindings.map((b) => [b.nodeId, b.baselinePath]))
        }))
      );
    } else {
      // Reset stale form fields cleanly whenever the modal reopens for creation
      setName('');
      setDescription('');
      setLeadId('');
      setAutonomyLevel('L1_propose_hitl');
      setMaxConcurrent('4');
      setDailyTokenCap('');
      setSelectedNodes(['local']);
      setSelectedProviders([...RSI_TIER1_PROVIDERS]);
      setRepos([{ repoId: 'main-repo', displayName: 'main-repo', baseBranch: 'main', pathsByNode: { local: '' } }]);
    }
    setError(null);
    window.cth.remoteListMachines?.().then((list) => {
      if (Array.isArray(list)) setRemoteMachines(list.filter((m) => m.enabled));
    }).catch(() => { /* ignore */ });
  }, [open, editDept]);

  if (!open) return null;

  const leadCandidates = agents.filter(
    (a) => !a.isGod && !a.archived && !a.isAssistant && a.tier !== 'temp' && a.tier !== 'rsi_worker'
  );

  const toggleNode = (nodeId: string) => {
    setSelectedNodes((prev) => {
      if (prev.includes(nodeId)) {
        const next = prev.filter((x) => x !== nodeId);
        return next.length > 0 ? next : ['local'];
      }
      return [...prev, nodeId];
    });
  };

  const toggleProvider = (prov: string) => {
    setSelectedProviders((prev) => {
      if (prev.includes(prov)) {
        const next = prev.filter((x) => x !== prov);
        return next.length > 0 ? next : [prov];
      }
      return [...prev, prov];
    });
  };

  const addRepoRow = () => {
    const idx = repos.length + 1;
    setRepos((prev) => [
      ...prev,
      { repoId: `repo-${idx}`, displayName: `repo-${idx}`, baseBranch: 'main', pathsByNode: { local: '' } }
    ]);
  };

  const pickLocalFolder = async (idx: number) => {
    try {
      const res = await window.cth.chooseFolder?.();
      if (!res?.ok || !res.path) return;
      const picked = res.path;
      const baseName = picked.replace(/\\/g, '/').split('/').filter(Boolean).pop() || `repo-${idx + 1}`;
      setRepos((prev) => prev.map((r, i) => {
        if (i !== idx) return r;
        const autoId = r.repoId.startsWith('main-repo') || r.repoId.startsWith('repo-') ? slugify(baseName) : r.repoId;
        return {
          ...r,
          repoId: autoId,
          displayName: autoId,
          pathsByNode: { ...r.pathsByNode, local: picked }
        };
      }));
    } catch { /* ignore */ }
  };

  const submit = async () => {
    setError(null);
    const trimmedName = name.trim();
    if (!trimmedName) {
      setError(t('rsiCanary.errNameRequired'));
      return;
    }
    const maxConc = Number(maxConcurrent);
    if (!Number.isInteger(maxConc) || maxConc < 1 || maxConc > 64) {
      setError(t('rsiCanary.errInvalidMaxWorkers'));
      return;
    }

    const repoMatrix: RsiLogicalRepo[] = [];
    const seenRepoIds = new Set<string>();
    for (const r of repos) {
      const repoId = slugify(r.repoId || r.displayName);
      if (seenRepoIds.has(repoId)) {
        setError(`Duplicate repoId "${repoId}" in repo matrix`);
        return;
      }
      seenRepoIds.add(repoId);
      const nodeBindings = selectedNodes
        .map((nodeId) => ({
          nodeId,
          baselinePath: (r.pathsByNode[nodeId] || '').trim()
        }))
        .filter((b) => Boolean(b.baselinePath));
      if (nodeBindings.length === 0) {
        setError(t('rsiCanary.errRepoPathRequired', { repo: repoId }));
        return;
      }
      repoMatrix.push({
        repoId,
        displayName: r.displayName.trim() || repoId,
        baseBranch: r.baseBranch.trim() || 'main',
        nodeBindings
      });
    }

    const baseId = slugify(trimmedName);
    const id = editDept
      ? editDept.id
      : (departments.some((d) => d.id === baseId) ? `${baseId}-${Date.now().toString(36).slice(-3)}` : baseId);
    const capNum = dailyTokenCap.trim() ? Number(dailyTokenCap) : undefined;

    const savedDept: HiveDepartment = {
      id,
      name: trimmedName,
      ...(description.trim() ? { description: description.trim() } : {}),
      ...(leadId ? { leadId } : {}),
      executionMode: 'rsi_canary',
      rsiCanary: {
        worktreePolicy: 'strict',
        gitSyncTransport: 'git_bundle',
        autonomyLevel,
        computePool: {
          allowedNodeIds: selectedNodes,
          maxConcurrentWorkers: maxConc,
          allowedProviders: selectedProviders,
          ...(capNum && Number.isInteger(capNum) && capNum > 0 ? { dailyTokenCap: capNum } : {})
        },
        repoMatrix
      }
    };

    const nextDepts = editDept
      ? departments.map((d) => (d.id === editDept.id ? savedDept : d))
      : [...departments, savedDept];

    setBusy(true);
    try {
      const saveRes = await window.cth.hiveSaveDepartments(nextDepts);
      if (!saveRes.ok) {
        setError(saveRes.error ?? t('orgConfig.saveFailed'));
        return;
      }
      // Bootstrap & validate strict Git baselines BEFORE mutating Lead org state
      const bootRes = await window.cth.rsiBootstrapDepartment(id);
      if (!bootRes.ok) {
        await window.cth.hiveSaveDepartments(departments);
        setError(bootRes.error);
        return;
      }
      if (leadId) {
        const existingLead = agents.find((a) => a.id === leadId);
        const leadPatch: { tier: 'lead'; departmentId?: string; parentId?: string } = { tier: 'lead' };
        if (!existingLead?.departmentId) leadPatch.departmentId = id;
        if (!existingLead?.parentId) leadPatch.parentId = godId;
        const orgRes = await window.cth.hiveSetAgentOrg(leadId, leadPatch);
        if (!orgRes.ok) {
          // Roll back department save if Lead assignment fails so state never splits
          await window.cth.hiveSaveDepartments(departments);
          setError(orgRes.error ?? t('orgConfig.saveFailed'));
          return;
        }
        useStore.getState().updateAgent(leadId, leadPatch);
      }
      onCreated(savedDept);
      onClose();
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      style={{
        position: 'fixed', inset: 0, zIndex: 90,
        background: 'rgba(20, 18, 16, 0.55)',
        display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 16
      }}
      onClick={(e) => { if (e.target === e.currentTarget && !busy) onClose(); }}
    >
      <div style={{
        width: 'min(740px, 96vw)', maxHeight: '88vh', overflowY: 'auto',
        background: 'var(--cth-paper-200)',
        boxShadow: '0 0 0 2px var(--cth-ink-900), 6px 6px 0 rgba(0,0,0,0.28)',
        padding: 14, display: 'flex', flexDirection: 'column', gap: 10
      }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', borderBottom: '1px solid var(--cth-ink-300)', paddingBottom: 8 }}>
          <div>
            <div style={{ fontFamily: 'var(--cth-font-label)', fontSize: 'var(--cth-text-md)', color: 'var(--cth-ink-900)' }}>
              ⚗ {t('rsiCanary.modalTitle')}
            </div>
            <div style={{ fontSize: 'var(--cth-text-xs)', color: 'var(--cth-ink-600)', marginTop: 2 }}>
              {t('rsiCanary.modalSubtitle')}
            </div>
          </div>
          <button
            type="button"
            disabled={busy}
            onClick={onClose}
            style={{ border: 'none', background: 'transparent', cursor: 'pointer', fontSize: 16, color: 'var(--cth-ink-700)' }}
          >
            ✕
          </button>
        </div>

        {/* Basic Info */}
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
          <label style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
            <span style={LABEL_STYLE}>{t('orgConfig.deptNamePlaceholder')}</span>
            <input
              type="text"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="RSI Canary Core"
              style={INPUT_STYLE}
            />
          </label>
          <label style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
            <span style={LABEL_STYLE}>{t('orgConfig.pickLead')}</span>
            <select value={leadId} onChange={(e) => setLeadId(e.target.value)} style={INPUT_STYLE}>
              <option value="">{t('orgConfig.pickLead')}</option>
              {leadCandidates.map((a) => (
                <option key={a.id} value={a.id}>{a.name} ({a.id})</option>
              ))}
            </select>
          </label>
        </div>

        <input
          type="text"
          value={description}
          onChange={(e) => setDescription(e.target.value)}
          placeholder={t('orgConfig.deptDescPlaceholder')}
          style={INPUT_STYLE}
        />

        {/* Compute Pool & Autonomy */}
        <div style={{ padding: 8, background: 'var(--cth-cream-100)', boxShadow: 'inset 0 0 0 1px var(--cth-ink-300)', display: 'flex', flexDirection: 'column', gap: 8 }}>
          <div style={LABEL_STYLE}>{t('rsiCanary.computePoolTitle')}</div>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
            <label style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
              <span style={LABEL_STYLE}>{t('rsiCanary.autonomyLevel')}</span>
              <select value={autonomyLevel} onChange={(e) => setAutonomyLevel(e.target.value as RsiAutonomyLevel)} style={INPUT_STYLE}>
                <option value="L0_observe">L0 · Observe Only (ASI Traces)</option>
                <option value="L1_propose_hitl">L1 · Propose + HITL Approval</option>
                <option value="L2_preflight_and_tools">L2 · Auto Replay + MCP Box</option>
                <option value="L3_org_autoevolve">L3 · Full RSI + Org Self-Evolution</option>
              </select>
            </label>
            <label style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
              <span style={LABEL_STYLE}>{t('rsiCanary.maxConcurrentWorkers')}</span>
              <input type="number" min={1} max={64} value={maxConcurrent} onChange={(e) => setMaxConcurrent(e.target.value)} style={{ ...INPUT_STYLE, width: 90, fontFamily: 'var(--cth-font-mono)' }} />
            </label>
            <label style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
              <span style={LABEL_STYLE}>{t('rsiCanary.dailyTokenCap')}</span>
              <input type="number" min={0} step={50000} value={dailyTokenCap} onChange={(e) => setDailyTokenCap(e.target.value)} placeholder="optional" style={{ ...INPUT_STYLE, width: 120, fontFamily: 'var(--cth-font-mono)' }} />
            </label>
          </div>

          <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap' }}>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
              <span style={LABEL_STYLE}>{t('rsiCanary.allowedNodes')}</span>
              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                <label style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 'var(--cth-text-xs)' }}>
                  <input type="checkbox" checked={selectedNodes.includes('local')} onChange={() => toggleNode('local')} />
                  <span>local</span>
                </label>
                {remoteMachines.map((rm) => (
                  <label key={rm.id} style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 'var(--cth-text-xs)' }}>
                    <input type="checkbox" checked={selectedNodes.includes(rm.id)} onChange={() => toggleNode(rm.id)} />
                    <span>{rm.name} ({rm.platform || rm.mode})</span>
                  </label>
                ))}
              </div>
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
              <span style={LABEL_STYLE}>{t('rsiCanary.tier1Providers')}</span>
              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                {RSI_TIER1_PROVIDERS.map((p) => (
                  <label key={p} style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 'var(--cth-text-xs)', fontFamily: 'var(--cth-font-mono)' }}>
                    <input type="checkbox" checked={selectedProviders.includes(p)} onChange={() => toggleProvider(p)} />
                    <span>{p}</span>
                  </label>
                ))}
              </div>
            </div>
          </div>
        </div>

        {/* Logical Repo × Node Baseline Matrix */}
        <div style={{ padding: 8, background: 'var(--cth-cream-100)', boxShadow: 'inset 0 0 0 1px var(--cth-ink-300)', display: 'flex', flexDirection: 'column', gap: 8 }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
            <span style={LABEL_STYLE}>{t('rsiCanary.repoMatrixTitle')}</span>
            <PixelButton size="sm" variant="secondary" onClick={addRepoRow}>
              + {t('rsiCanary.addLogicalRepo')}
            </PixelButton>
          </div>
          <div style={{ fontSize: '10px', color: 'var(--cth-ink-600)' }}>
            {t('rsiCanary.strictWorktreeNote')}
          </div>

          {repos.map((repo, idx) => (
            <div key={idx} style={{ padding: 6, background: 'var(--cth-paper-100)', boxShadow: 'inset 0 0 0 1px var(--cth-ink-200)', display: 'flex', flexDirection: 'column', gap: 6 }}>
              <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                <input
                  type="text"
                  value={repo.repoId}
                  onChange={(e) => setRepos((prev) => prev.map((r, i) => i === idx ? { ...r, repoId: e.target.value, displayName: e.target.value } : r))}
                  placeholder="repo-id"
                  style={{ ...INPUT_STYLE, width: 140, fontFamily: 'var(--cth-font-mono)' }}
                />
                <input
                  type="text"
                  value={repo.baseBranch}
                  onChange={(e) => setRepos((prev) => prev.map((r, i) => i === idx ? { ...r, baseBranch: e.target.value } : r))}
                  placeholder="main"
                  style={{ ...INPUT_STYLE, width: 100, fontFamily: 'var(--cth-font-mono)' }}
                />
                {repos.length > 1 && (
                  <button
                    type="button"
                    onClick={() => setRepos((prev) => prev.filter((_, i) => i !== idx))}
                    style={{ marginLeft: 'auto', border: 'none', background: 'transparent', cursor: 'pointer', color: 'var(--cth-status-blocked)' }}
                  >
                    ✕
                  </button>
                )}
              </div>
              {selectedNodes.map((nodeId) => (
                <div key={nodeId} style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                  <span style={{ fontFamily: 'var(--cth-font-mono)', fontSize: '10px', minWidth: 80, color: 'var(--cth-ink-700)' }}>
                    [{nodeId}]
                  </span>
                  <input
                    type="text"
                    value={repo.pathsByNode[nodeId] ?? ''}
                    onChange={(e) => setRepos((prev) => prev.map((r, i) => i === idx ? { ...r, pathsByNode: { ...r.pathsByNode, [nodeId]: e.target.value } } : r))}
                    placeholder={nodeId === 'local' ? 'C:/code/my-project' : '/Users/dev/code/my-project'}
                    style={{ ...INPUT_STYLE, flex: 1, fontFamily: 'var(--cth-font-mono)' }}
                  />
                  {nodeId === 'local' && (
                    <PixelButton size="sm" variant="secondary" onClick={() => { void pickLocalFolder(idx); }}>
                      …
                    </PixelButton>
                  )}
                </div>
              ))}
            </div>
          ))}
        </div>

        {error && (
          <div style={{ padding: '6px 8px', background: 'var(--cth-paper-100)', boxShadow: 'inset 0 0 0 1px var(--cth-status-blocked)', color: 'var(--cth-status-blocked)', fontSize: 'var(--cth-text-xs)' }}>
            {error}
          </div>
        )}

        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
          <PixelButton size="sm" variant="ghost" disabled={busy} onClick={onClose}>
            {t('common.cancel')}
          </PixelButton>
          <PixelButton size="sm" variant="primary" disabled={busy} onClick={() => { void submit(); }}>
            {busy ? t('rsiCanary.creating') : (editDept ? t('common.save') : t('rsiCanary.createBtn'))}
          </PixelButton>
        </div>
      </div>
    </div>
  );
}
