#!/usr/bin/env node
'use strict';
/**
 * md-work.cjs — Cross-process CLI shim for all 12 external Worker CLIs.
 *
 * Subcommands:
 *   md-work report   --state ready|blocked|failed|progress --summary "..." [--reply "..."] [--question "..."] [--memory "..."]
 *   md-work handback --event <eventId> --reason "..."
 *   md-work remember "<text>" [--scope agent|project|global] [--title "..."] [--tags "a,b"] [--source-type worker-stated|inferred|tool|imported] [--confidence 0.9]
 *   md-work memory search "<query>" [--limit 8]
 *   md-work skill propose --name <slug> --description "..." --body "..."
 *   md-work skill list
 *   md-work skill write --name <slug> --description "..." --body "..." (god/router only)
 *
 * Talks to SuperAgentRuntime's authenticated 127.0.0.1 loopback server using
 * MD_WORK_ENDPOINT + MD_WORK_TOKEN + MD_ASSIGNMENT_ID + MD_TICKET_ID + MD_WORKER_ID.
 * Falls back to writing an atomic JSON envelope into MD_HIVE_OUTBOX when offline.
 */
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');

function parseFlags(argv) {
  const flags = {};
  const positional = [];
  for (let i = 0; i < argv.length; i += 1) {
    const cur = argv[i];
    if (cur.startsWith('--')) {
      const eq = cur.indexOf('=');
      if (eq > 0) {
        flags[cur.slice(2, eq)] = cur.slice(eq + 1);
      } else {
        const key = cur.slice(2);
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith('--')) {
          flags[key] = next;
          i += 1;
        } else {
          flags[key] = 'true';
        }
      }
    } else {
      positional.push(cur);
    }
  }
  return { flags, positional };
}

function postJson(endpoint, pathname, token, body, timeoutMs = 15_000) {
  return new Promise((resolve, reject) => {
    const url = new URL(pathname, endpoint);
    const data = Buffer.from(JSON.stringify(body), 'utf8');
    const req = http.request(
      {
        hostname: url.hostname,
        port: url.port,
        path: url.pathname + url.search,
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': String(data.length),
          'authorization': `Bearer ${token}`
        },
        timeout: timeoutMs
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          let parsed = null;
          try { parsed = raw ? JSON.parse(raw) : null; } catch { parsed = { raw }; }
          if ((res.statusCode ?? 500) >= 200 && (res.statusCode ?? 500) < 300) {
            resolve(parsed);
          } else {
            reject(new Error(`HTTP ${res.statusCode}: ${raw}`));
          }
        });
      }
    );
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(new Error('md-work request timed out')); });
    req.write(data);
    req.end();
  });
}

function fallbackOutboxDrop(act, subject, payload, route) {
  const outboxDir = process.env.MD_HIVE_OUTBOX;
  if (!outboxDir) return false;
  fs.mkdirSync(outboxDir, { recursive: true });
  const id = `${new Date().toISOString().replace(/[:.]/g, '-')}-${crypto.randomBytes(3).toString('hex')}`;
  const file = path.join(outboxDir, `${id}.json`);
  const tmp = `${file}.${process.pid}.tmp`;
  const msg = {
    id,
    conversation: process.env.MD_TICKET_ID || 'superagent',
    in_reply_to: null,
    from: (payload && payload.from) || process.env.MD_WORKER_ID || process.env.AGENT_ID || 'worker',
    to: (payload && payload.to) || 'god',
    act,
    subject,
    body: typeof (payload && payload.body) === 'string' && route === '/work/hive-mail'
      ? payload.body
      : JSON.stringify(payload),
    hops: 0,
    requires_reply: Boolean(payload && payload.requires_reply),
    created_at: new Date().toISOString(),
    ...(route ? { mdWorkRoute: route, mdWorkPayload: payload } : {})
  };
  fs.writeFileSync(tmp, JSON.stringify(msg, null, 2), 'utf8');
  fs.renameSync(tmp, file);
  return true;
}

async function postOrQueueOutbox(endpoint, token, route, payload, fallbackMeta, timeoutMs = 15_000) {
  if (endpoint && token) {
    try {
      return await postJson(endpoint, route, token, payload, timeoutMs);
    } catch (err) {
      if (fallbackOutboxDrop(fallbackMeta.act, fallbackMeta.subject, payload, route)) {
        return { ok: true, via: 'outbox_fallback', error: err instanceof Error ? err.message : String(err) };
      }
      throw err;
    }
  }
  if (fallbackOutboxDrop(fallbackMeta.act, fallbackMeta.subject, payload, route)) {
    return { ok: true, via: 'outbox_fallback' };
  }
  throw new Error('Neither MD_WORK_ENDPOINT nor MD_HIVE_OUTBOX is configured');
}

async function main() {
  const args = process.argv.slice(2);
  const cmd = args[0];
  const endpoint = process.env.MD_WORK_ENDPOINT || '';
  const token = process.env.MD_WORK_TOKEN || '';

  if (cmd === 'report') {
    const { flags } = parseFlags(args.slice(1));
    const state = flags.state || 'ready';
    const summary = flags.summary || '';
    if (!summary) {
      console.error('Usage: md-work report --state ready|blocked|failed|progress --summary "..." [--reply "..."] [--question "..."] [--memory "..."]');
      process.exit(2);
    }
    const payload = {
      assignmentId: flags.assignment || process.env.MD_ASSIGNMENT_ID || undefined,
      ticketId: flags.ticket || process.env.MD_TICKET_ID || undefined,
      workerId: flags.worker || process.env.MD_WORKER_ID || undefined,
      state,
      summary,
      reply: flags.reply || undefined,
      question: flags.question || undefined,
      memoryNote: flags.memory || undefined
    };
    const res = await postOrQueueOutbox(
      endpoint,
      token,
      '/work/report',
      payload,
      { act: state === 'ready' ? 'done' : 'inform', subject: `[md-work:${state}] ${summary.slice(0, 60)}` },
      state === 'ready' ? 120_000 : 15_000
    );
    console.log(JSON.stringify(res));
    return;
  }

  if (cmd === 'handback') {
    const { flags } = parseFlags(args.slice(1));
    const eventId = flags.event || flags['event-id'] || '';
    const reason = flags.reason || 'Out of scope for current ticket';
    if (!eventId) {
      console.error('Usage: md-work handback --event <eventId> --reason "..."');
      process.exit(2);
    }
    const payload = {
      eventId,
      workerId: flags.worker || process.env.MD_WORKER_ID || '',
      assignmentId: flags.assignment || process.env.MD_ASSIGNMENT_ID || undefined,
      reason
    };
    const res = await postOrQueueOutbox(
      endpoint,
      token,
      '/work/handback',
      payload,
      { act: 'inform', subject: `[md-work:handback] ${eventId}` }
    );
    console.log(JSON.stringify(res));
    return;
  }

  if (cmd === 'remember' || (cmd === 'memory' && args[1] === 'remember')) {
    const sliceIdx = cmd === 'remember' ? 1 : 2;
    const { flags, positional } = parseFlags(args.slice(sliceIdx));
    const content = (flags.content || flags.text || positional.join(' ')).trim();
    if (!content) {
      console.error('Usage: md-work remember "<text>" [--scope agent|project|global] [--title "..."] [--tags "a,b"] [--source-type worker-stated|inferred|tool|imported] [--confidence 0.9] [--tainted]');
      process.exit(2);
    }
    const payload = {
      content,
      scope: flags.scope || 'agent',
      title: flags.title || undefined,
      tags: flags.tags ? flags.tags.split(',').map((s) => s.trim()).filter(Boolean) : undefined,
      sourceType: flags['source-type'] || flags.sourceType || undefined,
      confidence: flags.confidence !== undefined ? Number(flags.confidence) : undefined,
      tainted: flags.tainted === 'true' ? true : undefined,
      workerId: flags.worker || process.env.MD_WORKER_ID || process.env.AGENT_ID || undefined,
      ticketId: flags.ticket || process.env.MD_TICKET_ID || undefined,
      threadId: flags.thread || process.env.MD_THREAD_ID || undefined,
      project: flags.project || path.basename(process.cwd())
    };
    const res = await postOrQueueOutbox(
      endpoint,
      token,
      '/work/remember',
      payload,
      { act: 'inform', subject: `[md-work:remember] ${content.slice(0, 60)}` }
    );
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (cmd === 'memory' && args[1] === 'search') {
    const { flags, positional } = parseFlags(args.slice(2));
    const query = positional.join(' ').trim();
    const limit = flags.limit ? Number(flags.limit) : 8;
    if (!endpoint || !token) throw new Error('MD_WORK_ENDPOINT is not configured');
    const res = await postJson(endpoint, '/work/memory/search', token, {
      query,
      limit,
      threadId: process.env.MD_THREAD_ID || undefined
    });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (cmd === 'skill') {
    const sub = args[1];
    const { flags } = parseFlags(args.slice(2));
    if (sub === 'list') {
      if (!endpoint || !token) throw new Error('MD_WORK_ENDPOINT is not configured');
      const res = await postJson(endpoint, '/work/skill/list', token, {});
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    if (sub === 'propose' || sub === 'write') {
      const name = flags.name || '';
      const description = flags.description || flags.desc || '';
      let body = flags.body || '';
      if (!body && flags['body-file']) {
        body = fs.readFileSync(flags['body-file'], 'utf8');
      }
      if (!name || !description || !body) {
        console.error(`Usage: md-work skill ${sub} --name <slug> --description "..." (--body "..." | --body-file <path>)`);
        process.exit(2);
      }
      if (!endpoint || !token) throw new Error('MD_WORK_ENDPOINT is not configured');
      const caller = flags.from || flags.worker || process.env.MD_WORKER_ID || process.env.AGENT_ID || 'worker';
      const route = sub === 'write' ? '/work/skill/write' : '/work/skill/propose';
      const res = await postJson(endpoint, route, token, {
        name,
        description,
        body,
        from: caller,
        workerId: caller,
        ticketId: flags.ticket || process.env.MD_TICKET_ID || undefined,
        threadId: flags.thread || process.env.MD_THREAD_ID || undefined
      });
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    console.error('Usage: md-work skill propose|list|write ...');
    process.exit(2);
  }

  if (cmd === 'mail' && args[1] === 'send') {
    const { flags } = parseFlags(args.slice(2));
    const to = flags.to || 'god';
    const act = flags.act || 'inform';
    const subject = flags.subject || '';
    const body = flags.body || '';
    const from = flags.from || process.env.MD_WORKER_ID || process.env.AGENT_ID || 'worker';
    if (!body && !subject) {
      console.error('Usage: md-work mail send --to <id|god> --act <inform|request|done|ask> --subject "..." --body "..."');
      process.exit(2);
    }
    const mailPayload = {
      from,
      to,
      act,
      subject,
      body,
      conversation: flags.conversation || process.env.MD_TICKET_ID || undefined,
      requires_reply: flags['requires-reply'] === 'true' || flags.requires_reply === 'true'
    };
    const res = await postOrQueueOutbox(
      endpoint,
      token,
      '/work/hive-mail',
      mailPayload,
      { act, subject: subject || '[md-work:mail]' }
    );
    console.log(JSON.stringify(res));
    return;
  }

  if (cmd === 'mail' && args[1] === 'inbox') {
    const { flags } = parseFlags(args.slice(2));
    const workerId = flags.worker || process.env.MD_WORKER_ID || process.env.AGENT_ID || '';
    const drain = flags.drain === 'true';
    if (!endpoint || !token) throw new Error('MD_WORK_ENDPOINT is not configured');
    const res = await postJson(endpoint, '/work/hive-inbox', token, { workerId, drain });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (cmd === 'hook') {
    const fallbackEvent = args[1] || 'Unknown';
    const agentId = process.env.AGENT_ID || process.env.MD_WORKER_ID || null;
    if (!agentId || !endpoint || !token) {
      process.exit(0);
    }
    let stdinText = '';
    if (!process.stdin.isTTY) {
      stdinText = await new Promise((resolve) => {
        let data = '';
        process.stdin.setEncoding('utf8');
        process.stdin.on('data', (c) => { data += c; });
        process.stdin.on('end', () => resolve(data));
        process.stdin.on('error', () => resolve(data));
      });
    }
    let raw = {};
    try { raw = JSON.parse(stdinText || '{}'); } catch { raw = {}; }
    const payload = {
      hook_event_name: raw.hook_event_name || raw.hookEventName || raw.event || fallbackEvent,
      agent_id: raw.agent_id || raw.agentId || agentId,
      session_id: raw.session_id || raw.sessionId || raw.conversationId || undefined,
      cwd: raw.cwd || undefined,
      tool_name: raw.tool_name || raw.toolName || (raw.tool && raw.tool.name) || undefined,
      tool_input: raw.tool_input !== undefined ? raw.tool_input : (raw.toolInput !== undefined ? raw.toolInput : undefined),
      prompt: typeof raw.prompt === 'string' ? raw.prompt : (typeof raw.text === 'string' ? raw.text : undefined),
      source: raw.source || undefined
    };
    try {
      const res = await postJson(endpoint, '/work/hook', token, payload);
      if (res && typeof res === 'object' && Object.keys(res).length > 0) {
        process.stdout.write(JSON.stringify(res));
      }
    } catch {
      // Fail open so a transient remote tunnel blip never stalls the remote CLI
    }
    return;
  }

  if (cmd === 'hire') {
    const { flags } = parseFlags(args.slice(1));
    const name = flags.name || '';
    const id = flags.id || undefined;
    if (!name && !id) {
      console.error('Usage: md-work hire --name "<Name>" [--id <slug>] [--role "<Role>"] [--cwd "<dir>"] [--isolate] [--provider claude|codex|agy|omp|devin|...] [--model <id>] [--remote <machineId|name>] [--department <deptId>] [--parent <leadId>] [--tier member|lead] [--task "<initial task>"] [--character <cast>] [--accent <color>]');
      process.exit(2);
    }
    const callerId = (process.env.MD_WORKER_ID || process.env.AGENT_ID || '').trim();
    if (!callerId) {
      console.error('Error: MD_WORKER_ID (or AGENT_ID) is required to run "md-work hire"');
      process.exit(2);
    }
    const caps = flags.capabilities ? flags.capabilities.split(',').map((s) => s.trim()).filter(Boolean) : undefined;
    const payload = {
      from: callerId,
      id,
      name: name || undefined,
      role: flags.role || undefined,
      cwd: flags.cwd || undefined,
      isolate: flags.isolate === true || flags.isolate === 'true' || flags.isolate === '1' ? true : undefined,
      provider: flags.provider || undefined,
      command: flags.command || undefined,
      model: flags.model || undefined,
      remoteMachineId: flags.remote || flags['remote-machine'] || undefined,
      departmentId: flags.department || flags.dept || flags['department-id'] || undefined,
      parentId: flags.parent || flags['parent-id'] || undefined,
      tier: flags.tier || undefined,
      character: flags.character || undefined,
      accent: flags.accent || undefined,
      capabilities: caps,
      standingGoal: flags.goal || flags['standing-goal'] || undefined,
      initialTask: flags.task || flags['initial-task'] || undefined
    };
    if (endpoint && token) {
      const res = await postJson(endpoint, '/work/hire', token, payload, 60_000);
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    throw new Error('MD_WORK_ENDPOINT is not configured (hint: or write JSON into HIVE_ROOT/hire-requests/<id>.json)');
  }

  if (cmd === 'org') {
    const sub = args[1] || '';
    const callerId = (process.env.MD_WORKER_ID || process.env.AGENT_ID || '').trim();
    if (!callerId) {
      console.error('Error: MD_WORKER_ID (or AGENT_ID) is required to run "md-work org"');
      process.exit(2);
    }
    if (!endpoint || !token) {
      throw new Error('MD_WORK_ENDPOINT is not configured');
    }
    const parseOrgFlags = (argv, boolFlags) => {
      const flags = {};
      for (let i = 0; i < argv.length; i += 1) {
        const a = argv[i];
        if (!a.startsWith('--')) continue;
        const eq = a.indexOf('=');
        if (eq > 0) {
          flags[a.slice(2, eq)] = a.slice(eq + 1);
          continue;
        }
        const k = a.slice(2);
        const next = argv[i + 1];
        if (boolFlags.has(k)) {
          if (next === 'true' || next === 'false' || next === '1' || next === '0') {
            flags[k] = next;
            i += 1;
          } else {
            flags[k] = true;
          }
          continue;
        }
        if (next === undefined || next.startsWith('--')) {
          console.error(`Error: flag "--${k}" requires a value`);
          process.exit(2);
        }
        flags[k] = next;
        i += 1;
      }
      return flags;
    };
    const clearable = (v) => {
      if (v === undefined) return undefined;
      const s = String(v).trim();
      return !s || s.toLowerCase() === 'none' ? null : s;
    };
    const splitCsvClearable = (v) => {
      if (v === undefined) return undefined;
      const s = String(v).trim();
      if (!s || s.toLowerCase() === 'none') return null;
      return s.split(',').map((x) => x.trim()).filter(Boolean);
    };

    if (sub === 'list') {
      const res = await postJson(endpoint, '/work/org/list', token, { from: callerId }, 15_000);
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    if (sub === 'dept' || sub === 'department') {
      const action = (args[2] || '').toLowerCase();
      if (action === 'list') {
        const res = await postJson(endpoint, '/work/org/list', token, { from: callerId }, 15_000);
        console.log(JSON.stringify({ ok: res.ok, departments: res.departments ?? [] }, null, 2));
        return;
      }
      if (action === 'delete' || action === 'remove') {
        const flags = parseOrgFlags(args.slice(3), new Set(['confirm']));
        const id = flags.id || '';
        if (!id) {
          console.error('Usage: md-work org dept delete --id <deptId> --confirm');
          process.exit(2);
        }
        const res = await postJson(endpoint, '/work/org/departments', token, {
          from: callerId,
          action: 'delete',
          id,
          confirm: flags.confirm === true || flags.confirm === 'true' || flags.confirm === '1'
        }, 15_000);
        console.log(JSON.stringify(res, null, 2));
        return;
      }
      if (action === 'create' || action === 'update' || action === 'upsert') {
        const flags = parseOrgFlags(args.slice(3), new Set(['force']));
        const rawLead = flags.lead ?? flags['lead-id'];
        const rawDesc = flags.description ?? flags.desc;
        const rawRepo = flags.repo ?? flags['repo-path'];
        const rawRepos = flags.repos ?? flags['repo-paths'];
        const rawReposJson = flags['repos-json'];
        const rawPreset = flags.preset ?? flags['preset-id'];
        const rawPresetTier = flags['preset-tier'] ?? flags.tier;
        const rawBranch = flags.branch ?? flags['base-branch'];
        const rawPrefix = flags.prefix ?? flags['worktree-prefix'];
        const rawScopes = flags['write-scopes'] ?? flags.scopes;
        let repoPaths;
        if (typeof rawReposJson === 'string') {
          const t = rawReposJson.trim();
          if (!t || t.toLowerCase() === 'none') {
            repoPaths = null;
          } else {
            try {
              const parsed = JSON.parse(t);
              if (!Array.isArray(parsed) || parsed.some((x) => typeof x !== 'string')) {
                console.error('Error: --repos-json must be a JSON array of path strings');
                process.exit(2);
              }
              repoPaths = parsed.map((x) => x.trim()).filter(Boolean);
            } catch (e) {
              console.error(`Error: invalid --repos-json: ${e instanceof Error ? e.message : String(e)}`);
              process.exit(2);
            }
          }
        } else if (typeof rawRepos === 'string') {
          const t = rawRepos.trim();
          if (!t || t.toLowerCase() === 'none') {
            repoPaths = null;
          } else if (t.startsWith('[')) {
            try {
              const parsed = JSON.parse(t);
              if (!Array.isArray(parsed) || parsed.some((x) => typeof x !== 'string')) {
                console.error('Error: --repos JSON value must be an array of strings');
                process.exit(2);
              }
              repoPaths = parsed.map((x) => x.trim()).filter(Boolean);
            } catch (e) {
              console.error(`Error: invalid --repos JSON: ${e instanceof Error ? e.message : String(e)}`);
              process.exit(2);
            }
          } else {
            repoPaths = splitCsvClearable(rawRepos);
          }
        }
        const members = typeof flags.members === 'string'
          ? flags.members.split(',').map((s) => s.trim()).filter(Boolean)
          : undefined;
        const payload = {
          from: callerId,
          action,
          id: flags.id || undefined,
          name: flags.name || undefined,
          description: clearable(rawDesc),
          leadId: clearable(rawLead),
          repoPath: clearable(rawRepo),
          repoPaths,
          presetId: clearable(rawPreset),
          presetTier: clearable(rawPresetTier),
          baseBranch: clearable(rawBranch),
          worktreePrefix: clearable(rawPrefix),
          writeScopes: splitCsvClearable(rawScopes),
          members,
          force: flags.force === true || flags.force === 'true' || flags.force === '1' ? true : undefined
        };
        const res = await postJson(endpoint, '/work/org/departments', token, payload, 15_000);
        console.log(JSON.stringify(res, null, 2));
        return;
      }
      console.error('Usage: md-work org dept <list|create|update|upsert|delete> --id <slug> --name "<Name>" [--lead <agentId|none>] [--description "<text|none>"] [--members <id1,id2,...>] [--repo "<path|none>"] [--repos "<p1,p2|none>" | --repos-json \'["/a","/b"]\'] [--preset <id>] [--preset-tier <tier>] [--branch <name|none>] [--prefix <prefix|none>] [--write-scopes <g1,g2|none>] [--confirm] [--force]');
      process.exit(2);
    }
    if (sub === 'assign' || sub === 'move') {
      const flags = parseOrgFlags(args.slice(2), new Set(['force']));
      const agentId = flags.agent || flags.id || undefined;
      const agentIds = typeof flags.agents === 'string'
        ? flags.agents.split(',').map((s) => s.trim()).filter(Boolean)
        : undefined;
      if (agentId && agentIds && agentIds.length > 0) {
        console.error('Error: specify either --agent or --agents, not both');
        process.exit(2);
      }
      if (!agentId && (!agentIds || agentIds.length === 0)) {
        console.error('Usage: md-work org assign (--agent <id> | --agents <id1,id2,...>) [--department <deptId|none>] [--parent <parentId|none>] [--tier member|lead] [--force]');
        process.exit(2);
      }
      const rawDept = flags.department ?? flags.dept ?? flags['department-id'];
      const rawParent = flags.parent ?? flags['parent-id'];
      const payload = {
        from: callerId,
        ...(agentIds && agentIds.length > 0 ? { agentIds } : { agentId }),
        ...(rawDept !== undefined ? { departmentId: clearable(rawDept) } : {}),
        ...(rawParent !== undefined ? { parentId: clearable(rawParent) } : {}),
        ...(flags.tier !== undefined ? { tier: flags.tier } : {}),
        ...(flags.force === true || flags.force === 'true' || flags.force === '1' ? { force: true } : {})
      };
      const res = await postJson(endpoint, '/work/org/assign', token, payload, 15_000);
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    console.error('Usage: md-work org <list | dept <list|create|update|upsert|delete> | assign>');
    process.exit(2);
  }

  console.error('Unknown command. Supported: report, handback, remember, memory search, skill propose|list|write, mail send, mail inbox, hook, hire, org');
  process.exit(2);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
