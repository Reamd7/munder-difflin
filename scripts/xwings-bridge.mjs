#!/usr/bin/env node
/**
 * xwings <-> Munder Difflin bridge (persistent prototype).
 *
 * Inbound:  hifox external-agent inbox wait  ->  Munder Difflin local A2A loopback endpoint
 * Outbound: Munder Difflin A2A tasks/get artifacts -> hifox chat message send / task comment + inbox ack
 *
 * Why local A2A: Munder Difflin's Super-Agent loopback server binds a random
 * 127.0.0.1 port and uses an in-memory bearer token (MD_WORK_TOKEN) that changes
 * every app restart. Its built-in A2A endpoint (`/.well-known/agent.json` and
 * `/a2a`) is reachable on the same loopback server without that token, so this
 * bridge discovers the live Super-Agent port via lsof (Unix) / netstat (Windows)
 * + agent card and never stores MD_WORK_TOKEN. If the app restarts, the next
 * discovery finds the new port.
 *
 * Requires:
 *   - hifox CLI (preview-v2 external-agent build) with a logged-in --agent-profile
 *   - config ~/.munder-difflin/xwings-bridge/config.json (agentId/profile/serverUrl)
 *
 * `hifox` refuses an external-agent profile when AGENT_ID/RUN_ID are set
 * (managed-run guard), so those variables are stripped for child calls.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const RUNTIME_DIR = process.env.XWINGS_BRIDGE_DIR || path.join(os.homedir(), '.munder-difflin', 'xwings-bridge');
const CONFIG_PATH = process.env.XWINGS_BRIDGE_CONFIG || path.join(RUNTIME_DIR, 'config.json');
const STATE_PATH = process.env.XWINGS_BRIDGE_STATE || path.join(RUNTIME_DIR, 'state.json');
const cfg = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
const PROFILE = cfg.profile;
const AGENT_ID = cfg.agentId || cfg.id;
const HIFOX = process.env.HIFOX_BIN || 'hifox';
const WAIT_TIMEOUT = Number(process.env.XWINGS_WAIT_TIMEOUT || 20);
const POLL_MS = Number(process.env.XWINGS_POLL_MS || 1500);
const EXIT_AFTER_ONE = process.env.XWINGS_EXIT_AFTER_ONE === '1';

if (!AGENT_ID || !PROFILE) {
  console.error('config missing agentId/profile:', CONFIG_PATH);
  process.exit(2);
}

function hifoxEnv() {
  const env = { ...process.env };
  for (const k of ['AGENT_ID', 'RUN_ID', 'APP_AGENT_ID', 'APP_RUN_ID', 'HIFOX_AGENT_ID', 'HIFOX_RUN_ID']) delete env[k];
  env.HIFOX_AGENT_PROFILE = PROFILE;
  return env;
}

function scrub(s) {
  return String(s ?? '').replace(/\b(hfa|hfx|xwa|sk)_[A-Za-z0-9_-]+/g, '<redacted>');
}

function killChildTree(child) {
  if (process.platform === 'win32' && child.pid) {
    const killer = spawn('taskkill', ['/pid', String(child.pid), '/t', '/f'], {
      stdio: 'ignore',
      windowsHide: true,
    });
    killer.on('error', () => {
      try { child.kill(); } catch { /* already exited */ }
    });
    return;
  }
  child.kill('SIGTERM');
}

function run(cmd, args, { input, env, timeoutMs = 60_000 } = {}) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, {
      env: env ?? hifoxEnv(),
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; killChildTree(child); }, timeoutMs);
    child.stdout.on('data', (d) => { stdout += d.toString(); });
    child.stderr.on('data', (d) => { stderr += d.toString(); });
    child.on('error', (err) => { clearTimeout(timer); resolve({ code: -1, stdout, stderr: String(err), timedOut }); });
    child.on('close', (code) => { clearTimeout(timer); resolve({ code: code ?? -1, stdout, stderr, timedOut }); });
    if (input !== undefined) child.stdin.write(input);
    child.stdin.end();
  });
}

let stopping = false;
let fatalAuth = false;
const pending = new Map();
// Artifacts already delivered to xwings per A2A threadRef. Two inbox items for
// the same conversation/thread can be pending at once; without a thread-wide
// record both would forward the same new artifact. Persisted with state.
const deliveredByThread = new Map();
function threadDelivered(threadRef) {
  let set = deliveredByThread.get(threadRef);
  if (!set) {
    set = new Set();
    deliveredByThread.set(threadRef, set);
  }
  return set;
}
function markDelivered(threadRef, artifactId) {
  const set = threadDelivered(threadRef);
  set.add(artifactId);
  while (set.size > 500) set.delete(set.values().next().value);
}
const log = (...a) => console.log(new Date().toISOString(), ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function hifox(args, opts = {}) {
  const r = await run(HIFOX, ['--agent-profile', PROFILE, ...args], opts);
  if (r.code !== 0) {
    const msg = scrub((r.stderr || r.stdout).trim()).slice(0, 600);
    if (r.code === 401 || /UNAUTHORIZED|credential.*(revoked|invalid)/i.test(msg)) {
      console.error('[bridge] fatal hifox auth error; stopping:', msg);
      fatalAuth = true;
      stopping = true;
    }
    throw new Error(`hifox ${args[0]} exit ${r.code}: ${msg}`);
  }
  return r.stdout;
}

function parseJsonLoose(text) {
  const raw = String(text ?? '').trim();
  const start = raw.search(/[\[{]/);
  if (start < 0) throw new Error('no JSON in output: ' + scrub(raw).slice(0, 300));
  try { return JSON.parse(raw.slice(start)); } catch { /* fallthrough */ }
  for (let cut = raw.length; cut > start; cut = raw.lastIndexOf('\n', cut - 1)) {
    try { return JSON.parse(raw.slice(start, cut)); } catch { /* keep trying */ }
    if (cut <= 0) break;
  }
  throw new Error('invalid JSON output: ' + scrub(raw).slice(0, 300));
}

/* ─── Munder Difflin loopback endpoint discovery (A2A, no token) ─── */

let mdBase = null;
let mdLastLookup = 0;

function parseNetstatLoopbackPorts(output) {
  const ports = new Set();
  for (const line of String(output ?? '').split(/\r?\n/)) {
    const parts = line.trim().split(/\s+/);
    if (parts.length < 4 || parts[0].toUpperCase() !== 'TCP') continue;
    const local = parts[1];
    const foreign = parts[2];
    const state = (parts[3] || '').toUpperCase();
    // Matching foreign 0.0.0.0:0 / [::]:0 avoids relying on localized Windows state strings.
    const isListening = foreign === '0.0.0.0:0' || foreign === '[::]:0' || state === 'LISTENING';
    if (!isListening) continue;
    const m = local.match(/^(?:127\.0\.0\.1|\[::1\]):(\d+)$/);
    if (m) ports.add(Number(m[1]));
  }
  return [...ports];
}

function windowsLoopbackPorts() {
  return new Promise((resolve) => {
    const child = spawn('netstat', ['-ano'], {
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    });
    let out = '';
    child.stdout.on('data', (d) => { out += d.toString(); });
    child.on('error', () => resolve([]));
    child.on('close', () => resolve(parseNetstatLoopbackPorts(out)));
  });
}

function lsofLoopbackPorts() {
  return new Promise((resolve) => {
    const child = spawn('lsof', ['-nP', '-iTCP', '-sTCP:LISTEN', '-Fn'], { stdio: ['ignore', 'pipe', 'ignore'] });
    let out = '';
    child.stdout.on('data', (d) => { out += d.toString(); });
    child.on('error', () => resolve([]));
    child.on('close', () => {
      const ports = new Set();
      for (const line of out.split(/\r?\n/)) {
        if (!line.startsWith('n')) continue;
        const m = line.match(/^n(?:127\.0\.0\.1|\[::1\]):(\d+)$/);
        if (m) ports.add(Number(m[1]));
      }
      resolve([...ports]);
    });
  });
}

function listLoopbackPorts() {
  return process.platform === 'win32' ? windowsLoopbackPorts() : lsofLoopbackPorts();
}

async function probeSuperAgent(base) {
  try {
    const res = await fetch(`${base}/.well-known/agent.json`, { signal: AbortSignal.timeout(800) });
    if (!res.ok) return false;
    const card = await res.json();
    const url = String(card?.url ?? '');
    const name = String(card?.name ?? '');
    return url.endsWith('/a2a') || /Munder Difflin/i.test(name);
  } catch {
    return false;
  }
}

async function discoverMunderBase() {
  const envBase = (process.env.MD_WORK_ENDPOINT || '').replace(/\/+$/, '');
  if (envBase && await probeSuperAgent(envBase)) return envBase;
  const candidates = [...new Set(
    (await listLoopbackPorts()).map((port) => `http://127.0.0.1:${port}`)
  )].filter((base) => base !== envBase);
  const batchSize = 8;
  for (let i = 0; i < candidates.length; i += batchSize) {
    const batch = candidates.slice(i, i + batchSize);
    const hits = await Promise.all(batch.map(async (base) => ((await probeSuperAgent(base)) ? base : null)));
    const found = hits.find(Boolean);
    if (found) return found;
  }
  return null;
}

async function getMdBase(force = false) {
  if (mdBase && !force) return mdBase;
  if (!force && Date.now() - mdLastLookup < 3000) return mdBase;
  mdLastLookup = Date.now();
  mdBase = await discoverMunderBase();
  if (mdBase) log(`Munder Difflin endpoint: ${mdBase}`);
  else log('Munder Difflin endpoint not found');
  return mdBase;
}

async function a2a(method, params, timeoutMs = 30_000) {
  let lastErr = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    const base = await getMdBase(attempt > 0);
    if (!base) { lastErr = new Error('Munder Difflin A2A endpoint not found'); break; }
    try {
      const res = await fetch(`${base}/a2a`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: `${Date.now()}-${Math.random().toString(16).slice(2, 8)}`, method, params }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      const text = await res.text();
      if (!res.ok) throw new Error(`HTTP ${res.status}: ${scrub(text).slice(0, 300)}`);
      const parsed = JSON.parse(text);
      if (parsed.error) throw new Error(`A2A ${method}: ${JSON.stringify(parsed.error).slice(0, 300)}`);
      return parsed.result ?? parsed;
    } catch (e) {
      lastErr = e;
      if (attempt === 0) {
        mdBase = null;
        await sleep(250);
      }
    }
  }
  throw lastErr ?? new Error(`A2A ${method} failed`);
}

async function getArtifacts(taskId) {
  const result = await a2a('tasks/get', { id: taskId });
  const artifacts = Array.isArray(result?.artifacts) ? result.artifacts : [];
  return artifacts
    .map((a) => ({
      id: String(a?.id ?? ''),
      text: Array.isArray(a?.parts)
        ? a.parts.map((p) => (typeof p?.text === 'string' ? p.text : '')).filter(Boolean).join('\n')
        : '',
    }))
    .filter((a) => a.id && a.text);
}

/* ─── State persistence (pending inbox items survive a bridge restart) ─── */

function persistState() {
  try {
    fs.mkdirSync(RUNTIME_DIR, { recursive: true });
    const data = {
      pending: [...pending.entries()].map(([id, p]) => ({
        id,
        item: p.item,
        target: p.target,
        baselineIds: [...p.baselineIds],
        seenArtifactIds: [...p.seenArtifactIds],
        sentAt: p.sentAt,
        ackDone: p.ackDone,
      })),
      delivered: Object.fromEntries(
        [...deliveredByThread.entries()].map(([ref, ids]) => [ref, [...ids]])
      ),
    };
    fs.writeFileSync(STATE_PATH, JSON.stringify(data, null, 2), { mode: 0o600 });
  } catch (e) {
    log('state persist failed:', scrub(e.message));
  }
}

function loadState() {
  try {
    if (!fs.existsSync(STATE_PATH)) return;
    const data = JSON.parse(fs.readFileSync(STATE_PATH, 'utf8'));
    for (const row of data.pending || []) {
      if (!row?.id || !row?.item || !row?.target?.threadRef) continue;
      pending.set(row.id, {
        item: row.item,
        target: row.target,
        baselineIds: new Set(row.baselineIds || []),
        seenArtifactIds: new Set(row.seenArtifactIds || []),
        sentAt: Number(row.sentAt || Date.now()),
        ackDone: Boolean(row.ackDone),
      });
    }
    for (const [ref, ids] of Object.entries(data.delivered || {})) {
      if (!Array.isArray(ids)) continue;
      const set = threadDelivered(ref);
      for (const id of ids) if (typeof id === 'string') set.add(id);
    }
    if (pending.size) log(`restored ${pending.size} pending item(s) from state`);
  } catch (e) {
    log('state load failed:', scrub(e.message));
  }
}

/* ─── xwings message handling ─── */

function buildInboundText(item) {
  const p = item.payload || {};
  const sender = p.senderName || p.senderId || item.triggerHumanId || 'xwings';
  if (item.eventType === 'task_assigned') {
    const ident = p.taskIdentifier || p.taskId || item.taskId || '(unknown task)';
    const parts = [`[xwings task_assigned] ${ident}: ${p.title || ''}`];
    if (p.descriptionSummary) parts.push('', String(p.descriptionSummary));
    const meta = [];
    if (p.taskId) meta.push(`taskId=${p.taskId}`);
    if (p.conversationId || item.conversationId) meta.push(`conversation=${p.conversationId || item.conversationId}`);
    if (p.statusName) meta.push(`status=${p.statusName}`);
    if (meta.length) parts.push('', meta.join(' '));
    const atts = Array.isArray(p.attachments) ? p.attachments : [];
    if (atts.length) parts.push('', 'Attachments:', ...atts.map((a) => `- ${a.filename || a.id}: ${a.mimeType || ''} ${a.id || ''}`));
    parts.push('', 'Reply through your normal Munder Difflin worker report; the bridge forwards your reply back to xwings.');
    return parts.join('\n');
  }
  if (item.eventType === 'task_comment') {
    const t = p.task || {};
    const c = p.comment || {};
    const ident = p.taskIdentifier || t.identifier || p.taskId || item.taskId || '(unknown task)';
    const parts = [`[xwings task_comment] ${ident}: ${t.title || ''}`, `${c.authorType || 'user'}: ${c.content ?? ''}`];
    const ctx = p.context || item.context;
    if (Array.isArray(ctx) && ctx.length) {
      parts.push('', 'Preceding context:', ...ctx.map((m) => `- ${m.authorType || m.authorName || m.senderName || m.senderType || 'user'}: ${m.content ?? m.text ?? ''}`));
    }
    const atts = Array.isArray(c.attachments) ? c.attachments : (Array.isArray(p.attachments) ? p.attachments : []);
    if (atts.length) parts.push('', 'Attachments:', ...atts.map((a) => `- ${a.filename || a.id}: ${a.mimeType || ''} ${a.id || ''}`));
    parts.push('', 'Reply through your normal Munder Difflin worker report; the bridge forwards your reply back to xwings.');
    return parts.join('\n');
  }
  const content = p.content ?? p.message ?? p.text ?? JSON.stringify(p);
  const parts = [
    `[xwings ${item.eventType}] from ${sender}${item.taskId ? ` (task ${item.taskId})` : ''}${item.conversationId ? ` (conversation ${item.conversationId})` : ''}`,
    String(content),
  ];
  if (Array.isArray(item.context) && item.context.length) {
    parts.push('', 'Preceding context:', ...item.context.map((m) => `- ${m.senderName || m.senderType || 'user'}: ${m.content ?? m.text ?? ''}`));
  }
  if (Array.isArray(item.attachments) && item.attachments.length) {
    parts.push('', 'Attachments:', ...item.attachments.map((a) => `- ${a.filename || a.id}: ${a.downloadUrl || ''}`));
  }
  parts.push('', 'Reply through your normal Munder Difflin worker report; the bridge forwards your reply back to xwings.');
  return parts.join('\n');
}

function replyTarget(item) {
  const convId = item.conversationId || item.payload?.conversationId || null;
  const taskId = item.taskId || item.payload?.taskId || null;
  if (item.eventType === 'task_comment' && taskId) {
    return { mode: 'task_comment', taskId, conversationId: convId, threadRef: `xwings-task-${taskId}` };
  }
  if (convId) {
    return { mode: 'chat', conversationId: convId, taskId, threadRef: `xwings-conv-${convId}` };
  }
  if (taskId) {
    return { mode: 'task_comment', taskId, conversationId: convId, threadRef: `xwings-task-${taskId}` };
  }
  return null;
}

async function releaseClaim(item, reason) {
  if (!item.claimToken) return;
  try {
    await hifox(['inbox', 'release', item.id, '--claim-token', item.claimToken, '--output', 'json']);
    log(`released claim ${item.id}: ${reason}`);
  } catch (e) {
    log(`release failed ${item.id}:`, scrub(e.message));
  }
}

async function reportStatus(state, detail, item) {
  const args = ['agent', 'status', '--state', state, '--detail', String(detail || '').slice(0, 200), '--output', 'json'];
  if (item?.conversationId) args.push('--conversation', item.conversationId);
  if (item?.taskId) args.push('--task', item.taskId);
  try {
    await hifox(args);
    log(`reported xwings status ${state}`);
  } catch (e) {
    log('status report failed:', scrub(e.message));
  }
}

async function handleItem(item) {
  if (stopping || pending.has(item.id)) return;
  const target = replyTarget(item);
  if (!target) {
    log(`skip unsupported inbox item ${item.id} eventType=${item.eventType}`);
    await releaseClaim(item, 'unsupported event type');
    return;
  }
  log(`inbox item ${item.id} eventType=${item.eventType} conversation=${target.conversationId || '-'} task=${target.taskId || '-'}`);

  let baselineIds = new Set();
  try {
    baselineIds = new Set((await getArtifacts(target.threadRef)).map((a) => a.id));
  } catch (e) {
    log('baseline tasks/get failed (continuing with empty baseline):', scrub(e.message));
  }

  const sender = item.payload?.senderName || item.payload?.senderId || item.triggerHumanId || 'xwings';
  const text = buildInboundText(item);
  try {
    await a2a('tasks/send', {
      id: target.threadRef,
      sender: `xwings:${sender}`,
      dedupeKey: `xwings:${item.id}`,
      message: { role: 'user', parts: [{ kind: 'text', text }] },
    });
  } catch (e) {
    log(`could not deliver ${item.id} to Munder Difflin:`, scrub(e.message));
    await releaseClaim(item, 'delivery failed');
    return;
  }
  log(`delivered ${item.id} to Munder Difflin A2A task=${target.threadRef}`);
  pending.set(item.id, {
    item,
    target,
    baselineIds,
    seenArtifactIds: new Set(),
    sentAt: Date.now(),
    ackDone: false,
  });
  persistState();
  await reportStatus('working', `Handling ${item.eventType}`, item);
}

async function deliverReply(p, artifact) {
  const { item, target } = p;
  const idem = `bridge-${item.id}-${artifact.id}`;
  const send = async (withInboxItem) => {
    const prefix = withInboxItem ? ['--inbox-item-id', item.id] : [];
    if (target.mode === 'task_comment') {
      await hifox([...prefix, 'task', 'comment', target.taskId, '--body-stdin', '--idempotency-key', idem, '--output', 'json'], { input: artifact.text });
    } else {
      await hifox([...prefix, 'chat', 'message', 'send', target.conversationId, '--body-stdin', '--idempotency-key', idem, '--output', 'json'], { input: artifact.text });
    }
  };
  try {
    await send(true);
  } catch (e) {
    const msg = scrub(e.message);
    // The inbox item may have been settled atomically by an earlier reply or
    // superseded by a task/delegate update. Still deliver the reply text to the
    // conversation, but without the settled inbox-item header.
    if (/inbox item is invalid, settled, or superseded/i.test(msg)) {
      log(`inbox item already settled for ${item.id}; sending reply without inbox-item header`);
      await send(false);
    } else {
      throw e;
    }
  }
  log(`forwarded Munder Difflin artifact ${artifact.id} to xwings ${target.mode} (${idem})`);
}

async function ackItem(p) {
  const args = ['inbox', 'ack', p.item.id, '--output', 'json'];
  if (p.item.claimToken) args.push('--claim-token', p.item.claimToken);
  await hifox(args);
  p.ackDone = true;
  log(`acked xwings inbox item ${p.item.id}`);
}

async function drainOnce() {
  for (const [itemId, p] of [...pending.entries()]) {
    let artifacts;
    try {
      artifacts = await getArtifacts(p.target.threadRef);
    } catch (e) {
      log('tasks/get poll failed:', scrub(e.message));
      continue;
    }
    const delivered = threadDelivered(p.target.threadRef);
    const fresh = artifacts
      .filter((a) => !p.baselineIds.has(a.id) && !p.seenArtifactIds.has(a.id) && !delivered.has(a.id))
      .sort((a, b) => String(a.id).localeCompare(String(b.id)));
    for (const artifact of fresh) {
      if (stopping) return;
      try {
        await deliverReply(p, artifact);
        markDelivered(p.target.threadRef, artifact.id);
        p.seenArtifactIds.add(artifact.id);
        persistState();
        if (!p.ackDone) {
          try {
            await ackItem(p);
          } catch (e) {
            const msg = scrub(e.message);
            if (/409|403|conflict|settled|superseded|invalid/i.test(msg)) {
              p.ackDone = true;
              log(`inbox item ${itemId} already settled; continuing`);
            } else {
              throw e;
            }
          }
        }
        pending.delete(itemId);
        persistState();
        log(`completed item ${itemId}`);
        if (pending.size === 0) await reportStatus('idle', 'Bridge idle');
        if (EXIT_AFTER_ONE && pending.size === 0) {
          log('single-item test mode complete; exiting');
          stopping = true;
          setTimeout(() => process.exit(0), 100).unref();
          return;
        }
        break;
      } catch (e) {
        const msg = scrub(e.message);
        log(`reply/ack failed for ${itemId}/${artifact.id}:`, msg);
        if (/inbox item is invalid, settled, or superseded|409.*claim token|claim token conflicts/i.test(msg)) {
          // Do not spin forever on a settled item or expired claim; record the
          // artifact as handled and drop the pending entry.
          p.seenArtifactIds.add(artifact.id);
          p.ackDone = true;
          pending.delete(itemId);
          log(`dropped pending item ${itemId} after terminal inbox error`);
          persistState();
          if (pending.size === 0) await reportStatus('idle', 'Bridge idle');
          break;
        }
        persistState();
      }
    }
    const ageMs = Date.now() - p.sentAt;
    if (ageMs > Number(process.env.XWINGS_PENDING_TTL_MS || 15 * 60_000)) {
      log(`pending item ${itemId} timed out after ${Math.round(ageMs / 1000)}s; releasing claim`);
      pending.delete(itemId);
      persistState();
      await releaseClaim(p.item, 'pending TTL expired');
      if (pending.size === 0) await reportStatus('idle', 'Bridge idle (timeout)');
    }
  }
}

async function ingestLoop() {
  while (!stopping) {
    let res;
    try {
      const out = await hifox(['inbox', 'wait', '--timeout', String(WAIT_TIMEOUT), '--limit', '10', '--output', 'json'], { timeoutMs: (WAIT_TIMEOUT + 15) * 1000 });
      res = parseJsonLoose(out);
    } catch (e) {
      if (stopping) break;
      const msg = scrub(e.message);
      if (/401|UNAUTHORIZED|revoked/i.test(msg)) { fatalAuth = true; stopping = true; break; }
      log('inbox wait failed:', msg);
      await sleep(3000);
      continue;
    }
    if (res?.event === 'timeout' || res?.event === 'superseded') continue;
    const items = Array.isArray(res?.items) ? res.items : [];
    for (const item of items) {
      try { await handleItem(item); } catch (e) { log('handleItem error:', scrub(e.message)); }
    }
  }
}

async function drainLoop() {
  while (!stopping) {
    try { await drainOnce(); } catch (e) { log('drain error:', scrub(e.message)); }
    await sleep(POLL_MS);
  }
}

const signals = process.platform === 'win32' ? ['SIGINT', 'SIGTERM', 'SIGBREAK'] : ['SIGINT', 'SIGTERM'];
for (const sig of signals) {
  process.on(sig, () => {
    if (stopping) process.exit(0);
    stopping = true;
    log(`received ${sig}; stopping`);
  });
}

log(`bridge starting profile=${PROFILE} agent=${AGENT_ID} server=${cfg.serverUrl}`);
try {
  const me = parseJsonLoose(await hifox(['agent', 'status', '--output', 'json']));
  log(`authenticated as ${me.name} (${me.id}) state=${me.externalSetupState} roleCeiling=${me.roleCeiling}`);
} catch (e) {
  console.error('[bridge] failed to authenticate:', scrub(e.message));
  process.exit(fatalAuth ? 0 : 1);
}
loadState();
await Promise.all([ingestLoop(), drainLoop()]);
process.exit(fatalAuth ? 0 : 1);
