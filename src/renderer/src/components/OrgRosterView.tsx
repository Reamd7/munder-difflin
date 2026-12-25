import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useStore, type Agent } from '@/store/store';
import { useAgent } from '@/store/useAgent';
import { ticketOf, useTaskLedger } from '@/store/taskLedger';
import { SpritePortrait } from './SpritePortrait';
import { Icon } from './Icon';
import {
  buildOrgView,
  buildWorktreeGroups,
  parseWorktreePath,
  type HiveDepartment,
  type MemberEntry,
  type OrgAgentLike,
  type OrgDepartmentView,
  type OrgGroupStats
} from '@shared/orgHierarchy';
import { askMeBadgeForSubtree } from '@shared/askMeBadge';
import { waitsOnHuman } from './TasksKanban';
import type { StatusKind } from './PixelBadge';

export type RosterViewMode = 'org' | 'worktree' | 'flat';

const VIEW_MODE_KEY = 'cth.rosterViewMode';

export function readRosterViewMode(): RosterViewMode {
  try {
    const v = localStorage.getItem(VIEW_MODE_KEY);
    if (v === 'org' || v === 'worktree' || v === 'flat') return v;
  } catch { /* private mode */ }
  return 'org';
}

export function saveRosterViewMode(mode: RosterViewMode): void {
  try { localStorage.setItem(VIEW_MODE_KEY, mode); } catch { /* private mode */ }
}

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

function relativeAge(ts?: number): string {
  if (!ts) return '';
  const diff = Math.max(0, Date.now() - ts);
  const mins = Math.floor(diff / 60_000);
  if (mins < 1) return '<1m';
  if (mins < 60) return `${mins}m`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h`;
  return `${Math.floor(hrs / 24)}d`;
}

function StatsSummary({ stats }: { stats: OrgGroupStats }) {
  const { t } = useTranslation();
  const parts: string[] = [t('orgRoster.memberCount', { count: stats.total })];
  if (stats.working > 0) parts.push(t('orgRoster.workingCount', { count: stats.working }));
  if (stats.blocked > 0) parts.push(t('orgRoster.blockedCount', { count: stats.blocked }));
  if (stats.working === 0 && stats.blocked === 0 && stats.waiting > 0) {
    parts.push(t('orgRoster.waitingCount', { count: stats.waiting }));
  }
  return (
    <span style={{ fontSize: 'var(--cth-text-xs)', color: stats.blocked > 0 ? 'var(--cth-status-blocked)' : 'var(--cth-ink-500)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
      {parts.join(' · ')}
    </span>
  );
}

/** Compact ~38px L2 tree row for direct reports, department members, and pooled workers. */
function CompactTreeRow({
  id,
  active,
  isLast,
  ticketLabel,
  onOpen,
  onContextMenu
}: {
  id: string;
  active: boolean;
  isLast: boolean;
  ticketLabel?: string;
  onOpen: (id: string) => void;
  onContextMenu: (e: React.MouseEvent, id: string) => void;
}) {
  const { t } = useTranslation();
  const agent = useAgent(id);
  const [hover, setHover] = useState(false);
  if (!agent) return null;
  const dotColor = STATUS_DOT[agent.status] ?? 'var(--cth-ink-300)';
  const sub = ticketLabel
    ? ticketLabel
    : agent.sleeping
      ? t('orgRoster.sleeping')
      : agent.status === 'idle'
        ? (agent.description?.split(/[（(]/)[0]?.trim() || t('orgRoster.idle'))
        : agent.action || agent.status;

  return (
    <div style={{ display: 'flex', alignItems: 'stretch', paddingLeft: 12, paddingRight: 6, position: 'relative' }}>
      {/* Hairline tree guide */}
      <span
        aria-hidden="true"
        style={{
          width: 12, flexShrink: 0, position: 'relative',
          borderLeft: '1px solid var(--cth-ink-300)',
          ...(isLast ? { height: '50%' } : {})
        }}
      >
        <span style={{
          position: 'absolute', left: 0, top: isLast ? '100%' : '50%',
          width: 10, height: 1, background: 'var(--cth-ink-300)'
        }} />
      </span>
      <button
        type="button"
        onClick={() => onOpen(id)}
        onContextMenu={(e) => onContextMenu(e, id)}
        onMouseEnter={() => setHover(true)}
        onMouseLeave={() => setHover(false)}
        title={`${agent.name} · ${agent.status}${agent.description ? `\n${agent.description}` : ''}`}
        style={{
          flex: 1, minWidth: 0, height: 36,
          display: 'flex', alignItems: 'center', gap: 6, padding: '0 6px',
          border: 'none', cursor: 'pointer', textAlign: 'left',
          background: active ? 'var(--cth-paper-100)' : hover ? 'var(--cth-cream-50)' : 'transparent',
          boxShadow: active ? 'inset 2px 0 0 var(--cth-ink-900), inset 0 0 0 1px var(--cth-ink-300)' : 'none'
        }}
      >
        <span style={{
          width: 22, height: 22, flexShrink: 0, overflow: 'hidden',
          display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
          background: `var(--cth-${agent.accent}-light)`,
          boxShadow: 'inset 0 0 0 1px var(--cth-ink-100)'
        }}>
          <SpritePortrait character={agent.character} size={20} />
        </span>
        <span style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 0 }}>
          <span style={{ display: 'flex', alignItems: 'center', gap: 4, minWidth: 0 }}>
            <span style={{
              width: 6, height: 6, flexShrink: 0, borderRadius: 1, background: dotColor,
              boxShadow: 'inset 0 0 0 1px rgba(26,19,32,0.25)'
            }} />
            <span style={{
              fontFamily: 'var(--cth-font-ui)', fontSize: 'var(--cth-text-sm)', lineHeight: '14px',
              color: 'var(--cth-ink-900)', fontWeight: active ? 600 : 400,
              whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis'
            }}>{agent.name}</span>
          </span>
          <span style={{
            fontFamily: ticketLabel ? 'var(--cth-font-mono)' : 'var(--cth-font-ui)',
            fontSize: 'var(--cth-text-xs)', lineHeight: '12px', color: 'var(--cth-ink-500)',
            whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis'
          }}>{sub}</span>
        </span>
        <span style={{ fontSize: 'var(--cth-text-xs)', color: 'var(--cth-ink-300)', flexShrink: 0, fontFamily: 'var(--cth-font-mono)' }}>
          {relativeAge(agent.recentTextTs)}
        </span>
      </button>
    </div>
  );
}

function PoolRow<T extends Agent>({
  entry,
  isLast,
  expanded,
  activeId,
  ticketLabelFor,
  onToggle,
  onOpen,
  onContextMenu
}: {
  entry: Extract<MemberEntry<T>, { kind: 'pool' }>;
  isLast: boolean;
  expanded: boolean;
  activeId: string | null;
  ticketLabelFor: (id: string) => string | undefined;
  onToggle: () => void;
  onOpen: (id: string) => void;
  onContextMenu: (e: React.MouseEvent, id: string) => void;
}) {
  const { t } = useTranslation();
  const statusLabel = entry.stats.blocked > 0
    ? t('orgRoster.blockedCount', { count: entry.stats.blocked })
    : entry.stats.working > 0
      ? t('orgRoster.workingCount', { count: entry.stats.working })
      : entry.stats.waiting > 0
        ? t('orgRoster.waitingCount', { count: entry.stats.waiting })
        : t('orgRoster.standby');
  const statusColor = entry.stats.blocked > 0
    ? 'var(--cth-status-blocked)'
    : entry.stats.working > 0
      ? 'var(--cth-status-working)'
      : 'var(--cth-ink-500)';
  return (
    <div>
      <div style={{ display: 'flex', alignItems: 'stretch', paddingLeft: 12, paddingRight: 6 }}>
        <span
          aria-hidden="true"
          style={{
            width: 12, flexShrink: 0, position: 'relative',
            borderLeft: '1px solid var(--cth-ink-300)',
            ...(isLast && !expanded ? { height: '50%' } : {})
          }}
        >
          <span style={{ position: 'absolute', left: 0, top: isLast && !expanded ? '100%' : '50%', width: 10, height: 1, background: 'var(--cth-ink-300)' }} />
        </span>
        <button
          type="button"
          onClick={onToggle}
          style={{
            flex: 1, minWidth: 0, height: 30,
            display: 'flex', alignItems: 'center', gap: 5, padding: '0 6px',
            border: 'none', cursor: 'pointer', textAlign: 'left',
            background: 'var(--cth-cream-100)',
            boxShadow: 'inset 0 0 0 1px var(--cth-ink-200)'
          }}
        >
          <span style={{ fontSize: 'var(--cth-text-xs)', color: 'var(--cth-ink-500)' }}>{expanded ? '▾' : '▸'}</span>
          <span style={{
            fontFamily: 'var(--cth-font-ui)', fontSize: 'var(--cth-text-sm)', color: 'var(--cth-ink-900)',
            whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', flex: 1
          }}>
            {entry.label} ×{entry.members.length}
          </span>
          <span style={{
            fontSize: 'var(--cth-text-xs)', fontFamily: 'var(--cth-font-mono)', flexShrink: 0,
            color: statusColor
          }}>
            {statusLabel}
          </span>
        </button>
      </div>
      {expanded && entry.members.map((m, idx) => (
        <div key={m.id} style={{ paddingLeft: 12 }}>
          <CompactTreeRow
            id={m.id}
            active={m.id === activeId}
            isLast={idx === entry.members.length - 1}
            ticketLabel={ticketLabelFor(m.id)}
            onOpen={onOpen}
            onContextMenu={onContextMenu}
          />
        </div>
      ))}
    </div>
  );
}

function DeptCard({
  dept,
  expanded,
  activeId,
  askCount,
  expandedPools,
  ticketLabelFor,
  onToggle,
  onDrillDown,
  onTogglePool,
  onOpen,
  onContextMenu
}: {
  dept: OrgDepartmentView<Agent>;
  expanded: boolean;
  activeId: string | null;
  askCount?: number;
  expandedPools: Record<string, boolean>;
  ticketLabelFor: (id: string) => string | undefined;
  onToggle: () => void;
  onDrillDown: () => void;
  onTogglePool: (poolKey: string) => void;
  onOpen: (id: string) => void;
  onContextMenu: (e: React.MouseEvent, id: string) => void;
}) {
  const { t } = useTranslation();
  const lead = dept.lead;
  const repoInfo = parseWorktreePath(dept.repoPath);
  const metaParts: string[] = [];
  if (dept.repoPaths && dept.repoPaths.length > 1) {
    const names = dept.repoPaths.map((p) => p.replace(/\\/g, '/').split('/').filter(Boolean).pop() || p);
    metaParts.push(`${names.length} repos: ${names.join(', ')}`);
  } else if (dept.repoPaths && dept.repoPaths.length === 1) {
    metaParts.push(dept.repoPaths[0].replace(/\\/g, '/').split('/').filter(Boolean).pop() || dept.repoPaths[0]);
  } else if (repoInfo.repoName && repoInfo.repoName !== 'unknown') {
    metaParts.push(repoInfo.repoName);
  }
  if (dept.baseBranch) metaParts.push(dept.baseBranch);
  if (dept.worktreePrefix) metaParts.push(`.worktrees/${dept.worktreePrefix}*`);
  if (dept.writeScopes?.length) metaParts.push(dept.writeScopes.join(', '));
  const leadActive = lead ? lead.id === activeId : false;

  return (
    <div style={{ margin: '8px 6px 0', background: 'var(--cth-cream-100)', boxShadow: 'inset 0 0 0 1px var(--cth-ink-300)' }}>
      {/* Department / Lead Header */}
      <div
        onContextMenu={(e) => { if (lead) onContextMenu(e, lead.id); }}
        style={{
          padding: '6px 8px',
          background: leadActive ? 'var(--cth-paper-100)' : 'var(--cth-cream-50)',
          boxShadow: leadActive ? 'inset 2px 0 0 var(--cth-ink-900), inset 0 -1px 0 var(--cth-ink-200)' : 'inset 0 -1px 0 var(--cth-ink-200)',
          display: 'flex', flexDirection: 'column', gap: 3
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
          {lead ? (
            <button
              type="button"
              onClick={() => onOpen(lead.id)}
              onContextMenu={(e) => onContextMenu(e, lead.id)}
              style={{
                width: 24, height: 24, flexShrink: 0, padding: 0, border: 'none', cursor: 'pointer', overflow: 'hidden',
                display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
                background: `var(--cth-${lead.accent}-light)`,
                boxShadow: 'inset 0 0 0 1px var(--cth-ink-300)'
              }}
              title={lead.name}
            >
              <SpritePortrait character={lead.character} size={22} />
            </button>
          ) : (
            <span style={{ flexShrink: 0, display: 'inline-flex', opacity: 0.7 }}><Icon name="folder" size={1} /></span>
          )}
          <button
            type="button"
            onClick={() => (lead ? onOpen(lead.id) : onToggle())}
            style={{
              flex: 1, minWidth: 0, padding: 0, border: 'none', background: 'transparent', cursor: 'pointer', textAlign: 'left',
              display: 'flex', alignItems: 'center', gap: 5
            }}
          >
            {lead && (
              <span
                style={{
                  width: 6, height: 6, flexShrink: 0, borderRadius: 1,
                  background: STATUS_DOT[lead.status] ?? 'var(--cth-ink-300)',
                  boxShadow: 'inset 0 0 0 1px rgba(26,19,32,0.25)'
                }}
                title={`${lead.name} · ${lead.status}`}
              />
            )}
            <span style={{
              fontFamily: 'var(--cth-font-label)', fontSize: 'var(--cth-text-xs)', color: 'var(--cth-ink-900)',
              whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis'
            }}>{dept.name}</span>
            {lead && dept.isExplicitLead && (
              <span style={{
                flexShrink: 0, padding: '0 4px',
                fontFamily: 'var(--cth-font-label)', fontSize: '10px', lineHeight: '14px',
                background: 'var(--cth-sky-light)', color: 'var(--cth-ink-900)',
                boxShadow: 'inset 0 0 0 1px var(--cth-sky)'
              }}>{t('orgRoster.leadBadge')}</span>
            )}
            {lead && dept.name !== lead.name && (
              <span style={{
                fontSize: '10px', color: 'var(--cth-ink-500)',
                whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis'
              }}>{lead.name}</span>
            )}
          </button>
          {askCount && askCount > 0 ? (
            <span
              title={t('orgRoster.askCountTitle', { count: askCount })}
              style={{
                flexShrink: 0, padding: '0 5px',
                background: 'var(--cth-lilac)', color: 'var(--cth-ink-900)',
                boxShadow: 'inset 0 0 0 1px var(--cth-ink-300)',
                fontFamily: 'var(--cth-font-mono)', fontSize: '10px', lineHeight: '15px'
              }}
            >
              ?{askCount}
            </span>
          ) : null}
          <button
            type="button"
            onClick={onDrillDown}
            title={t('orgRoster.enterDept')}
            style={{
              flexShrink: 0, border: 'none', padding: '1px 5px', cursor: 'pointer',
              background: 'var(--cth-paper-100)', boxShadow: 'inset 0 0 0 1px var(--cth-ink-300)',
              fontFamily: 'var(--cth-font-label)', fontSize: '10px', color: 'var(--cth-ink-700)'
            }}
          >
            {t('orgRoster.enter')} ▸
          </button>
        </div>

        {metaParts.length > 0 && (
          <div style={{
            fontFamily: 'var(--cth-font-mono)', fontSize: '10px', color: 'var(--cth-ink-500)',
            whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis'
          }} title={metaParts.join(' · ')}>
            {metaParts.join(' · ')}
          </div>
        )}

        <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
          <button
            type="button"
            onClick={onToggle}
            style={{
              border: 'none', background: 'transparent', padding: 0, cursor: 'pointer',
              display: 'inline-flex', alignItems: 'center', gap: 4, minWidth: 0, flex: 1, textAlign: 'left'
            }}
          >
            <span style={{ fontSize: 'var(--cth-text-xs)', color: 'var(--cth-ink-500)' }}>{expanded ? '▾' : '▸'}</span>
            <StatsSummary stats={dept.stats} />
          </button>
          {dept.inferred && (
            <span title={t('orgRoster.inferredTip')} style={{ fontSize: '10px', color: 'var(--cth-ink-400)', flexShrink: 0 }}>
              {t('orgRoster.inferred')}
            </span>
          )}
        </div>
      </div>

      {/* Expanded compact L2 member tree */}
      {expanded && dept.memberEntries.length > 0 && (
        <div style={{ padding: '4px 0 6px' }}>
          {dept.memberEntries.map((entry, idx) => {
            const isLast = idx === dept.memberEntries.length - 1;
            if (entry.kind === 'pool') {
              const pk = `${dept.id}:${entry.poolKey}`;
              return (
                <PoolRow
                  key={pk}
                  entry={entry}
                  isLast={isLast}
                  expanded={Boolean(expandedPools[pk])}
                  activeId={activeId}
                  ticketLabelFor={ticketLabelFor}
                  onToggle={() => onTogglePool(pk)}
                  onOpen={onOpen}
                  onContextMenu={onContextMenu}
                />
              );
            }
            return (
              <CompactTreeRow
                key={entry.agent.id}
                id={entry.agent.id}
                active={entry.agent.id === activeId}
                isLast={isLast}
                ticketLabel={ticketLabelFor(entry.agent.id)}
                onOpen={onOpen}
                onContextMenu={onContextMenu}
              />
            );
          })}
        </div>
      )}
    </div>
  );
}

export function RosterModeSwitcher({
  mode,
  onChange
}: {
  mode: RosterViewMode;
  onChange: (m: RosterViewMode) => void;
}) {
  const { t } = useTranslation();
  const options: Array<{ key: RosterViewMode; label: string }> = [
    { key: 'org', label: t('orgRoster.modeOrg') },
    { key: 'worktree', label: t('orgRoster.modeWorktree') },
    { key: 'flat', label: t('orgRoster.modeFlat') }
  ];
  return (
    <div style={{ display: 'flex', gap: 2, padding: '6px 8px', borderBottom: '1px solid var(--cth-ink-300)', background: 'var(--cth-cream-100)' }}>
      {options.map((opt) => {
        const active = mode === opt.key;
        return (
          <button
            key={opt.key}
            type="button"
            onClick={() => onChange(opt.key)}
            style={{
              flex: 1, height: 22, border: 'none', cursor: 'pointer',
              fontFamily: 'var(--cth-font-label)', fontSize: '10px',
              background: active ? 'var(--cth-lemon)' : 'var(--cth-paper-100)',
              color: 'var(--cth-ink-900)',
              boxShadow: active ? 'inset 0 0 0 1px var(--cth-ink-900)' : 'inset 0 0 0 1px var(--cth-ink-300)'
            }}
          >
            {opt.label}
          </button>
        );
      })}
    </div>
  );
}

export function OrgRosterView({
  departments,
  godId,
  activeId,
  renderFullRow,
  onOpen,
  onContextMenu
}: {
  departments: readonly HiveDepartment[];
  godId?: string | null;
  activeId: string | null;
  renderFullRow: (agent: Agent) => React.ReactNode;
  onOpen: (id: string) => void;
  onContextMenu: (e: React.MouseEvent, id: string) => void;
}) {
  const { t } = useTranslation();
  const agents = useStore((s) => s.agents);
  const { tasks } = useTaskLedger(5000);
  const [drillDeptId, setDrillDeptId] = useState<string | null>(null);
  const [directExpanded, setDirectExpanded] = useState(true);
  const [expandedDepts, setExpandedDepts] = useState<Record<string, boolean>>({});
  const [expandedPools, setExpandedPools] = useState<Record<string, boolean>>({});
  const seenDeptsRef = useRef<Set<string>>(new Set());

  const org = useMemo(() => buildOrgView(agents, departments, godId), [agents, departments, godId]);
  const agentsById = useMemo(() => {
    const m: Record<string, OrgAgentLike> = {};
    for (const a of agents) m[a.id] = a;
    return m;
  }, [agents]);
  const waitingTasks = useMemo(() => (tasks ?? []).filter(waitsOnHuman), [tasks]);
  // Seed initial expansion once per department so live status flips never auto-collapse/open untouched groups.
  useEffect(() => {
    const unseen = org.departments.filter((d) => !seenDeptsRef.current.has(d.id));
    if (unseen.length === 0) return;
    const isFirstSeed = seenDeptsRef.current.size === 0;
    const anyActive = unseen.some((d) => d.stats.blocked > 0 || d.stats.working > 0);
    const defaults: Record<string, boolean> = {};
    unseen.forEach((d, i) => {
      seenDeptsRef.current.add(d.id);
      defaults[d.id] = isFirstSeed
        ? (anyActive ? (d.stats.blocked > 0 || d.stats.working > 0) : i === 0)
        : (d.stats.blocked > 0 || d.stats.working > 0);
    });
    setExpandedDepts((prev) => {
      const next = { ...prev };
      for (const [k, v] of Object.entries(defaults)) {
        if (!(k in next)) next[k] = v;
      }
      return next;
    });
  }, [org.departments]);
  const ticketLabelFor = (id: string): string | undefined => {
    const tk = ticketOf(tasks, id);
    return tk ? `${tk.id} ${tk.title}` : undefined;
  };

  // Drill-down mode: auto-clear stale drillDeptId when a department is deleted or renamed.
  const drilled = drillDeptId ? org.departments.find((d) => d.id === drillDeptId) ?? null : null;
  useEffect(() => {
    if (drillDeptId && !drilled) setDrillDeptId(null);
  }, [drillDeptId, drilled]);
  if (drilled) {
    return (
      <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
        <div style={{
          padding: '6px 8px',
          background: 'var(--cth-cream-100)',
          borderBottom: '1px solid var(--cth-ink-300)',
          display: 'flex', alignItems: 'center', gap: 6
        }}>
          <button
            type="button"
            onClick={() => setDrillDeptId(null)}
            style={{
              border: 'none', padding: '2px 6px', cursor: 'pointer',
              background: 'var(--cth-paper-100)', boxShadow: 'inset 0 0 0 1px var(--cth-ink-300)',
              fontFamily: 'var(--cth-font-label)', fontSize: '10px', color: 'var(--cth-ink-900)'
            }}
          >
            ← {t('orgRoster.backToFloor')}
          </button>
          <span style={{
            fontFamily: 'var(--cth-font-label)', fontSize: 'var(--cth-text-xs)', color: 'var(--cth-ink-900)',
            whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', flex: 1
          }}>
            {drilled.name}
          </span>
        </div>
        {(drilled.baseBranch || drilled.writeScopes?.length || drilled.worktreePrefix) && (
          <div style={{
            padding: '4px 10px', fontFamily: 'var(--cth-font-mono)', fontSize: '10px', color: 'var(--cth-ink-500)',
            borderBottom: '1px solid var(--cth-ink-200)'
          }}>
            {[drilled.baseBranch, drilled.worktreePrefix ? `.worktrees/${drilled.worktreePrefix}*` : '', drilled.writeScopes?.join(', ')].filter(Boolean).join(' · ')}
          </div>
        )}
        {drilled.lead && renderFullRow(drilled.lead)}
        {drilled.members.map((m) => renderFullRow(m))}
      </div>
    );
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', paddingBottom: 10 }}>
      {/* L0: Boss card + collapsible direct reports (NO fake misc department) */}
      {org.boss && renderFullRow(org.boss)}
      {org.directReports.length > 0 && (
        <div style={{ margin: '2px 6px 4px', background: 'var(--cth-cream-100)', boxShadow: 'inset 0 0 0 1px var(--cth-ink-200)' }}>
          <button
            type="button"
            onClick={() => setDirectExpanded((v) => !v)}
            style={{
              width: '100%', padding: '4px 8px', border: 'none', background: 'transparent', cursor: 'pointer',
              display: 'flex', alignItems: 'center', gap: 5, textAlign: 'left'
            }}
          >
            <span style={{ fontSize: 'var(--cth-text-xs)', color: 'var(--cth-ink-500)' }}>{directExpanded ? '▾' : '▸'}</span>
            <span style={{ fontFamily: 'var(--cth-font-label)', fontSize: '10px', color: 'var(--cth-ink-700)' }}>
              {t('orgRoster.directReports')}
            </span>
            <span style={{ marginLeft: 'auto' }}>
              <StatsSummary stats={org.directReportStats} />
            </span>
          </button>
          {directExpanded && (
            <div style={{ paddingBottom: 4 }}>
              {org.directReportEntries.map((entry, idx) => (
                <CompactTreeRow
                  key={entry.agent.id}
                  id={entry.agent.id}
                  active={entry.agent.id === activeId}
                  isLast={idx === org.directReportEntries.length - 1}
                  ticketLabel={ticketLabelFor(entry.agent.id)}
                  onOpen={onOpen}
                  onContextMenu={onContextMenu}
                />
              ))}
            </div>
          )}
        </div>
      )}

      {/* L1: Departments / Lead subtrees */}
      {org.departments.map((dept) => {
        const isExpanded = Boolean(expandedDepts[dept.id]);
        const askCount = dept.lead
          ? askMeBadgeForSubtree(waitingTasks, dept.lead.id, agentsById, departments, dept.lead.name, false).mine
          : waitingTasks.filter((tk) => tk.departmentId === dept.id || dept.members.some((m) => m.id === tk.assignee)).length;
        return (
          <DeptCard
            key={dept.id}
            dept={dept}
            expanded={isExpanded}
            activeId={activeId}
            askCount={askCount}
            expandedPools={expandedPools}
            ticketLabelFor={ticketLabelFor}
            onToggle={() => setExpandedDepts((m) => ({ ...m, [dept.id]: !isExpanded }))}
            onDrillDown={() => setDrillDeptId(dept.id)}
            onTogglePool={(pk) => setExpandedPools((m) => ({ ...m, [pk]: !m[pk] }))}
            onOpen={onOpen}
            onContextMenu={onContextMenu}
          />
        );
      })}
    </div>
  );
}

export function WorktreeRosterView({
  renderFullRow
}: {
  renderFullRow: (agent: Agent) => React.ReactNode;
}) {
  const agents = useStore((s) => s.agents);
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const { bosses, groups } = useMemo(() => buildWorktreeGroups(agents), [agents]);

  return (
    <div style={{ display: 'flex', flexDirection: 'column', paddingBottom: 10 }}>
      {bosses.map(renderFullRow)}
      {groups.map((g) => {
        const isCollapsed = Boolean(collapsed[g.key]);
        return (
          <div key={g.key} style={{ marginTop: 12, paddingTop: 8, borderTop: '1px solid var(--cth-ink-300)' }}>
            <button
              type="button"
              onClick={() => setCollapsed((m) => ({ ...m, [g.key]: !isCollapsed }))}
              title={g.key}
              style={{
                width: '100%', display: 'flex', alignItems: 'center', gap: 6,
                padding: '0 10px 6px', border: 'none', background: 'transparent', cursor: 'pointer', textAlign: 'left'
              }}
            >
              <span style={{ fontSize: 'var(--cth-text-xs)', color: 'var(--cth-ink-500)' }}>{isCollapsed ? '▸' : '▾'}</span>
              <span style={{ flexShrink: 0, display: 'inline-flex', opacity: 0.7 }}><Icon name="folder" size={1} /></span>
              <span style={{
                flex: 1, minWidth: 0,
                fontFamily: 'var(--cth-font-label)', fontSize: '10px', color: 'var(--cth-ink-700)',
                whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis'
              }}>
                {g.label}
              </span>
              <StatsSummary stats={g.stats} />
            </button>
            {!isCollapsed && g.members.map(renderFullRow)}
          </div>
        );
      })}
    </div>
  );
}
