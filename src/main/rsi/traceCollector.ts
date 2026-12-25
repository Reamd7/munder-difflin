/**
 * Full ASI (Actionable Side Information) Trace Collector for `department_rsi_canary`.
 *
 * Implements Spec v3 Section 0 (#1 Meta-Harness/GEPA) & Section 3.1 (`traces/<episodeId>/`):
 *  - Extracts raw JSONL slices from Tier-1 engines (`claude`, `codex`, `antigravity`) using
 *    byte-range offsets `[startOffset, endOffset]` (never loads 276 MB files into RAM).
 *  - Persists structured ASI files on disk so the Ralph Coding Agent Proposer can directly
 *    `grep`/`read` exact errors, tool traces, verify outputs, and human signals:
 *      - `meta.json`
 *      - `raw-jsonl-slice.jsonl`
 *      - `verify-outputs.json`
 *      - `human-signals.json`
 *      - `outcome.json`
 *  - Explicitly distinguishes `human_direct` vs `machine_injected` vs `external_webhook`
 *    signals and tags `provenance` trust (`trusted_human` / `internal_host` / `untrusted_external`).
 *  - Computes `human_edit_diff_lines` between worker `head_sha` and final `merge_commit`.
 *  - Hard-short-circuited: standard departments never call or write here.
 *
 * Zero Electron imports.
 */
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import type { HiveDepartment } from '../../shared/orgHierarchy';
import type {
  RsiEpisodeRecord,
  RsiEpisodeSplit,
  RsiFitnessVector,
  RsiHumanSignal,
  RsiProvenanceTrust,
  RsiTaskDeterminism,
  RsiVerifyOutputRecord
} from '../../shared/rsiCanary';
import type { SqliteDatabase } from '../db';
import { assertRsiCanaryDepartment } from './firewall';
import { RsiCanaryPaths } from './paths';

const execFileAsync = promisify(execFile);
const MAX_RAW_SLICE_BYTES = 4 * 1024 * 1024; // 4 MiB cap per episode slice

/**
 * Read a bounded, newline-aligned UTF-8 byte slice from a potentially huge Tier-1 JSONL transcript.
 * When the slice exceeds `maxBytes`, retains head (25%) + tail (75%) so late errors & outcomes are never dropped.
 */
export function extractJsonlByteSlice(
  transcriptPath: string,
  startOffset = 0,
  endOffset?: number,
  maxBytes = MAX_RAW_SLICE_BYTES
): { content: string; actualStart: number; actualEnd: number; truncated: boolean } {
  const abs = resolve(transcriptPath);
  if (!existsSync(abs)) {
    return { content: '', actualStart: 0, actualEnd: 0, truncated: false };
  }
  const size = statSync(abs).size;
  const start = Math.max(0, Math.min(size, startOffset));
  const desiredEnd = endOffset !== undefined ? Math.max(start, Math.min(size, endOffset)) : size;
  const totalLen = desiredEnd - start;
  if (totalLen <= 0) {
    return { content: '', actualStart: start, actualEnd: start, truncated: false };
  }

  const alignChunk = (buf: Buffer, trimHead: boolean, trimTail: boolean): string => {
    let lo = 0;
    let hi = buf.byteLength;
    if (trimHead) {
      const nl = buf.indexOf(0x0a);
      if (nl >= 0 && nl + 1 < hi) lo = nl + 1;
    }
    if (trimTail) {
      const nl = buf.lastIndexOf(0x0a);
      if (nl > lo) hi = nl + 1;
    }
    return buf.subarray(lo, hi).toString('utf8');
  };

  const fd = openSync(abs, 'r');
  try {
    if (totalLen <= maxBytes) {
      const buf = Buffer.allocUnsafe(totalLen);
      const n = readSync(fd, buf, 0, totalLen, start);
      const sliced = buf.subarray(0, n);
      // Only trim leading partial line if startOffset landed mid-file and previous byte wasn't '\n'
      let needTrimHead = false;
      if (start > 0) {
        const prev = Buffer.allocUnsafe(1);
        readSync(fd, prev, 0, 1, start - 1);
        needTrimHead = prev[0] !== 0x0a;
      }
      const needTrimTail = desiredEnd < size && sliced[sliced.byteLength - 1] !== 0x0a;
      return {
        content: alignChunk(sliced, needTrimHead, needTrimTail),
        actualStart: start,
        actualEnd: start + n,
        truncated: false
      };
    }

    // Head (25%) + Tail (75%) window preserves both initial intent and final failures/verify errors
    const headBytes = Math.floor(maxBytes * 0.25);
    const tailBytes = maxBytes - headBytes;
    const headBuf = Buffer.allocUnsafe(headBytes);
    const tailBuf = Buffer.allocUnsafe(tailBytes);
    const hn = readSync(fd, headBuf, 0, headBytes, start);
    const tn = readSync(fd, tailBuf, 0, tailBytes, desiredEnd - tailBytes);
    const headText = alignChunk(headBuf.subarray(0, hn), start > 0, true);
    const tailText = alignChunk(tailBuf.subarray(0, tn), true, desiredEnd < size);
    return {
      content: `${headText}\n{"type":"rsi_slice_truncated","omitted_bytes":${totalLen - maxBytes}}\n${tailText}`,
      actualStart: start,
      actualEnd: desiredEnd,
      truncated: true
    };
  } finally {
    closeSync(fd);
  }
}

const VALID_GIT_SHA_RE = /^[0-9a-f]{7,40}$/i;

function sumNumstatLines(stdout: string): number {
  let total = 0;
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const [addRaw, delRaw] = line.split('\t');
    const add = Number.parseInt(addRaw, 10);
    const del = Number.parseInt(delRaw, 10);
    if (Number.isFinite(add)) total += add;
    if (Number.isFinite(del)) total += del;
  }
  return total;
}

/**
 * Measure human post-submission edits (`head_sha` -> `merge_commit`) in added+deleted lines.
 * Properly handles `--no-ff` merge commits when `main` moved forward (counts ONLY human commits
 * added on top of `head_sha` on the merged branch plus manual conflict-resolution edits via `--cc`,
 * NEVER miscounting unrelated `main` commits).
 */
export async function computeHumanEditDiffLines(
  repoPath: string,
  headSha: string,
  mergeCommit: string
): Promise<{ ok: true; diffLines: number } | { ok: false; error: string }> {
  const h = headSha.trim();
  const m = mergeCommit.trim();
  if (!h || !m || h === m) {
    return { ok: true, diffLines: 0 };
  }
  if (!VALID_GIT_SHA_RE.test(h) || !VALID_GIT_SHA_RE.test(m)) {
    return { ok: false, error: `Invalid git SHA argument(s): headSha="${headSha}", mergeCommit="${mergeCommit}"` };
  }
  const cwd = resolve(repoPath);
  const runGitDiff = async (args: string[]) =>
    execFileAsync('git', args, { cwd, timeout: 15_000, maxBuffer: 2 * 1024 * 1024, windowsHide: true });

  try {
    // Check whether `mergeCommit` is a merge commit (has a 2nd parent `^2`)
    let secondParent: string | null = null;
    try {
      const p2 = await runGitDiff(['rev-parse', '--verify', `${m}^2`]);
      if (p2.stdout.trim()) secondParent = p2.stdout.trim();
    } catch { /* linear commit (not a merge commit) */ }

    if (secondParent) {
      let total = 0;
      // 1. Human follow-up commits pushed onto the worker branch between headSha and mergeCommit^2
      if (secondParent !== h) {
        let isAnc = false;
        try {
          await runGitDiff(['merge-base', '--is-ancestor', h, secondParent]);
          isAnc = true;
        } catch { /* not ancestor */ }
        if (isAnc) {
          const branchDiff = await runGitDiff(['diff', '--numstat', `${h}..${secondParent}`, '--']);
          total += sumNumstatLines(branchDiff.stdout);
        }
      }
      // 2. Manual conflict resolution / evil-merge edits introduced directly inside the merge commit
      //    (Note: `--numstat` does not honor `--cc` in git, so parse actual `--cc` hunk lines instead)
      const mergeEdits = await runGitDiff(['show', '--cc', '--format=', '--unified=0', m]);
      let inHunk = false;
      for (const line of mergeEdits.stdout.split(/\r?\n/)) {
        if (line.startsWith('@@@')) { inHunk = true; continue; }
        if (line.startsWith('diff --cc ')) { inHunk = false; continue; }
        if (inHunk && /^(?:\+\+|\+-|-\+|--)/.test(line)) {
          total += 1;
        }
      }
      return { ok: true, diffLines: total };
    }

    const { stdout } = await runGitDiff(['diff', '--numstat', `${h}..${m}`, '--']);
    return { ok: true, diffLines: sumNumstatLines(stdout) };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/** Parse tool call count, errors, and compactions across Claude, Codex, and Antigravity (Agy) JSONL schemas. */
export function summarizeRawJsonlMetrics(jsonlContent: string): {
  toolCalls: number;
  toolErrorCount: number;
  compactCount: number;
  toolFrequency: Record<string, number>;
} {
  let toolCalls = 0;
  let toolErrorCount = 0;
  let compactCount = 0;
  const toolFrequency: Record<string, number> = {};
  const bumpTool = (name: string) => {
    toolCalls += 1;
    toolFrequency[name] = (toolFrequency[name] ?? 0) + 1;
  };

  for (const rawLine of jsonlContent.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    try {
      const obj = JSON.parse(line) as Record<string, unknown>;
      const type = String(obj.type ?? '').toLowerCase();

      // Compaction detection across Claude (`compact_boundary`/`compact`), Codex (`ContextCompaction`), Agy (`CHECKPOINT`)
      if (
        type === 'compact' ||
        type === 'compaction' ||
        type === 'compact_boundary' ||
        type === 'checkpoint' ||
        (typeof obj.subtype === 'string' && obj.subtype.toLowerCase().includes('compact'))
      ) {
        compactCount += 1;
      }

      // Generic / simplified shape
      const directTool =
        typeof obj.tool_name === 'string' ? obj.tool_name
        : typeof obj.name === 'string' && (type.includes('tool') || type.includes('call')) ? obj.name
        : null;
      if (directTool) bumpTool(directTool);

      // Claude Code `message.content[]` blocks
      const msg = obj.message as { content?: unknown } | undefined;
      if (Array.isArray(msg?.content)) {
        for (const blk of msg.content) {
          if (!blk || typeof blk !== 'object') continue;
          const b = blk as Record<string, unknown>;
          if (b.type === 'tool_use' && typeof b.name === 'string') {
            bumpTool(b.name);
          } else if (b.type === 'tool_result' && b.is_error === true) {
            toolErrorCount += 1;
          }
        }
      }

      // Codex rollout schemas: `event_msg.payload.item` and `response_item.payload`
      const payload = obj.payload as Record<string, unknown> | undefined;
      if (payload && typeof payload === 'object') {
        const pType = String(payload.type ?? '').toLowerCase();
        if (pType === 'context_compaction' || pType === 'contextcompaction' || pType === 'compacted') {
          compactCount += 1;
        }
        if (type === 'response_item' && (pType === 'function_call' || pType === 'local_shell_call' || pType === 'custom_tool_call')) {
          bumpTool(typeof payload.name === 'string' ? payload.name : pType);
        }
        const item = payload.item as Record<string, unknown> | undefined;
        if (item && typeof item === 'object') {
          const iType = String(item.type ?? '').toLowerCase();
          if (iType === 'contextcompaction' || iType === 'context_compaction') {
            compactCount += 1;
          } else if (iType === 'commandexecution' || iType === 'filechange' || iType === 'mcptoolcall') {
            bumpTool(typeof item.tool === 'string' ? item.tool : (typeof item.name === 'string' ? item.name : iType));
            if (typeof item.exit_code === 'number' && item.exit_code !== 0) toolErrorCount += 1;
            if (item.status === 'failed' || item.error) toolErrorCount += 1;
          }
        }
      }

      // Antigravity (`agy`) transcript schema: `PLANNER_RESPONSE.tool_calls[]`
      if (Array.isArray(obj.tool_calls)) {
        for (const tc of obj.tool_calls) {
          if (!tc || typeof tc !== 'object') continue;
          const t = tc as Record<string, unknown>;
          if (typeof t.name === 'string') bumpTool(t.name);
        }
      }

      if (obj.is_error === true || (typeof obj.exit_code === 'number' && obj.exit_code !== 0)) {
        toolErrorCount += 1;
      }
    } catch {
      /* tolerate partial trailing line */
    }
  }
  return { toolCalls, toolErrorCount, compactCount, toolFrequency };
}

interface RawEpisodeRow {
  id: string;
  department_id: string;
  worker_id: string;
  archetype_id: string;
  task_id: string;
  task_title: string;
  problem_tags_json: string;
  determinism: string;
  split: string;
  provider: string;
  model: string;
  cli_version: string;
  rsi_bundle_sha: string;
  base_sha_json: string;
  provenance: string;
  trace_dir: string;
  fitness_json: string;
  created_at: number;
}

function rowToEpisode(r: RawEpisodeRow): RsiEpisodeRecord {
  let problemTags: string[] = [];
  let baseShaByRepo: Record<string, string> = {};
  let fitness: RsiFitnessVector = {
    passed: false,
    passRate: 0,
    toolCalls: 0,
    humanSteers: 0,
    humanEditDiffLines: 0,
    tokensUsed: 0,
    latencyMs: 0,
    verifyBounces: 0
  };
  try { problemTags = JSON.parse(r.problem_tags_json); } catch { /* ignore */ }
  try { baseShaByRepo = JSON.parse(r.base_sha_json); } catch { /* ignore */ }
  try { fitness = { ...fitness, ...JSON.parse(r.fitness_json) }; } catch { /* ignore */ }
  return {
    id: r.id,
    departmentId: r.department_id,
    workerId: r.worker_id,
    archetypeId: r.archetype_id,
    taskId: r.task_id,
    taskTitle: r.task_title,
    problemTags: Array.isArray(problemTags) ? problemTags : [],
    determinism: (r.determinism as RsiTaskDeterminism) || 'open_interactive',
    split: (r.split as RsiEpisodeSplit) || 'dev',
    provider: r.provider,
    model: r.model,
    cliVersion: r.cli_version,
    rsiBundleSha: r.rsi_bundle_sha,
    baseShaByRepo,
    provenance: (r.provenance as RsiProvenanceTrust) || 'trusted_human',
    traceDir: r.trace_dir,
    fitness,
    createdAt: r.created_at
  };
}

export interface RecordEpisodeInput {
  department: HiveDepartment | null | undefined;
  workerId: string;
  archetypeId: string;
  taskId: string;
  taskTitle: string;
  problemTags?: string[];
  determinism: RsiTaskDeterminism;
  split?: RsiEpisodeSplit;
  provider: string;
  model?: string;
  cliVersion?: string;
  rsiBundleSha: string;
  baseShaByRepo: Record<string, string>;
  provenance?: RsiProvenanceTrust;
  assignmentId?: string;
  sessionId?: string;
  transcriptPath?: string;
  transcriptStartOffset?: number;
  transcriptEndOffset?: number;
  rawJsonlInline?: string;
  verifyOutputs?: RsiVerifyOutputRecord[];
  humanSignals?: RsiHumanSignal[];
  fitness: Partial<RsiFitnessVector>;
}

export class RsiTraceCollector {
  constructor(
    private readonly db: SqliteDatabase,
    private readonly paths: RsiCanaryPaths
  ) {}

  /**
   * Persist full ASI trace artifacts + SQLite `rsi_episodes` / `rsi_trace_events`.
   * Hard-blocked for `standard` departments via `assertRsiCanaryDepartment`.
   */
  recordEpisode(input: RecordEpisodeInput): { ok: true; episode: RsiEpisodeRecord } | { ok: false; error: string } {
    const guard = assertRsiCanaryDepartment(input.department);
    if (!guard.ok) return guard;
    const dept = guard.dept;

    const episodeId = `ep-${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`;
    const traceDir = this.paths.episodeTraceDir(episodeId);
    mkdirSync(traceDir, { recursive: true });

    // Extract raw JSONL slice (either from file offsets or inline test payload)
    let rawJsonl = input.rawJsonlInline ?? '';
    let startOffset = input.transcriptStartOffset ?? 0;
    let endOffset = input.transcriptEndOffset ?? 0;
    let truncated = false;
    if (!rawJsonl && input.transcriptPath) {
      const sliced = extractJsonlByteSlice(input.transcriptPath, input.transcriptStartOffset, input.transcriptEndOffset);
      rawJsonl = sliced.content;
      startOffset = sliced.actualStart;
      endOffset = sliced.actualEnd;
      truncated = sliced.truncated;
    }

    const jsonlMetrics = summarizeRawJsonlMetrics(rawJsonl);
    const verifyOutputs = input.verifyOutputs ?? [];
    const humanSignals = input.humanSignals ?? [];
    const humanDirectSteers = humanSignals.filter((s) => s.origin === 'human_direct' && (s.kind === 'steer' || s.kind === 'hold' || s.kind === 'reject')).length;
    const verifyBounces = verifyOutputs.filter((v) => !v.passed).length;

    const passed = input.fitness.passed ?? (verifyOutputs.length > 0 ? verifyOutputs.every((v) => v.passed) : true);
    const passRate = input.fitness.passRate ?? (passed ? 1 : 0);
    const fitness: RsiFitnessVector = {
      passed,
      passRate,
      toolCalls: input.fitness.toolCalls ?? jsonlMetrics.toolCalls,
      humanSteers: input.fitness.humanSteers ?? humanDirectSteers,
      humanEditDiffLines: input.fitness.humanEditDiffLines ?? 0,
      tokensUsed: input.fitness.tokensUsed ?? 0,
      latencyMs: input.fitness.latencyMs ?? 0,
      verifyBounces: input.fitness.verifyBounces ?? verifyBounces,
      ...(typeof input.fitness.mutationKillRate === 'number' ? { mutationKillRate: input.fitness.mutationKillRate } : {})
    };

    const provenance: RsiProvenanceTrust = input.provenance ?? (
      humanSignals.some((s) => s.trust === 'untrusted_external')
        ? 'untrusted_external'
        : 'trusted_human'
    );
    const split: RsiEpisodeSplit = input.split ?? 'dev';
    const createdAt = Date.now();

    // Persist the 5 ASI files on disk for Coding Agent Proposer grep/read
    writeFileSync(
      join(traceDir, 'meta.json'),
      JSON.stringify({
        episodeId,
        departmentId: dept.id,
        workerId: input.workerId,
        archetypeId: input.archetypeId,
        taskId: input.taskId,
        taskTitle: input.taskTitle,
        problemTags: input.problemTags ?? [],
        determinism: input.determinism,
        split,
        provider: input.provider,
        model: input.model ?? '',
        cliVersion: input.cliVersion ?? '',
        rsiBundleSha: input.rsiBundleSha,
        baseShaByRepo: input.baseShaByRepo,
        provenance,
        transcriptPath: input.transcriptPath ?? null,
        transcriptStartOffset: startOffset,
        transcriptEndOffset: endOffset,
        truncated,
        jsonlMetrics,
        createdAt
      }, null, 2) + '\n',
      'utf8'
    );
    writeFileSync(join(traceDir, 'raw-jsonl-slice.jsonl'), rawJsonl, 'utf8');
    writeFileSync(join(traceDir, 'verify-outputs.json'), JSON.stringify(verifyOutputs, null, 2) + '\n', 'utf8');
    writeFileSync(join(traceDir, 'human-signals.json'), JSON.stringify(humanSignals, null, 2) + '\n', 'utf8');
    writeFileSync(join(traceDir, 'outcome.json'), JSON.stringify(fitness, null, 2) + '\n', 'utf8');

    // Insert episode, trace events, and optional assignment offsets atomically inside a SQLite transaction
    const commitDb = this.db.transaction(() => {
      this.db.prepare(`
        INSERT INTO rsi_episodes (
          id, department_id, worker_id, archetype_id, task_id, task_title,
          problem_tags_json, determinism, split, provider, model, cli_version,
          rsi_bundle_sha, base_sha_json, provenance, trace_dir, fitness_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        episodeId,
        dept.id,
        input.workerId,
        input.archetypeId,
        input.taskId,
        input.taskTitle,
        JSON.stringify(input.problemTags ?? []),
        input.determinism,
        split,
        input.provider,
        input.model ?? '',
        input.cliVersion ?? '',
        input.rsiBundleSha,
        JSON.stringify(input.baseShaByRepo),
        provenance,
        traceDir,
        JSON.stringify(fitness),
        createdAt
      );

      const insertEvent = this.db.prepare(`
        INSERT INTO rsi_trace_events (episode_id, ts, origin, trust, kind, tool_name, text, metadata_json)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (const sig of humanSignals) {
        insertEvent.run(
          episodeId,
          sig.ts || createdAt,
          sig.origin,
          sig.trust,
          sig.kind,
          sig.toolName ?? null,
          sig.text ?? null,
          sig.metadata ? JSON.stringify(sig.metadata) : null
        );
      }

      if (input.assignmentId) {
        try {
          this.db.prepare(`
            UPDATE assignments
            SET session_id = COALESCE(?, session_id),
                transcript_path = COALESCE(?, transcript_path),
                transcript_start_offset = COALESCE(?, transcript_start_offset),
                transcript_end_offset = COALESCE(?, transcript_end_offset),
                model_id = COALESCE(?, model_id),
                cli_version = COALESCE(?, cli_version),
                rsi_bundle_sha = ?,
                archetype_id = ?
            WHERE id = ?
          `).run(
            input.sessionId ?? null,
            input.transcriptPath ?? null,
            startOffset,
            endOffset,
            input.model ?? null,
            input.cliVersion ?? null,
            input.rsiBundleSha,
            input.archetypeId,
            input.assignmentId
          );
        } catch { /* assignment may not exist in standalone unit tests */ }
      }
    });
    commitDb();

    return { ok: true, episode: this.getEpisode(episodeId)! };
  }

  /** Record human post-merge edit distance onto both `rsi_episodes` and `ticket_deliveries`. */
  recordMergeDisposition(opts: {
    episodeId: string;
    ticketId?: string;
    humanEditDiffLines: number;
    disposition: 'merged_clean' | 'merged_edited' | 'abandoned' | 'reverted';
  }): RsiEpisodeRecord | null {
    const ep = this.getEpisode(opts.episodeId);
    if (!ep) return null;
    const nextFitness: RsiFitnessVector = {
      ...ep.fitness,
      humanEditDiffLines: opts.humanEditDiffLines,
      ...(opts.disposition === 'abandoned' || opts.disposition === 'reverted'
        ? { passed: false, passRate: 0 }
        : {})
    };
    this.db.prepare('UPDATE rsi_episodes SET fitness_json = ? WHERE id = ?').run(
      JSON.stringify(nextFitness),
      ep.id
    );
    if (existsSync(ep.traceDir)) {
      writeFileSync(join(ep.traceDir, 'outcome.json'), JSON.stringify(nextFitness, null, 2) + '\n', 'utf8');
    }
    if (opts.ticketId) {
      try {
        this.db.prepare(`
          UPDATE ticket_deliveries
          SET human_edit_diff_lines = ?, delivery_disposition = ?
          WHERE ticket_id = ?
        `).run(opts.humanEditDiffLines, opts.disposition, opts.ticketId);
      } catch { /* ignore if delivery row absent */ }
    }
    return this.getEpisode(ep.id);
  }

  getEpisode(episodeId: string): RsiEpisodeRecord | null {
    const row = this.db.prepare('SELECT * FROM rsi_episodes WHERE id = ?').get(episodeId) as RawEpisodeRow | undefined;
    return row ? rowToEpisode(row) : null;
  }

  listEpisodesByDepartment(departmentId: string, limit = 50): RsiEpisodeRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM rsi_episodes WHERE department_id = ? ORDER BY created_at DESC LIMIT ?')
      .all(departmentId, limit) as RawEpisodeRow[];
    return rows.map(rowToEpisode);
  }

  /** Read full ASI bundle for an episode (used by Ralph Proposer). */
  readEpisodeAsi(episodeId: string): {
    episode: RsiEpisodeRecord;
    rawJsonl: string;
    verifyOutputs: RsiVerifyOutputRecord[];
    humanSignals: RsiHumanSignal[];
  } | null {
    const ep = this.getEpisode(episodeId);
    if (!ep) return null;
    const readSafe = (file: string, fallback: string): string => {
      const p = join(ep.traceDir, file);
      return existsSync(p) ? readFileSync(p, 'utf8') : fallback;
    };
    let verifyOutputs: RsiVerifyOutputRecord[] = [];
    let humanSignals: RsiHumanSignal[] = [];
    try { verifyOutputs = JSON.parse(readSafe('verify-outputs.json', '[]')); } catch { /* ignore */ }
    try { humanSignals = JSON.parse(readSafe('human-signals.json', '[]')); } catch { /* ignore */ }
    return {
      episode: ep,
      rawJsonl: readSafe('raw-jsonl-slice.jsonl', ''),
      verifyOutputs,
      humanSignals
    };
  }
}
