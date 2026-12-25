/**
 * SuperAgentRuntime — Single thin facade mounting Memory, Channels, Outbox,
 * Ingress, ThreadBatchRouter, Watchdog (Stage C), and local authenticated
 * loopback HTTP server (for `md-work.cjs`, CLI, and A2A in Stage D).
 *
 * Keeps `src/main/index.ts` clean and prevents circular dependencies.
 * Zero Electron imports.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type {
  A2AChannelConfig,
  HifoxChannelConfig,
  MemoryConsolidationResult,
  RoutingPolicy,
  SuperAgentChannel,
  SuperAgentStatusSnapshot,
  VerifyConfig
} from '../../shared/superagent';
import {
  ChannelRegistry,
  LocalCliChannelAdapter,
  RoutineChannelAdapter,
  WebhookChannelAdapter,
  type ChannelAdapter
} from './channels';
import { A2AChannelAdapter } from './channels/a2a';
import { FeishuChannelAdapter, type FeishuAdapterConfig } from './channels/feishu';
import { GitHubChannelAdapter, type GitHubAdapterConfig } from './channels/github';
import { HifoxChannelAdapter } from './channels/hifox';
import { IMessageChannelAdapter } from './channels/imessage';
import { SuperAgentIngress } from './ingress';
import { detectExternalTaint, normalizeSourceType, SuperAgentMemory } from './memory';
import { SuperAgentOutbox } from './outbox';
import { ThreadBatchRouter, type RouterDeps, type WorkerReportInput } from './router';
import {
  AssignmentWatchdog,
  type WatchdogAlert,
  type WatchdogDeps,
  type WorkerRuntimeSignals
} from './watchdog';
import {
  VerifyDeliveryService,
  type RemoteVerifyProvider,
  type VerifyDeliveryDeps
} from './verifyDelivery';
import {
  ManagedSkillsService,
  type AuthoredSkillLookupOptions
} from './managedSkills';
import type { PermanentHireRequest, PermanentHireResult } from './permanentHire';
import type { OrgAssignRequest, OrgDepartmentRequest } from './orgControl';
import type { SqliteDatabase } from './sqliteAdapter';

export interface SuperAgentRuntimeOptions {
  getDb: () => SqliteDatabase | null;
  getHiveRoot?: () => string | null;
  getKv?: <T = unknown>(key: string) => T | undefined;
  setKv?: (key: string, value: unknown) => void;
  getRoutingPolicy?: (channel: SuperAgentChannel) => RoutingPolicy;
  getBatchWindowMs?: () => number;
  getMaxRetries?: () => number;
  getEvalWaitTimeoutMs?: () => number;
  getStallThresholdMs?: () => number;
  getBootGraceMs?: () => number;
  isWorkerAlive?: (workerId: string) => boolean;
  inspectWorker?: WatchdogDeps['inspectWorker'];
  remindWorker?: WatchdogDeps['remindWorker'];
  killWorkerTree?: WatchdogDeps['killWorkerTree'];
  onWatchdogAlert?: (alert: WatchdogAlert) => void;
  getFeishuConfig?: () => FeishuAdapterConfig;
  getHifoxConfig?: () => HifoxChannelConfig;
  getGitHubConfig?: () => GitHubAdapterConfig;
  getA2AConfig?: () => A2AChannelConfig;
  fetchImpl?: typeof fetch;
  canAskGod?: () => boolean;
  askGod?: RouterDeps['askGod'];
  deliverToWorker?: RouterDeps['deliverToWorker'];
  dispatchWorker?: RouterDeps['dispatchWorker'];
  mirrorHiveTask?: RouterDeps['mirrorHiveTask'];
  onUpdated?: () => void;
  now?: () => number;
  /** Optional custom HTTP request handler hook (used by Stage D A2A / Feishu webhook routes). */
  extraHttpHandler?: (req: IncomingMessage, res: ServerResponse, pathname: string, bodyText: string) => Promise<boolean>;
  /** Remote worker tunnel: send a Hive Mail message on the control plane. */
  onHiveMailSend?: (msg: {
    from: string;
    to: string;
    act: string;
    subject: string;
    body: string;
    conversation?: string;
    requires_reply?: boolean;
  }) => { ok: boolean; id?: string; error?: string };
  /** Remote worker tunnel: fetch (and optionally drain) Hive Mail inbox messages. */
  onHiveMailInbox?: (workerId: string, drain: boolean) => { ok: boolean; messages: unknown[]; error?: string };
  /** Remote worker tunnel: forward a lifecycle hook payload into HookServer. */
  onRemoteHook?: (payload: Record<string, unknown>) => unknown;
  /** Router / God Agent (or active department Lead) permanent employee hire handler (`POST /work/hire`). */
  onHirePermanentAgent?: (req: PermanentHireRequest, callerId?: string) => Promise<PermanentHireResult>;
  /** Read-only organization tree summary (`GET /work/org`, `POST /work/org/list`). */
  onOrgList?: () => { ok: boolean; [k: string]: unknown };
  /** Orchestrator-only department CRUD (`POST /work/org/departments`). */
  onOrgDepartment?: (req: OrgDepartmentRequest) => { ok: boolean; [k: string]: unknown };
  /** Orchestrator-only existing-agent reassignment (`POST /work/org/assign`). */
  onOrgAssign?: (req: OrgAssignRequest) => { ok: boolean; [k: string]: unknown };
  /** Returns true when `callerId` is the root orchestrator (including custom `reg.godId !== 'god'`). */
  isOrchestratorCaller?: (callerId: string) => boolean;
  /** Returns true when `callerId` is an active ephemeral Team Provisioner Architect (scoped org create/update + hire, never delete). */
  isProvisionerCaller?: (callerId: string) => boolean;
  /** Returns true when `callerId` is an active `tier: 'lead'` agent permitted to hire into its subtree. */
  isLeadCaller?: (callerId: string) => boolean;
  /** Verify-on-Stop & Delivery Credibility options. */
  getVerifyConfig?: () => VerifyConfig;
  resolveWorkerWorkspace?: VerifyDeliveryDeps['resolveWorkerWorkspace'];
  getRemoteProvider?: () => RemoteVerifyProvider | null;
  onBounceToWorker?: VerifyDeliveryDeps['onBounceToWorker'];
  onRejectReworkToWorker?: VerifyDeliveryDeps['onRejectReworkToWorker'];
  /** Authored/bundled skill roots for managed-skills precedence checks. */
  getAuthoredSkillLookup?: () => AuthoredSkillLookupOptions;
  /** Minimum interval between idle sleep memory consolidation passes (ms, default 30m). */
  consolidationIntervalMs?: number;
}

const PAUSED_KV_KEY = 'superagent.paused';
const LAST_CONSOLIDATION_KV_KEY = 'superagent.lastConsolidationAt';
const DEFAULT_CONSOLIDATION_INTERVAL_MS = 30 * 60_000;

function safeStringEqual(a: string, b: string): boolean {
  const ga = Buffer.from(a, 'utf8');
  const gb = Buffer.from(b, 'utf8');
  if (ga.length !== gb.length) return false;
  return timingSafeEqual(ga, gb);
}

const SCOPED_TOKEN_PREFIX = 'mds1.';

function readBody(req: IncomingMessage, maxBytes = 512 * 1024): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) {
        req.destroy(new Error('Request body too large'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function writeJson(res: ServerResponse, status: number, payload: unknown): void {
  const buf = Buffer.from(JSON.stringify(payload), 'utf8');
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': String(buf.length) });
  res.end(buf);
}

export class SuperAgentRuntime {
  readonly memory: SuperAgentMemory;
  readonly channels: ChannelRegistry;
  readonly cliAdapter: LocalCliChannelAdapter;
  readonly feishuAdapter: FeishuChannelAdapter;
  readonly hifoxAdapter: HifoxChannelAdapter;
  readonly githubAdapter: GitHubChannelAdapter;
  readonly a2aAdapter: A2AChannelAdapter;
  readonly imessageAdapter: IMessageChannelAdapter;
  readonly outbox: SuperAgentOutbox;
  readonly router: ThreadBatchRouter;
  readonly ingress: SuperAgentIngress;
  readonly watchdog: AssignmentWatchdog;
  readonly verifyDelivery: VerifyDeliveryService;
  readonly managedSkills: ManagedSkillsService;
  readonly token: string;

  private remoteProvider: RemoteVerifyProvider | null = null;
  private server: Server | null = null;
  private endpointUrl: string | null = null;
  private outboxTimer: ReturnType<typeof setInterval> | null = null;
  private pausedState = false;
  private lastWatchdogTickAt: number | null = null;
  private lastConsolidationAt: number | null = null;
  private stalledAssignmentsCount = 0;
  private extraRouteHandler?: SuperAgentRuntimeOptions['extraHttpHandler'];

  constructor(private readonly opts: SuperAgentRuntimeOptions) {
    this.token = randomBytes(24).toString('hex');
    this.extraRouteHandler = opts.extraHttpHandler;

    this.memory = new SuperAgentMemory(opts.getDb, opts.getHiveRoot, opts.now);
    this.channels = new ChannelRegistry();
    this.cliAdapter = new LocalCliChannelAdapter(() => this.opts.onUpdated?.());
    this.channels.register(this.cliAdapter);
    this.channels.register(new WebhookChannelAdapter());
    this.channels.register(new RoutineChannelAdapter(() => this.opts.onUpdated?.()));

    this.outbox = new SuperAgentOutbox(
      opts.getDb,
      this.channels,
      () => this.isPaused(),
      opts.now,
      () => this.opts.onUpdated?.()
    );

    let ingressRef: SuperAgentIngress | null = null;
    this.router = new ThreadBatchRouter({
      getDb: opts.getDb,
      memory: this.memory,
      outbox: this.outbox,
      getIngress: () => ingressRef,
      isPaused: () => this.isPaused(),
      getRoutingPolicy: opts.getRoutingPolicy,
      getBatchWindowMs: opts.getBatchWindowMs,
      getMaxRetries: opts.getMaxRetries,
      getEvalWaitTimeoutMs: opts.getEvalWaitTimeoutMs,
      isWorkerAlive: opts.isWorkerAlive,
      canAskGod: opts.canAskGod,
      askGod: opts.askGod,
      deliverToWorker: opts.deliverToWorker,
      dispatchWorker: opts.dispatchWorker,
      mirrorHiveTask: opts.mirrorHiveTask,
      onChanged: () => this.opts.onUpdated?.(),
      now: opts.now
    });

    this.ingress = new SuperAgentIngress(
      opts.getDb,
      {
        onThreadPending: (threadId, o) => this.router.scheduleThread(threadId, o),
        onTicketsClosedByLifecycle: (ticketIds) => {
          for (const id of ticketIds) {
            const t = this.router.getTicket(id);
            if (t) this.opts.mirrorHiveTask?.(t);
          }
        },
        onChanged: () => this.opts.onUpdated?.()
      },
      opts.now
    );
    ingressRef = this.ingress;

    this.feishuAdapter = new FeishuChannelAdapter({
      getConfig: () => opts.getFeishuConfig?.() ?? { enabled: false },
      getIngress: () => this.ingress,
      fetchImpl: opts.fetchImpl,
      now: opts.now
    });
    this.hifoxAdapter = new HifoxChannelAdapter({
      getConfig: () => opts.getHifoxConfig?.() ?? { enabled: false },
      getIngress: () => this.ingress,
      getDb: opts.getDb,
      now: opts.now,
      onUpdated: () => this.opts.onUpdated?.()
    });
    this.githubAdapter = new GitHubChannelAdapter({
      getConfig: () => opts.getGitHubConfig?.() ?? { enabled: false },
      getIngress: () => this.ingress,
      fetchImpl: opts.fetchImpl
    });
    this.a2aAdapter = new A2AChannelAdapter({
      getConfig: () => opts.getA2AConfig?.() ?? { enabled: true },
      getEndpoint: () => this.endpointUrl,
      getIngress: () => this.ingress,
      getRouter: () => this.router,
      getOutbox: () => this.outbox
    });
    this.imessageAdapter = new IMessageChannelAdapter();

    this.channels.register(this.feishuAdapter);
    this.channels.register(this.hifoxAdapter);
    this.channels.register(this.githubAdapter);
    this.channels.register(this.a2aAdapter);
    this.channels.register(this.imessageAdapter);

    this.watchdog = new AssignmentWatchdog({
      getDb: opts.getDb,
      router: this.router,
      outbox: this.outbox,
      isPaused: () => this.isPaused(),
      getStallThresholdMs: opts.getStallThresholdMs,
      getBootGraceMs: opts.getBootGraceMs,
      inspectWorker: opts.inspectWorker ?? ((workerId): WorkerRuntimeSignals => ({
        ptyAlive: opts.isWorkerAlive ? opts.isWorkerAlive(workerId) : true
      })),
      remindWorker: opts.remindWorker,
      killWorkerTree: opts.killWorkerTree,
      onAlert: (alert) => {
        opts.onWatchdogAlert?.(alert);
        this.opts.onUpdated?.();
      },
      onChanged: () => {
        const views = this.watchdog.snapshot();
        this.noteWatchdogStats(this.watchdog.lastTick ?? Date.now(), views.filter((v) => v.health === 'stalled').length);
        this.opts.onUpdated?.();
      },
      now: opts.now
    });

    this.verifyDelivery = new VerifyDeliveryService({
      getDb: opts.getDb,
      router: this.router,
      getVerifyConfig: opts.getVerifyConfig,
      resolveWorkerWorkspace: opts.resolveWorkerWorkspace,
      getRemoteProvider: () => this.remoteProvider ?? opts.getRemoteProvider?.() ?? null,
      getGitHubToken: () => opts.getGitHubConfig?.().token,
      fetchImpl: opts.fetchImpl,
      onBounceToWorker: opts.onBounceToWorker,
      onRejectReworkToWorker: opts.onRejectReworkToWorker,
      onChanged: () => this.opts.onUpdated?.(),
      now: opts.now
    });

    this.managedSkills = new ManagedSkillsService(
      opts.getDb,
      opts.getHiveRoot,
      opts.getAuthoredSkillLookup,
      opts.now,
      () => this.opts.onUpdated?.()
    );
  }

  setRemoteProvider(provider: RemoteVerifyProvider | null): void {
    this.remoteProvider = provider;
  }

  registerChannel(adapter: ChannelAdapter): void {
    this.channels.register(adapter);
  }

  setExtraHttpHandler(handler: SuperAgentRuntimeOptions['extraHttpHandler']): void {
    this.extraRouteHandler = handler;
  }

  noteWatchdogStats(lastTickAt: number, stalledCount: number): void {
    this.lastWatchdogTickAt = lastTickAt;
    this.stalledAssignmentsCount = stalledCount;
  }

  get endpoint(): string | null {
    return this.endpointUrl;
  }

  /** Mint a per-agent HMAC-authenticated bearer token bound cryptographically to `agentId`.
   *  Prevents worker PTYs from spoofing `from: "god"` or another agent's identity on `/work/*`. */
  mintScopedToken(agentId: string): string {
    const clean = agentId.trim();
    if (!clean) throw new Error('agentId is required to mint scoped work token');
    const b64 = Buffer.from(clean, 'utf8').toString('base64url');
    const sig = createHmac('sha256', this.token).update(`mds1:${clean}`).digest('hex');
    return `${SCOPED_TOKEN_PREFIX}${b64}.${sig}`;
  }

  /** Verify either the master control-plane token (`callerId: null`) or a per-agent scoped token (`callerId: string`). */
  verifyAuthHeader(authHeader: string | undefined): { ok: true; callerId: string | null } | { ok: false } {
    if (!authHeader || !authHeader.startsWith('Bearer ')) return { ok: false };
    const raw = authHeader.slice(7).trim();
    if (!raw) return { ok: false };
    if (safeStringEqual(raw, this.token)) {
      return { ok: true, callerId: null };
    }
    if (raw.startsWith(SCOPED_TOKEN_PREFIX)) {
      const parts = raw.split('.');
      if (parts.length !== 3 || !parts[1] || !/^[0-9a-f]{64}$/.test(parts[2])) return { ok: false };
      const agentId = Buffer.from(parts[1], 'base64url').toString('utf8');
      if (!agentId || agentId.trim() !== agentId) return { ok: false };
      if (Buffer.from(agentId, 'utf8').toString('base64url') !== parts[1]) return { ok: false };
      const expectedSig = createHmac('sha256', this.token).update(`mds1:${agentId}`).digest('hex');
      if (!safeStringEqual(parts[2], expectedSig)) return { ok: false };
      return { ok: true, callerId: agentId };
    }
    return { ok: false };
  }

  private isOrchestrator(callerId: string): boolean {
    const low = callerId.toLowerCase();
    if (low === 'god' || low === 'router' || low === 'operator') return true;
    return Boolean(this.opts.isOrchestratorCaller?.(callerId));
  }

  private isProvisioner(callerId: string): boolean {
    return Boolean(this.opts.isProvisionerCaller?.(callerId));
  }

  /** Env variables injected into Worker PTYs so `md-work.cjs` talks back to this runtime. */
  workerEnv(args: { workerId: string; ticketId?: string; assignmentId?: string; threadId?: string; hiveOutboxDir?: string; mdWorkCliPath?: string }): Record<string, string> {
    const cleanWorkerId = typeof args.workerId === 'string' ? args.workerId.trim() : '';
    return {
      ...(this.endpointUrl ? { MD_WORK_ENDPOINT: this.endpointUrl } : {}),
      ...(cleanWorkerId ? { MD_WORK_TOKEN: this.mintScopedToken(cleanWorkerId) } : {}),
      MD_WORKER_ID: args.workerId,
      ...(args.ticketId ? { MD_TICKET_ID: args.ticketId } : {}),
      ...(args.assignmentId ? { MD_ASSIGNMENT_ID: args.assignmentId } : {}),
      ...(args.threadId ? { MD_THREAD_ID: args.threadId } : {}),
      ...(args.hiveOutboxDir ? { MD_HIVE_OUTBOX: args.hiveOutboxDir } : {}),
      ...(args.mdWorkCliPath ? { MD_WORK_CLI: args.mdWorkCliPath } : {})
    };
  }

  isPaused(): boolean {
    return this.pausedState;
  }

  setPaused(paused: boolean): boolean {
    this.pausedState = Boolean(paused);
    try { this.opts.setKv?.(PAUSED_KV_KEY, this.pausedState); } catch { /* best-effort */ }
    if (!this.pausedState) {
      void this.router.flushAll();
      void this.outbox.drainDue();
    }
    this.opts.onUpdated?.();
    return this.pausedState;
  }

  /** Recover persisted Pause state, interrupted batches/outbox rows, and start loopback server + outbox pump. */
  async start(port = 0): Promise<{ endpoint: string }> {
    try {
      const saved = this.opts.getKv?.<boolean>(PAUSED_KV_KEY);
      if (typeof saved === 'boolean') this.pausedState = saved;
      const savedCons = this.opts.getKv?.<number>(LAST_CONSOLIDATION_KV_KEY);
      if (typeof savedCons === 'number' && Number.isFinite(savedCons)) this.lastConsolidationAt = savedCons;
    } catch { /* default false */ }

    this.outbox.recover();
    this.router.recover();
    try { this.memory.syncHiveMarkdown(); } catch { /* best-effort */ }

    if (!this.server) {
      await this.startHttpServer(port);
    }

    if (!this.outboxTimer) {
      this.outboxTimer = setInterval(() => {
        if (!this.isPaused()) void this.outbox.drainDue();
      }, 2_000);
      if (typeof this.outboxTimer.unref === 'function') this.outboxTimer.unref();
    }

    void this.hifoxAdapter.syncLifecycle();

    return { endpoint: this.endpointUrl! };
  }

  async stop(): Promise<void> {
    this.router.stop();
    await this.hifoxAdapter.stop();
    if (this.outboxTimer) {
      clearInterval(this.outboxTimer);
      this.outboxTimer = null;
    }
    await this.outbox.waitForIdle();
    if (this.server) {
      const srv = this.server;
      this.server = null;
      this.endpointUrl = null;
      await new Promise<void>((resolve) => {
        (srv as Server & { closeAllConnections?: () => void }).closeAllConnections?.();
        srv.close(() => resolve());
      });
    }
  }

  private startHttpServer(port: number): Promise<void> {
    return new Promise((resolve, reject) => {
      const srv = createServer(async (req, res) => {
        try {
          const url = new URL(req.url ?? '/', 'http://127.0.0.1');
          const pathname = url.pathname;
          const bodyText = req.method === 'POST' || req.method === 'PUT' ? await readBody(req) : '';

          // Built-in Stage D protocol endpoints (A2A, Feishu webhook, GitHub webhook).
          if (await this.a2aAdapter.handleHttp(req, res, pathname, bodyText)) {
            return;
          }
          if (req.method === 'POST' && pathname === '/feishu/webhook') {
            const out = this.feishuAdapter.handleWebhook(req.headers, bodyText);
            writeJson(res, out.status, out.body);
            return;
          }
          if (req.method === 'POST' && pathname === '/github/webhook') {
            const evHeader = Array.isArray(req.headers['x-github-event'])
              ? req.headers['x-github-event'][0]
              : String(req.headers['x-github-event'] ?? '');
            const parsed = JSON.parse(bodyText || '{}');
            const out = this.githubAdapter.handleWebhook(evHeader, parsed);
            writeJson(res, out.status, out.body);
            return;
          }

          // Allow public/extra handlers (e.g. custom routes).
          if (this.extraRouteHandler && await this.extraRouteHandler(req, res, pathname, bodyText)) {
            return;
          }

          const auth = this.verifyAuthHeader(req.headers.authorization);
          if (!auth.ok) {
            writeJson(res, 401, { ok: false, error: 'Unauthorized' });
            return;
          }

          if (pathname.startsWith('/work/')) {
            const parsedBody = bodyText ? JSON.parse(bodyText) : {};
            const rpc = await this.handleWorkRpc(
              req.method ?? 'GET',
              pathname,
              parsedBody,
              auth.callerId ? { authenticatedCallerId: auth.callerId } : undefined
            );
            writeJson(res, rpc.status, rpc.body);
            return;
          }

          // Control-plane CLI endpoints require the master token (never a worker-scoped token).
          if (auth.callerId !== null) {
            writeJson(res, 403, { ok: false, error: 'Scoped worker token cannot access control-plane CLI routes' });
            return;
          }

          if (req.method === 'POST' && pathname === '/cli/send') {
            const payload = JSON.parse(bodyText || '{}') as { thread?: string; text?: string; sender?: string; immediate?: boolean; dedupeKey?: string };
            const externalRef = payload.thread?.trim() || 'cli-default';
            const resIngest = this.ingress.ingest({
              channel: 'cli',
              externalRef,
              sender: payload.sender ?? 'cli',
              dedupeKey: payload.dedupeKey ?? null,
              text: payload.text ?? '',
              immediate: payload.immediate !== false
            });
            if (resIngest.accepted && !resIngest.lifecycleClosed && payload.immediate !== false) {
              await this.router.flushThread(resIngest.thread.threadId);
            }
            writeJson(res, resIngest.accepted ? 200 : 400, resIngest);
            return;
          }

          if (req.method === 'GET' && pathname === '/cli/thread') {
            const ref = url.searchParams.get('thread') || 'cli-default';
            const threadId = ref.includes(':') ? ref : `cli:${ref}`;
            const thread = this.router.getThread(threadId);
            const outbox = this.outbox.list({ threadId, limit: 30 });
            const tickets = this.router.listTickets({ channel: 'cli', limit: 30 }).filter((t) => t.threadId === threadId);
            writeJson(res, 200, { ok: true, thread, tickets, outbox });
            return;
          }

          writeJson(res, 404, { ok: false, error: 'Not found' });
        } catch (err) {
          writeJson(res, 500, { ok: false, error: err instanceof Error ? err.message : String(err) });
        }
      });

      srv.on('error', reject);
      srv.listen(port, '127.0.0.1', () => {
        const addr = srv.address();
        const boundPort = typeof addr === 'object' && addr ? addr.port : port;
        this.server = srv;
        this.endpointUrl = `http://127.0.0.1:${boundPort}`;
        resolve();
      });
    });
  }

  /** Unified `/work/*` RPC dispatcher shared by local HTTP, Scheme A SSH `-R` tunnel,
   *  and Scheme B WebSocket `work.rpc` multiplexer. */
  async handleWorkRpc(
    method: string,
    pathname: string,
    body: unknown,
    ctx?: { authenticatedCallerId?: string | null; machineId?: string }
  ): Promise<{ status: number; body: unknown }> {
    const m = method.toUpperCase();
    const payload = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
    const authCaller = typeof ctx?.authenticatedCallerId === 'string' && ctx.authenticatedCallerId.trim()
      ? ctx.authenticatedCallerId.trim()
      : null;

    if (m === 'GET' && pathname === '/work/status') {
      return { status: 200, body: { ok: true, status: this.status() } };
    }
    if (m === 'POST' && pathname === '/work/report') {
      const out = await this.verifyDelivery.handleWorkerReport(payload as unknown as WorkerReportInput);
      const status = out.ok ? 200 : (out.bounced || out.escalated ? 422 : 400);
      return { status, body: out };
    }
    if (m === 'POST' && pathname === '/work/handback') {
      const out = await this.router.handback(payload as unknown as { eventId: string; workerId: string; reason: string });
      return { status: out.ok ? 200 : 400, body: out };
    }
    if (m === 'POST' && pathname === '/work/memory/search') {
      const hits = this.memory.recall({
        query: typeof payload.query === 'string' ? payload.query : '',
        limit: typeof payload.limit === 'number' ? payload.limit : 8,
        threadId: typeof payload.threadId === 'string' ? payload.threadId : undefined
      });
      return { status: 200, body: { ok: true, hits } };
    }
    if (m === 'POST' && (pathname === '/work/remember' || pathname === '/work/memory/remember')) {
      const content = typeof payload.content === 'string' ? payload.content.trim() : '';
      if (!content) {
        return { status: 400, body: { ok: false, error: 'Memory content is required' } };
      }
      const bodyCaller = typeof payload.workerId === 'string' && payload.workerId.trim()
        ? payload.workerId.trim()
        : (typeof payload.agentId === 'string' ? payload.agentId.trim() : '');
      const caller = authCaller ?? bodyCaller;
      const rawScope = typeof payload.scope === 'string' ? payload.scope.trim().toLowerCase() : 'agent';
      const isGodCaller = Boolean(caller) && this.isOrchestrator(caller);
      if (rawScope === 'rule') {
        return { status: 403, body: { ok: false, error: 'Workers cannot write directly to scope "rule"; save to agent/project/global and promote via human review' } };
      }
      let scope: 'agent' | 'shared' | 'episode' | 'thread' = 'agent';
      const extraTags: string[] = [];
      if (rawScope === 'project') {
        scope = 'shared';
        extraTags.push('scope:project');
        if (typeof payload.project === 'string' && payload.project.trim()) {
          extraTags.push(`project:${payload.project.trim()}`);
        }
      } else if (rawScope === 'global' || rawScope === 'shared') {
        scope = 'shared';
        if (rawScope === 'global') extraTags.push('scope:global');
      } else if (rawScope === 'episode') {
        scope = 'episode';
      } else if (rawScope === 'thread') {
        scope = 'thread';
      } else {
        scope = 'agent';
      }
      const inputTags = Array.isArray(payload.tags)
        ? payload.tags.map((t) => String(t).trim()).filter(Boolean)
        : (typeof payload.tags === 'string' ? payload.tags.split(/[,\s]+/).map((t) => t.trim()).filter(Boolean) : []);
      const sourceType = normalizeSourceType(
        payload.sourceType,
        isGodCaller ? 'stated' : 'worker-stated'
      );
      const tainted = payload.tainted === true || detectExternalTaint(content);
      const confidence = typeof payload.confidence === 'number' ? payload.confidence : undefined;
      try {
        const entry = this.memory.remember({
          scope,
          kind: scope === 'episode' ? 'episode' : 'fact',
          agentId: caller || null,
          threadId: typeof payload.threadId === 'string' && payload.threadId.trim() ? payload.threadId.trim() : null,
          ticketId: typeof payload.ticketId === 'string' && payload.ticketId.trim() ? payload.ticketId.trim() : null,
          title: typeof payload.title === 'string' ? payload.title : undefined,
          content,
          tags: [...new Set([...inputTags, ...extraTags])],
          sourceType,
          confidence,
          tainted,
          pinned: false
        });
        this.opts.onUpdated?.();
        return { status: 200, body: { ok: true, entry } };
      } catch (err) {
        return { status: 400, body: { ok: false, error: err instanceof Error ? err.message : String(err) } };
      }
    }
    if (m === 'POST' && pathname === '/work/memory/consolidate') {
      const out = this.maybeRunIdleConsolidation({
        force: payload.force === true,
        dryRun: payload.dryRun === true
      });
      return { status: 200, body: { ok: true, result: out } };
    }
    if (m === 'POST' && pathname === '/work/hive-mail') {
      if (!this.opts.onHiveMailSend) {
        return { status: 501, body: { ok: false, error: 'Hive mail bridge not configured' } };
      }
      const from = typeof payload.from === 'string' && payload.from.trim() ? payload.from.trim() : 'worker';
      const to = typeof payload.to === 'string' && payload.to.trim() ? payload.to.trim() : 'god';
      const act = typeof payload.act === 'string' && payload.act.trim() ? payload.act.trim() : 'inform';
      const subject = typeof payload.subject === 'string' ? payload.subject : '';
      const msgBody = typeof payload.body === 'string' ? payload.body : '';
      const out = this.opts.onHiveMailSend({
        from,
        to,
        act,
        subject,
        body: msgBody,
        conversation: typeof payload.conversation === 'string' ? payload.conversation : undefined,
        requires_reply: payload.requires_reply === true
      });
      return { status: out.ok ? 200 : 400, body: out };
    }
    if ((m === 'POST' || m === 'GET') && pathname === '/work/hive-inbox') {
      if (!this.opts.onHiveMailInbox) {
        return { status: 501, body: { ok: false, messages: [], error: 'Hive inbox bridge not configured' } };
      }
      const workerId = typeof payload.workerId === 'string' ? payload.workerId.trim() : '';
      const drain = payload.drain === true;
      if (!workerId) return { status: 400, body: { ok: false, messages: [], error: 'workerId required' } };
      const out = this.opts.onHiveMailInbox(workerId, drain);
      return { status: out.ok ? 200 : 400, body: out };
    }
    if (m === 'POST' && pathname === '/work/hook') {
      const out = this.opts.onRemoteHook ? this.opts.onRemoteHook(payload) : {};
      return { status: 200, body: out ?? {} };
    }
    if (m === 'POST' && pathname === '/work/hire') {
      if (!this.opts.onHirePermanentAgent) {
        return { status: 501, body: { ok: false, error: 'Permanent agent hire handler is not configured' } };
      }
      const bodyCaller = typeof payload.from === 'string' && payload.from.trim()
        ? payload.from.trim()
        : (typeof payload.workerId === 'string' && payload.workerId.trim() ? payload.workerId.trim() : '');
      if (authCaller && bodyCaller && bodyCaller !== authCaller) {
        return {
          status: 403,
          body: { ok: false, error: `Caller identity mismatch: authenticated as "${authCaller}" but requested from="${bodyCaller}"` }
        };
      }
      const rawCaller = authCaller ?? bodyCaller;
      if (!rawCaller) {
        return {
          status: 403,
          body: { ok: false, error: 'Permanent hire requires an authenticated caller ("god" or an active department Lead)' }
        };
      }
      const isOrchestrator = this.isOrchestrator(rawCaller);
      const isProvisioner = !isOrchestrator && this.isProvisioner(rawCaller);
      const isLead = !isOrchestrator && !isProvisioner && Boolean(this.opts.isLeadCaller?.(rawCaller));
      if (!isOrchestrator && !isProvisioner && !isLead) {
        return { status: 403, body: { ok: false, error: `Only the Router/Orchestrator ("god") or a department Lead may hire permanent employees (caller="${rawCaller}")` } };
      }
      if (payload.isolate !== undefined && typeof payload.isolate !== 'boolean') {
        return { status: 400, body: { ok: false, error: '"isolate" must be a boolean' } };
      }
      if (payload.parentId !== undefined && payload.parentId !== null && typeof payload.parentId !== 'string') {
        return { status: 400, body: { ok: false, error: '"parentId" must be a string' } };
      }
      if (payload.departmentId !== undefined && payload.departmentId !== null && typeof payload.departmentId !== 'string') {
        return { status: 400, body: { ok: false, error: '"departmentId" must be a string' } };
      }
      if (payload.tier !== undefined && payload.tier !== null && typeof payload.tier !== 'string') {
        return { status: 400, body: { ok: false, error: '"tier" must be a string' } };
      }
      const out = await this.opts.onHirePermanentAgent({
        id: typeof payload.id === 'string' ? payload.id : undefined,
        name: typeof payload.name === 'string' ? payload.name : undefined,
        role: typeof payload.role === 'string' ? payload.role : undefined,
        cwd: typeof payload.cwd === 'string' ? payload.cwd : undefined,
        isolate: typeof payload.isolate === 'boolean' ? payload.isolate : undefined,
        provider: typeof payload.provider === 'string' ? payload.provider : undefined,
        command: typeof payload.command === 'string' ? payload.command : undefined,
        model: typeof payload.model === 'string' ? payload.model : undefined,
        remoteMachineId: typeof payload.remoteMachineId === 'string' ? payload.remoteMachineId : undefined,
        character: typeof payload.character === 'string' ? payload.character : undefined,
        accent: typeof payload.accent === 'string' ? payload.accent : undefined,
        capabilities: Array.isArray(payload.capabilities) ? payload.capabilities.filter((c): c is string => typeof c === 'string') : undefined,
        standingGoal: typeof payload.standingGoal === 'string' ? payload.standingGoal : undefined,
        initialTask: typeof payload.initialTask === 'string' ? payload.initialTask : undefined,
        parentId: typeof payload.parentId === 'string' ? payload.parentId : undefined,
        departmentId: typeof payload.departmentId === 'string' ? payload.departmentId : undefined,
        tier: typeof payload.tier === 'string' ? payload.tier : undefined
      }, rawCaller);
      return { status: out.ok ? 200 : 400, body: out };
    }
    if ((m === 'GET' || m === 'POST') && (pathname === '/work/org' || pathname === '/work/org/list')) {
      if (!this.opts.onOrgList) {
        return { status: 501, body: { ok: false, error: 'Organization control handler is not configured' } };
      }
      const bodyCaller = typeof payload.from === 'string' && payload.from.trim()
        ? payload.from.trim()
        : (typeof payload.workerId === 'string' && payload.workerId.trim() ? payload.workerId.trim() : '');
      if (authCaller && bodyCaller && bodyCaller !== authCaller) {
        return {
          status: 403,
          body: { ok: false, error: `Caller identity mismatch: authenticated as "${authCaller}" but requested from="${bodyCaller}"` }
        };
      }
      const rawCaller = authCaller ?? bodyCaller;
      const canListOrg = Boolean(rawCaller) && (this.isOrchestrator(rawCaller) || this.isProvisioner(rawCaller) || Boolean(this.opts.isLeadCaller?.(rawCaller)));
      if (!canListOrg) {
        return {
          status: 403,
          body: { ok: false, error: `Only the Router/Orchestrator ("god") or an active department Lead may list org state (caller="${rawCaller || 'unknown'}")` }
        };
      }
      const out = this.opts.onOrgList();
      return { status: out.ok ? 200 : 400, body: out };
    }
    if (m === 'POST' && pathname === '/work/org/departments') {
      if (!this.opts.onOrgDepartment) {
        return { status: 501, body: { ok: false, error: 'Organization department handler is not configured' } };
      }
      const bodyCaller = typeof payload.from === 'string' && payload.from.trim()
        ? payload.from.trim()
        : (typeof payload.workerId === 'string' && payload.workerId.trim() ? payload.workerId.trim() : '');
      if (authCaller && bodyCaller && bodyCaller !== authCaller) {
        return {
          status: 403,
          body: { ok: false, error: `Caller identity mismatch: authenticated as "${authCaller}" but requested from="${bodyCaller}"` }
        };
      }
      const rawCaller = authCaller ?? bodyCaller;
      const isOrch = Boolean(rawCaller && this.isOrchestrator(rawCaller));
      const isProv = Boolean(rawCaller && !isOrch && this.isProvisioner(rawCaller));
      if (!isOrch && !isProv) {
        return {
          status: 403,
          body: { ok: false, error: `Only the Router/Orchestrator ("god") may create, update, or delete departments (caller="${rawCaller || 'unknown'}")` }
        };
      }
      if (payload.action !== undefined && typeof payload.action !== 'string') {
        return { status: 400, body: { ok: false, error: '"action" must be a string' } };
      }
      const actionStr = typeof payload.action === 'string' ? payload.action.trim().toLowerCase() : 'upsert';
      if (isProv && (actionStr === 'delete' || actionStr === 'remove')) {
        return {
          status: 403,
          body: { ok: false, error: `Ephemeral team provisioner "${rawCaller}" is not permitted to delete departments` }
        };
      }
      const out = this.opts.onOrgDepartment({
        action: typeof payload.action === 'string' ? payload.action : 'upsert',
        id: payload.id,
        name: payload.name,
        description: payload.description,
        leadId: payload.leadId,
        repoPath: payload.repoPath,
        repoPaths: payload.repoPaths,
        presetId: payload.presetId,
        presetTier: payload.presetTier,
        baseBranch: payload.baseBranch,
        worktreePrefix: payload.worktreePrefix,
        writeScopes: payload.writeScopes,
        childDefaults: payload.childDefaults,
        members: payload.members,
        confirm: payload.confirm,
        force: payload.force
      });
      return { status: out.ok ? 200 : 400, body: out };
    }
    if (m === 'POST' && pathname === '/work/org/assign') {
      if (!this.opts.onOrgAssign) {
        return { status: 501, body: { ok: false, error: 'Organization assignment handler is not configured' } };
      }
      const bodyCaller = typeof payload.from === 'string' && payload.from.trim()
        ? payload.from.trim()
        : (typeof payload.workerId === 'string' && payload.workerId.trim() ? payload.workerId.trim() : '');
      if (authCaller && bodyCaller && bodyCaller !== authCaller) {
        return {
          status: 403,
          body: { ok: false, error: `Caller identity mismatch: authenticated as "${authCaller}" but requested from="${bodyCaller}"` }
        };
      }
      const rawCaller = authCaller ?? bodyCaller;
      if (!rawCaller || (!this.isOrchestrator(rawCaller) && !this.isProvisioner(rawCaller))) {
        return {
          status: 403,
          body: { ok: false, error: `Only the Router/Orchestrator ("god") may reassign existing employees (caller="${rawCaller || 'unknown'}")` }
        };
      }
      const out = this.opts.onOrgAssign({
        agentId: payload.agentId,
        agentIds: payload.agentIds,
        updates: payload.updates,
        departmentId: payload.departmentId,
        parentId: payload.parentId,
        tier: payload.tier,
        leadConfig: payload.leadConfig,
        force: payload.force
      });
      return { status: out.ok ? 200 : 400, body: out };
    }
    if (m === 'POST' && pathname === '/work/skill/propose') {
      const proposerId = typeof payload.workerId === 'string' && payload.workerId.trim()
        ? payload.workerId.trim()
        : (typeof payload.proposerId === 'string' && payload.proposerId.trim() ? payload.proposerId.trim() : 'worker');
      const out = this.managedSkills.propose({
        name: typeof payload.name === 'string' ? payload.name : '',
        description: typeof payload.description === 'string' ? payload.description : '',
        body: typeof payload.body === 'string' ? payload.body : '',
        proposerId,
        ticketId: typeof payload.ticketId === 'string' ? payload.ticketId : null,
        threadId: typeof payload.threadId === 'string' ? payload.threadId : null
      });
      return { status: out.ok ? 200 : 400, body: out };
    }
    if ((m === 'GET' || m === 'POST') && pathname === '/work/skill/list') {
      return {
        status: 200,
        body: {
          ok: true,
          skills: this.managedSkills.listManagedSkills(),
          proposals: this.managedSkills.listProposals({ limit: 50 })
        }
      };
    }
    if (m === 'POST' && pathname === '/work/skill/write') {
      const bodyCaller = typeof payload.from === 'string' && payload.from.trim()
        ? payload.from.trim()
        : (typeof payload.workerId === 'string' ? payload.workerId.trim() : '');
      if (authCaller && bodyCaller && bodyCaller !== authCaller) {
        return {
          status: 403,
          body: { ok: false, error: `Caller identity mismatch: authenticated as "${authCaller}" but requested from="${bodyCaller}"` }
        };
      }
      const caller = authCaller ?? bodyCaller;
      if (!caller || !this.isOrchestrator(caller)) {
        return {
          status: 403,
          body: { ok: false, error: `Only god/router may write managed skills directly (caller="${caller || 'unknown'}"); workers should use "md-work skill propose"` }
        };
      }
      const out = this.managedSkills.writeDirect({
        name: typeof payload.name === 'string' ? payload.name : '',
        description: typeof payload.description === 'string' ? payload.description : '',
        body: typeof payload.body === 'string' ? payload.body : '',
        authorId: caller.toLowerCase(),
        proposedBy: typeof payload.proposedBy === 'string' ? payload.proposedBy : caller.toLowerCase()
      });
      return { status: out.ok ? 200 : 400, body: out };
    }
    return { status: 404, body: { ok: false, error: `Unknown work route: ${m} ${pathname}` } };
  }

  /** Run sleep memory consolidation ONLY during idle ticks (0 active assignments & cooldown elapsed),
   *  unless `force: true` is requested explicitly by an operator/test. */
  maybeRunIdleConsolidation(opts: { force?: boolean; dryRun?: boolean } = {}): MemoryConsolidationResult {
    const ts = this.opts.now ? this.opts.now() : Date.now();
    const db = this.opts.getDb();
    if (!db) {
      return { ran: false, skippedReason: 'db_closed', scanned: 0, duplicatesMerged: 0, staleSuperseded: 0, digestsCreated: 0, ranAt: ts };
    }
    if (!opts.force) {
      if (this.isPaused()) {
        return { ran: false, skippedReason: 'paused', scanned: 0, duplicatesMerged: 0, staleSuperseded: 0, digestsCreated: 0, ranAt: ts };
      }
      const activeRow = db.prepare(
        "SELECT COUNT(*) AS cnt FROM assignments WHERE status IN ('dispatched', 'running', 'stalled')"
      ).get() as { cnt?: number };
      if (Number(activeRow?.cnt ?? 0) > 0) {
        return { ran: false, skippedReason: 'busy', scanned: 0, duplicatesMerged: 0, staleSuperseded: 0, digestsCreated: 0, ranAt: ts };
      }
      const intervalMs = this.opts.consolidationIntervalMs ?? DEFAULT_CONSOLIDATION_INTERVAL_MS;
      if (this.lastConsolidationAt !== null && ts - this.lastConsolidationAt < intervalMs) {
        return { ran: false, skippedReason: 'cooldown', scanned: 0, duplicatesMerged: 0, staleSuperseded: 0, digestsCreated: 0, ranAt: ts };
      }
    }
    const res = this.memory.consolidate({ now: ts, dryRun: opts.dryRun });
    if (res.ran && !opts.dryRun) {
      this.lastConsolidationAt = ts;
      try { this.opts.setKv?.(LAST_CONSOLIDATION_KV_KEY, ts); } catch { /* best-effort */ }
      if (res.duplicatesMerged > 0 || res.staleSuperseded > 0) {
        this.opts.onUpdated?.();
      }
    }
    return res;
  }

  status(): SuperAgentStatusSnapshot {
    const db = this.opts.getDb();
    const memStats = this.memory.stats();
    if (!db) {
      return {
        ready: false,
        paused: this.pausedState,
        batchingThreads: this.router.batchingThreadCount,
        activeAssignments: 0,
        stalledAssignments: 0,
        pendingOutbox: 0,
        deadLetterOutbox: 0,
        attentionCount: 0,
        memoryCount: memStats.totalActive,
        lastWatchdogTickAt: this.lastWatchdogTickAt,
        channels: this.channels.statusMap()
      };
    }

    const activeRow = db.prepare("SELECT COUNT(*) AS cnt FROM assignments WHERE status IN ('dispatched', 'running', 'stalled')").get() as { cnt?: number };
    const stalledRow = db.prepare("SELECT COUNT(*) AS cnt FROM assignments WHERE status = 'stalled'").get() as { cnt?: number };
    const pendingOutboxRow = db.prepare("SELECT COUNT(*) AS cnt FROM outbox WHERE status IN ('pending', 'sending')").get() as { cnt?: number };
    const deadLetterRow = db.prepare("SELECT COUNT(*) AS cnt FROM outbox WHERE status = 'dead_letter'").get() as { cnt?: number };
    const attention = this.router.listAttention();

    return {
      ready: true,
      paused: this.pausedState,
      batchingThreads: this.router.batchingThreadCount,
      activeAssignments: Number(activeRow?.cnt ?? 0),
      stalledAssignments: Math.max(this.stalledAssignmentsCount, Number(stalledRow?.cnt ?? 0)),
      pendingOutbox: Number(pendingOutboxRow?.cnt ?? 0),
      deadLetterOutbox: Number(deadLetterRow?.cnt ?? 0),
      attentionCount: attention.length,
      memoryCount: memStats.totalActive,
      lastWatchdogTickAt: this.lastWatchdogTickAt,
      channels: this.channels.statusMap()
    };
  }
}
