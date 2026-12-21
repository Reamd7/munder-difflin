/**
 * Pluggable ChannelAdapter contract + registry + core local/Slack/Webhook/Routine adapters.
 * Zero Electron imports.
 */
import type { OutboxRow, SuperAgentChannel } from '../../shared/superagent';

export type SendOutcome =
  | { status: 'sent'; externalId?: string }
  | { status: 'gone'; error?: string }
  | { status: 'retry'; error: string }
  | { status: 'failed'; error: string };

export interface ChannelAdapter {
  readonly channel: SuperAgentChannel;
  readonly label: string;
  readonly note?: string;
  isConfigured(): boolean;
  send(item: OutboxRow): Promise<SendOutcome>;
}

export class ChannelRegistry {
  private readonly adapters = new Map<SuperAgentChannel, ChannelAdapter>();

  register(adapter: ChannelAdapter): void {
    this.adapters.set(adapter.channel, adapter);
  }

  get(channel: SuperAgentChannel): ChannelAdapter | undefined {
    return this.adapters.get(channel);
  }

  list(): ChannelAdapter[] {
    return [...this.adapters.values()];
  }

  statusMap(): Record<SuperAgentChannel, { configured: boolean; label: string; note?: string }> {
    const defaults: Record<SuperAgentChannel, { configured: boolean; label: string; note?: string }> = {
      cli: { configured: true, label: 'Local CLI' },
      feishu: { configured: false, label: 'Feishu' },
      hifox: { configured: false, label: 'hifox' },
      slack: { configured: false, label: 'Slack' },
      github: { configured: false, label: 'GitHub' },
      webhook: { configured: false, label: 'Webhook' },
      a2a: { configured: false, label: 'A2A' },
      routine: { configured: true, label: 'Routines' },
      imessage: { configured: false, label: 'iMessage', note: process.platform === 'darwin' ? undefined : 'macOS only' }
    };
    for (const [ch, adapter] of this.adapters) {
      defaults[ch] = {
        configured: adapter.isConfigured(),
        label: adapter.label,
        ...(adapter.note ? { note: adapter.note } : {})
      };
    }
    return defaults;
  }
}

/** Local CLI / desktop loopback channel: stores delivered replies for instant inspection. */
export class LocalCliChannelAdapter implements ChannelAdapter {
  readonly channel = 'cli' as const;
  readonly label = 'Local CLI';
  readonly delivered: Array<{ outboxId: string; threadId: string | null; externalRef: string; body: string; at: number }> = [];

  constructor(private readonly onDelivered?: (entry: { outboxId: string; threadId: string | null; externalRef: string; body: string; at: number }) => void) {}

  isConfigured(): boolean { return true; }

  async send(item: OutboxRow): Promise<SendOutcome> {
    const entry = {
      outboxId: item.id,
      threadId: item.threadId,
      externalRef: item.externalRef,
      body: item.body,
      at: Date.now()
    };
    this.delivered.push(entry);
    if (this.delivered.length > 500) this.delivered.shift();
    this.onDelivered?.(entry);
    return { status: 'sent', externalId: `cli-${item.id}` };
  }
}

/** Slack channel adapter delegating outbound sends through Munder Difflin's Slack poster. */
export class SlackChannelAdapter implements ChannelAdapter {
  readonly channel = 'slack' as const;
  readonly label = 'Slack';

  constructor(
    private readonly deps: {
      isConfigured: () => boolean;
      postReply: (channel: string, threadTs: string, text: string) => Promise<{ ok: boolean; error?: string; gone?: boolean }>;
    }
  ) {}

  isConfigured(): boolean { return this.deps.isConfigured(); }

  async send(item: OutboxRow): Promise<SendOutcome> {
    if (!this.deps.isConfigured()) return { status: 'retry', error: 'Slack channel is not configured' };
    const idx = item.externalRef.indexOf(':');
    const channel = idx > 0 ? item.externalRef.slice(0, idx) : item.externalRef;
    const threadTs = idx > 0 ? item.externalRef.slice(idx + 1) : '';
    try {
      const res = await this.deps.postReply(channel, threadTs, item.body);
      if (res.ok) return { status: 'sent' };
      if (res.gone) return { status: 'gone', error: res.error };
      return { status: 'retry', error: res.error ?? 'Slack reply failed' };
    } catch (e) {
      return { status: 'retry', error: e instanceof Error ? e.message : String(e) };
    }
  }
}

/** Webhook channel adapter: settles local receipt or posts to callback URL when present. */
export class WebhookChannelAdapter implements ChannelAdapter {
  readonly channel = 'webhook' as const;
  readonly label = 'Webhook';

  constructor(
    private readonly deps: {
      isConfigured: () => boolean;
      onSend?: (item: OutboxRow) => Promise<SendOutcome>;
    } = { isConfigured: () => true }
  ) {}

  isConfigured(): boolean { return this.deps.isConfigured(); }

  async send(item: OutboxRow): Promise<SendOutcome> {
    if (this.deps.onSend) return this.deps.onSend(item);
    return { status: 'sent', externalId: `webhook-${item.id}` };
  }
}

/** Routines (scheduled missions) completion receipt adapter. */
export class RoutineChannelAdapter implements ChannelAdapter {
  readonly channel = 'routine' as const;
  readonly label = 'Routines';

  constructor(private readonly onReceipt?: (item: OutboxRow) => void) {}

  isConfigured(): boolean { return true; }

  async send(item: OutboxRow): Promise<SendOutcome> {
    this.onReceipt?.(item);
    return { status: 'sent', externalId: `routine-${item.id}` };
  }
}
