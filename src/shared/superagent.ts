/**
 * Shared domain types for the Super-Agent architecture (Stages A–D).
 * Zero Electron imports; usable from main, preload, renderer, and node:test.
 */

export type SuperAgentChannel =
  | 'cli'
  | 'feishu'
  | 'hifox'
  | 'imessage'
  | 'github'
  | 'slack'
  | 'a2a'
  | 'webhook'
  | 'routine';

export const SUPERAGENT_CHANNELS: readonly SuperAgentChannel[] = [
  'cli',
  'feishu',
  'hifox',
  'slack',
  'github',
  'webhook',
  'a2a',
  'routine',
  'imessage'
];

export type RoutingPolicyMode = 'router' | 'observe' | 'pinned';

export interface RoutingPolicy {
  mode: RoutingPolicyMode;
  /** Used only when mode === 'pinned' (e.g. 'temp', 'temp:<agentId>', or '<agentId>'). */
  target?: string;
}

export function normalizeRoutingPolicy(raw: unknown): RoutingPolicy {
  if (raw && typeof raw === 'object') {
    const obj = raw as { mode?: unknown; target?: unknown };
    const mode = obj.mode === 'observe' || obj.mode === 'pinned' || obj.mode === 'router'
      ? obj.mode
      : 'router';
    const target = typeof obj.target === 'string' && obj.target.trim() ? obj.target.trim() : undefined;
    if (mode === 'pinned' && target) return { mode: 'pinned', target };
    if (mode === 'observe') return { mode: 'observe' };
    return { mode: 'router' };
  }
  if (typeof raw === 'string') {
    const s = raw.trim();
    if (!s || s === 'router' || s === 'god') return { mode: 'router' };
    if (s === 'observe') return { mode: 'observe' };
    return { mode: 'pinned', target: s };
  }
  return { mode: 'router' };
}

export type ThreadStatus = 'open' | 'closed' | 'archived';

export interface ThreadRow {
  threadId: string;
  channel: SuperAgentChannel;
  externalRef: string;
  title: string | null;
  subscribedWorkerId: string | null;
  activeAssignmentId: string | null;
  subscribedAt: number | null;
  status: ThreadStatus;
  lastEventAt: number;
  createdAt: number;
  updatedAt: number;
}

export type IngressEventKind =
  | 'message'
  | 'mention'
  | 'comment'
  | 'routine'
  | 'a2a'
  | 'lifecycle_fact'
  | 'handback';

export type IngressEventStatus = 'pending' | 'batched' | 'processed' | 'ignored' | 'failed';

export interface IngressEventRow {
  id: string;
  channel: SuperAgentChannel;
  threadId: string;
  sender: string | null;
  dedupeKey: string | null;
  kind: IngressEventKind;
  text: string;
  payloadJson: string | null;
  status: IngressEventStatus;
  batchId: string | null;
  createdAt: number;
  processedAt: number | null;
}

export type TicketStatus =
  | 'open'
  | 'queued'
  | 'assigned'
  | 'blocked'
  | 'done'
  | 'failed'
  | 'cancelled';

export interface TicketRow {
  id: string;
  threadId: string | null;
  channel: SuperAgentChannel | null;
  title: string;
  body: string;
  status: TicketStatus;
  priority: number;
  currentAssignmentId: string | null;
  hiveTaskId: string | null;
  maxRetries: number;
  recalledMemoryJson: string | null;
  resultSummary: string | null;
  lastError: string | null;
  createdAt: number;
  updatedAt: number;
}

export type AssignmentStatus =
  | 'dispatched'
  | 'running'
  | 'stalled'
  | 'completed'
  | 'failed'
  | 'timed_out'
  | 'killed'
  | 'cancelled';

export interface AssignmentRow {
  id: string;
  ticketId: string;
  threadId: string | null;
  workerId: string;
  engine: string | null;
  attempt: number;
  status: AssignmentStatus;
  objective: string;
  worktreePath: string | null;
  startedAt: number;
  lastHeartbeatAt: number;
  stallNudges: number;
  maxNudges: number;
  timeoutMs: number;
  endedAt: number | null;
  resultSummary: string | null;
  failReason: string | null;
}

export type OutboxStatus =
  | 'pending'
  | 'sending'
  | 'awaiting_approval'
  | 'sent'
  | 'gone'
  | 'dead_letter'
  | 'cancelled';

export interface OutboxRow {
  id: string;
  channel: SuperAgentChannel;
  threadId: string | null;
  externalRef: string;
  ticketId: string | null;
  assignmentId: string | null;
  dedupeKey: string | null;
  body: string;
  payloadJson: string | null;
  status: OutboxStatus;
  attempts: number;
  maxAttempts: number;
  nextAttemptAt: number;
  lastError: string | null;
  createdAt: number;
  sentAt: number | null;
}

export type MemoryScope = 'rule' | 'agent' | 'shared' | 'episode' | 'thread';
export type MemoryKind = 'rule' | 'pinned' | 'fact' | 'episode' | 'summary' | 'note';
export type MemorySourceType =
  | 'stated'
  | 'worker-stated'
  | 'consolidated'
  | 'inferred'
  | 'tool'
  | 'imported'
  | 'unknown';

/** Veracity weights by source provenance (inspired by Oh My Pi veracity-consolidation). */
export const MEMORY_VERACITY_WEIGHTS: Record<MemorySourceType, number> = {
  stated: 1.0,
  consolidated: 0.95,
  'worker-stated': 0.9,
  unknown: 0.8,
  inferred: 0.7,
  imported: 0.6,
  tool: 0.5
};

export interface MemoryEntryRow {
  id: string;
  scope: MemoryScope;
  agentId: string | null;
  threadId: string | null;
  ticketId: string | null;
  kind: MemoryKind;
  title: string;
  content: string;
  tags: string;
  sourcePath: string | null;
  sourceHash: string | null;
  sourceType: MemorySourceType;
  confidence: number;
  mentionCount: number;
  pinned: boolean;
  tainted: boolean;
  supersededBy: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface MemoryConsolidationResult {
  ran: boolean;
  skippedReason?: string;
  scanned: number;
  duplicatesMerged: number;
  staleSuperseded: number;
  digestsCreated: number;
  ranAt: number;
}

export type ManagedSkillProposalStatus = 'pending' | 'approved' | 'rejected';

export interface ManagedSkillProposalRow {
  id: string;
  name: string;
  description: string;
  body: string;
  proposerId: string;
  ticketId: string | null;
  threadId: string | null;
  status: ManagedSkillProposalStatus;
  reviewedBy: string | null;
  reviewNote: string | null;
  writtenPath: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface ManagedSkillEntry {
  name: string;
  description: string;
  path: string;
  bytes: number;
  shadowedByAuthored: boolean;
  updatedAt: number;
}

export interface RecallQuery {
  query: string;
  scopes?: MemoryScope[];
  agentId?: string;
  threadId?: string;
  limit?: number;
  includeSuperseded?: boolean;
}

export interface RecallHit {
  entry: MemoryEntryRow;
  score: number;
  matchedBy: 'fts' | 'like' | 'hybrid' | 'recent';
  excerpt: string;
}

export interface MemoryStats {
  ready: boolean;
  totalActive: number;
  byScope: Record<MemoryScope, number>;
  lastSyncAt: number | null;
}

export type WatchdogExemptReason =
  | 'waiting_human'
  | 'hitl'
  | 'on_hold'
  | 'paused'
  | 'active_turn'
  | 'open_turn'
  | null;

export type WatchdogHealth = 'healthy' | 'exempt' | 'stalled' | 'failed';

export interface WatchdogAssignmentView {
  assignmentId: string;
  ticketId: string;
  ticketTitle: string;
  threadId: string | null;
  channel: SuperAgentChannel | null;
  workerId: string;
  engine: string | null;
  attempt: number;
  status: AssignmentStatus;
  health: WatchdogHealth;
  exemptReason: WatchdogExemptReason;
  stallNudges: number;
  maxNudges: number;
  silentMs: number;
  timeoutMs: number;
  worktreePath: string | null;
  startedAt: number;
  lastHeartbeatAt: number;
}

export interface WatchdogAssignmentState {
  assignmentId: string;
  ticketId: string;
  workerId: string;
  threadId: string | null;
  channel: SuperAgentChannel | null;
  attempt: number;
  status: AssignmentStatus;
  stallNudges: number;
  maxNudges: number;
  lastHeartbeatAt: number;
  exemptReason: WatchdogExemptReason;
  lastCheckedAt: number;
  failReason: string | null;
}

export type AttentionKind =
  | 'observe_outbox'
  | 'observe_ticket'
  | 'watchdog_failed'
  | 'verify_failed'
  | 'outbox_dead_letter'
  | 'skill_proposal';

export type VerifyMode = 'auto' | 'custom' | 'off';

export interface VerifyConfig {
  /** Enable Verify-on-Stop gate when a Worker reports `ready`. Default true (`mode: 'auto'`). */
  enabled?: boolean;
  /** 'auto': detect project verify commands; 'custom': use explicit commands; 'off': skip gate. */
  mode?: VerifyMode;
  /** Explicit verification commands run in order. */
  commands?: string[];
  /** Per-project override commands keyed by workspace path. */
  perProjectCommands?: Record<string, string[]>;
  /** Max auto-bounces back to the worker before escalating ticket to `blocked`. Default 2. */
  maxBounces?: number;
  /** Per-command timeout in ms. Default 90_000. */
  timeoutMs?: number;
}

export interface VerificationCommandResult {
  command: string;
  exitCode: number | null;
  ok: boolean;
  durationMs: number;
  outputTail: string;
  maskedRejected?: boolean;
  timedOut?: boolean;
}

export interface TicketVerificationRow {
  id: string;
  ticketId: string;
  assignmentId: string | null;
  workerId: string | null;
  workspaceCwd: string | null;
  remoteMachineId: string | null;
  passed: boolean;
  summary: string;
  results: VerificationCommandResult[];
  bounceCount: number;
  createdAt: number;
}

export interface DiffFileStat {
  path: string;
  oldPath?: string;
  status: 'added' | 'modified' | 'deleted' | 'renamed';
  additions: number;
  deletions: number;
  diff: string;
  binary?: boolean;
  truncated?: boolean;
}

export interface TicketDeliverySnapshot {
  ticketId: string;
  assignmentId: string | null;
  workspaceCwd: string | null;
  remoteMachineId: string | null;
  branch: string | null;
  baseBranch: string | null;
  headSha: string | null;
  isWorktree: boolean;
  mainRepoRoot: string | null;
  dirty: boolean;
  aheadCount: number;
  files: DiffFileStat[];
  totalAdditions: number;
  totalDeletions: number;
  truncated: boolean;
  prUrl: string | null;
  mergedAt: number | null;
  mergeCommit: string | null;
  updatedAt: number;
}

export interface VerifyDeliveryActionResult {
  ok: boolean;
  verification?: TicketVerificationRow;
  delivery?: TicketDeliverySnapshot | null;
  merged?: boolean;
  mergeCommit?: string | null;
  conflicts?: string[];
  prUrl?: string | null;
  error?: string;
}

export interface AttentionItem {
  id: string;
  kind: AttentionKind;
  title: string;
  body: string;
  channel: SuperAgentChannel | null;
  threadId: string | null;
  ticketId: string | null;
  assignmentId: string | null;
  outboxId: string | null;
  createdAt: number;
  meta?: Record<string, unknown>;
}

export interface TicketDetailView {
  ticket: TicketRow;
  thread: ThreadRow | null;
  events: IngressEventRow[];
  assignments: AssignmentRow[];
  outbox: OutboxRow[];
  recalledMemories: Array<{ id: string; scope: string; title: string; excerpt: string }>;
  verifications: TicketVerificationRow[];
  delivery: TicketDeliverySnapshot | null;
}

export interface ThreadSummaryView {
  thread: ThreadRow;
  pendingCount: number;
  recentEvents: IngressEventRow[];
  tickets: TicketRow[];
  outbox: OutboxRow[];
}

export interface SuperAgentStatusSnapshot {
  ready: boolean;
  paused: boolean;
  batchingThreads: number;
  activeAssignments: number;
  stalledAssignments: number;
  pendingOutbox: number;
  deadLetterOutbox: number;
  attentionCount: number;
  memoryCount: number;
  lastWatchdogTickAt: number | null;
  channels: Record<SuperAgentChannel, { configured: boolean; label: string; note?: string }>;
}

export type HifoxEventType = 'task_assigned' | 'task_comment' | 'chat';

export interface HifoxChannelConfig {
  enabled?: boolean;
  /** External Agent profile name saved by `hifox agent login`. */
  profile?: string;
  /** Optional explicit path to the `hifox` CLI binary. */
  cliPath?: string;
  /** Optional HiFox server URL override. */
  serverUrl?: string;
  /** Event categories accepted by ingress. Defaults to all three. */
  events?: HifoxEventType[];
  /** `inbox wait` long-poll timeout in seconds (default 25). */
  waitTimeoutSec?: number;
}

export interface HifoxProfileSummary {
  profile: string;
  serverUrl?: string;
  agentId?: string;
  agentName?: string;
  organizationId?: string;
  externalSetupState?: string;
  roleCeiling?: string;
  raw?: Record<string, unknown>;
}

export type HifoxConnectionState =
  | 'off'
  | 'missing_cli'
  | 'needs_login'
  | 'starting'
  | 'live'
  | 'error'
  | 'auth_error';

export interface HifoxActivityEntry {
  at: number;
  kind: 'info' | 'inbound' | 'outbound' | 'ack' | 'error';
  message: string;
}

export interface HifoxCliInfo {
  found: boolean;
  path: string | null;
  version: string | null;
}

export interface HifoxRuntimeStatus {
  state: HifoxConnectionState;
  cliPath: string | null;
  cliVersion: string | null;
  profile: string | null;
  serverUrl: string | null;
  agentId: string | null;
  agentName: string | null;
  externalSetupState: string | null;
  roleCeiling: string | null;
  lastEventAt: number | null;
  lastError: string | null;
  activity: HifoxActivityEntry[];
}

export interface FeishuChannelConfig {
  enabled?: boolean;
  appId?: string;
  botOpenId?: string;
  apiBase?: string;
  chats?: Array<{ chatId: string; name?: string; listen: 'all' | 'mentions' }>;
  directMessages?: boolean;
  otherChats?: 'none' | 'mentions';
  pollIntervalMs?: number;
}

export interface A2AChannelConfig {
  enabled?: boolean;
  port?: number;
  agentName?: string;
  agentDescription?: string;
}

export interface CliChannelConfig {
  enabled?: boolean;
}

export interface SuperAgentConfig {
  routingPolicies?: Partial<Record<SuperAgentChannel, RoutingPolicy>>;
  feishu?: FeishuChannelConfig;
  hifox?: HifoxChannelConfig;
  a2a?: A2AChannelConfig;
  cli?: CliChannelConfig;
  batchWindowMs?: number;
  maxRetries?: number;
  evalWaitTimeoutMs?: number;
  stallMs?: number;
  maxNudges?: number;
  verify?: VerifyConfig;
}
