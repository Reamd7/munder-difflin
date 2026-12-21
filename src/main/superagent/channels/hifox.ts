/**
 * HifoxChannelAdapter — Native HiFox (xwings) Super-Agent channel adapter.
 *
 * Replaces the standalone `scripts/xwings-bridge.mjs` prototype by plugging
 * directly into Munder Difflin's Super-Agent pipeline:
 *   - Inbound:  `hifox inbox wait` -> `SuperAgentIngress` (`channel: 'hifox'`)
 *   - Outbound: `SuperAgentOutbox` -> `hifox chat message send` / `task comment` + `inbox ack`
 *
 * Zero Electron imports. Safe across Windows, macOS, and Linux:
 *   - `windowsHide: true` on all spawned subprocesses.
 *   - `taskkill /pid <pid> /t /f` process-tree cleanup on timeout on Windows.
 *   - Strips managed-run env vars (`AGENT_ID`, `RUN_ID`, etc.) so `hifox` accepts
 *     an external-agent profile.
 *   - Tokens for `agent login` are piped solely via stdin, never argv or logs.
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  HifoxActivityEntry,
  HifoxChannelConfig,
  HifoxCliInfo,
  HifoxConnectionState,
  HifoxEventType,
  HifoxProfileSummary,
  HifoxRuntimeStatus,
  OutboxRow
} from '../../../shared/superagent';
import type { ChannelAdapter, SendOutcome } from '../channels';
import type { SuperAgentIngress } from '../ingress';
import type { SqliteDatabase } from '../sqliteAdapter';

const ALL_EVENTS: readonly HifoxEventType[] = ['task_assigned', 'task_comment', 'chat'];
const MANAGED_RUN_ENV_KEYS = [
  'AGENT_ID',
  'RUN_ID',
  'APP_AGENT_ID',
  'APP_RUN_ID',
  'HIFOX_AGENT_ID',
  'HIFOX_RUN_ID'
];
const MAX_ACTIVITY = 60;
const AUTH_ERROR_RE = /\b401\b|UNAUTHORIZED|credential.*(revoked|invalid|expired)/i;
const SETTLED_ITEM_RE = /inbox item is invalid, settled, or superseded/i;
const TERMINAL_ACK_RE = /409|403|conflict|settled|superseded|invalid/i;

export interface HifoxExecResult {
  code: number;
  stdout: string;
  stderr: string;
  timedOut?: boolean;
  errorCode?: string;
}

export interface HifoxExecOptions {
  input?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export type HifoxExecFn = (cmd: string, args: string[], opts?: HifoxExecOptions) => Promise<HifoxExecResult>;

export interface HifoxInboxItem {
  id: string;
  eventType: string;
  claimToken?: string;
  conversationId?: string;
  taskId?: string;
  triggerHumanId?: string;
  context?: Array<Record<string, unknown>>;
  attachments?: Array<Record<string, unknown>>;
  payload?: Record<string, unknown>;
}

export interface HifoxReplyTarget {
  mode: 'chat' | 'task_comment';
  conversationId: string | null;
  taskId: string | null;
  externalRef: string;
}

interface HifoxIngressMeta {
  inboxItemId?: string;
  claimToken?: string;
  mode?: 'chat' | 'task_comment';
  conversationId?: string | null;
  taskId?: string | null;
  eventType?: string;
}

export function scrubHifoxSecrets(value: unknown): string {
  return String(value ?? '').replace(/\b(hfa|hfx|xwa|sk)_[A-Za-z0-9_-]+/g, '<redacted>');
}

export function hifoxOutboxKey(outboxId: string): string {
  return `md-hifox-${createHash('sha256').update(outboxId, 'utf8').digest('hex').slice(0, 24)}`;
}

export function parseJsonLoose(text: string): unknown {
  const raw = String(text ?? '').trim();
  const start = raw.search(/[\[{]/);
  if (start < 0) throw new Error(`no JSON in output: ${scrubHifoxSecrets(raw).slice(0, 240)}`);
  try { return JSON.parse(raw.slice(start)); } catch { /* fallthrough */ }
  for (let cut = raw.length; cut > start; cut = raw.lastIndexOf('\n', cut - 1)) {
    try { return JSON.parse(raw.slice(start, cut)); } catch { /* keep trying */ }
    if (cut <= 0) break;
  }
  throw new Error(`invalid JSON output: ${scrubHifoxSecrets(raw).slice(0, 240)}`);
}

export function buildHifoxEnv(profile?: string, serverUrl?: string, baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...baseEnv };
  for (const k of MANAGED_RUN_ENV_KEYS) delete env[k];
  if (profile?.trim()) env.HIFOX_AGENT_PROFILE = profile.trim();
  if (serverUrl?.trim()) env.HIFOX_SERVER_URL = serverUrl.trim();
  return env;
}

export function classifyHifoxEvent(eventType: string): HifoxEventType {
  if (eventType === 'task_assigned') return 'task_assigned';
  if (eventType === 'task_comment') return 'task_comment';
  return 'chat';
}

export function resolveHifoxReplyTarget(item: HifoxInboxItem): HifoxReplyTarget | null {
  const p = item.payload ?? {};
  const convId = String(item.conversationId || p.conversationId || '').trim() || null;
  const taskId = String(item.taskId || p.taskId || '').trim() || null;
  if (item.eventType === 'task_comment' && taskId) {
    return { mode: 'task_comment', taskId, conversationId: convId, externalRef: `task:${taskId}` };
  }
  if (convId) {
    return { mode: 'chat', conversationId: convId, taskId, externalRef: `conv:${convId}` };
  }
  if (taskId) {
    return { mode: 'task_comment', taskId, conversationId: convId, externalRef: `task:${taskId}` };
  }
  return null;
}

export function buildHifoxInboundText(item: HifoxInboxItem): string {
  const p = item.payload ?? {};
  const sender = String(p.senderName || p.senderId || item.triggerHumanId || 'xwings');
  if (item.eventType === 'task_assigned') {
    const ident = String(p.taskIdentifier || p.taskId || item.taskId || '(unknown task)');
    const parts = [`[hifox task_assigned] ${ident}: ${String(p.title ?? '')}`];
    if (p.descriptionSummary) parts.push('', String(p.descriptionSummary));
    const meta: string[] = [];
    if (p.taskId) meta.push(`taskId=${String(p.taskId)}`);
    if (p.conversationId || item.conversationId) meta.push(`conversation=${String(p.conversationId || item.conversationId)}`);
    if (p.statusName) meta.push(`status=${String(p.statusName)}`);
    if (meta.length) parts.push('', meta.join(' '));
    const atts = Array.isArray(p.attachments) ? (p.attachments as Array<Record<string, unknown>>) : [];
    if (atts.length) {
      parts.push('', 'Attachments:', ...atts.map((a) => `- ${String(a.filename || a.id)}: ${String(a.mimeType || '')} ${String(a.id || '')}`));
    }
    return parts.join('\n');
  }
  if (item.eventType === 'task_comment') {
    const t = (p.task && typeof p.task === 'object' ? p.task : {}) as Record<string, unknown>;
    const c = (p.comment && typeof p.comment === 'object' ? p.comment : {}) as Record<string, unknown>;
    const ident = String(p.taskIdentifier || t.identifier || p.taskId || item.taskId || '(unknown task)');
    const parts = [`[hifox task_comment] ${ident}: ${String(t.title ?? '')}`, `${String(c.authorType || 'user')}: ${String(c.content ?? '')}`];
    const ctx = Array.isArray(p.context) ? (p.context as Array<Record<string, unknown>>) : (Array.isArray(item.context) ? item.context : []);
    if (ctx.length) {
      parts.push('', 'Preceding context:', ...ctx.map((m) => `- ${String(m.authorType || m.authorName || m.senderName || m.senderType || 'user')}: ${String(m.content ?? m.text ?? '')}`));
    }
    const atts = Array.isArray(c.attachments)
      ? (c.attachments as Array<Record<string, unknown>>)
      : (Array.isArray(p.attachments) ? (p.attachments as Array<Record<string, unknown>>) : []);
    if (atts.length) {
      parts.push('', 'Attachments:', ...atts.map((a) => `- ${String(a.filename || a.id)}: ${String(a.mimeType || '')} ${String(a.id || '')}`));
    }
    return parts.join('\n');
  }
  const content = p.content ?? p.message ?? p.text ?? JSON.stringify(p);
  const parts = [
    `[hifox ${item.eventType}] from ${sender}${item.taskId ? ` (task ${item.taskId})` : ''}${item.conversationId ? ` (conversation ${item.conversationId})` : ''}`,
    String(content)
  ];
  if (Array.isArray(item.context) && item.context.length) {
    parts.push('', 'Preceding context:', ...item.context.map((m) => `- ${String(m.senderName || m.senderType || 'user')}: ${String(m.content ?? m.text ?? '')}`));
  }
  if (Array.isArray(item.attachments) && item.attachments.length) {
    parts.push('', 'Attachments:', ...item.attachments.map((a) => `- ${String(a.filename || a.id)}: ${String(a.downloadUrl || '')}`));
  }
  return parts.join('\n');
}

export function normalizeHifoxProfile(raw: unknown): HifoxProfileSummary | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const profile = String(r.profile ?? r.agentProfile ?? r.name ?? '').trim();
  if (!profile) return null;
  return {
    profile,
    serverUrl: typeof r.serverUrl === 'string' ? r.serverUrl : (typeof r.server === 'string' ? r.server : undefined),
    agentId: typeof r.agentId === 'string' ? r.agentId : (typeof r.id === 'string' ? r.id : undefined),
    agentName: typeof r.agentName === 'string' ? r.agentName : (typeof r.displayName === 'string' ? r.displayName : undefined),
    organizationId: typeof r.organizationId === 'string' ? r.organizationId : undefined,
    externalSetupState: typeof r.externalSetupState === 'string' ? r.externalSetupState : undefined,
    roleCeiling: typeof r.roleCeiling === 'string' ? r.roleCeiling : undefined,
    raw: r
  };
}

function killChildTree(child: ReturnType<typeof spawn>): void {
  if (process.platform === 'win32' && child.pid) {
    const killer = spawn('taskkill', ['/pid', String(child.pid), '/t', '/f'], {
      stdio: 'ignore',
      windowsHide: true
    });
    killer.on('error', () => {
      try { child.kill(); } catch { /* already exited */ }
    });
    return;
  }
  try { child.kill('SIGTERM'); } catch { /* already exited */ }
}

function defaultExec(cmd: string, args: string[], opts: HifoxExecOptions = {}): Promise<HifoxExecResult> {
  const timeoutMs = opts.timeoutMs ?? 60_000;
  return new Promise((resolve) => {
    const child = spawn(cmd, args, {
      env: opts.env ?? buildHifoxEnv(),
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let aborted = false;
    const onAbort = (): void => {
      aborted = true;
      killChildTree(child);
    };
    if (opts.signal) {
      if (opts.signal.aborted) {
        onAbort();
      } else {
        opts.signal.addEventListener('abort', onAbort, { once: true });
      }
    }
    const timer = setTimeout(() => {
      timedOut = true;
      killChildTree(child);
    }, timeoutMs);
    const cleanup = (): void => {
      clearTimeout(timer);
      if (opts.signal) opts.signal.removeEventListener('abort', onAbort);
    };
    child.stdout.on('data', (d) => { stdout += d.toString(); });
    child.stderr.on('data', (d) => { stderr += d.toString(); });
    child.on('error', (err: NodeJS.ErrnoException) => {
      cleanup();
      resolve({ code: -1, stdout, stderr: String(err), timedOut, errorCode: err.code });
    });
    child.on('close', (code) => {
      cleanup();
      resolve({ code: aborted ? -1 : (code ?? -1), stdout, stderr, timedOut });
    });
    if (opts.input !== undefined) child.stdin.write(opts.input);
    child.stdin.end();
  });
}

function candidateCliPaths(configured?: string): string[] {
  const candidates: string[] = [];
  if (configured?.trim()) candidates.push(configured.trim());
  if (process.env.HIFOX_BIN?.trim()) candidates.push(process.env.HIFOX_BIN.trim());
  const home = os.homedir();
  if (process.platform === 'win32') {
    candidates.push(path.join(home, '.hifox', 'bin', 'hifox.exe'));
    candidates.push('hifox.exe');
  } else {
    candidates.push(path.join(home, '.hifox', 'bin', 'hifox'));
    candidates.push('/usr/local/bin/hifox');
    candidates.push('/opt/homebrew/bin/hifox');
  }
  candidates.push('hifox');
  return [...new Set(candidates)];
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    if (typeof t.unref === 'function') t.unref();
  });
}

export class HifoxChannelAdapter implements ChannelAdapter {
  readonly channel = 'hifox' as const;
  readonly label = 'hifox';

  private state: HifoxConnectionState = 'off';
  private cliInfo: HifoxCliInfo = { found: false, path: null, version: null };
  private agentInfo: { id: string | null; name: string | null; externalSetupState: string | null; roleCeiling: string | null } = {
    id: null,
    name: null,
    externalSetupState: null,
    roleCeiling: null
  };
  private lastEventAt: number | null = null;
  private lastError: string | null = null;
  private activity: HifoxActivityEntry[] = [];
  private loopRunning = false;
  private stopRequested = false;
  private runGeneration = 0;
  private activeProfile: string | null = null;
  private loopPromise: Promise<void> | null = null;
  private loopAbort: AbortController | null = null;

  constructor(
    private readonly deps: {
      getConfig: () => HifoxChannelConfig;
      getIngress: () => SuperAgentIngress;
      getDb?: () => SqliteDatabase | null;
      execFn?: HifoxExecFn;
      existsFn?: (p: string) => boolean;
      now?: () => number;
      onUpdated?: () => void;
    }
  ) {}

  private get exec(): HifoxExecFn {
    return this.deps.execFn ?? defaultExec;
  }

  private exists(p: string): boolean {
    if (this.deps.existsFn) return this.deps.existsFn(p);
    try { return fs.existsSync(p); } catch { return false; }
  }

  private now(): number {
    return this.deps.now ? this.deps.now() : Date.now();
  }

  private pushActivity(kind: HifoxActivityEntry['kind'], message: string): void {
    const entry: HifoxActivityEntry = {
      at: this.now(),
      kind,
      message: scrubHifoxSecrets(message).slice(0, 400)
    };
    this.activity.unshift(entry);
    if (this.activity.length > MAX_ACTIVITY) this.activity.length = MAX_ACTIVITY;
    this.deps.onUpdated?.();
  }

  private setState(next: HifoxConnectionState, error: string | null = null): void {
    const changed = this.state !== next || this.lastError !== error;
    this.state = next;
    this.lastError = error ? scrubHifoxSecrets(error).slice(0, 400) : null;
    if (changed) this.deps.onUpdated?.();
  }

  isConfigured(): boolean {
    const cfg = this.deps.getConfig();
    return Boolean(cfg.enabled && cfg.profile?.trim());
  }

  status(): HifoxRuntimeStatus {
    const cfg = this.deps.getConfig();
    return {
      state: this.state,
      cliPath: this.cliInfo.path,
      cliVersion: this.cliInfo.version,
      profile: cfg.profile?.trim() || null,
      serverUrl: cfg.serverUrl?.trim() || null,
      agentId: this.agentInfo.id,
      agentName: this.agentInfo.name,
      externalSetupState: this.agentInfo.externalSetupState,
      roleCeiling: this.agentInfo.roleCeiling,
      lastEventAt: this.lastEventAt,
      lastError: this.lastError,
      activity: [...this.activity]
    };
  }

  async detectCli(explicitPath?: string): Promise<HifoxCliInfo> {
    const cfg = this.deps.getConfig();
    const candidates = candidateCliPaths(explicitPath ?? cfg.cliPath);
    for (const candidate of candidates) {
      const looksLikePath = candidate.includes(path.sep) || candidate.includes('/');
      if (looksLikePath && !this.exists(candidate)) continue;
      const r = await this.exec(candidate, ['version'], {
        env: buildHifoxEnv(undefined, cfg.serverUrl),
        timeoutMs: 8_000
      });
      if (r.code === 0) {
        const versionLine = (r.stdout || r.stderr).trim().split(/\r?\n/)[0]?.trim() || null;
        this.cliInfo = { found: true, path: candidate, version: versionLine };
        return this.cliInfo;
      }
      if (r.errorCode === 'ENOENT') continue;
    }
    this.cliInfo = { found: false, path: null, version: null };
    return this.cliInfo;
  }

  private async resolveCliBinary(): Promise<string | null> {
    if (this.cliInfo.found && this.cliInfo.path) return this.cliInfo.path;
    const detected = await this.detectCli();
    return detected.found ? detected.path : null;
  }

  private async runCli(args: string[], opts: { profile?: string; serverUrl?: string; input?: string; timeoutMs?: number; signal?: AbortSignal } = {}): Promise<HifoxExecResult> {
    const cfg = this.deps.getConfig();
    const bin = await this.resolveCliBinary();
    if (!bin) {
      return { code: -1, stdout: '', stderr: 'hifox CLI not found', errorCode: 'ENOENT' };
    }
    const profile = opts.profile ?? cfg.profile?.trim();
    const serverUrl = opts.serverUrl ?? cfg.serverUrl?.trim();
    const prefix: string[] = [];
    if (profile) prefix.push('--agent-profile', profile);
    if (serverUrl) prefix.push('--server-url', serverUrl);
    return this.exec(bin, [...prefix, ...args], {
      env: buildHifoxEnv(profile, serverUrl),
      input: opts.input,
      timeoutMs: opts.timeoutMs,
      signal: opts.signal
    });
  }

  async listProfiles(): Promise<{ ok: boolean; profiles: HifoxProfileSummary[]; error?: string }> {
    const bin = await this.resolveCliBinary();
    if (!bin) return { ok: false, profiles: [], error: 'hifox CLI not found' };
    const cfg = this.deps.getConfig();
    const r = await this.exec(bin, ['agent', 'profiles', '--output', 'json'], {
      env: buildHifoxEnv(undefined, cfg.serverUrl),
      timeoutMs: 12_000
    });
    if (r.code !== 0) {
      return { ok: false, profiles: [], error: scrubHifoxSecrets((r.stderr || r.stdout).trim()).slice(0, 300) };
    }
    try {
      const parsed = parseJsonLoose(r.stdout);
      const list = Array.isArray(parsed)
        ? parsed
        : (parsed && typeof parsed === 'object' && Array.isArray((parsed as { profiles?: unknown[] }).profiles)
          ? (parsed as { profiles: unknown[] }).profiles
          : []);
      const profiles = list.map(normalizeHifoxProfile).filter((p): p is HifoxProfileSummary => Boolean(p));
      return { ok: true, profiles };
    } catch (e) {
      return { ok: false, profiles: [], error: e instanceof Error ? e.message : String(e) };
    }
  }

  async loginProfile(input: { profile: string; token: string; serverUrl?: string }): Promise<{
    ok: boolean;
    profile?: string;
    agentName?: string;
    agentId?: string;
    error?: string;
  }> {
    const profile = input.profile.trim();
    const token = input.token.trim();
    if (!profile) return { ok: false, error: 'Profile name is required' };
    if (!token) return { ok: false, error: 'Token is required' };
    const bin = await this.resolveCliBinary();
    if (!bin) return { ok: false, error: 'hifox CLI not found' };
    const args = ['agent', 'login', '--agent-profile', profile, '--token-stdin', '--output', 'json'];
    if (input.serverUrl?.trim()) args.push('--server', input.serverUrl.trim());
    const r = await this.exec(bin, args, {
      env: buildHifoxEnv(undefined, input.serverUrl),
      input: `${token}\n`,
      timeoutMs: 25_000
    });
    if (r.code !== 0) {
      const msg = scrubHifoxSecrets((r.stderr || r.stdout).trim()).slice(0, 300);
      this.pushActivity('error', `Login failed for profile "${profile}": ${msg}`);
      return { ok: false, error: msg || `exit ${r.code}` };
    }
    this.pushActivity('info', `Authenticated profile "${profile}"`);
    const test = await this.checkConnection(profile, input.serverUrl);
    return {
      ok: true,
      profile,
      agentName: test.agentName,
      agentId: test.agentId
    };
  }

  async logoutProfile(profileName: string): Promise<{ ok: boolean; error?: string }> {
    const profile = profileName.trim();
    if (!profile) return { ok: false, error: 'Profile name is required' };
    const bin = await this.resolveCliBinary();
    if (!bin) return { ok: false, error: 'hifox CLI not found' };
    const r = await this.exec(bin, ['agent', 'logout', '--agent-profile', profile, '--output', 'json'], {
      env: buildHifoxEnv(profile),
      timeoutMs: 20_000
    });
    if (r.code !== 0) {
      const msg = scrubHifoxSecrets((r.stderr || r.stdout).trim()).slice(0, 300);
      return { ok: false, error: msg || `exit ${r.code}` };
    }
    if (this.deps.getConfig().profile?.trim() === profile) {
      this.agentInfo = { id: null, name: null, externalSetupState: null, roleCeiling: null };
      await this.stop();
      this.setState('needs_login');
    }
    this.pushActivity('info', `Logged out profile "${profile}"`);
    return { ok: true };
  }

  async checkConnection(profileOverride?: string, serverUrlOverride?: string): Promise<{
    ok: boolean;
    agentId?: string;
    agentName?: string;
    externalSetupState?: string;
    roleCeiling?: string;
    authError?: boolean;
    error?: string;
  }> {
    const cfg = this.deps.getConfig();
    const profile = (profileOverride ?? cfg.profile ?? '').trim();
    if (!profile) return { ok: false, error: 'No hifox profile selected' };
    const r = await this.runCli(['agent', 'status', '--output', 'json'], {
      profile,
      serverUrl: serverUrlOverride ?? cfg.serverUrl,
      timeoutMs: 20_000
    });
    if (r.errorCode === 'ENOENT') {
      this.setState('missing_cli', 'hifox CLI not found');
      return { ok: false, error: 'hifox CLI not found' };
    }
    if (r.code !== 0) {
      const msg = scrubHifoxSecrets((r.stderr || r.stdout).trim()).slice(0, 300);
      const authError = r.code === 401 || AUTH_ERROR_RE.test(msg);
      return { ok: false, authError, error: msg || `exit ${r.code}` };
    }
    try {
      const me = parseJsonLoose(r.stdout) as Record<string, unknown>;
      const info = {
        id: typeof me.id === 'string' ? me.id : null,
        name: typeof me.name === 'string' ? me.name : null,
        externalSetupState: typeof me.externalSetupState === 'string' ? me.externalSetupState : null,
        roleCeiling: typeof me.roleCeiling === 'string' ? me.roleCeiling : null
      };
      if (!profileOverride || profileOverride === cfg.profile?.trim()) {
        this.agentInfo = info;
        this.deps.onUpdated?.();
      }
      return {
        ok: true,
        agentId: info.id ?? undefined,
        agentName: info.name ?? undefined,
        externalSetupState: info.externalSetupState ?? undefined,
        roleCeiling: info.roleCeiling ?? undefined
      };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  }

  private async reportStatus(state: 'idle' | 'working' | 'thinking' | 'error', detail: string, item?: { conversationId?: string | null; taskId?: string | null }): Promise<void> {
    const args = ['agent', 'status', '--state', state, '--detail', detail.slice(0, 200), '--output', 'json'];
    if (item?.conversationId) args.push('--conversation', item.conversationId);
    if (item?.taskId) args.push('--task', item.taskId);
    try { await this.runCli(args, { timeoutMs: 15_000 }); } catch { /* best-effort */ }
  }

  private async releaseClaim(item: HifoxInboxItem, reason: string): Promise<void> {
    if (!item.claimToken) return;
    try {
      await this.runCli(['inbox', 'release', item.id, '--claim-token', item.claimToken, '--output', 'json'], { timeoutMs: 15_000 });
      this.pushActivity('info', `Released ${item.id}: ${reason}`);
    } catch (e) {
      this.pushActivity('error', `Release failed for ${item.id}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  private allowedEvents(): Set<HifoxEventType> {
    const cfg = this.deps.getConfig();
    const list = Array.isArray(cfg.events) && cfg.events.length ? cfg.events : ALL_EVENTS;
    return new Set(list);
  }

  async handleInboxItem(item: HifoxInboxItem): Promise<{ accepted: boolean; reason?: string; threadId?: string }> {
    const target = resolveHifoxReplyTarget(item);
    if (!target) {
      await this.releaseClaim(item, 'unsupported event target');
      return { accepted: false, reason: 'unsupported_target' };
    }
    const category = classifyHifoxEvent(item.eventType);
    if (!this.allowedEvents().has(category)) {
      await this.releaseClaim(item, `event category ${category} disabled`);
      return { accepted: false, reason: 'event_filtered' };
    }

    const p = item.payload ?? {};
    const sender = String(p.senderName || p.senderId || item.triggerHumanId || 'xwings');
    const text = buildHifoxInboundText(item);
    const meta: HifoxIngressMeta = {
      inboxItemId: item.id,
      claimToken: item.claimToken,
      mode: target.mode,
      conversationId: target.conversationId,
      taskId: target.taskId,
      eventType: item.eventType
    };
    const res = this.deps.getIngress().ingest({
      channel: 'hifox',
      externalRef: target.externalRef,
      sender: `hifox:${sender}`,
      dedupeKey: `hifox:${item.id}`,
      kind: category === 'task_comment' ? 'comment' : 'message',
      text,
      payload: meta as unknown as Record<string, unknown>
    });
    if (res.accepted) {
      this.lastEventAt = this.now();
      this.pushActivity('inbound', `${item.eventType} from ${sender} -> ${target.externalRef}`);
      await this.reportStatus('working', `Handling ${item.eventType}`, target);
      return { accepted: true, threadId: res.thread.threadId };
    }
    return { accepted: false, reason: res.reason };
  }

  private lookupReplyMeta(item: OutboxRow): HifoxIngressMeta {
    if (item.payloadJson) {
      try {
        const parsed = JSON.parse(item.payloadJson) as HifoxIngressMeta;
        if (parsed && (parsed.conversationId || parsed.taskId || parsed.inboxItemId)) return parsed;
      } catch { /* fallthrough */ }
    }
    if (item.threadId && this.deps.getDb) {
      try {
        const db = this.deps.getDb();
        if (db) {
          const row = db.prepare(
            "SELECT payload_json FROM ingress_events WHERE thread_id = ? AND channel = 'hifox' AND payload_json IS NOT NULL ORDER BY created_at DESC LIMIT 1"
          ).get(item.threadId) as { payload_json?: string | null } | undefined;
          if (row?.payload_json) {
            return JSON.parse(row.payload_json) as HifoxIngressMeta;
          }
        }
      } catch { /* fallthrough */ }
    }
    return {};
  }

  /** Outbox outbound delivery: deterministic idempotency key + settled fallback + ack. */
  async send(item: OutboxRow): Promise<SendOutcome> {
    if (!this.isConfigured()) {
      return { status: 'retry', error: 'hifox channel is not configured' };
    }
    const meta = this.lookupReplyMeta(item);
    let mode: 'chat' | 'task_comment' = meta.mode ?? 'chat';
    let convId = meta.conversationId ?? null;
    let taskId = meta.taskId ?? null;
    if (!convId && !taskId) {
      if (item.externalRef.startsWith('task:')) {
        mode = 'task_comment';
        taskId = item.externalRef.slice(5);
      } else if (item.externalRef.startsWith('conv:')) {
        mode = 'chat';
        convId = item.externalRef.slice(5);
      } else {
        mode = 'chat';
        convId = item.externalRef;
      }
    }

    const targetId = mode === 'task_comment' ? taskId : convId;
    if (!targetId) {
      return { status: 'failed', error: `Missing hifox reply target for ${item.externalRef}` };
    }

    const idemKey = hifoxOutboxKey(item.id);
    const sendOnce = async (withInboxItem: boolean): Promise<HifoxExecResult> => {
      const prefix = withInboxItem && meta.inboxItemId ? ['--inbox-item-id', meta.inboxItemId] : [];
      if (mode === 'task_comment') {
        return this.runCli([...prefix, 'task', 'comment', targetId, '--body-stdin', '--idempotency-key', idemKey, '--output', 'json'], {
          input: item.body,
          timeoutMs: 30_000
        });
      }
      return this.runCli([...prefix, 'chat', 'message', 'send', targetId, '--body-stdin', '--idempotency-key', idemKey, '--output', 'json'], {
        input: item.body,
        timeoutMs: 30_000
      });
    };

    let r = await sendOnce(true);
    let msg = scrubHifoxSecrets((r.stderr || r.stdout).trim()).slice(0, 400);
    if (r.code !== 0 && meta.inboxItemId && SETTLED_ITEM_RE.test(msg)) {
      this.pushActivity('info', `Inbox item ${meta.inboxItemId} already settled; sending without inbox-item header`);
      r = await sendOnce(false);
      msg = scrubHifoxSecrets((r.stderr || r.stdout).trim()).slice(0, 400);
    }

    if (r.code !== 0) {
      if (r.code === 401 || AUTH_ERROR_RE.test(msg)) {
        this.setState('auth_error', msg);
        this.stopRequested = true;
        return { status: 'failed', error: msg || 'hifox unauthorized' };
      }
      if (r.errorCode === 'ENOENT') {
        this.setState('missing_cli', 'hifox CLI not found');
        return { status: 'retry', error: 'hifox CLI not found' };
      }
      if (r.timedOut || /timeout|ECONN|ENOTFOUND|429|5\d\d/i.test(msg)) {
        return { status: 'retry', error: msg || 'hifox send timeout' };
      }
      return { status: 'failed', error: msg || `hifox send exit ${r.code}` };
    }

    this.pushActivity('outbound', `Sent ${mode} reply -> ${targetId} (${idemKey})`);

    if (meta.inboxItemId) {
      const ackArgs = ['inbox', 'ack', meta.inboxItemId, '--output', 'json'];
      if (meta.claimToken) ackArgs.push('--claim-token', meta.claimToken);
      const ackRes = await this.runCli(ackArgs, { timeoutMs: 15_000 });
      if (ackRes.code === 0) {
        this.pushActivity('ack', `Acked inbox item ${meta.inboxItemId}`);
      } else {
        const ackMsg = scrubHifoxSecrets((ackRes.stderr || ackRes.stdout).trim()).slice(0, 240);
        if (!TERMINAL_ACK_RE.test(ackMsg)) {
          this.pushActivity('error', `Ack failed for ${meta.inboxItemId}: ${ackMsg}`);
        }
      }
    }

    await this.reportStatus('idle', 'Ready');
    return { status: 'sent', externalId: idemKey };
  }

  /** Synchronize background `inbox wait` loop with current config. */
  async syncLifecycle(): Promise<void> {
    const cfg = this.deps.getConfig();
    if (!cfg.enabled) {
      await this.stop();
      this.setState('off');
      return;
    }
    const cli = await this.detectCli();
    if (!cli.found) {
      await this.stop();
      this.setState('missing_cli', 'hifox CLI not found');
      return;
    }
    const profile = cfg.profile?.trim() || null;
    if (!profile) {
      await this.stop();
      this.setState('needs_login');
      return;
    }
    if (this.loopRunning && this.activeProfile === profile && !this.stopRequested) {
      return;
    }
    await this.stop();
    this.startLoop(profile);
  }

  async reconnect(): Promise<void> {
    await this.stop();
    await this.syncLifecycle();
  }

  private startLoop(profile: string): void {
    this.stopRequested = false;
    this.loopRunning = true;
    this.activeProfile = profile;
    const abort = new AbortController();
    this.loopAbort = abort;
    const gen = ++this.runGeneration;
    this.setState('starting');
    this.loopPromise = this.runIngestLoop(gen, profile, abort.signal).finally(() => {
      if (this.runGeneration === gen) {
        this.loopRunning = false;
        this.activeProfile = null;
        if (this.loopAbort === abort) this.loopAbort = null;
      }
    });
  }

  private async runIngestLoop(gen: number, profile: string, signal: AbortSignal): Promise<void> {
    const conn = await this.checkConnection(profile);
    if (this.stopRequested || this.runGeneration !== gen) return;
    if (!conn.ok) {
      if (conn.authError) {
        this.setState('auth_error', conn.error ?? 'Authentication failed');
        this.pushActivity('error', `Auth error: ${conn.error ?? 'unauthorized'}`);
      } else {
        this.setState('error', conn.error ?? 'Connection check failed');
        this.pushActivity('error', `Connection check failed: ${conn.error ?? 'unknown'}`);
      }
      return;
    }
    this.setState('live');
    this.pushActivity('info', `Connected as ${conn.agentName ?? conn.agentId ?? profile}`);

    let backoffMs = 3_000;
    while (!this.stopRequested && this.runGeneration === gen) {
      const cfg = this.deps.getConfig();
      const waitTimeout = Math.max(5, Math.min(300, Math.floor(Number(cfg.waitTimeoutSec) || 25)));
      const r = await this.runCli(
        ['inbox', 'wait', '--timeout', String(waitTimeout), '--limit', '10', '--output', 'json'],
        { profile, timeoutMs: (waitTimeout + 15) * 1000, signal }
      );
      if (this.stopRequested || this.runGeneration !== gen) break;
      if (r.code !== 0) {
        const msg = scrubHifoxSecrets((r.stderr || r.stdout).trim()).slice(0, 300);
        if (r.code === 401 || AUTH_ERROR_RE.test(msg)) {
          this.setState('auth_error', msg || 'Authentication expired');
          this.pushActivity('error', `Fatal auth error: ${msg}`);
          break;
        }
        this.setState('error', msg || `inbox wait exit ${r.code}`);
        this.pushActivity('error', `inbox wait failed: ${msg}`);
        await sleep(backoffMs);
        backoffMs = Math.min(30_000, backoffMs * 2);
        continue;
      }
      backoffMs = 3_000;
      if (this.state !== 'live') this.setState('live');

      let parsed: { event?: string; items?: unknown[] };
      try {
        parsed = parseJsonLoose(r.stdout) as { event?: string; items?: unknown[] };
      } catch (e) {
        this.pushActivity('error', `Invalid inbox wait JSON: ${e instanceof Error ? e.message : String(e)}`);
        await sleep(2_000);
        continue;
      }
      if (parsed?.event === 'timeout' || parsed?.event === 'superseded') continue;
      const items = Array.isArray(parsed?.items) ? (parsed.items as HifoxInboxItem[]) : [];
      for (const item of items) {
        if (!item?.id) continue;
        try {
          await this.handleInboxItem(item);
        } catch (e) {
          this.pushActivity('error', `Failed handling ${item.id}: ${e instanceof Error ? e.message : String(e)}`);
        }
      }
    }
  }

  async stop(): Promise<void> {
    this.stopRequested = true;
    this.runGeneration += 1;
    const abort = this.loopAbort;
    this.loopAbort = null;
    if (abort) {
      try { abort.abort(); } catch { /* ignore */ }
    }
    const p = this.loopPromise;
    this.loopPromise = null;
    this.loopRunning = false;
    this.activeProfile = null;
    if (p) {
      // Wait briefly for in-flight child exit without hanging app shutdown.
      await Promise.race([p.catch(() => {}), sleep(500)]);
    }
  }
}
