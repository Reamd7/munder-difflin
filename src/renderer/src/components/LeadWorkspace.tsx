import { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useStore, type Agent } from '@/store/store';
import { ticketOf, useTaskLedger } from '@/store/taskLedger';
import { Icon } from './Icon';
import { PixelButton } from './PixelButton';
import { PixelBadge, type StatusKind } from './PixelBadge';
import { SpritePortrait } from './SpritePortrait';
import { TasksKanban, waitsOnHuman, type HiveTask } from './TasksKanban';
import { AskMeTab } from './AskMeTab';
import { AgentOrgEditor, emitHiveRegistryChanged } from './OrgConfigSection';
import { RsiLeadDashboard } from './rsi/RsiLeadDashboard';
import {
  computeLeadSubtreeIds,
  departmentsForLead,
  filterTasksForScope,
  type HiveDepartment,
  type OrgAgentLike,
  type PrivateTaskImportPreview
} from '@shared/orgHierarchy';
import { askMeBadgeForSubtree } from '@shared/askMeBadge';

type LeadTab = 'terminal' | 'tasks' | 'human' | 'team' | 'rsi';

const STATUS_DOT: Record<StatusKind, string> = {
  working: 'var(--cth-status-working)',
  thinking: 'var(--cth-status-thinking)',
  waiting: 'var(--cth-status-waiting)',
  blocked: 'var(--cth-status-blocked)',
  success: 'var(--cth-status-success)',
  compacting: 'var(--cth-status-compacting)',
  looping: 'var(--cth-status-looping)',
  typing: 'var(--cth-status-typing)',
  idle: 'var(--cth-status-idle)',
  sleeping: 'var(--cth-ink-300)',
  ghost: 'var(--cth-ink-300)'
};

function formatCtx(agent: Agent): string {
  const tokens = agent.contextTokens ?? 0;
  const limit = agent.contextLimit;
  if (tokens > 0 && limit && limit > 0) {
    return `${Math.min(100, Math.round((tokens / limit) * 100))}%`;
  }
  if (tokens > 0) return `${Math.round(tokens / 1000)}k`;
  return '—';
}

function PrivateTaskImportPanel({
  agentId,
  departmentId,
  preview,
  globalTasks,
  onImported,
  onClose
}: {
  agentId: string;
  departmentId?: string;
  preview: PrivateTaskImportPreview;
  globalTasks: readonly HiveTask[];
  onImported: () => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const importable = useMemo(() => preview.items.filter((i) => !i.alreadyImported), [preview.items]);
  const [selected, setSelected] = useState<Set<string>>(() => {
    const active = importable.filter((i) => i.status !== 'done').map((i) => i.id);
    return new Set(active.length > 0 ? active : importable.map((i) => i.id));
  });
  const [defaultParentId, setDefaultParentId] = useState<string>('');
  const [overrideParent, setOverrideParent] = useState(false);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ bad?: boolean; text: string } | null>(null);

  // Resync selection when preview updates (e.g. after importing a subset).
  useEffect(() => {
    const valid = new Set(importable.map((i) => i.id));
    setSelected((prev) => {
      const kept = new Set([...prev].filter((id) => valid.has(id)));
      if (kept.size > 0 || valid.size === 0) return kept;
      const active = importable.filter((i) => i.status !== 'done').map((i) => i.id);
      return new Set(active.length > 0 ? active : importable.map((i) => i.id));
    });
  }, [importable]);

  const toggleId = (id: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const selectActive = () => {
    setSelected(new Set(importable.filter((i) => i.status !== 'done').map((i) => i.id)));
  };
  const selectAll = () => setSelected(new Set(importable.map((i) => i.id)));
  const selectNone = () => setSelected(new Set());

  const runImport = async () => {
    if (selected.size === 0 || busy) return;
    setBusy(true);
    setMsg(null);
    try {
      const res = await window.cth.hiveImportPrivateTasks(agentId, {
        selectedIds: [...selected],
        defaultParentId: defaultParentId || null,
        overrideParent,
        departmentId: departmentId ?? null
      });
      if (!res.ok) {
        setMsg({ bad: true, text: res.error ?? t('orgConfig.saveFailed') });
        return;
      }
      setMsg({ text: t('leadWorkspace.importDone', { imported: res.imported, skipped: res.skipped }) });
      onImported();
    } finally {
      setBusy(false);
    }
  };

  const parentCandidates = useMemo(
    () => globalTasks.filter((tk) => !tk.parentId),
    [globalTasks]
  );

  return (
    <div style={{
      padding: 8, background: 'var(--cth-cream-100)',
      borderBottom: '1px solid var(--cth-ink-700)',
      display: 'flex', flexDirection: 'column', gap: 6, flexShrink: 0
    }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
        <span style={{ fontFamily: 'var(--cth-font-label)', fontSize: 'var(--cth-text-xs)', color: 'var(--cth-ink-900)' }}>
          {t('leadWorkspace.importTitle')}
        </span>
        <span style={{ fontFamily: 'var(--cth-font-mono)', fontSize: 'var(--cth-text-xs)', color: 'var(--cth-ink-500)' }}>
          {t('leadWorkspace.importHint', { agentId })}
        </span>
        <button
          type="button"
          onClick={onClose}
          style={{
            marginLeft: 'auto', border: 'none', background: 'transparent', cursor: 'pointer',
            color: 'var(--cth-ink-500)', fontSize: 'var(--cth-text-sm)'
          }}
        >✕</button>
      </div>

      <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
        <label style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 'var(--cth-text-xs)', color: 'var(--cth-ink-700)' }}>
          <span>{t('leadWorkspace.importParentLabel')}</span>
          <select
            value={defaultParentId}
            onChange={(e) => setDefaultParentId(e.target.value)}
            style={{
              padding: '2px 6px', background: 'var(--cth-paper-100)', border: 'none',
              boxShadow: 'inset 0 0 0 1px var(--cth-ink-300)', maxWidth: 280,
              fontFamily: 'var(--cth-font-mono)', fontSize: 'var(--cth-text-xs)', color: 'var(--cth-ink-900)'
            }}
          >
            <option value="">{t('leadWorkspace.importParentAuto')}</option>
            {parentCandidates.map((p) => (
              <option key={p.id} value={p.id}>{p.id}: {p.title.slice(0, 48)}</option>
            ))}
          </select>
        </label>
        {defaultParentId && (
          <label style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 'var(--cth-text-xs)', color: 'var(--cth-ink-700)', cursor: 'pointer' }}>
            <input type="checkbox" checked={overrideParent} onChange={(e) => setOverrideParent(e.target.checked)} />
            <span>{t('leadWorkspace.importOverrideParent')}</span>
          </label>
        )}
        <div style={{ marginLeft: 'auto', display: 'flex', gap: 4 }}>
          <PixelButton size="sm" variant="ghost" onClick={selectActive}>{t('leadWorkspace.importSelectActive')}</PixelButton>
          <PixelButton size="sm" variant="ghost" onClick={selectAll}>{t('leadWorkspace.importSelectAll')}</PixelButton>
          <PixelButton size="sm" variant="ghost" onClick={selectNone}>{t('leadWorkspace.importSelectNone')}</PixelButton>
        </div>
      </div>

      {preview.items.length === 0 ? (
        <div style={{ fontSize: 'var(--cth-text-xs)', color: 'var(--cth-ink-500)', padding: '6px 0' }}>
          {t('leadWorkspace.importEmpty')}
        </div>
      ) : (
        <div style={{
          maxHeight: 200, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 3,
          padding: 4, background: 'var(--cth-paper-100)', boxShadow: 'inset 0 0 0 1px var(--cth-ink-300)'
        }}>
          {preview.items.map((item) => {
            const checked = !item.alreadyImported && selected.has(item.id);
            const effParent = overrideParent && defaultParentId
              ? defaultParentId
              : (item.suggestedParentId || defaultParentId || null);
            return (
              <label
                key={item.id}
                style={{
                  display: 'flex', alignItems: 'center', gap: 6, padding: '3px 5px',
                  opacity: item.alreadyImported ? 0.55 : 1,
                  cursor: item.alreadyImported ? 'default' : 'pointer',
                  background: checked ? 'var(--cth-cream-100)' : 'transparent',
                  fontSize: 'var(--cth-text-xs)'
                }}
              >
                <input
                  type="checkbox"
                  disabled={item.alreadyImported}
                  checked={checked}
                  onChange={() => toggleId(item.id)}
                />
                <span style={{
                  padding: '0 4px', fontFamily: 'var(--cth-font-mono)', fontSize: '10px',
                  background: item.status === 'done'
                    ? 'var(--cth-mint)'
                    : item.status === 'blocked'
                      ? 'var(--cth-coral)'
                      : item.status === 'doing'
                        ? 'var(--cth-lemon)'
                        : 'var(--cth-sky-light)',
                  color: 'var(--cth-ink-900)', flexShrink: 0
                }}>{item.status}</span>
                <span style={{ fontFamily: 'var(--cth-font-mono)', color: 'var(--cth-ink-700)', flexShrink: 0 }}>
                  {item.id}{item.externalKey ? ` · ${item.externalKey}` : ''}
                </span>
                {effParent && (
                  <span style={{
                    padding: '0 4px', fontFamily: 'var(--cth-font-mono)', fontSize: '10px',
                    background: 'var(--cth-cream-200)', boxShadow: 'inset 0 0 0 1px var(--cth-ink-300)',
                    color: 'var(--cth-ink-700)', flexShrink: 0
                  }}>→ {effParent}</span>
                )}
                <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: 'var(--cth-ink-900)' }}>
                  {item.title}
                </span>
                {item.alreadyImported && (
                  <span style={{ fontFamily: 'var(--cth-font-label)', fontSize: '10px', color: 'var(--cth-ink-500)', flexShrink: 0 }}>
                    {t('leadWorkspace.importAlready')}
                  </span>
                )}
              </label>
            );
          })}
        </div>
      )}

      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
        <PixelButton size="sm" variant="primary" disabled={busy || selected.size === 0} onClick={() => { void runImport(); }}>
          {busy ? t('leadWorkspace.importImporting') : t('leadWorkspace.importConfirm', { count: selected.size })}
        </PixelButton>
        {msg && (
          <span style={{ fontSize: 'var(--cth-text-xs)', color: msg.bad ? 'var(--cth-status-blocked)' : 'var(--cth-ink-700)' }}>
            {msg.text}
          </span>
        )}
      </div>
    </div>
  );
}

export interface LeadWorkspaceProps {
  agent: Agent;
  departments: readonly HiveDepartment[];
  godId: string;
  onOpenAgent: (id: string) => void;
  renderTerminal: () => React.ReactNode;
}

/**
 * Dedicated Lead (Router) workspace mounted in Focus Mode for `tier === 'lead'`
 * agents (or department leads). Keeps Terminal as the default tab while surfacing
 * multi-level Department Tasks (+ private ledger import), Subtree Ask Me, and
 * Direct Team Matrix + scoped Lead Config without bouncing back to the Boss view.
 */
export function LeadWorkspace({
  agent,
  departments,
  godId,
  onOpenAgent,
  renderTerminal
}: LeadWorkspaceProps) {
  const { t } = useTranslation();
  const agents = useStore((s) => s.agents);
  const restorableAgents = useStore((s) => s.restorableAgents);
  const { tasks, refresh: refreshLedger } = useTaskLedger(5000);
  const [tab, setTab] = useState<LeadTab>('terminal');
  const [importOpen, setImportOpen] = useState(false);
  const [importRev, setImportRev] = useState(0);
  const [privatePreview, setPrivatePreview] = useState<PrivateTaskImportPreview | null>(null);

  useEffect(() => {
    setTab('terminal');
    setImportOpen(false);
  }, [agent.id]);

  const loadPrivatePreview = useCallback(async () => {
    if (!window.cth.hivePreviewPrivateTasks) return;
    try {
      const res = await window.cth.hivePreviewPrivateTasks(agent.id);
      if (res.ok) setPrivatePreview(res.preview);
      else setPrivatePreview(null);
    } catch {
      setPrivatePreview(null);
    }
  }, [agent.id]);

  useEffect(() => {
    void loadPrivatePreview();
  }, [loadPrivatePreview, importRev]);

  const agentsById = useMemo(() => {
    const m: Record<string, OrgAgentLike> = {};
    for (const a of restorableAgents) m[a.id] = a;
    for (const a of agents) m[a.id] = a;
    return m;
  }, [agents, restorableAgents]);

  const leadDepts = useMemo(
    () => departmentsForLead(agent.id, agentsById, departments),
    [agent.id, agentsById, departments]
  );
  const departmentIds = useMemo(() => {
    const ids = leadDepts.map((d) => d.id);
    if (agent.departmentId && !ids.includes(agent.departmentId)) ids.push(agent.departmentId);
    return ids;
  }, [leadDepts, agent.departmentId]);

  const subtreeIds = useMemo(
    () => computeLeadSubtreeIds(agentsById, agent.id, departments, godId),
    [agentsById, agent.id, departments, godId]
  );

  const liveMembers = useMemo(
    () => agents.filter((a) => a.id !== agent.id && subtreeIds.has(a.id)),
    [agents, agent.id, subtreeIds]
  );

  const scopedTasks = useMemo(
    () => filterTasksForScope(tasks ?? [], { departmentIds, memberIds: subtreeIds }),
    [tasks, departmentIds, subtreeIds]
  );
  const openScopedCount = useMemo(
    () => scopedTasks.filter((tk) => tk.status !== 'done').length,
    [scopedTasks]
  );

  const askCount = useMemo(() => {
    const waiting = (tasks ?? []).filter(waitsOnHuman);
    return askMeBadgeForSubtree(waiting, agent.id, agentsById, departments, agent.name, false).mine;
  }, [tasks, agent.id, agent.name, agentsById, departments]);

  const primaryDept = leadDepts[0];
  const canaryDept = leadDepts.find((d) => d.executionMode === 'rsi_canary' && d.rsiCanary) ?? null;
  const scopeLabel = primaryDept?.name ?? agent.name;

  useEffect(() => {
    if (tab === 'rsi' && !canaryDept) setTab('terminal');
  }, [tab, canaryDept]);
  const kanbanScope = useMemo(
    () => ({ leadId: agent.id, departmentIds, memberIds: subtreeIds, label: scopeLabel }),
    [agent.id, departmentIds, subtreeIds, scopeLabel]
  );
  const askScope = useMemo(
    () => ({ leadId: agent.id, leadName: agent.name, departments }),
    [agent.id, agent.name, departments]
  );

  const tabs: Array<{ key: LeadTab; label: string; icon: Parameters<typeof Icon>[0]['name']; badge?: string; badgeColor?: string }> = [
    { key: 'terminal', label: t('leadWorkspace.tabTerminal'), icon: 'terminal' },
    {
      key: 'tasks',
      label: t('leadWorkspace.tabTasks'),
      icon: 'check',
      badge: openScopedCount > 0
        ? String(openScopedCount)
        : (privatePreview?.exists && privatePreview.importableCount > 0 ? `+${privatePreview.importableCount}` : (scopedTasks.length > 0 ? String(scopedTasks.length) : undefined)),
      badgeColor: openScopedCount > 0 ? 'var(--cth-lemon)' : 'var(--cth-sky-light)'
    },
    {
      key: 'human',
      label: t('leadWorkspace.tabHuman'),
      icon: 'bell',
      badge: askCount > 0 ? String(askCount) : undefined,
      badgeColor: 'var(--cth-lilac)'
    },
    {
      key: 'team',
      label: t('leadWorkspace.tabTeam'),
      icon: 'gear',
      badge: liveMembers.length > 0 ? String(liveMembers.length) : undefined,
      badgeColor: 'var(--cth-cream-200)'
    },
    ...(canaryDept
      ? [{
          key: 'rsi' as const,
          label: t('rsiCanary.tabLabel'),
          icon: 'sparkle' as const,
          badge: 'RSI',
          badgeColor: 'var(--cth-lilac)'
        }]
      : [])
  ];

  const handleImported = () => {
    setImportRev((v) => v + 1);
    void refreshLedger();
    void loadPrivatePreview();
    emitHiveRegistryChanged();
  };

  return (
    <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', gap: 8 }}>
      {/* Compact 1-row Lead tab bar */}
      <div style={{
        display: 'flex', gap: 4, padding: '4px 6px',
        background: 'var(--cth-cream-100)',
        boxShadow: 'inset 0 0 0 1px var(--cth-ink-300)',
        flexShrink: 0, flexWrap: 'wrap'
      }}>
        {tabs.map((td) => {
          const active = tab === td.key;
          return (
            <button
              key={td.key}
              type="button"
              onClick={() => setTab(td.key)}
              style={{
                display: 'inline-flex', alignItems: 'center', gap: 5,
                padding: '4px 10px 3px', border: 'none', cursor: 'pointer',
                background: active ? `var(--cth-${agent.accent})` : 'var(--cth-paper-100)',
                color: active ? 'var(--cth-on-accent)' : 'var(--cth-ink-900)',
                boxShadow: active ? 'inset 0 0 0 1px var(--cth-ink-900)' : 'inset 0 0 0 1px var(--cth-ink-300)',
                fontFamily: 'var(--cth-font-ui)', fontSize: 'var(--cth-text-sm)'
              }}
            >
              <Icon name={td.icon} />
              <span>{td.label}</span>
              {td.badge && (
                <span style={{
                  padding: '0 4px',
                  background: td.badgeColor ?? 'var(--cth-cream-200)',
                  color: 'var(--cth-ink-900)',
                  boxShadow: 'inset 0 0 0 1px var(--cth-ink-300)',
                  fontFamily: 'var(--cth-font-mono)', fontSize: '10px', lineHeight: '14px'
                }}>{td.badge}</span>
              )}
            </button>
          );
        })}
        {primaryDept && (
          <span style={{
            marginLeft: 'auto', alignSelf: 'center',
            fontFamily: 'var(--cth-font-mono)', fontSize: 'var(--cth-text-xs)', color: 'var(--cth-ink-500)'
          }}>
            {[primaryDept.name, primaryDept.baseBranch, primaryDept.worktreePrefix ? `.worktrees/${primaryDept.worktreePrefix}*` : ''].filter(Boolean).join(' · ')}
          </span>
        )}
      </div>

      {/* Tab Body */}
      {tab === 'terminal' && (
        <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', gap: 10 }}>
          {renderTerminal()}
        </div>
      )}

      {tab === 'tasks' && (
        <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', boxShadow: 'inset 0 0 0 1px var(--cth-ink-300)' }}>
          {importOpen && privatePreview?.exists && (
            <PrivateTaskImportPanel
              agentId={agent.id}
              departmentId={primaryDept?.id ?? agent.departmentId ?? undefined}
              preview={privatePreview}
              globalTasks={tasks ?? []}
              onImported={handleImported}
              onClose={() => setImportOpen(false)}
            />
          )}
          <TasksKanban
            scope={kanbanScope}
            refreshKey={importRev}
            toolbarExtra={
              privatePreview?.exists && privatePreview.importableCount > 0 ? (
                <PixelButton
                  size="sm"
                  variant={importOpen ? 'primary' : 'secondary'}
                  onClick={() => setImportOpen((v) => !v)}
                >
                  {t('leadWorkspace.importPrivateBtn', { count: privatePreview.importableCount })}
                </PixelButton>
              ) : undefined
            }
          />
        </div>
      )}

      {tab === 'human' && (
        <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', boxShadow: 'inset 0 0 0 1px var(--cth-ink-300)' }}>
          <AskMeTab leadScope={askScope} />
        </div>
      )}

      {tab === 'rsi' && canaryDept && (
        <RsiLeadDashboard key={canaryDept.id} department={canaryDept} />
      )}

      {tab === 'team' && (
        <div style={{
          flex: 1, minHeight: 0, overflowY: 'auto',
          display: 'flex', flexDirection: 'column', gap: 10, padding: 10,
          background: 'var(--cth-paper-200)', boxShadow: 'inset 0 0 0 1px var(--cth-ink-300)'
        }}>
          {/* Department Scope Summary */}
          {leadDepts.length > 0 && (
            <div style={{ padding: 8, background: 'var(--cth-paper-100)', boxShadow: 'inset 0 0 0 1px var(--cth-ink-300)', display: 'flex', flexDirection: 'column', gap: 6 }}>
              <div style={{ fontFamily: 'var(--cth-font-label)', fontSize: 'var(--cth-text-xs)', color: 'var(--cth-ink-700)' }}>
                {t('leadWorkspace.deptScopeTitle')}
              </div>
              {leadDepts.map((d) => (
                <div key={d.id} style={{ display: 'flex', flexDirection: 'column', gap: 2, padding: '5px 7px', background: 'var(--cth-cream-100)', boxShadow: 'inset 0 0 0 1px var(--cth-ink-200)' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                    <span style={{ fontFamily: 'var(--cth-font-label)', fontSize: 'var(--cth-text-xs)', color: 'var(--cth-ink-900)' }}>{d.name}</span>
                    <span style={{ fontFamily: 'var(--cth-font-mono)', fontSize: '10px', color: 'var(--cth-ink-500)' }}>({d.id})</span>
                    {d.baseBranch && <span style={{ fontFamily: 'var(--cth-font-mono)', fontSize: '10px', color: 'var(--cth-ink-700)' }}>branch: {d.baseBranch}</span>}
                    {d.worktreePrefix && <span style={{ fontFamily: 'var(--cth-font-mono)', fontSize: '10px', color: 'var(--cth-ink-700)' }}>.worktrees/{d.worktreePrefix}*</span>}
                  </div>
                  {d.repoPath && <div style={{ fontFamily: 'var(--cth-font-mono)', fontSize: '10px', color: 'var(--cth-ink-500)' }}>{d.repoPath}</div>}
                  {d.writeScopes?.length ? (
                    <div style={{ fontFamily: 'var(--cth-font-mono)', fontSize: '10px', color: 'var(--cth-ink-700)' }}>
                      writeScopes: {d.writeScopes.join(', ')}
                    </div>
                  ) : null}
                  {d.childDefaults && Object.keys(d.childDefaults).length > 0 && (
                    <div style={{ fontFamily: 'var(--cth-font-mono)', fontSize: '10px', color: 'var(--cth-ink-700)' }}>
                      defaults: {[
                        d.childDefaults.defaultChildProvider && `provider=${d.childDefaults.defaultChildProvider}`,
                        d.childDefaults.defaultChildModel && `model=${d.childDefaults.defaultChildModel}`,
                        d.childDefaults.maxConcurrentChildren && `maxParallel=${d.childDefaults.maxConcurrentChildren}`,
                        d.childDefaults.childTokenCap && `tokenCap=${d.childDefaults.childTokenCap}`
                      ].filter(Boolean).join(' · ')}
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}

          {/* Direct Team Matrix */}
          <div style={{ padding: 8, background: 'var(--cth-paper-100)', boxShadow: 'inset 0 0 0 1px var(--cth-ink-300)', display: 'flex', flexDirection: 'column', gap: 6 }}>
            <div style={{ fontFamily: 'var(--cth-font-label)', fontSize: 'var(--cth-text-xs)', color: 'var(--cth-ink-700)' }}>
              {t('leadWorkspace.teamMatrixTitle', { count: liveMembers.length })}
            </div>
            {liveMembers.length === 0 ? (
              <div style={{ fontSize: 'var(--cth-text-xs)', color: 'var(--cth-ink-500)' }}>
                {t('leadWorkspace.noMembersYet')}
              </div>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                {liveMembers.map((m) => {
                  const tk = ticketOf(tasks, m.id);
                  const dotColor = STATUS_DOT[m.status] ?? 'var(--cth-ink-300)';
                  return (
                    <button
                      key={m.id}
                      type="button"
                      onClick={() => onOpenAgent(m.id)}
                      title={t('leadWorkspace.jumpToAgent')}
                      style={{
                        display: 'flex', alignItems: 'center', gap: 8, padding: '5px 8px',
                        border: 'none', cursor: 'pointer', textAlign: 'left',
                        background: 'var(--cth-cream-100)', boxShadow: 'inset 0 0 0 1px var(--cth-ink-200)'
                      }}
                    >
                      <span style={{
                        width: 24, height: 24, flexShrink: 0, overflow: 'hidden',
                        display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
                        background: `var(--cth-${m.accent}-light)`, boxShadow: 'inset 0 0 0 1px var(--cth-ink-200)'
                      }}>
                        <SpritePortrait character={m.character} size={22} />
                      </span>
                      <span style={{ width: 6, height: 6, borderRadius: 1, background: dotColor, flexShrink: 0 }} />
                      <span style={{ fontFamily: 'var(--cth-font-ui)', fontSize: 'var(--cth-text-sm)', color: 'var(--cth-ink-900)', minWidth: 110 }}>
                        {m.name}
                      </span>
                      <PixelBadge status={m.status} />
                      <span style={{ fontFamily: 'var(--cth-font-mono)', fontSize: 'var(--cth-text-xs)', color: 'var(--cth-ink-500)', minWidth: 90 }}>
                        {[m.provider, m.model].filter(Boolean).join(' / ') || '—'}
                      </span>
                      <span style={{ fontFamily: 'var(--cth-font-mono)', fontSize: 'var(--cth-text-xs)', color: 'var(--cth-ink-700)', minWidth: 42, textAlign: 'right' }}>
                        {formatCtx(m)}
                      </span>
                      <span style={{
                        flex: 1, minWidth: 0, fontFamily: 'var(--cth-font-mono)', fontSize: 'var(--cth-text-xs)',
                        color: 'var(--cth-ink-500)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap'
                      }}>
                        {tk ? `${tk.id} ${tk.title}` : (m.action || (m.sleeping ? t('orgRoster.sleeping') : t('orgRoster.idle')))}
                      </span>
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          {/* Scoped Lead Configuration (directly editable without returning to Michael) */}
          <div style={{ padding: 8, background: 'var(--cth-paper-100)', boxShadow: 'inset 0 0 0 1px var(--cth-ink-300)' }}>
            <AgentOrgEditor
              agent={agent}
              agents={agents}
              departments={[...departments]}
              godId={godId}
              onSaved={() => { emitHiveRegistryChanged(); }}
              defaultOpen
            />
          </div>
        </div>
      )}
    </div>
  );
}
