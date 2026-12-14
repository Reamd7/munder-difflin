/**
 * GitHubChannelAdapter (ADR-008) — Separates GitHub comments/issues (`message`)
 * from PR merge / issue close (`lifecycle_fact`: `thread-closed`).
 *
 * Zero Electron imports.
 */
import type { OutboxRow } from '../../../shared/superagent';
import type { ChannelAdapter, SendOutcome } from '../channels';
import type { SuperAgentIngress } from '../ingress';

export interface GitHubAdapterConfig {
  enabled?: boolean;
  token?: string;
  apiBase?: string;
}

export class GitHubChannelAdapter implements ChannelAdapter {
  readonly channel = 'github' as const;
  readonly label = 'GitHub';

  constructor(
    private readonly deps: {
      getConfig: () => GitHubAdapterConfig;
      getIngress: () => SuperAgentIngress;
      fetchImpl?: typeof fetch;
    }
  ) {}

  private get fetchFn(): typeof fetch {
    return this.deps.fetchImpl ?? fetch;
  }

  private apiBase(cfg: GitHubAdapterConfig): string {
    return (cfg.apiBase?.trim() || 'https://api.github.com').replace(/\/+$/, '');
  }

  isConfigured(): boolean {
    const cfg = this.deps.getConfig();
    return Boolean(cfg.enabled !== false && cfg.token?.trim());
  }

  /** Normalize GitHub webhook events into Ingress `message` vs ADR-008 `lifecycle_fact`. */
  handleWebhook(eventName: string, payload: any): { status: number; body: Record<string, unknown> } {
    const repo = String(payload?.repository?.full_name ?? '').trim();
    const action = String(payload?.action ?? '').trim();
    const sender = String(payload?.sender?.login ?? 'github');
    const ingress = this.deps.getIngress();

    if (eventName === 'pull_request' && payload?.pull_request) {
      const pr = payload.pull_request;
      const num = pr.number;
      if (!repo || !num) return { status: 400, body: { ok: false, error: 'Missing repo/PR number' } };
      const externalRef = `${repo}#${num}`;

      if (action === 'closed') {
        const outcome: 'merged' | 'closed' = pr.merged ? 'merged' : 'closed';
        const res = ingress.ingest({
          channel: 'github',
          externalRef,
          sender,
          dedupeKey: `gh:pr-close:${repo}:${num}:${pr.updated_at ?? action}`,
          kind: 'lifecycle_fact',
          lifecycleOutcome: outcome,
          text: `PR #${num} ${outcome}: ${pr.title ?? ''}`
        });
        return { status: 200, body: { ok: true, lifecycle: outcome, result: res } };
      }

      if (action === 'opened' || action === 'reopened') {
        const res = ingress.ingest({
          channel: 'github',
          externalRef,
          title: pr.title,
          sender,
          dedupeKey: `gh:pr:${repo}:${num}:${action}`,
          kind: 'message',
          text: `${pr.title ?? ''}\n\n${pr.body ?? ''}`.trim()
        });
        return { status: 200, body: { ok: true, result: res } };
      }
      return { status: 200, body: { ok: true, ignored: true } };
    }

    if (eventName === 'issues' && payload?.issue) {
      const issue = payload.issue;
      const num = issue.number;
      if (!repo || !num) return { status: 400, body: { ok: false, error: 'Missing repo/issue number' } };
      const externalRef = `${repo}#${num}`;

      if (action === 'closed') {
        const res = ingress.ingest({
          channel: 'github',
          externalRef,
          sender,
          dedupeKey: `gh:issue-close:${repo}:${num}:${issue.updated_at ?? action}`,
          kind: 'lifecycle_fact',
          lifecycleOutcome: 'closed',
          text: `Issue #${num} closed: ${issue.title ?? ''}`
        });
        return { status: 200, body: { ok: true, lifecycle: 'closed', result: res } };
      }

      if (action === 'opened' || action === 'reopened') {
        const res = ingress.ingest({
          channel: 'github',
          externalRef,
          title: issue.title,
          sender,
          dedupeKey: `gh:issue:${repo}:${num}:${action}`,
          kind: 'message',
          text: `${issue.title ?? ''}\n\n${issue.body ?? ''}`.trim()
        });
        return { status: 200, body: { ok: true, result: res } };
      }
      return { status: 200, body: { ok: true, ignored: true } };
    }

    if ((eventName === 'issue_comment' || eventName === 'pull_request_review_comment') && action === 'created') {
      const num = payload?.issue?.number ?? payload?.pull_request?.number;
      const comment = payload?.comment;
      if (!repo || !num || !comment) return { status: 400, body: { ok: false, error: 'Invalid comment payload' } };
      const res = ingress.ingest({
        channel: 'github',
        externalRef: `${repo}#${num}`,
        sender: String(comment.user?.login ?? sender),
        dedupeKey: `gh:comment:${comment.id}`,
        kind: 'comment',
        text: String(comment.body ?? '')
      });
      return { status: 200, body: { ok: true, result: res } };
    }

    return { status: 200, body: { ok: true, ignored: true, event: eventName } };
  }

  /** Post reply comment to GitHub Issue/PR (`owner/repo#number`). */
  async send(item: OutboxRow): Promise<SendOutcome> {
    const cfg = this.deps.getConfig();
    if (!cfg.token?.trim()) return { status: 'retry', error: 'GitHub token not configured' };
    const m = /^([^/#]+\/[^/#]+)#(\d+)$/.exec(item.externalRef.trim());
    if (!m) return { status: 'failed', error: `Invalid GitHub externalRef: ${item.externalRef}` };
    const [, repo, num] = m;
    try {
      const res = await this.fetchFn(`${this.apiBase(cfg)}/repos/${repo}/issues/${num}/comments`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${cfg.token.trim()}`,
          accept: 'application/vnd.github+json',
          'user-agent': 'munder-difflin-superagent'
        },
        body: JSON.stringify({ body: item.body })
      });
      if (res.status === 404 || res.status === 410) {
        return { status: 'gone', error: `GitHub issue/PR gone (${res.status})` };
      }
      if (res.ok) {
        const data = (await res.json().catch(() => ({}))) as { id?: number | string };
        return { status: 'sent', externalId: data.id ? String(data.id) : undefined };
      }
      if (res.status >= 500 || res.status === 429) {
        return { status: 'retry', error: `GitHub HTTP ${res.status}` };
      }
      return { status: 'failed', error: `GitHub HTTP ${res.status}` };
    } catch (e) {
      return { status: 'retry', error: e instanceof Error ? e.message : String(e) };
    }
  }
}
