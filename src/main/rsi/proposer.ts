/**
 * Ralph Stateless Proposer (Meta-Harness / ReasoningBank / Alita-G MCP Box).
 *
 * Security & Epistemic Invariants (Spec v3 Section 0 & 4):
 *  1. Reads ONLY `traces/<episodeId>/*` (ASI) and `knowledge/sim-ledger.jsonl` (SIM).
 *     Physically NEVER receives or reads `holdout/` paths!
 *  2. Ignores episodes with `provenance === 'untrusted_external'` unless corroborated by
 *     trusted human signals (prevents external webhook/issue injection from poisoning RSI memory).
 *  3. Runs as a stateless Ralph outer loop — every proposal call starts fresh from disk state.
 *  4. Can propose BOTH:
 *       - ReasoningBank failure-contrastive shortcuts (`kind: 'shortcut'`)
 *       - Alita-G MCP Box executable scripts or MCP stdio servers (`kind: 'tool'`) with `test.mjs`
 *  5. Supports an optional external Coding Agent CLI runner (`customRunner`) while providing
 *     a deterministic built-in ASI distiller so tests & offline pipelines run reliably.
 *
 * Zero Electron imports.
 */
import { randomBytes } from 'node:crypto';
import type {
  RsiBundleRecord,
  RsiEpisodeRecord,
  RsiHumanSignal,
  RsiSimLedgerEntry,
  RsiVerifyOutputRecord
} from '../../shared/rsiCanary';
import type { RsiEvolutionArchive } from './archive';
import type { RsiTraceCollector } from './traceCollector';

export interface ProposedShortcutDraft {
  id: string;
  archetypeId: string;
  techStack: string;
  engine: string;
  title: string;
  triggerPattern: string;
  antiPattern: string;
  recommendedPath: string;
  tokenCostEstimate: number;
}

export interface ProposedToolDraft {
  id: string;
  archetypeId: string;
  techStack: string;
  name: string;
  description: string;
  kind: 'script' | 'mcp_stdio';
  inputSchema: Record<string, unknown>;
  entryCode: string;
  testCode: string;
}

export interface RsiProposalCandidate {
  id: string;
  parentBundleSha: string;
  hypothesis: string;
  failureCluster: string;
  sourceEpisodeIds: string[];
  determinism: RsiEpisodeRecord['determinism'];
  shortcuts: ProposedShortcutDraft[];
  /** Shortcut IDs the LLM Proposer explicitly chose to consolidate/remove (semantic pruning, never JS merge). */
  removeShortcutIds?: string[];
  tools: ProposedToolDraft[];
  /** Tool IDs the LLM Proposer explicitly chose to supersede/remove. */
  removeToolIds?: string[];
  /** Canonical structural diff text fed into ShinkaEvolve novelty filter. */
  diffText: string;
}

export interface ProposerRunnerInput {
  parentBundle: RsiBundleRecord;
  asiRecords: Array<{
    episode: RsiEpisodeRecord;
    rawJsonl: string;
    verifyOutputs: RsiVerifyOutputRecord[];
    humanSignals: RsiHumanSignal[];
  }>;
  recentSimLedger: RsiSimLedgerEntry[];
  /** Explicitly never includes holdoutDir! */
  allowedReadPaths: string[];
}

export type CustomProposerRunner = (input: ProposerRunnerInput) => Promise<Omit<RsiProposalCandidate, 'id' | 'parentBundleSha' | 'diffText'> | null>;

function extractRepeatedCommands(rawJsonl: string): Array<{ command: string; count: number }> {
  const counts = new Map<string, number>();
  for (const line of rawJsonl.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const obj = JSON.parse(line) as Record<string, unknown>;
      const input = (obj.tool_input ?? obj.input) as Record<string, unknown> | undefined;
      const cmd = typeof input?.command === 'string' ? input.command.trim() : '';
      if (cmd && cmd.length >= 6) {
        counts.set(cmd, (counts.get(cmd) ?? 0) + 1);
      }
      const msg = obj.message as { content?: unknown } | undefined;
      if (Array.isArray(msg?.content)) {
        for (const blk of msg.content) {
          const b = blk as Record<string, unknown>;
          const bIn = b?.input as Record<string, unknown> | undefined;
          const bCmd = typeof bIn?.command === 'string' ? bIn.command.trim() : '';
          if (bCmd && bCmd.length >= 6) {
            counts.set(bCmd, (counts.get(bCmd) ?? 0) + 1);
          }
        }
      }
    } catch { /* ignore */ }
  }
  return [...counts.entries()]
    .map(([command, count]) => ({ command, count }))
    .filter((x) => x.count >= 2)
    .sort((a, b) => b.count - a.count);
}

function slug(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 36) || 'pattern';
}

export class RsiRalphProposer {
  constructor(
    private readonly traces: RsiTraceCollector,
    private readonly archive: RsiEvolutionArchive,
    private readonly customRunner?: CustomProposerRunner,
    private readonly opts: { allowDeterministicFallback?: boolean } = {}
  ) {}

  /**
   * Decide whether a newly recorded episode warrants triggering a Ralph evolution cycle.
   * Triggers on: Verify bounce, Human Steer/Hold/Reject, high human merge-edit diff, or long detour.
   */
  shouldTriggerEvolution(episode: RsiEpisodeRecord): { trigger: boolean; reason: string } {
    if (episode.provenance === 'untrusted_external') {
      return { trigger: false, reason: 'Blocked: episode provenance is untrusted_external (poisoning guard)' };
    }
    if (!episode.fitness.passed || episode.fitness.verifyBounces > 0) {
      return { trigger: true, reason: `verify failure/bounces (${episode.fitness.verifyBounces})` };
    }
    if (episode.fitness.humanSteers > 0) {
      return { trigger: true, reason: `human steer interventions (${episode.fitness.humanSteers})` };
    }
    if (episode.fitness.humanEditDiffLines >= 10) {
      return { trigger: true, reason: `high human post-merge edit distance (${episode.fitness.humanEditDiffLines} lines)` };
    }
    if (episode.fitness.toolCalls >= 15) {
      return { trigger: true, reason: `long tool-call detour (${episode.fitness.toolCalls} calls)` };
    }
    return { trigger: false, reason: 'clean efficient pass; no mutation needed' };
  }

  /**
   * Execute one stateless Ralph Proposal turn from raw ASI traces + SIM ledger.
   * Rejects untrusted external episodes and never touches `holdout/`.
   */
  async proposeFromEpisodes(opts: {
    episodeIds: readonly string[];
    parentBundle?: RsiBundleRecord;
    techStack?: string;
  }): Promise<{ ok: true; candidate: RsiProposalCandidate } | { ok: false; error: string }> {
    const parentBundle = opts.parentBundle ?? this.archive.sampleParentBundle();
    const asiRecords = opts.episodeIds
      .map((id) => this.traces.readEpisodeAsi(id))
      .filter((x): x is NonNullable<typeof x> => Boolean(x))
      .filter((x) => {
        if (x.episode.provenance !== 'untrusted_external') return true;
        // Only allow external-origin episode if a trusted human explicitly reviewed/steered it
        return x.humanSignals.some((s) => s.origin === 'human_direct' && s.trust === 'trusted_human');
      });

    if (asiRecords.length === 0) {
      return { ok: false, error: 'No eligible trusted ASI episodes available for proposal' };
    }

    const recentSimLedger = this.archive.listSimLedger(30);
    const allowedReadPaths = asiRecords.map((r) => r.episode.traceDir);

    if (this.customRunner) {
      const custom = await this.customRunner({
        parentBundle,
        asiRecords,
        recentSimLedger,
        allowedReadPaths
      });
      if (!custom) {
        return {
          ok: false,
          error: 'Headless CLI Proposer failed or no Tier-1 CLI (claude/codex/agy) is available; refusing to synthesize fake JS-merged rules'
        };
      }
      const diffText = [
        custom.hypothesis,
        ...custom.shortcuts.map((s) => `${s.id}|${s.triggerPattern}|${s.antiPattern}|${s.recommendedPath}`),
        ...(custom.removeShortcutIds ?? []).map((id) => `remove_shortcut:${id}`),
        ...custom.tools.map((t) => `${t.id}|${t.description}\n${t.entryCode}`),
        ...(custom.removeToolIds ?? []).map((id) => `remove_tool:${id}`)
      ].join('\n');
      return {
        ok: true,
        candidate: {
          id: `prop-${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`,
          parentBundleSha: parentBundle.sha,
          ...custom,
          diffText
        }
      };
    }

    if (this.opts.allowDeterministicFallback === false) {
      return {
        ok: false,
        error: 'No real Headless CLI Proposer configured (allowDeterministicFallback=false)'
      };
    }

    // Built-in deterministic ASI failure-contrast & repeated-sequence distiller
    const primary = asiRecords[0];
    const ep = primary.episode;
    const techStack = opts.techStack || ep.problemTags[0] || 'general';
    const failedVerifies = asiRecords.flatMap((r) => r.verifyOutputs.filter((v) => !v.passed));
    const humanSteers = asiRecords.flatMap((r) =>
      r.humanSignals.filter((s) => s.origin === 'human_direct' && (s.kind === 'steer' || s.kind === 'reject' || s.kind === 'hold') && s.text)
    );
    const repeatedCmds = asiRecords.flatMap((r) => extractRepeatedCommands(r.rawJsonl));

    const shortcuts: ProposedShortcutDraft[] = [];
    const tools: ProposedToolDraft[] = [];

    const failureClusterParts: string[] = [ep.archetypeId];
    if (failedVerifies.length > 0) {
      const topFail = failedVerifies[0];
      const errLine = (topFail.stderrTail || topFail.stdoutTail || 'verify failure')
        .split(/\r?\n/)
        .map((l) => l.trim())
        .find(Boolean) ?? 'verify failure';
      failureClusterParts.push(`verify:${slug(topFail.command)}`);
      shortcuts.push({
        id: `sc-${slug(ep.archetypeId)}-${slug(topFail.command)}`,
        archetypeId: ep.archetypeId,
        techStack,
        engine: ep.provider,
        title: `Pre-flight check before "${topFail.command}"`,
        triggerPattern: `Task tagged [${ep.problemTags.join(', ') || ep.archetypeId}] running "${topFail.command}"`,
        antiPattern: `Skipping pre-check and hitting failure: ${errLine.slice(0, 160)}`,
        recommendedPath: `Inspect the failing condition ("${errLine.slice(0, 120)}") and run targeted "${topFail.command}" immediately after minimal edit.`,
        tokenCostEstimate: 95
      });
    }

    if (humanSteers.length > 0) {
      const steerText = humanSteers[0].text!.trim();
      failureClusterParts.push(`steer:${slug(steerText)}`);
      shortcuts.push({
        id: `sc-${slug(ep.archetypeId)}-steer-${slug(steerText).slice(0, 20)}`,
        archetypeId: ep.archetypeId,
        techStack,
        engine: ep.provider,
        title: `Human Steer Correction: ${steerText.slice(0, 56)}`,
        triggerPattern: `When handling "${ep.taskTitle}" or tags [${ep.problemTags.join(', ') || ep.archetypeId}]`,
        antiPattern: `Taking the initial detour before human intervention (${ep.fitness.toolCalls} tool calls)`,
        recommendedPath: steerText,
        tokenCostEstimate: Math.min(240, Math.max(60, Math.ceil(steerText.length / 3)))
      });
    }

    // Alita-G MCP Box synthesis: when the exact diagnostic/build command repeated >= 2 times across ASI traces
    if (repeatedCmds.length > 0) {
      const topCmd = repeatedCmds[0];
      const toolId = `tool-${slug(ep.archetypeId)}-${slug(topCmd.command).slice(0, 20)}`;
      const safeCmdJson = JSON.stringify(topCmd.command);
      tools.push({
        id: toolId,
        archetypeId: ep.archetypeId,
        techStack,
        name: toolId.replace(/-/g, '_'),
        description: `Synthesized Alita-G deterministic helper wrapping repeated command (${topCmd.count}x in ASI): ${topCmd.command}`,
        kind: 'script',
        inputSchema: {
          type: 'object',
          properties: {
            cwd: { type: 'string', description: 'Target worktree directory' },
            dryRun: { type: 'boolean', description: 'Return resolved command without executing' }
          }
        },
        entryCode: [
          `// Alita-G Synthesized Tool (${toolId})`,
          `import { execSync } from 'node:child_process';`,
          `export const COMMAND = ${safeCmdJson};`,
          `export function runTool(opts = {}) {`,
          `  const cwd = opts.cwd || process.cwd();`,
          `  if (opts.dryRun) return { ok: true, dryRun: true, command: COMMAND, cwd };`,
          `  const stdout = execSync(COMMAND, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });`,
          `  return { ok: true, command: COMMAND, stdout };`,
          `}`,
          `if (process.argv[1] && process.argv[1].endsWith('run.mjs')) {`,
          `  const dryRun = process.argv.includes('--dry-run');`,
          `  console.log(JSON.stringify(runTool({ dryRun })));`,
          `}`,
          ''
        ].join('\n'),
        testCode: [
          `import assert from 'node:assert/strict';`,
          `import { COMMAND, runTool } from './run.mjs';`,
          `const res = runTool({ dryRun: true, cwd: process.cwd() });`,
          `assert.equal(res.ok, true);`,
          `assert.equal(res.dryRun, true);`,
          `assert.equal(res.command, COMMAND);`,
          `console.log('TOOL_TEST_OK');`,
          ''
        ].join('\n')
      });
    }

    if (shortcuts.length === 0 && tools.length === 0) {
      shortcuts.push({
        id: `sc-${slug(ep.archetypeId)}-detour-${slug(ep.taskId)}`,
        archetypeId: ep.archetypeId,
        techStack,
        engine: ep.provider,
        title: `Compress tool detour for ${ep.archetypeId}`,
        triggerPattern: `Tasks matching [${ep.problemTags.join(', ') || ep.taskTitle}]`,
        antiPattern: `Exploratory detour requiring ${ep.fitness.toolCalls} tool calls`,
        recommendedPath: `Locate target symbols directly via indexed search before editing, then verify once.`,
        tokenCostEstimate: 80
      });
    }

    const hypothesis = `Distill ${shortcuts.length} ReasoningBank shortcut(s) and ${tools.length} Alita-G tool(s) from ${asiRecords.length} ASI trace(s) to reduce bounces/detours for ${ep.archetypeId}.`;
    const failureCluster = failureClusterParts.join('|');
    const diffText = [
      hypothesis,
      ...shortcuts.map((s) => `${s.id}|${s.triggerPattern}|${s.antiPattern}|${s.recommendedPath}`),
      ...tools.map((t) => `${t.id}|${t.description}|${t.entryCode}`)
    ].join('\n');

    return {
      ok: true,
      candidate: {
        id: `prop-${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`,
        parentBundleSha: parentBundle.sha,
        hypothesis,
        failureCluster,
        sourceEpisodeIds: asiRecords.map((r) => r.episode.id),
        determinism: ep.determinism,
        shortcuts,
        tools,
        diffText
      }
    };
  }
}
