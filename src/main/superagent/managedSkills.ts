/**
 * ManagedSkillsService — Physically isolated, injection-hardened managed skills
 * with a conservative HITL evolution loop:
 *
 *   Worker `md-work skill propose` → SQLite `managed_skill_proposals` (pending)
 *     → Attention approval (human / god) → atomic write to `<hiveRoot>/managed-skills/<name>/SKILL.md`
 *     → Spawn injection into `agents/<id>/.claude/skills/` (never shadowing authored/bundled skills)
 *
 * Security invariants (inspired by Oh My Pi `autolearn/managed-skills.ts`):
 * 1. Physical isolation: managed skills live exclusively under `<hiveRoot>/managed-skills/`.
 * 2. Strict name whitelist: `^[a-z0-9][a-z0-9-]{0,63}$` (zero path traversal).
 * 3. Dual-side description sanitization: control chars, angle brackets (`<`/`>`),
 *    Markdown code fences, and newlines stripped on BOTH write and read.
 * 4. Authored precedence: `isNameClaimedByAuthoredSkill` guarantees user, project,
 *    and bundled skills ALWAYS win over managed skills.
 * 5. Hard size cap: `MAX_MANAGED_SKILL_BYTES = 64 * 1024` (64 KiB UTF-8).
 *
 * Zero Electron imports.
 */
import { randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync
} from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import type {
  ManagedSkillEntry,
  ManagedSkillProposalRow,
  ManagedSkillProposalStatus
} from '../../shared/superagent';
import type { SqliteDatabase } from './sqliteAdapter';

export const MAX_MANAGED_SKILL_BYTES = 64 * 1024;
export const MAX_SKILL_DESCRIPTION_CHARS = 300;
const SKILL_NAME_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;

export interface AuthoredSkillLookupOptions {
  cwds?: string[];
  bundledDir?: string | null;
  userSkillsDir?: string;
}

export interface ManagedSkillProposeInput {
  name: string;
  description: string;
  body: string;
  proposerId: string;
  ticketId?: string | null;
  threadId?: string | null;
  now?: number;
}

export interface ManagedSkillWriteInput {
  name: string;
  description: string;
  body: string;
  authorId: string;
  proposedBy?: string;
  now?: number;
}

interface RawProposalRow {
  id: string;
  name: string;
  description: string;
  body: string;
  proposer_id: string;
  ticket_id: string | null;
  thread_id: string | null;
  status: string;
  reviewed_by: string | null;
  review_note: string | null;
  written_path: string | null;
  created_at: number;
  updated_at: number;
}

/** Strict whitelist: lowercase ASCII alphanumerics + hyphen, 1..64 chars, no leading hyphen or path characters. */
export function sanitizeSkillName(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.includes('/') || trimmed.includes('\\') || trimmed.includes('..') || trimmed.includes('\0')) {
    return null;
  }
  if (!SKILL_NAME_RE.test(trimmed)) return null;
  return trimmed;
}

/** Dual-side description sanitizer (applied on both write and read).
 *  Strips control chars, angle brackets (prevents `<skills>`/`</skills>` spoofing),
 *  Markdown code fences, and collapses into a single trimmed line. */
export function sanitizeSkillDescription(raw: unknown, maxLen = MAX_SKILL_DESCRIPTION_CHARS): string {
  if (typeof raw !== 'string') return '';
  return raw
    // Strip ASCII control characters (including NUL, CR, LF, TAB)
    .replace(/[\x00-\x1F\x7F]+/g, ' ')
    // Strip Markdown fenced code delimiters
    .replace(/`{3,}|~{3,}/g, ' ')
    // Strip angle brackets so untrusted text cannot close or forge XML-like prompt sections
    .replace(/[<>]/g, '')
    // Strip YAML document separators that could break frontmatter boundaries
    .replace(/(^|\s)---+(?=\s|$)/g, ' ')
    // Collapse whitespace to single line
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

/** Parse basic `name` and `description` from SKILL.md frontmatter and sanitize description on read. */
export function parseManagedSkillFrontmatter(md: string): { name?: string; description: string; body: string } {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(md);
  if (!m) {
    return { description: '', body: md };
  }
  const fm = m[1];
  const body = m[2] ?? '';
  const nameM = /^name:\s*(.+)$/m.exec(fm);
  const name = nameM ? nameM[1].trim().replace(/^["']|["']$/g, '') : undefined;

  let rawDesc = '';
  const blockM = /^description:\s*[|>]-?[ \t]*\r?\n((?:[ \t]+.*(?:\r?\n|$))+)/m.exec(fm);
  if (blockM) {
    rawDesc = blockM[1].split(/\r?\n/).map((l) => l.trim()).filter(Boolean).join(' ');
  } else {
    const inlineM = /^description:\s*(.+)$/m.exec(fm);
    if (inlineM) rawDesc = inlineM[1].trim().replace(/^["']|["']$/g, '');
  }
  return { name, description: sanitizeSkillDescription(rawDesc), body };
}

function listDirNamesLower(dir: string | null | undefined): Set<string> {
  const names = new Set<string>();
  if (!dir || !existsSync(dir)) return names;
  try {
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      if (ent.isDirectory() && existsSync(join(dir, ent.name, 'SKILL.md'))) {
        names.add(ent.name.toLowerCase());
      }
    }
  } catch { /* ignore unreadable dirs */ }
  return names;
}

/** True if any authored (user / project) or app-bundled skill already claims this name. */
export function isNameClaimedByAuthoredSkill(name: string, opts: AuthoredSkillLookupOptions = {}): boolean {
  const clean = sanitizeSkillName(name);
  if (!clean) return false;
  const target = clean.toLowerCase();
  const userDir = opts.userSkillsDir ?? join(homedir(), '.claude', 'skills');
  if (listDirNamesLower(userDir).has(target)) return true;
  if (opts.bundledDir && listDirNamesLower(opts.bundledDir).has(target)) return true;
  for (const cwd of opts.cwds ?? []) {
    if (!cwd) continue;
    if (listDirNamesLower(join(cwd, '.claude', 'skills')).has(target)) return true;
  }
  return false;
}

/** Render a sanitized `SKILL.md` document and enforce the 64 KiB byte cap. */
export function renderManagedSkillMarkdown(input: {
  name: string;
  description: string;
  body: string;
  proposedBy?: string;
  approvedBy?: string;
}): { ok: true; markdown: string; bytes: number } | { ok: false; error: string } {
  const safeName = sanitizeSkillName(input.name);
  if (!safeName) {
    return { ok: false, error: 'Invalid skill name: must match ^[a-z0-9][a-z0-9-]{0,63}$' };
  }
  const safeDesc = sanitizeSkillDescription(input.description);
  if (!safeDesc) {
    return { ok: false, error: 'Skill description cannot be empty after sanitization' };
  }
  const body = String(input.body ?? '').replace(/\r\n/g, '\n').trim();
  if (!body) {
    return { ok: false, error: 'Skill body cannot be empty' };
  }

  const yamlDesc = JSON.stringify(safeDesc);
  const metaLines = [
    '---',
    `name: ${safeName}`,
    `description: ${yamlDesc}`,
    'managed: true',
    ...(input.proposedBy ? [`proposed_by: ${JSON.stringify(sanitizeSkillDescription(input.proposedBy, 80))}`] : []),
    ...(input.approvedBy ? [`approved_by: ${JSON.stringify(sanitizeSkillDescription(input.approvedBy, 80))}`] : []),
    '---',
    '',
    body,
    ''
  ];
  const markdown = metaLines.join('\n');
  const bytes = Buffer.byteLength(markdown, 'utf8');
  if (bytes > MAX_MANAGED_SKILL_BYTES) {
    return {
      ok: false,
      error: `Managed skill exceeds ${MAX_MANAGED_SKILL_BYTES} byte limit (${bytes} bytes)`
    };
  }
  return { ok: true, markdown, bytes };
}

/** Write a sanitized managed skill atomically inside `managedRoot/<name>/SKILL.md`. */
export function writeManagedSkillAtomic(
  managedRoot: string,
  input: { name: string; description: string; body: string; proposedBy?: string; approvedBy?: string },
  authoredOpts: AuthoredSkillLookupOptions = {}
): { ok: true; path: string; bytes: number; name: string; description: string } | { ok: false; error: string } {
  const safeName = sanitizeSkillName(input.name);
  if (!safeName) {
    return { ok: false, error: 'Invalid skill name: must match ^[a-z0-9][a-z0-9-]{0,63}$' };
  }
  if (isNameClaimedByAuthoredSkill(safeName, authoredOpts)) {
    return {
      ok: false,
      error: `Skill name "${safeName}" is already claimed by an authored or bundled skill`
    };
  }
  const rendered = renderManagedSkillMarkdown({ ...input, name: safeName });
  if (!rendered.ok) return rendered;

  const absRoot = resolve(managedRoot);
  const skillDir = resolve(absRoot, safeName);
  if (!skillDir.startsWith(absRoot + sep)) {
    return { ok: false, error: 'Refusing to write outside managed-skills root' };
  }
  mkdirSync(skillDir, { recursive: true });
  const targetFile = join(skillDir, 'SKILL.md');
  const tmpFile = `${targetFile}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  writeFileSync(tmpFile, rendered.markdown, 'utf8');
  renameSync(tmpFile, targetFile);
  return {
    ok: true,
    path: targetFile,
    bytes: rendered.bytes,
    name: safeName,
    description: sanitizeSkillDescription(input.description)
  };
}

/** Scan `<managedRoot>` and return sanitized entries (re-sanitizing descriptions on read). */
export function listManagedSkillsFromDir(
  managedRoot: string | null | undefined,
  authoredOpts: AuthoredSkillLookupOptions = {}
): ManagedSkillEntry[] {
  if (!managedRoot || !existsSync(managedRoot)) return [];
  const out: ManagedSkillEntry[] = [];
  let entries: string[] = [];
  try { entries = readdirSync(managedRoot); } catch { return []; }
  for (const dirName of entries) {
    const safeName = sanitizeSkillName(dirName);
    if (!safeName) continue;
    const skillFile = join(managedRoot, safeName, 'SKILL.md');
    try {
      if (!existsSync(skillFile)) continue;
      const st = statSync(skillFile);
      if (!st.isFile() || st.size > MAX_MANAGED_SKILL_BYTES) continue;
      const raw = readFileSync(skillFile, 'utf8');
      const parsed = parseManagedSkillFrontmatter(raw);
      out.push({
        name: safeName,
        description: sanitizeSkillDescription(parsed.description),
        path: join(managedRoot, safeName),
        bytes: st.size,
        shadowedByAuthored: isNameClaimedByAuthoredSkill(safeName, authoredOpts),
        updatedAt: Math.floor(st.mtimeMs)
      });
    } catch { /* unreadable managed skill is skipped */ }
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

/** Copy non-shadowed managed skills into an agent's `.claude/skills/` directory on spawn.
 *  Re-sanitizes descriptions on read and NEVER overwrites an existing bundled or authored skill. */
export function injectManagedSkillsFromDir(
  managedRoot: string | null | undefined,
  destSkillsDir: string,
  authoredOpts: AuthoredSkillLookupOptions = {}
): { copied: string[]; skippedShadowed: string[] } {
  const result = { copied: [] as string[], skippedShadowed: [] as string[] };
  if (!managedRoot || !existsSync(managedRoot)) return result;

  let entries: string[] = [];
  try { entries = readdirSync(managedRoot); } catch { return result; }
  const absDest = resolve(destSkillsDir);

  for (const dirName of entries) {
    const safeName = sanitizeSkillName(dirName);
    if (!safeName) continue;
    if (isNameClaimedByAuthoredSkill(safeName, authoredOpts)) {
      result.skippedShadowed.push(safeName);
      continue;
    }
    const targetDir = resolve(absDest, safeName);
    if (!targetDir.startsWith(absDest + sep)) continue;
    // Never overwrite a bundled/authored skill already placed into destSkillsDir.
    if (existsSync(join(targetDir, 'SKILL.md'))) {
      result.skippedShadowed.push(safeName);
      continue;
    }
    const srcFile = join(managedRoot, safeName, 'SKILL.md');
    try {
      if (!existsSync(srcFile)) continue;
      const st = statSync(srcFile);
      if (!st.isFile() || st.size > MAX_MANAGED_SKILL_BYTES) continue;
      const raw = readFileSync(srcFile, 'utf8');
      const parsed = parseManagedSkillFrontmatter(raw);
      const safeDesc = sanitizeSkillDescription(parsed.description);
      const rendered = renderManagedSkillMarkdown({
        name: safeName,
        description: safeDesc || safeName,
        body: parsed.body
      });
      if (!rendered.ok) continue;
      mkdirSync(targetDir, { recursive: true });
      writeFileSync(join(targetDir, 'SKILL.md'), rendered.markdown, 'utf8');
      result.copied.push(safeName);
    } catch { /* best-effort per skill so spawn is never blocked */ }
  }
  return result;
}

function toProposalRow(r: RawProposalRow): ManagedSkillProposalRow {
  const st = r.status === 'approved' || r.status === 'rejected' ? r.status : 'pending';
  return {
    id: r.id,
    name: r.name,
    description: sanitizeSkillDescription(r.description),
    body: r.body,
    proposerId: r.proposer_id,
    ticketId: r.ticket_id ?? null,
    threadId: r.thread_id ?? null,
    status: st,
    reviewedBy: r.reviewed_by ?? null,
    reviewNote: r.review_note ?? null,
    writtenPath: r.written_path ?? null,
    createdAt: Number(r.created_at),
    updatedAt: Number(r.updated_at)
  };
}

export class ManagedSkillsService {
  constructor(
    private readonly getDb: () => SqliteDatabase | null,
    private readonly getHiveRoot: () => string | null = () => null,
    private readonly getAuthoredLookup: () => AuthoredSkillLookupOptions = () => ({}),
    private readonly now: () => number = () => Date.now(),
    private readonly onChanged?: () => void
  ) {}

  managedRoot(): string | null {
    const root = this.getHiveRoot();
    return root ? join(root, 'managed-skills') : null;
  }

  private requireDb(): SqliteDatabase {
    const db = this.getDb();
    if (!db) throw new Error('ManagedSkillsService: SQLite database is not open');
    return db;
  }

  /** Worker proposal entry point: validates & stores as `pending` for Attention approval. */
  propose(input: ManagedSkillProposeInput): { ok: true; proposal: ManagedSkillProposalRow } | { ok: false; error: string } {
    const db = this.requireDb();
    const safeName = sanitizeSkillName(input.name);
    if (!safeName) {
      return { ok: false, error: 'Invalid skill name: must match ^[a-z0-9][a-z0-9-]{0,63}$' };
    }
    const authored = this.getAuthoredLookup();
    if (isNameClaimedByAuthoredSkill(safeName, authored)) {
      return {
        ok: false,
        error: `Skill name "${safeName}" is already claimed by an authored or bundled skill`
      };
    }
    const safeDesc = sanitizeSkillDescription(input.description);
    const rendered = renderManagedSkillMarkdown({
      name: safeName,
      description: safeDesc,
      body: input.body,
      proposedBy: input.proposerId
    });
    if (!rendered.ok) return rendered;

    const ts = input.now ?? this.now();
    const id = `skp-${randomUUID().slice(0, 12)}`;
    const proposerId = String(input.proposerId || 'worker').trim() || 'worker';
    const body = String(input.body ?? '').replace(/\r\n/g, '\n').trim();

    db.prepare(`
      INSERT INTO managed_skill_proposals (
        id, name, description, body, proposer_id, ticket_id, thread_id,
        status, reviewed_by, review_note, written_path, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', NULL, NULL, NULL, ?, ?)
    `).run(
      id,
      safeName,
      safeDesc,
      body,
      proposerId,
      input.ticketId ?? null,
      input.threadId ?? null,
      ts,
      ts
    );

    const proposal = this.getProposal(id)!;
    this.onChanged?.();
    return { ok: true, proposal };
  }

  getProposal(id: string): ManagedSkillProposalRow | null {
    const db = this.getDb();
    if (!db) return null;
    try {
      const row = db.prepare('SELECT * FROM managed_skill_proposals WHERE id = ?').get(id) as RawProposalRow | undefined;
      return row ? toProposalRow(row) : null;
    } catch { return null; }
  }

  listProposals(opts: { status?: ManagedSkillProposalStatus[]; limit?: number } = {}): ManagedSkillProposalRow[] {
    const db = this.getDb();
    if (!db) return [];
    const where: string[] = [];
    const params: unknown[] = [];
    if (opts.status && opts.status.length > 0) {
      where.push(`status IN (${opts.status.map(() => '?').join(', ')})`);
      params.push(...opts.status);
    }
    const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const lim = Math.min(200, Math.max(1, Math.floor(opts.limit ?? 50)));
    try {
      const rows = db.prepare(`
        SELECT * FROM managed_skill_proposals
        ${clause}
        ORDER BY created_at DESC
        LIMIT ?
      `).all(...params, lim) as RawProposalRow[];
      return rows.map(toProposalRow);
    } catch { return []; }
  }

  /** Approve (writes atomically into `<hiveRoot>/managed-skills/`) or reject a pending proposal. */
  decideProposal(
    id: string,
    decision: 'approve' | 'reject',
    opts: { reviewedBy?: string; note?: string; now?: number } = {}
  ): { ok: boolean; proposal?: ManagedSkillProposalRow; writtenPath?: string; error?: string } {
    const db = this.requireDb();
    const existing = this.getProposal(id);
    if (!existing) return { ok: false, error: `Unknown skill proposal: ${id}` };
    if (existing.status !== 'pending') {
      return { ok: false, error: `Skill proposal ${id} is already ${existing.status}`, proposal: existing };
    }
    const ts = opts.now ?? this.now();
    const reviewer = (opts.reviewedBy ?? 'operator').trim() || 'operator';
    const note = opts.note ? String(opts.note).trim() : null;

    if (decision === 'reject') {
      db.prepare(`
        UPDATE managed_skill_proposals
        SET status = 'rejected', reviewed_by = ?, review_note = ?, updated_at = ?
        WHERE id = ?
      `).run(reviewer, note, ts, id);
      const proposal = this.getProposal(id)!;
      this.onChanged?.();
      return { ok: true, proposal };
    }

    const root = this.managedRoot();
    if (!root) {
      return { ok: false, error: 'Hive root is not configured; cannot write managed skill' };
    }
    const written = writeManagedSkillAtomic(
      root,
      {
        name: existing.name,
        description: existing.description,
        body: existing.body,
        proposedBy: existing.proposerId,
        approvedBy: reviewer
      },
      this.getAuthoredLookup()
    );
    if (!written.ok) return { ok: false, error: written.error };

    db.prepare(`
      UPDATE managed_skill_proposals
      SET status = 'approved', reviewed_by = ?, review_note = ?, written_path = ?, updated_at = ?
      WHERE id = ?
    `).run(reviewer, note, written.path, ts, id);

    const proposal = this.getProposal(id)!;
    this.onChanged?.();
    return { ok: true, proposal, writtenPath: written.path };
  }

  /** Direct write path reserved for god/router/operator after evaluation. */
  writeDirect(input: ManagedSkillWriteInput): { ok: true; path: string; bytes: number; name: string; description: string } | { ok: false; error: string } {
    const root = this.managedRoot();
    if (!root) {
      return { ok: false, error: 'Hive root is not configured; cannot write managed skill' };
    }
    const res = writeManagedSkillAtomic(
      root,
      {
        name: input.name,
        description: input.description,
        body: input.body,
        proposedBy: input.proposedBy ?? input.authorId,
        approvedBy: input.authorId
      },
      this.getAuthoredLookup()
    );
    if (res.ok) this.onChanged?.();
    return res;
  }

  listManagedSkills(): ManagedSkillEntry[] {
    return listManagedSkillsFromDir(this.managedRoot(), this.getAuthoredLookup());
  }

  injectIntoAgentSkillsDir(destSkillsDir: string): { copied: string[]; skippedShadowed: string[] } {
    return injectManagedSkillsFromDir(this.managedRoot(), destSkillsDir, this.getAuthoredLookup());
  }
}
