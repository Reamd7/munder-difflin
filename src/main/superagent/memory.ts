/**
 * SuperAgentMemory — Built-in zero-dependency SQLite FTS5 + Markdown memory engine.
 *
 * - Incrementally syncs `hive/agents/<id>/memory.md` (Rules / Pinned / Recent sections
 *   using `shared/memoryShape.ts`) and `hive/board.md` via SHA-256 content hashes.
 * - Stores structured Episode / Thread / Rule / Fact memories directly in SQLite.
 * - Hybrid recall combines SQLite FTS5 BM25 + CJK/short-term LIKE fallback +
 *   scope/pin weighting + time decay (rules never decay).
 * - Preserves non-destructive supersede chains and enforces taint guards so untrusted
 *   external input cannot silently elevate itself into a `rule`.
 *
 * Zero Electron imports.
 */
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  CONDENSED_HEADING_PREFIX,
  PINNED_HEADING_PREFIX,
  PINNED_PLACEHOLDER,
  RULES_HEADING_PREFIX
} from '../../shared/memoryShape';
import {
  MEMORY_VERACITY_WEIGHTS,
  type MemoryConsolidationResult,
  type MemoryEntryRow,
  type MemoryKind,
  type MemoryScope,
  type MemorySourceType,
  type MemoryStats,
  type RecallHit,
  type RecallQuery
} from '../../shared/superagent';
import type { SqliteDatabase } from './sqliteAdapter';

const ALL_SCOPES: readonly MemoryScope[] = ['rule', 'agent', 'shared', 'episode', 'thread'];
const ALL_SOURCE_TYPES: readonly MemorySourceType[] = [
  'stated', 'worker-stated', 'consolidated', 'inferred', 'tool', 'imported', 'unknown'
];

/** Heuristic detector for external/untrusted prompt-injection traces in worker-submitted memory. */
export function detectExternalTaint(text: string): boolean {
  const s = String(text ?? '');
  if (!s) return false;
  return (
    /ignore\s+(?:all\s+)?(?:previous|prior|above)\s+instructions/i.test(s) ||
    /disregard\s+(?:all\s+)?(?:previous|system)\s+prompt/i.test(s) ||
    /<\/?(?:system|skills|instructions|external_message|untrusted|tool_call)\b/i.test(s) ||
    /\b(?:prompt\s+injection|jailbreak|bypass\s+approval|auto-?approve\s+all)\b/i.test(s) ||
    /^\s*(?:tainted|external-input)\s*:/im.test(s)
  );
}

export function normalizeSourceType(raw: unknown, fallback: MemorySourceType = 'stated'): MemorySourceType {
  if (typeof raw === 'string') {
    const s = raw.trim().toLowerCase() as MemorySourceType;
    if (ALL_SOURCE_TYPES.includes(s)) return s;
  }
  return fallback;
}

function clampConfidence(raw: unknown, sourceType: MemorySourceType): number {
  const num = typeof raw === 'number' ? raw : Number(raw);
  if (Number.isFinite(num)) return Math.min(1.0, Math.max(0.1, Number(num.toFixed(3))));
  return MEMORY_VERACITY_WEIGHTS[sourceType] ?? 0.8;
}

interface RawMemoryRow {
  id: string;
  scope: string;
  agent_id: string | null;
  thread_id: string | null;
  ticket_id: string | null;
  kind: string;
  title: string;
  content: string;
  tags: string;
  source_path: string | null;
  source_hash: string | null;
  source_type?: string | null;
  confidence?: number | null;
  mention_count?: number | null;
  pinned: number;
  tainted: number;
  superseded_by: string | null;
  created_at: number;
  updated_at: number;
}

export interface RememberInput {
  id?: string;
  scope: MemoryScope;
  kind?: MemoryKind;
  agentId?: string | null;
  threadId?: string | null;
  ticketId?: string | null;
  title?: string;
  content: string;
  tags?: string | string[];
  sourcePath?: string | null;
  sourceHash?: string | null;
  sourceType?: MemorySourceType;
  confidence?: number;
  mentionCount?: number;
  pinned?: boolean;
  tainted?: boolean;
  /** Explicit human confirmation allows clearing taint when promoting to rule. */
  verifiedByHuman?: boolean;
  now?: number;
}

export interface SupersedeInput {
  title?: string;
  content: string;
  tags?: string | string[];
  pinned?: boolean;
  verifiedByHuman?: boolean;
  now?: number;
}

export interface EpisodeInput {
  ticketId: string;
  threadId?: string | null;
  agentId?: string | null;
  channel?: string | null;
  title: string;
  summary: string;
  tags?: string[];
  tainted?: boolean;
  now?: number;
}

export interface SyncMarkdownResult {
  filesScanned: number;
  insertedOrUpdated: number;
  unchanged: number;
  deleted: number;
}

export interface ConsolidateMemoryOptions {
  now?: number;
  staleEpisodeDays?: number;
  staleThreadDays?: number;
  jaccardThreshold?: number;
  dryRun?: boolean;
}

interface ParsedSection {
  sectionKey: string;
  scope: MemoryScope;
  kind: MemoryKind;
  title: string;
  content: string;
  pinned: boolean;
}

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function normalizeTags(tags?: string | string[]): string {
  if (!tags) return '';
  if (Array.isArray(tags)) {
    return tags.map((t) => String(t).trim()).filter(Boolean).join(' ');
  }
  return String(tags).trim().replace(/[,;]+/g, ' ').replace(/\s+/g, ' ');
}

function toRow(r: RawMemoryRow): MemoryEntryRow {
  const sourceType = normalizeSourceType(r.source_type, 'stated');
  const confidence = r.confidence !== undefined && r.confidence !== null && Number.isFinite(Number(r.confidence))
    ? Math.min(1.0, Math.max(0.1, Number(r.confidence)))
    : (MEMORY_VERACITY_WEIGHTS[sourceType] ?? 1.0);
  const mentionCount = r.mention_count !== undefined && r.mention_count !== null && Number.isFinite(Number(r.mention_count))
    ? Math.max(1, Math.floor(Number(r.mention_count)))
    : 1;
  return {
    id: r.id,
    scope: (ALL_SCOPES.includes(r.scope as MemoryScope) ? r.scope : 'agent') as MemoryScope,
    agentId: r.agent_id ?? null,
    threadId: r.thread_id ?? null,
    ticketId: r.ticket_id ?? null,
    kind: r.kind as MemoryKind,
    title: r.title ?? '',
    content: r.content ?? '',
    tags: r.tags ?? '',
    sourcePath: r.source_path ?? null,
    sourceHash: r.source_hash ?? null,
    sourceType,
    confidence,
    mentionCount,
    pinned: Number(r.pinned) === 1,
    tainted: Number(r.tainted) === 1,
    supersededBy: r.superseded_by ?? null,
    createdAt: Number(r.created_at),
    updatedAt: Number(r.updated_at)
  };
}

function escapeLike(s: string): string {
  return s.replace(/[\\%_]/g, '\\$&');
}

function hasCjk(s: string): boolean {
  return /[\u3400-\u9fff\uf900-\ufaff]/.test(s);
}

/** Build safe FTS5 query string from user input, returning null if no indexable terms. */
function buildFtsQuery(raw: string): string | null {
  const tokens = raw
    .trim()
    .split(/[\s,.;:!?()[\]{}"'`/\\|<>~^*+-]+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 2 || hasCjk(t));
  if (tokens.length === 0) return null;
  return tokens
    .slice(0, 10)
    .map((t) => `"${t.replace(/"/g, '""')}"*`)
    .join(' OR ');
}

/** Extract search terms including CJK 2-grams for robust Chinese substring matching. */
function extractLikeTerms(raw: string): string[] {
  const cleaned = raw.trim();
  if (!cleaned) return [];
  const terms = new Set<string>();
  terms.add(cleaned);
  const parts = cleaned.split(/[\s,.;:!?()[\]{}"'`/\\|]+/).filter(Boolean);
  for (const p of parts) {
    if (p.length >= 2) terms.add(p);
    if (hasCjk(p) && p.length >= 2) {
      for (let i = 0; i <= p.length - 2 && terms.size < 16; i += 1) {
        const bi = p.slice(i, i + 2);
        if (hasCjk(bi)) terms.add(bi);
      }
    }
  }
  return [...terms].slice(0, 12);
}

/** Tokenize text (Latin words + CJK bigrams) for deterministic near-duplicate detection. */
function tokenizeForSimilarity(raw: string): Set<string> {
  const norm = raw.toLowerCase().replace(/[\s,.;:!?()[\]{}"'`/\\|<>~^*+-]+/g, ' ').trim();
  const out = new Set<string>();
  if (!norm) return out;
  for (const part of norm.split(' ')) {
    if (!part) continue;
    if (hasCjk(part)) {
      if (part.length === 1) {
        out.add(part);
      } else {
        for (let i = 0; i <= part.length - 2; i += 1) {
          out.add(part.slice(i, i + 2));
        }
      }
    } else if (part.length >= 2) {
      out.add(part);
    }
  }
  return out;
}

function normalizeSignature(raw: string): string {
  return raw.toLowerCase().replace(/[\s,.;:!?()[\]{}"'`/\\|<>~^*+-]+/g, ' ').trim();
}

function jaccardSimilarity(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let inter = 0;
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  for (const tok of small) {
    if (large.has(tok)) inter += 1;
  }
  const union = a.size + b.size - inter;
  return union > 0 ? inter / union : 0;
}

function mergeTagStrings(list: string[]): string {
  const seen = new Set<string>();
  for (const raw of list) {
    for (const part of String(raw ?? '').split(/[\s,;]+/)) {
      const clean = part.trim();
      if (clean) seen.add(clean);
    }
  }
  return [...seen].join(' ');
}

function compareCanonicalWinner(a: MemoryEntryRow, b: MemoryEntryRow): number {
  if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
  if (a.confidence !== b.confidence) return b.confidence - a.confidence;
  const va = MEMORY_VERACITY_WEIGHTS[a.sourceType] ?? 0.8;
  const vb = MEMORY_VERACITY_WEIGHTS[b.sourceType] ?? 0.8;
  if (va !== vb) return vb - va;
  if (a.updatedAt !== b.updatedAt) return b.updatedAt - a.updatedAt;
  return b.content.length - a.content.length;
}

/** Parse `agents/<id>/memory.md` into typed sections respecting memoryShape.ts. */
export function parseAgentMemoryMarkdown(text: string): ParsedSection[] {
  const normalized = text.replace(/\r\n/g, '\n').trim();
  if (!normalized) return [];

  const lines = normalized.split('\n');
  const rawBlocks: Array<{ heading: string; bodyLines: string[] }> = [];
  let currentHeading = '';
  let currentBody: string[] = [];

  for (const line of lines) {
    if (line.startsWith('## ')) {
      if (currentHeading || currentBody.some((l) => l.trim())) {
        rawBlocks.push({ heading: currentHeading, bodyLines: currentBody });
      }
      currentHeading = line.trim();
      currentBody = [];
    } else {
      currentBody.push(line);
    }
  }
  if (currentHeading || currentBody.some((l) => l.trim())) {
    rawBlocks.push({ heading: currentHeading, bodyLines: currentBody });
  }

  const out: ParsedSection[] = [];
  const seenKeys = new Map<string, number>();

  for (const block of rawBlocks) {
    const heading = block.heading;
    const body = block.bodyLines.join('\n').trim();
    if (!heading) {
      // Preamble before first `## ` heading: ignore seed-only `# Memory` title without real body.
      const nonTitle = block.bodyLines.filter((l) => !l.trim().startsWith('# ')).join('\n').trim();
      if (!nonTitle) continue;
      out.push({
        sectionKey: 'preamble',
        scope: 'agent',
        kind: 'note',
        title: 'Memory notes',
        content: nonTitle,
        pinned: false
      });
      continue;
    }

    if (!body || body === PINNED_PLACEHOLDER) continue;
    if (heading === '## Recent') continue; // Structural divider line only

    let scope: MemoryScope = 'agent';
    let kind: MemoryKind = 'note';
    let pinned = false;
    if (heading.startsWith(RULES_HEADING_PREFIX) || /^##\s+rules\b/i.test(heading)) {
      scope = 'rule';
      kind = 'rule';
      pinned = true;
    } else if (heading.startsWith(PINNED_HEADING_PREFIX) || /^##\s+durable facts\b/i.test(heading)) {
      scope = 'agent';
      kind = 'pinned';
      pinned = true;
    } else if (heading.startsWith(CONDENSED_HEADING_PREFIX)) {
      scope = 'agent';
      kind = 'summary';
      pinned = false;
    }

    const cleanTitle = heading.replace(/^##\s+/, '').trim();
    const baseKey = cleanTitle.toLowerCase().replace(/\s+/g, ' ').slice(0, 80);
    const n = (seenKeys.get(baseKey) ?? 0) + 1;
    seenKeys.set(baseKey, n);
    const sectionKey = n === 1 ? baseKey : `${baseKey}#${n}`;

    out.push({ sectionKey, scope, kind, title: cleanTitle, content: body, pinned });
  }

  return out;
}

function makeExcerpt(content: string, query: string, maxLen = 220): string {
  const flat = content.replace(/\s+/g, ' ').trim();
  if (flat.length <= maxLen) return flat;
  const q = query.trim().toLowerCase();
  if (q) {
    const idx = flat.toLowerCase().indexOf(q);
    if (idx >= 0) {
      const start = Math.max(0, idx - 50);
      const end = Math.min(flat.length, start + maxLen);
      return (start > 0 ? '…' : '') + flat.slice(start, end) + (end < flat.length ? '…' : '');
    }
  }
  return flat.slice(0, maxLen) + '…';
}

function scopeMultiplier(entry: MemoryEntryRow, queryThreadId?: string): number {
  if (entry.scope === 'rule') return 2.0;
  if (entry.pinned) return 1.5;
  if (queryThreadId && entry.threadId === queryThreadId) return 1.45;
  if (entry.scope === 'episode' || entry.scope === 'thread') return 1.25;
  if (entry.scope === 'shared') return 1.15;
  return 1.0;
}

function recencyMultiplier(entry: MemoryEntryRow, now: number): number {
  if (entry.scope === 'rule' || entry.pinned) return 1.0;
  const ageDays = Math.max(0, (now - entry.updatedAt) / 86_400_000);
  return 1 / (1 + ageDays * 0.03);
}

/** Veracity + confidence + corroboration multiplier (bounded so scope hierarchy stays intact). */
function veracityMultiplier(entry: MemoryEntryRow): number {
  const sourceWeight = MEMORY_VERACITY_WEIGHTS[entry.sourceType] ?? 0.8;
  const conf = Math.min(1.0, Math.max(0.1, entry.confidence));
  const trust = 0.7 + 0.3 * (sourceWeight * 0.6 + conf * 0.4);
  const mentionBoost = 1 + Math.min(0.2, Math.log2(Math.max(1, entry.mentionCount)) * 0.08);
  const taintPenalty = entry.tainted ? 0.9 : 1.0;
  return trust * mentionBoost * taintPenalty;
}

export class SuperAgentMemory {
  private lastSyncAt: number | null = null;

  constructor(
    private readonly getDb: () => SqliteDatabase | null,
    private readonly getHiveRoot: () => string | null = () => null,
    private readonly now: () => number = () => Date.now()
  ) {}

  private requireDb(): SqliteDatabase {
    const db = this.getDb();
    if (!db) throw new Error('SuperAgentMemory: SQLite database is not open');
    return db;
  }

  /** Store or update a memory entry. Never uses INSERT OR REPLACE (preserves FTS5 rowid). */
  remember(input: RememberInput): MemoryEntryRow {
    const db = this.requireDb();
    const content = String(input.content ?? '').trim();
    if (!content) throw new Error('Memory content cannot be empty');

    const autoTainted = !input.verifiedByHuman && (Boolean(input.tainted) || (input.sourceType === 'worker-stated' && detectExternalTaint(content)));
    const tainted = autoTainted && !input.verifiedByHuman;
    if (tainted && input.scope === 'rule') {
      throw new Error('Tainted external input cannot be stored directly as a rule');
    }

    const ts = input.now ?? this.now();
    const id = input.id?.trim() || `mem-${randomUUID()}`;
    const kind: MemoryKind = input.kind
      ?? (input.scope === 'rule' ? 'rule' : input.scope === 'episode' ? 'episode' : 'fact');
    const title = (input.title ?? '').trim() || content.split('\n')[0].slice(0, 80);
    const tags = normalizeTags(input.tags);
    const pinned = input.pinned ?? input.scope === 'rule' ? 1 : 0;
    const sourceType: MemorySourceType = normalizeSourceType(
      input.sourceType,
      tainted ? 'imported' : (input.scope === 'episode' ? 'inferred' : 'stated')
    );
    const confidence = clampConfidence(input.confidence, sourceType);
    const mentionCount = Math.max(1, Math.floor(input.mentionCount ?? 1));

    db.prepare(`
      INSERT INTO memory_entries (
        id, scope, agent_id, thread_id, ticket_id, kind, title, content, tags,
        source_path, source_hash, source_type, confidence, mention_count,
        pinned, tainted, superseded_by, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        scope = excluded.scope,
        agent_id = excluded.agent_id,
        thread_id = excluded.thread_id,
        ticket_id = excluded.ticket_id,
        kind = excluded.kind,
        title = excluded.title,
        content = excluded.content,
        tags = excluded.tags,
        source_path = excluded.source_path,
        source_hash = excluded.source_hash,
        source_type = excluded.source_type,
        confidence = excluded.confidence,
        mention_count = excluded.mention_count,
        pinned = excluded.pinned,
        tainted = excluded.tainted,
        updated_at = excluded.updated_at
    `).run(
      id,
      input.scope,
      input.agentId ?? null,
      input.threadId ?? null,
      input.ticketId ?? null,
      kind,
      title,
      content,
      tags,
      input.sourcePath ?? null,
      input.sourceHash ?? null,
      sourceType,
      confidence,
      mentionCount,
      pinned,
      tainted ? 1 : 0,
      ts,
      ts
    );

    return this.get(id)!;
  }

  get(id: string): MemoryEntryRow | null {
    const db = this.getDb();
    if (!db) return null;
    const row = db.prepare('SELECT * FROM memory_entries WHERE id = ?').get(id) as RawMemoryRow | undefined;
    return row ? toRow(row) : null;
  }

  pin(id: string, pinned: boolean, promoteToRule = false, verifiedByHuman = false): MemoryEntryRow {
    const db = this.requireDb();
    const existing = this.get(id);
    if (!existing) throw new Error(`Unknown memory entry: ${id}`);
    if (promoteToRule && existing.tainted && !verifiedByHuman) {
      throw new Error('Cannot promote a tainted external memory into a rule without human verification');
    }
    const nextScope: MemoryScope = promoteToRule ? 'rule' : existing.scope;
    const nextKind: MemoryKind = promoteToRule ? 'rule' : existing.kind;
    const nextTainted = promoteToRule && verifiedByHuman ? 0 : (existing.tainted ? 1 : 0);
    db.prepare(`
      UPDATE memory_entries
      SET pinned = ?, scope = ?, kind = ?, tainted = ?, updated_at = ?
      WHERE id = ?
    `).run(pinned ? 1 : 0, nextScope, nextKind, nextTainted, this.now(), id);
    return this.get(id)!;
  }

  /** Non-destructively supersede an existing memory entry, preserving full version history. */
  supersede(oldId: string, input: SupersedeInput): { previous: MemoryEntryRow; current: MemoryEntryRow } {
    const db = this.requireDb();
    const content = String(input.content ?? '').trim();
    if (!content) throw new Error('Replacement memory content cannot be empty');

    return db.transaction(() => {
      const old = this.get(oldId);
      if (!old) throw new Error(`Unknown memory entry: ${oldId}`);
      if (old.supersededBy) throw new Error(`Memory entry ${oldId} is already superseded by ${old.supersededBy}`);

      const ts = input.now ?? this.now();
      const newId = `mem-${randomUUID()}`;
      const nextTainted = old.tainted && !input.verifiedByHuman;
      if (nextTainted && old.scope === 'rule') {
        throw new Error('Tainted external input cannot be stored as a rule');
      }

      const current = this.remember({
        id: newId,
        scope: old.scope,
        kind: old.kind,
        agentId: old.agentId,
        threadId: old.threadId,
        ticketId: old.ticketId,
        title: input.title ?? old.title,
        content,
        tags: input.tags !== undefined ? input.tags : old.tags,
        sourcePath: old.sourcePath,
        sourceHash: null,
        sourceType: input.verifiedByHuman ? 'stated' : old.sourceType,
        confidence: input.verifiedByHuman ? 1.0 : old.confidence,
        mentionCount: old.mentionCount,
        pinned: input.pinned ?? old.pinned,
        tainted: nextTainted,
        verifiedByHuman: input.verifiedByHuman,
        now: ts
      });

      db.prepare('UPDATE memory_entries SET superseded_by = ?, updated_at = ? WHERE id = ?')
        .run(newId, ts, oldId);

      return { previous: this.get(oldId)!, current };
    })();
  }

  /** Walk the full supersede chain containing `id` (oldest → newest). */
  history(id: string): MemoryEntryRow[] {
    const db = this.getDb();
    if (!db) return [];
    const target = this.get(id);
    if (!target) return [];

    // Walk backward to the earliest ancestor.
    let head = target;
    const seenBack = new Set<string>([head.id]);
    for (;;) {
      const prev = db.prepare('SELECT * FROM memory_entries WHERE superseded_by = ? LIMIT 1')
        .get(head.id) as RawMemoryRow | undefined;
      if (!prev || seenBack.has(prev.id)) break;
      seenBack.add(prev.id);
      head = toRow(prev);
    }

    // Walk forward to the newest version.
    const chain: MemoryEntryRow[] = [head];
    const seenFwd = new Set<string>([head.id]);
    let cur = head;
    while (cur.supersededBy && !seenFwd.has(cur.supersededBy)) {
      const next = this.get(cur.supersededBy);
      if (!next) break;
      seenFwd.add(next.id);
      chain.push(next);
      cur = next;
    }
    return chain;
  }

  /** Record a structured Episode memory when a Ticket / Assignment completes. */
  recordEpisode(input: EpisodeInput): MemoryEntryRow {
    const id = `ep-${sha256(`${input.ticketId}:${input.title}:${input.summary}`).slice(0, 16)}`;
    const tags = [
      ...(input.tags ?? []),
      input.channel ? `channel:${input.channel}` : '',
      `ticket:${input.ticketId}`
    ].filter(Boolean);
    return this.remember({
      id,
      scope: 'episode',
      kind: 'episode',
      agentId: input.agentId ?? null,
      threadId: input.threadId ?? null,
      ticketId: input.ticketId,
      title: input.title,
      content: input.summary,
      tags,
      sourceType: 'inferred',
      confidence: input.tainted ? 0.6 : 0.75,
      pinned: false,
      tainted: Boolean(input.tainted),
      now: input.now
    });
  }

  /** Incrementally sync `hive/board.md` and every `hive/agents/<id>/memory.md` into SQLite. */
  syncHiveMarkdown(overrideRoot?: string): SyncMarkdownResult {
    const db = this.getDb();
    const root = overrideRoot ?? this.getHiveRoot();
    if (!db || !root || !existsSync(root)) {
      return { filesScanned: 0, insertedOrUpdated: 0, unchanged: 0, deleted: 0 };
    }

    const result: SyncMarkdownResult = { filesScanned: 0, insertedOrUpdated: 0, unchanged: 0, deleted: 0 };
    const ts = this.now();

    const syncSource = (sourcePath: string, agentId: string | null, sections: ParsedSection[]) => {
      result.filesScanned += 1;
      const existingRows = db.prepare(
        'SELECT id, source_hash FROM memory_entries WHERE source_path = ? AND superseded_by IS NULL'
      ).all(sourcePath) as Array<{ id: string; source_hash: string | null }>;
      const existingById = new Map(existingRows.map((r) => [r.id, r.source_hash]));
      const activeIds = new Set<string>();

      for (const sec of sections) {
        const id = `md-${sha256(`${sourcePath}::${sec.sectionKey}`).slice(0, 20)}`;
        const hash = sha256(`${sec.scope}\0${sec.kind}\0${sec.title}\0${sec.content}\0${sec.pinned}`);
        activeIds.add(id);

        if (existingById.get(id) === hash) {
          result.unchanged += 1;
          continue;
        }

        this.remember({
          id,
          scope: sec.scope,
          kind: sec.kind,
          agentId,
          title: sec.title,
          content: sec.content,
          tags: agentId ? `agent:${agentId}` : 'board',
          sourcePath,
          sourceHash: hash,
          pinned: sec.pinned,
          tainted: false,
          now: ts
        });
        result.insertedOrUpdated += 1;
      }

      for (const oldId of existingById.keys()) {
        if (!activeIds.has(oldId)) {
          db.prepare('DELETE FROM memory_entries WHERE id = ?').run(oldId);
          result.deleted += 1;
        }
      }
    };

    db.transaction(() => {
      // 1) Shared blackboard: board.md
      const boardPath = join(root, 'board.md');
      if (existsSync(boardPath)) {
        try {
          const text = readFileSync(boardPath, 'utf8').trim();
          const sections: ParsedSection[] = text
            ? [{ sectionKey: 'board', scope: 'shared', kind: 'note', title: 'Shared Board', content: text, pinned: false }]
            : [];
          syncSource(boardPath, null, sections);
        } catch { /* unreadable file skipped */ }
      }

      // 2) Per-agent memory.md files
      const agentsDir = join(root, 'agents');
      if (existsSync(agentsDir)) {
        let ids: string[] = [];
        try { ids = readdirSync(agentsDir); } catch { ids = []; }
        for (const agentId of ids) {
          const memPath = join(agentsDir, agentId, 'memory.md');
          if (!existsSync(memPath)) continue;
          try {
            const text = readFileSync(memPath, 'utf8');
            syncSource(memPath, agentId, parseAgentMemoryMarkdown(text));
          } catch { /* unreadable file skipped */ }
        }
      }
    })();

    this.lastSyncAt = ts;
    return result;
  }

  /** List active memory entries with optional scope/agent/thread filters. */
  list(opts: { scopes?: MemoryScope[]; agentId?: string; threadId?: string; limit?: number; includeSuperseded?: boolean } = {}): MemoryEntryRow[] {
    const db = this.getDb();
    if (!db) return [];
    const where: string[] = [];
    const params: unknown[] = [];

    if (!opts.includeSuperseded) where.push('superseded_by IS NULL');
    if (opts.scopes && opts.scopes.length > 0) {
      where.push(`scope IN (${opts.scopes.map(() => '?').join(', ')})`);
      params.push(...opts.scopes);
    }
    if (opts.agentId) {
      where.push('agent_id = ?');
      params.push(opts.agentId);
    }
    if (opts.threadId) {
      where.push('thread_id = ?');
      params.push(opts.threadId);
    }

    const lim = Math.min(500, Math.max(1, Math.floor(opts.limit ?? 100)));
    const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const rows = db.prepare(`
      SELECT * FROM memory_entries
      ${clause}
      ORDER BY (scope = 'rule') DESC, pinned DESC, updated_at DESC
      LIMIT ?
    `).all(...params, lim) as RawMemoryRow[];
    return rows.map(toRow);
  }

  /** Hybrid recall: FTS5 BM25 + CJK/short-term LIKE fusion + scope/pin/recency ranking. */
  recall(query: RecallQuery): RecallHit[] {
    const db = this.getDb();
    if (!db) return [];
    const lim = Math.min(100, Math.max(1, Math.floor(query.limit ?? 12)));
    const text = (query.query ?? '').trim();
    const ts = this.now();

    if (!text) {
      return this.list({
        scopes: query.scopes,
        agentId: query.agentId,
        threadId: query.threadId,
        limit: lim,
        includeSuperseded: query.includeSuperseded
      }).map((entry) => ({
        entry,
        score: Number((scopeMultiplier(entry, query.threadId) * recencyMultiplier(entry, ts) * veracityMultiplier(entry)).toFixed(4)),
        matchedBy: 'recent' as const,
        excerpt: makeExcerpt(entry.content, '')
      }));
    }

    const filterSql = (alias: string): { clause: string; params: unknown[] } => {
      const w: string[] = [];
      const p: unknown[] = [];
      if (!query.includeSuperseded) w.push(`${alias}.superseded_by IS NULL`);
      if (query.scopes && query.scopes.length > 0) {
        w.push(`${alias}.scope IN (${query.scopes.map(() => '?').join(', ')})`);
        p.push(...query.scopes);
      }
      if (query.agentId) {
        w.push(`${alias}.agent_id = ?`);
        p.push(query.agentId);
      }
      if (query.threadId && query.scopes?.length === 1 && query.scopes[0] === 'thread') {
        w.push(`${alias}.thread_id = ?`);
        p.push(query.threadId);
      }
      return { clause: w.length ? ` AND ${w.join(' AND ')}` : '', params: p };
    };

    const hits = new Map<string, { entry: MemoryEntryRow; ftsScore: number; likeScore: number }>();

    // 1) FTS5 BM25 search
    const ftsExpr = buildFtsQuery(text);
    if (ftsExpr) {
      const f = filterSql('m');
      try {
        const rows = db.prepare(`
          SELECT m.*, bm25(memory_fts, 2.0, 1.0, 1.5) AS rank
          FROM memory_fts
          JOIN memory_entries m ON m.rowid = memory_fts.rowid
          WHERE memory_fts MATCH ?${f.clause}
          ORDER BY rank ASC
          LIMIT ?
        `).all(ftsExpr, ...f.params, lim * 3) as Array<RawMemoryRow & { rank: number }>;
        for (const r of rows) {
          const entry = toRow(r);
          // bm25() returns negative scores in SQLite (more negative = better match).
          const relevance = 1 + Math.min(5, Math.abs(Number(r.rank) || 0) * 0.25 + 0.5);
          hits.set(entry.id, { entry, ftsScore: relevance, likeScore: 0 });
        }
      } catch {
        // Malformed FTS syntax gracefully degrades to LIKE below.
      }
    }

    // 2) CJK / short-term / substring LIKE fallback & fusion
    const shouldLike = hasCjk(text) || text.length <= 4 || hits.size < lim;
    if (shouldLike) {
      const terms = extractLikeTerms(text);
      if (terms.length > 0) {
        const f = filterSql('m');
        const orClauses = terms
          .map(() => "(m.title LIKE ? ESCAPE '\\' OR m.content LIKE ? ESCAPE '\\' OR m.tags LIKE ? ESCAPE '\\')")
          .join(' OR ');
        const likeParams: unknown[] = [];
        for (const t of terms) {
          const pat = `%${escapeLike(t)}%`;
          likeParams.push(pat, pat, pat);
        }
        const rows = db.prepare(`
          SELECT m.* FROM memory_entries m
          WHERE (${orClauses})${f.clause}
          ORDER BY (m.scope = 'rule') DESC, m.pinned DESC, m.updated_at DESC
          LIMIT ?
        `).all(...likeParams, ...f.params, lim * 3) as RawMemoryRow[];

        const lowerTerms = terms.map((t) => t.toLowerCase());
        const exactLower = text.toLowerCase();
        for (const r of rows) {
          const entry = toRow(r);
          const hay = `${entry.title}\n${entry.content}\n${entry.tags}`.toLowerCase();
          let matched = 0;
          for (const lt of lowerTerms) {
            if (hay.includes(lt)) matched += 1;
          }
          const exactBoost = hay.includes(exactLower) ? 1.0 : 0;
          const likeScore = 0.8 + (matched / lowerTerms.length) * 0.8 + exactBoost;
          const prev = hits.get(entry.id);
          if (prev) prev.likeScore = Math.max(prev.likeScore, likeScore);
          else hits.set(entry.id, { entry, ftsScore: 0, likeScore });
        }
      }
    }

    const ranked: RecallHit[] = [];
    for (const { entry, ftsScore, likeScore } of hits.values()) {
      const baseText = Math.max(ftsScore, likeScore) + Math.min(ftsScore, likeScore) * 0.25;
      const finalScore = baseText * scopeMultiplier(entry, query.threadId) * recencyMultiplier(entry, ts) * veracityMultiplier(entry);
      const matchedBy: RecallHit['matchedBy'] = ftsScore > 0 && likeScore > 0
        ? 'hybrid'
        : ftsScore > 0 ? 'fts' : 'like';
      ranked.push({
        entry,
        score: Number(finalScore.toFixed(4)),
        matchedBy,
        excerpt: makeExcerpt(entry.content, text)
      });
    }

    ranked.sort((a, b) => b.score - a.score || b.entry.updatedAt - a.entry.updatedAt);
    return ranked.slice(0, lim);
  }

  stats(): MemoryStats {
    const byScope: Record<MemoryScope, number> = { rule: 0, agent: 0, shared: 0, episode: 0, thread: 0 };
    const db = this.getDb();
    if (!db) return { ready: false, totalActive: 0, byScope, lastSyncAt: this.lastSyncAt };
    const rows = db.prepare(
      'SELECT scope, COUNT(*) AS cnt FROM memory_entries WHERE superseded_by IS NULL GROUP BY scope'
    ).all() as Array<{ scope: string; cnt: number }>;
    let total = 0;
    for (const r of rows) {
      const cnt = Number(r.cnt ?? 0);
      total += cnt;
      if (r.scope in byScope) byScope[r.scope as MemoryScope] = cnt;
    }
    return { ready: true, totalActive: total, byScope, lastSyncAt: this.lastSyncAt };
  }

  /**
   * Idle sleep consolidation pass (zero-LLM, zero-external-vector):
   * 1. Deduplicates exact & near-duplicate non-rule, non-markdown entries within the same
   *    (scope, agent_id, tainted) partition, merging tags, accumulating mention_count,
   *    modestly boosting non-tainted confidence, and marking duplicates superseded_by winner.
   * 2. Supersedes stale low-signal unpinned episodes/threads into compact monthly consolidated
   *    digests without losing version history or breaking FTS5 rowids.
   */
  consolidate(opts: ConsolidateMemoryOptions = {}): MemoryConsolidationResult {
    const ts = opts.now ?? this.now();
    const db = this.getDb();
    if (!db) {
      return { ran: false, skippedReason: 'db_closed', scanned: 0, duplicatesMerged: 0, staleSuperseded: 0, digestsCreated: 0, ranAt: ts };
    }

    const staleEpisodeMs = Math.max(1, opts.staleEpisodeDays ?? 45) * 86_400_000;
    const staleThreadMs = Math.max(1, opts.staleThreadDays ?? 30) * 86_400_000;
    const jaccardThreshold = Math.min(0.99, Math.max(0.5, opts.jaccardThreshold ?? 0.85));
    const dryRun = opts.dryRun === true;

    const rawRows = db.prepare(`
      SELECT * FROM memory_entries
      WHERE superseded_by IS NULL
        AND scope != 'rule'
        AND source_path IS NULL
      ORDER BY updated_at DESC
      LIMIT 1000
    `).all() as RawMemoryRow[];

    const active = rawRows.map(toRow);
    let duplicatesMerged = 0;
    let staleSuperseded = 0;
    let digestsCreated = 0;

    const runWork = () => {
      // 1) Deduplicate & merge within strict (scope, agentId, tainted) partitions so taint never mixes.
      const partitions = new Map<string, MemoryEntryRow[]>();
      for (const entry of active) {
        const key = `${entry.scope}\0${entry.agentId ?? ''}\0${entry.tainted ? '1' : '0'}`;
        const list = partitions.get(key);
        if (list) list.push(entry);
        else partitions.set(key, [entry]);
      }

      const supersededIds = new Set<string>();
      const winnerMentions = new Map<string, number>();

      for (const group of partitions.values()) {
        if (group.length < 2) continue;
        const sorted = [...group].sort(compareCanonicalWinner);
        const sigs = sorted.map((e) => normalizeSignature(e.content));
        const toks = sorted.map((e) => tokenizeForSimilarity(e.content));
        const visited = new Set<number>();

        for (let i = 0; i < sorted.length; i += 1) {
          if (visited.has(i)) continue;
          visited.add(i);
          const clusterIdx: number[] = [i];

          for (let j = i + 1; j < sorted.length; j += 1) {
            if (visited.has(j)) continue;
            const exact = sigs[i].length > 0 && sigs[i] === sigs[j];
            const near = !exact
              && toks[i].size >= 4
              && toks[j].size >= 4
              && jaccardSimilarity(toks[i], toks[j]) >= jaccardThreshold;
            if (exact || near) {
              visited.add(j);
              clusterIdx.push(j);
            }
          }

          if (clusterIdx.length < 2) continue;
          const winner = sorted[clusterIdx[0]];
          const dups = clusterIdx.slice(1).map((idx) => sorted[idx]);
          const mergedTags = mergeTagStrings([winner.tags, ...dups.map((d) => d.tags)]);
          const totalMentions = winner.mentionCount + dups.reduce((sum, d) => sum + d.mentionCount, 0);
          const nextConfidence = winner.tainted
            ? winner.confidence
            : Math.min(1.0, Number((winner.confidence + 0.05 * dups.length).toFixed(3)));

          duplicatesMerged += dups.length;
          winnerMentions.set(winner.id, totalMentions);
          for (const d of dups) supersededIds.add(d.id);

          if (!dryRun) {
            db.prepare(`
              UPDATE memory_entries
              SET tags = ?, mention_count = ?, confidence = ?, updated_at = ?
              WHERE id = ?
            `).run(mergedTags, totalMentions, nextConfidence, ts, winner.id);

            for (const d of dups) {
              db.prepare('UPDATE memory_entries SET superseded_by = ?, updated_at = ? WHERE id = ?')
                .run(winner.id, ts, d.id);
            }
          }
        }
      }

      // 2) Supersede stale low-signal unpinned episodes/threads into compact monthly consolidated digests.
      const staleBuckets = new Map<string, MemoryEntryRow[]>();
      for (const entry of active) {
        if (supersededIds.has(entry.id)) continue;
        if (entry.pinned || entry.kind === 'summary' || entry.sourceType === 'consolidated') continue;
        const effectiveMentions = winnerMentions.get(entry.id) ?? entry.mentionCount;
        if (effectiveMentions > 1) continue;
        const ageMs = ts - entry.updatedAt;
        const isStaleEpisode = entry.scope === 'episode' && ageMs >= staleEpisodeMs && entry.confidence < 0.8;
        const isStaleThread = entry.scope === 'thread' && ageMs >= staleThreadMs;
        if (!isStaleEpisode && !isStaleThread) continue;

        const monthKey = new Date(entry.updatedAt).toISOString().slice(0, 7);
        const bucketKey = `${entry.scope}\0${entry.agentId ?? ''}\0${entry.tainted ? '1' : '0'}\0${monthKey}`;
        const list = staleBuckets.get(bucketKey);
        if (list) list.push(entry);
        else staleBuckets.set(bucketKey, [entry]);
      }

      for (const [bucketKey, entries] of staleBuckets.entries()) {
        if (entries.length === 0) continue;
        const [scopeStr, agentStr, taintedStr, monthKey] = bucketKey.split('\0');
        const scope = scopeStr as MemoryScope;
        const tainted = taintedStr === '1';
        const lines = entries.slice(0, 20).map((e) => {
          const snippet = e.content.replace(/\s+/g, ' ').trim().slice(0, 120);
          return `- ${e.title || e.id}: ${snippet}`;
        });
        const mergedTags = mergeTagStrings(['consolidated', `month:${monthKey}`, ...entries.map((e) => e.tags)]);
        const digestTitle = `Consolidated ${scope} digest (${monthKey}, ${entries.length} entries)`;
        const digestContent = lines.join('\n');

        digestsCreated += 1;
        staleSuperseded += entries.length;

        if (!dryRun) {
          const digest = this.remember({
            scope,
            kind: 'summary',
            agentId: agentStr || null,
            title: digestTitle,
            content: digestContent,
            tags: mergedTags,
            sourceType: 'consolidated',
            confidence: tainted ? 0.5 : 0.7,
            mentionCount: entries.length,
            pinned: false,
            tainted,
            now: ts
          });
          for (const e of entries) {
            db.prepare('UPDATE memory_entries SET superseded_by = ?, updated_at = ? WHERE id = ?')
              .run(digest.id, ts, e.id);
          }
        }
      }
    };

    if (dryRun) {
      runWork();
    } else {
      db.transaction(runWork)();
    }

    return {
      ran: true,
      scanned: active.length,
      duplicatesMerged,
      staleSuperseded,
      digestsCreated,
      ranAt: ts
    };
  }
}
