/**
 * FeishuChannelAdapter (ADR-009) — Complete Feishu/Lark channel integration.
 *
 * - Configurable `apiBase` (default `https://open.feishu.cn/open-apis`) for local Wire Mock testing.
 * - Tenant access token exchange & caching (`/auth/v3/tenant_access_token/internal`).
 * - Webhook `url_verification` challenge, `x-lark-signature` check, and AES-256-CBC `encrypt` decryption.
 * - `im.message.receive_v1` normalization:
 *   - Bot self-echo ignored (`sender_type === 'app'` or `open_id === botOpenId`).
 *   - Thread key: `${chat_id}/${root_id || message_id}`.
 *   - Per-chat listen scope (`chats[]`: `'all' | 'mentions'`), `directMessages`, `otherChats: 'none' | 'mentions'`.
 * - Outbox `send()`:
 *   - `uuid = sha256(item.id).slice(0, 32)` idempotency key.
 *   - `POST /im/v1/messages/${msgId}/reply` (or `/im/v1/messages?receive_id_type=chat_id`).
 *   - `code === 230011` (withdrawn/deleted) or HTTP 404/410 -> `{ status: 'gone' }`.
 * - Utility helpers: `checkConnection()`, `listChats()`, `listChatMembers(chatId)`.
 *
 * Zero Electron imports.
 */
import { createDecipheriv, createHash, timingSafeEqual } from 'node:crypto';
import type { FeishuChannelConfig, OutboxRow } from '../../../shared/superagent';
import type { ChannelAdapter, SendOutcome } from '../channels';
import type { SuperAgentIngress } from '../ingress';

export interface FeishuAdapterConfig extends FeishuChannelConfig {
  appSecret?: string;
  encryptKey?: string;
  verificationToken?: string;
}

export interface FeishuWebhookResult {
  status: number;
  body: Record<string, unknown>;
  accepted?: boolean;
  reason?: string;
  threadId?: string;
}

export function decryptFeishuEvent(encryptedBase64: string, encryptKey: string): string {
  const key = createHash('sha256').update(encryptKey, 'utf8').digest();
  const raw = Buffer.from(encryptedBase64, 'base64');
  if (raw.length <= 16) throw new Error('Encrypted payload too short');
  const iv = raw.subarray(0, 16);
  const cipherText = raw.subarray(16);
  const decipher = createDecipheriv('aes-256-cbc', key, iv);
  const decrypted = Buffer.concat([decipher.update(cipherText), decipher.final()]);
  return decrypted.toString('utf8');
}

export function verifyFeishuSignature(args: {
  timestamp?: string;
  nonce?: string;
  encryptKey: string;
  rawBody: string;
  signature?: string;
}): boolean {
  if (!args.signature || !args.timestamp || !args.nonce) return false;
  const expected = createHash('sha256')
    .update(`${args.timestamp}${args.nonce}${args.encryptKey}${args.rawBody}`, 'utf8')
    .digest('hex');
  const a = Buffer.from(args.signature.trim().toLowerCase(), 'utf8');
  const b = Buffer.from(expected.toLowerCase(), 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

export function feishuOutboxUuid(outboxId: string): string {
  return createHash('sha256').update(outboxId, 'utf8').digest('hex').slice(0, 32);
}

function extractMessageText(content: string | undefined): string {
  if (!content) return '';
  try {
    const parsed = JSON.parse(content) as { text?: string; title?: string };
    if (typeof parsed.text === 'string') return parsed.text.trim();
    if (typeof parsed.title === 'string') return parsed.title.trim();
  } catch { /* plain text */ }
  return content.trim();
}

export class FeishuChannelAdapter implements ChannelAdapter {
  readonly channel = 'feishu' as const;
  readonly label = 'Feishu';

  private cachedToken: { token: string; expiresAt: number } | null = null;

  constructor(
    private readonly deps: {
      getConfig: () => FeishuAdapterConfig;
      getIngress: () => SuperAgentIngress;
      fetchImpl?: typeof fetch;
      now?: () => number;
    }
  ) {}

  private get fetchFn(): typeof fetch {
    return this.deps.fetchImpl ?? fetch;
  }

  private now(): number {
    return this.deps.now ? this.deps.now() : Date.now();
  }

  private apiBase(cfg: FeishuAdapterConfig): string {
    return (cfg.apiBase?.trim() || 'https://open.feishu.cn/open-apis').replace(/\/+$/, '');
  }

  isConfigured(): boolean {
    const cfg = this.deps.getConfig();
    return Boolean(cfg.enabled !== false && cfg.appId?.trim() && cfg.appSecret?.trim());
  }

  async getTenantAccessToken(forceRefresh = false): Promise<string> {
    const cfg = this.deps.getConfig();
    if (!cfg.appId || !cfg.appSecret) throw new Error('Feishu appId/appSecret not configured');
    const now = this.now();
    if (!forceRefresh && this.cachedToken && this.cachedToken.expiresAt > now + 30_000) {
      return this.cachedToken.token;
    }
    const res = await this.fetchFn(`${this.apiBase(cfg)}/auth/v3/tenant_access_token/internal`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ app_id: cfg.appId, app_secret: cfg.appSecret })
    });
    const json = (await res.json()) as { code?: number; msg?: string; tenant_access_token?: string; expire?: number };
    if (!res.ok || json.code !== 0 || !json.tenant_access_token) {
      throw new Error(`Feishu token error (${res.status}): ${json.msg ?? json.code ?? 'unknown'}`);
    }
    const ttlMs = Math.max(60, Number(json.expire ?? 7200)) * 1000;
    this.cachedToken = { token: json.tenant_access_token, expiresAt: now + ttlMs };
    return json.tenant_access_token;
  }

  async checkConnection(): Promise<{ ok: boolean; botName?: string; openId?: string; error?: string }> {
    try {
      const cfg = this.deps.getConfig();
      const token = await this.getTenantAccessToken(true);
      const res = await this.fetchFn(`${this.apiBase(cfg)}/bot/v3/info`, {
        headers: { authorization: `Bearer ${token}` }
      });
      const json = (await res.json()) as { code?: number; msg?: string; bot?: { app_name?: string; open_id?: string } };
      if (!res.ok || (json.code !== undefined && json.code !== 0)) {
        return { ok: false, error: json.msg ?? `HTTP ${res.status}` };
      }
      return { ok: true, botName: json.bot?.app_name, openId: json.bot?.open_id };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  }

  async listChats(): Promise<Array<{ chatId: string; name: string }>> {
    const cfg = this.deps.getConfig();
    const token = await this.getTenantAccessToken();
    const res = await this.fetchFn(`${this.apiBase(cfg)}/im/v1/chats?page_size=50`, {
      headers: { authorization: `Bearer ${token}` }
    });
    const json = (await res.json()) as { code?: number; data?: { items?: Array<{ chat_id?: string; name?: string }> } };
    if (!res.ok || json.code !== 0) return [];
    return (json.data?.items ?? [])
      .filter((c) => Boolean(c.chat_id))
      .map((c) => ({ chatId: c.chat_id!, name: c.name ?? c.chat_id! }));
  }

  async listChatMembers(chatId: string): Promise<Array<{ memberId: string; name: string }>> {
    const cfg = this.deps.getConfig();
    const token = await this.getTenantAccessToken();
    const res = await this.fetchFn(`${this.apiBase(cfg)}/im/v1/chats/${encodeURIComponent(chatId)}/members?page_size=50`, {
      headers: { authorization: `Bearer ${token}` }
    });
    const json = (await res.json()) as { code?: number; data?: { items?: Array<{ member_id?: string; name?: string }> } };
    if (!res.ok || json.code !== 0) return [];
    return (json.data?.items ?? [])
      .filter((m) => Boolean(m.member_id))
      .map((m) => ({ memberId: m.member_id!, name: m.name ?? m.member_id! }));
  }

  /** Handle Feishu Event Subscription webhook HTTP POST (v1/v2, encrypted or plain). */
  handleWebhook(headers: Record<string, string | string[] | undefined>, rawBody: string): FeishuWebhookResult {
    const cfg = this.deps.getConfig();
    const h = (name: string): string | undefined => {
      const val = headers[name] ?? headers[name.toLowerCase()];
      return Array.isArray(val) ? val[0] : val;
    };

    if (cfg.encryptKey) {
      const sig = h('x-lark-signature');
      if (sig) {
        const ok = verifyFeishuSignature({
          timestamp: h('x-lark-request-timestamp'),
          nonce: h('x-lark-request-nonce'),
          encryptKey: cfg.encryptKey,
          rawBody,
          signature: sig
        });
        if (!ok) return { status: 403, body: { ok: false, error: 'Invalid Feishu signature' } };
      }
    }

    let payload: any;
    try {
      payload = JSON.parse(rawBody || '{}');
    } catch {
      return { status: 400, body: { ok: false, error: 'Invalid JSON body' } };
    }

    if (typeof payload.encrypt === 'string') {
      if (!cfg.encryptKey) {
        return { status: 400, body: { ok: false, error: 'Encrypted event received without encryptKey' } };
      }
      try {
        payload = JSON.parse(decryptFeishuEvent(payload.encrypt, cfg.encryptKey));
      } catch (e) {
        return { status: 400, body: { ok: false, error: `Decrypt failed: ${e instanceof Error ? e.message : String(e)}` } };
      }
    }

    if (cfg.verificationToken) {
      const tok = payload.token ?? payload.header?.token;
      if (tok && tok !== cfg.verificationToken) {
        return { status: 403, body: { ok: false, error: 'Invalid verification token' } };
      }
    }

    if (payload.type === 'url_verification' && typeof payload.challenge === 'string') {
      return { status: 200, body: { challenge: payload.challenge } };
    }

    const eventType = payload.header?.event_type ?? payload.event?.type;
    if (eventType !== 'im.message.receive_v1') {
      return { status: 200, body: { ok: true, ignored: true, reason: `unhandled event ${String(eventType)}` } };
    }

    const ev = payload.event ?? {};
    const sender = ev.sender ?? {};
    const senderOpenId: string | undefined = sender.sender_id?.open_id ?? sender.sender_id?.user_id;
    if (sender.sender_type === 'app' || (cfg.botOpenId && senderOpenId === cfg.botOpenId)) {
      return { status: 200, body: { ok: true, ignored: true, reason: 'self_echo' }, accepted: false, reason: 'self_echo' };
    }

    const msg = ev.message ?? {};
    const chatId: string = String(msg.chat_id ?? '').trim();
    const messageId: string = String(msg.message_id ?? '').trim();
    const rootId: string = String(msg.root_id ?? '').trim();
    const chatType: string = String(msg.chat_type ?? 'group');
    if (!chatId || !messageId) {
      return { status: 400, body: { ok: false, error: 'Missing chat_id or message_id' } };
    }

    // Evaluate ADR-009 chat listen scope
    const mentions: Array<{ id?: { open_id?: string }; key?: string; name?: string }> = Array.isArray(msg.mentions) ? msg.mentions : [];
    const mentionedBot = cfg.botOpenId
      ? mentions.some((m) => m.id?.open_id === cfg.botOpenId)
      : mentions.length > 0;

    if (chatType === 'p2p') {
      if (cfg.directMessages === false) {
        return { status: 200, body: { ok: true, ignored: true, reason: 'dm_disabled' }, accepted: false, reason: 'dm_disabled' };
      }
    } else {
      const chatRule = (cfg.chats ?? []).find((c) => c.chatId === chatId);
      if (chatRule) {
        if (chatRule.listen === 'mentions' && !mentionedBot) {
          return { status: 200, body: { ok: true, ignored: true, reason: 'mention_required' }, accepted: false, reason: 'mention_required' };
        }
      } else {
        const other = cfg.otherChats ?? 'mentions';
        if (other === 'none' || (other === 'mentions' && !mentionedBot)) {
          return { status: 200, body: { ok: true, ignored: true, reason: 'chat_out_of_scope' }, accepted: false, reason: 'chat_out_of_scope' };
        }
      }
    }

    const externalRef = `${chatId}/${rootId || messageId}`;
    const text = extractMessageText(typeof msg.content === 'string' ? msg.content : undefined);
    const res = this.deps.getIngress().ingest({
      channel: 'feishu',
      externalRef,
      sender: senderOpenId ?? 'feishu-user',
      dedupeKey: `feishu:${messageId}`,
      kind: mentionedBot ? 'mention' : 'message',
      text,
      payload: { chatId, messageId, rootId: rootId || null, chatType }
    });

    return {
      status: 200,
      body: { ok: true, accepted: res.accepted, ...(res.accepted ? { threadId: res.thread.threadId } : { reason: res.reason }) },
      accepted: res.accepted,
      ...(res.accepted ? { threadId: res.thread.threadId } : { reason: res.reason })
    };
  }

  /** Outbox outbound delivery (ADR-009): deterministic uuid + 230011 -> gone. */
  async send(item: OutboxRow): Promise<SendOutcome> {
    if (!this.isConfigured()) return { status: 'retry', error: 'Feishu channel is not configured' };
    const cfg = this.deps.getConfig();
    try {
      const token = await this.getTenantAccessToken();
      const uuid = feishuOutboxUuid(item.id);
      const slash = item.externalRef.indexOf('/');
      const chatId = slash > 0 ? item.externalRef.slice(0, slash) : item.externalRef;
      const targetMsgId = slash > 0 ? item.externalRef.slice(slash + 1) : '';
      const content = JSON.stringify({ text: item.body });

      const url = targetMsgId
        ? `${this.apiBase(cfg)}/im/v1/messages/${encodeURIComponent(targetMsgId)}/reply`
        : `${this.apiBase(cfg)}/im/v1/messages?receive_id_type=chat_id`;
      const body = targetMsgId
        ? { msg_type: 'text', content, uuid }
        : { receive_id: chatId, msg_type: 'text', content, uuid };

      const res = await this.fetchFn(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${token}`
        },
        body: JSON.stringify(body)
      });

      const json = (await res.json().catch(() => ({}))) as { code?: number; msg?: string; data?: { message_id?: string } };

      if (json.code === 230011 || res.status === 404 || res.status === 410) {
        return { status: 'gone', error: json.msg ?? `Feishu message gone (${json.code ?? res.status})` };
      }
      if (res.ok && (json.code === undefined || json.code === 0)) {
        return { status: 'sent', externalId: json.data?.message_id ?? uuid };
      }
      if (res.status >= 500 || res.status === 429) {
        return { status: 'retry', error: json.msg ?? `Feishu transient HTTP ${res.status}` };
      }
      return { status: 'failed', error: json.msg ?? `Feishu error ${json.code ?? res.status}` };
    } catch (e) {
      return { status: 'retry', error: e instanceof Error ? e.message : String(e) };
    }
  }
}
