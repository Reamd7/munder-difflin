/**
 * A2AChannelAdapter — Agent-to-Agent (A2A) JSON-RPC 2.0 channel adapter.
 *
 * Exposes:
 * - `GET /.well-known/agent.json` (Agent Card)
 * - `POST /a2a` (`tasks/send`, `tasks/get`)
 *
 * Maps incoming A2A tasks into `Ingress (channel: 'a2a') -> Ticket -> Outbox`.
 * Zero Electron imports.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { randomUUID } from 'node:crypto';
import type { A2AChannelConfig, OutboxRow } from '../../../shared/superagent';
import type { ChannelAdapter, SendOutcome } from '../channels';
import type { SuperAgentIngress } from '../ingress';
import type { SuperAgentOutbox } from '../outbox';
import type { ThreadBatchRouter } from '../router';

function writeJson(res: ServerResponse, status: number, payload: unknown): void {
  const buf = Buffer.from(JSON.stringify(payload), 'utf8');
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': String(buf.length) });
  res.end(buf);
}

export class A2AChannelAdapter implements ChannelAdapter {
  readonly channel = 'a2a' as const;
  readonly label = 'A2A';
  readonly outputs = new Map<string, Array<{ outboxId: string; body: string; at: number }>>();

  constructor(
    private readonly deps: {
      getConfig: () => A2AChannelConfig;
      getEndpoint: () => string | null;
      getIngress: () => SuperAgentIngress;
      getRouter: () => ThreadBatchRouter;
      getOutbox: () => SuperAgentOutbox;
    }
  ) {}

  isConfigured(): boolean {
    return this.deps.getConfig().enabled !== false;
  }

  async send(item: OutboxRow): Promise<SendOutcome> {
    const arr = this.outputs.get(item.externalRef) ?? [];
    arr.push({ outboxId: item.id, body: item.body, at: Date.now() });
    this.outputs.set(item.externalRef, arr);
    return { status: 'sent', externalId: `a2a-${item.id}` };
  }

  buildAgentCard(): Record<string, unknown> {
    const cfg = this.deps.getConfig();
    const base = this.deps.getEndpoint() ?? 'http://127.0.0.1';
    return {
      name: cfg.agentName?.trim() || 'Munder Difflin Super-Agent',
      description: cfg.agentDescription?.trim() || 'Multi-channel Super-Agent Router & Worker Harness',
      url: `${base}/a2a`,
      version: '1.0.0',
      capabilities: {
        streaming: false,
        pushNotifications: false,
        stateTransitionHistory: true
      },
      skills: [
        {
          id: 'superagent-dispatch',
          name: 'Super-Agent Task Execution',
          description: 'Routes incoming tasks through Thread-Batch Router, Memory Recall, Worker Harness, and Watchdog.'
        }
      ]
    };
  }

  /** Handle `GET /.well-known/agent.json` and `POST /a2a` on the runtime HTTP server. */
  async handleHttp(req: IncomingMessage, res: ServerResponse, pathname: string, bodyText: string): Promise<boolean> {
    if (!this.isConfigured()) return false;

    if (req.method === 'GET' && pathname === '/.well-known/agent.json') {
      writeJson(res, 200, this.buildAgentCard());
      return true;
    }

    if (req.method === 'POST' && pathname === '/a2a') {
      let rpc: { jsonrpc?: string; id?: string | number | null; method?: string; params?: any };
      try {
        rpc = JSON.parse(bodyText || '{}');
      } catch {
        writeJson(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
        return true;
      }

      const rpcId = rpc.id ?? null;

      if (rpc.method === 'tasks/send') {
        const params = rpc.params ?? {};
        const taskId = typeof params.id === 'string' && params.id.trim() ? params.id.trim() : `a2a-${randomUUID().slice(0, 8)}`;
        const parts: Array<{ text?: string }> = Array.isArray(params.message?.parts) ? params.message.parts : [];
        const text = parts.map((p) => p.text ?? '').filter(Boolean).join('\n').trim()
          || (typeof params.text === 'string' ? params.text.trim() : '');
        if (!text) {
          writeJson(res, 400, { jsonrpc: '2.0', id: rpcId, error: { code: -32602, message: 'Missing message text' } });
          return true;
        }
        const ing = this.deps.getIngress().ingest({
          channel: 'a2a',
          externalRef: taskId,
          sender: typeof params.sender === 'string' ? params.sender : 'a2a-peer',
          dedupeKey: typeof params.dedupeKey === 'string' ? params.dedupeKey : undefined,
          kind: 'a2a',
          text,
          immediate: true
        });
        let ticketId: string | undefined;
        if (ing.accepted && !ing.lifecycleClosed) {
          const flushed = await this.deps.getRouter().flushThread(ing.thread.threadId);
          ticketId = flushed.ticketId;
        }
        writeJson(res, 200, {
          jsonrpc: '2.0',
          id: rpcId,
          result: {
            id: taskId,
            status: { state: 'working' },
            metadata: { ticketId, threadId: `a2a:${taskId}` }
          }
        });
        return true;
      }

      if (rpc.method === 'tasks/get') {
        const taskId = typeof rpc.params?.id === 'string' ? rpc.params.id.trim() : '';
        if (!taskId) {
          writeJson(res, 400, { jsonrpc: '2.0', id: rpcId, error: { code: -32602, message: 'Missing params.id' } });
          return true;
        }
        const threadId = `a2a:${taskId}`;
        const tickets = this.deps.getRouter().listTickets({ channel: 'a2a', limit: 20 }).filter((t) => t.threadId === threadId);
        const latest = tickets[0] ?? null;
        const outbox = this.deps.getOutbox().list({ threadId, limit: 20 });
        const state = !latest ? 'unknown'
          : latest.status === 'done' ? 'completed'
          : latest.status === 'failed' ? 'failed'
          : latest.status === 'cancelled' ? 'canceled'
          : latest.status === 'blocked' ? 'input-required'
          : 'working';
        const artifacts = outbox
          .filter((o) => o.status === 'sent' || o.status === 'pending')
          .map((o) => ({
            id: o.id,
            parts: [{ type: 'text', text: o.body }]
          }));
        writeJson(res, 200, {
          jsonrpc: '2.0',
          id: rpcId,
          result: {
            id: taskId,
            status: { state, message: latest?.resultSummary ?? latest?.lastError ?? undefined },
            artifacts,
            metadata: { ticketId: latest?.id ?? null }
          }
        });
        return true;
      }

      writeJson(res, 404, { jsonrpc: '2.0', id: rpcId, error: { code: -32601, message: `Method not found: ${String(rpc.method)}` } });
      return true;
    }

    return false;
  }
}
