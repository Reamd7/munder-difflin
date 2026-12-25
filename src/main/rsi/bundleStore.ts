/**
 * Content-Addressed RSI Bundle Store & Knowledge Asset Registry.
 *
 * Manages:
 *  - ReasoningBank shortcuts (`knowledge/shortcuts/<id>@v<n>.json`) + empirical rent-paying pruning
 *  - Alita-G MCP Box tools (`knowledge/tools/<id>@v<n>/{manifest.json, run.mjs, test.mjs}`)
 *  - Logical repo overlays (`knowledge/repo-overlays/<repoId>/overlay.md`)
 *  - Archetype memories (`knowledge/archetypes/<archetypeId>/memory.md`)
 *  - Immutable content-addressed `bundles/<rsi_bundle_sha>/` snapshots for Win/Mac parity & atomic rollback
 *
 * Zero Electron imports.
 */
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  evaluateAssetRent,
  type RsiAssetStats,
  type RsiBundleRecord,
  type RsiFitnessVector,
  type RsiShortcutAsset,
  type RsiToolAsset
} from '../../shared/rsiCanary';
import { RsiCanaryPaths, sanitizeSegment } from './paths';

const DEFAULT_STATS: RsiAssetStats = {
  triggered: 0,
  followed: 0,
  stepsSavedTotal: 0,
  humanAccepted: 0,
  humanRejected: 0,
  lastTriggeredAt: 0
};

export interface SaveToolInput {
  id: string;
  version?: number;
  archetypeId: string;
  techStack: string;
  name: string;
  description: string;
  inputSchema?: Record<string, unknown>;
  kind: 'script' | 'mcp_stdio';
  entryCode: string;
  testCode: string;
  sourceEpisodeIds: string[];
  status?: RsiToolAsset['status'];
}

export class RsiBundleStore {
  constructor(private readonly paths: RsiCanaryPaths) {
    this.paths.ensureBaseDirs();
  }

  // ─── Shortcuts (ReasoningBank) ───────────────────────────────────────────

  saveShortcut(input: Omit<RsiShortcutAsset, 'version' | 'stats' | 'createdAt'> & {
    version?: number;
    stats?: Partial<RsiAssetStats>;
  }): RsiShortcutAsset {
    const id = sanitizeSegment(input.id, 'shortcutId');
    const existing = this.listShortcuts().filter((s) => s.id === id);
    const version = input.version ?? (existing.reduce((m, s) => Math.max(m, s.version), 0) + 1);
    const asset: RsiShortcutAsset = {
      ...input,
      id,
      version,
      stats: { ...DEFAULT_STATS, ...(input.stats ?? {}) },
      createdAt: Date.now()
    };
    mkdirSync(this.paths.shortcutsDir(), { recursive: true });
    // Auto-supersede older active versions of the same shortcut ID when activating a newer version
    if (asset.status === 'active') {
      for (const prev of existing) {
        if (prev.version !== version && prev.status === 'active') {
          prev.status = 'pruned';
          writeFileSync(this.paths.shortcutFile(prev.id, prev.version), JSON.stringify(prev, null, 2) + '\n', 'utf8');
        }
      }
    }
    writeFileSync(this.paths.shortcutFile(id, version), JSON.stringify(asset, null, 2) + '\n', 'utf8');
    return asset;
  }

  listShortcuts(filter?: { status?: RsiShortcutAsset['status']; archetypeId?: string }): RsiShortcutAsset[] {
    const dir = this.paths.shortcutsDir();
    if (!existsSync(dir)) return [];
    const out: RsiShortcutAsset[] = [];
    for (const file of readdirSync(dir)) {
      if (!file.endsWith('.json')) continue;
      try {
        const parsed = JSON.parse(readFileSync(join(dir, file), 'utf8')) as RsiShortcutAsset;
        if (filter?.status && parsed.status !== filter.status) continue;
        if (filter?.archetypeId && parsed.archetypeId !== filter.archetypeId && parsed.archetypeId !== '*') continue;
        out.push(parsed);
      } catch { /* skip corrupt */ }
    }
    out.sort((a, b) => a.id.localeCompare(b.id) || b.version - a.version);
    return out;
  }

  recordShortcutUsage(
    id: string,
    version: number,
    delta: { triggered?: number; followed?: number; stepsSaved?: number; humanAccepted?: number; humanRejected?: number }
  ): RsiShortcutAsset | null {
    const fp = this.paths.shortcutFile(id, version);
    if (!existsSync(fp)) return null;
    const sc = JSON.parse(readFileSync(fp, 'utf8')) as RsiShortcutAsset;
    if (sc.status === 'pruned') return null;
    sc.stats.triggered += delta.triggered ?? 0;
    sc.stats.followed += delta.followed ?? 0;
    sc.stats.stepsSavedTotal += delta.stepsSaved ?? 0;
    sc.stats.humanAccepted += delta.humanAccepted ?? 0;
    sc.stats.humanRejected += delta.humanRejected ?? 0;
    sc.stats.lastTriggeredAt = Date.now();
    writeFileSync(fp, JSON.stringify(sc, null, 2) + '\n', 'utf8');
    return sc;
  }

  /** ReasoningBank Rent-Paying Test: prune shortcuts that fail to earn their context token rent. */
  pruneLowValueShortcuts(minTriggers = 5): Array<{ id: string; version: number; reason: string }> {
    const pruned: Array<{ id: string; version: number; reason: string }> = [];
    for (const sc of this.listShortcuts({ status: 'active' })) {
      const check = evaluateAssetRent(sc.stats, sc.tokenCostEstimate, { minTriggers });
      if (!check.keep) {
        sc.status = 'pruned';
        writeFileSync(this.paths.shortcutFile(sc.id, sc.version), JSON.stringify(sc, null, 2) + '\n', 'utf8');
        pruned.push({ id: sc.id, version: sc.version, reason: check.reason });
      }
    }
    return pruned;
  }

  // ─── Tools (Alita-G MCP Box) ─────────────────────────────────────────────

  saveTool(input: SaveToolInput): { tool: RsiToolAsset; dir: string } {
    const id = sanitizeSegment(input.id, 'toolId');
    const existing = this.listTools().filter((t) => t.id === id);
    const version = input.version ?? (existing.reduce((m, t) => Math.max(m, t.version), 0) + 1);
    const dir = this.paths.toolDir(id, version);
    mkdirSync(dir, { recursive: true });
    const entryFile = 'run.mjs';
    const testFile = 'test.mjs';
    const tool: RsiToolAsset = {
      id,
      version,
      archetypeId: input.archetypeId,
      techStack: input.techStack,
      name: input.name,
      description: input.description,
      inputSchema: input.inputSchema ?? { type: 'object', properties: {} },
      entryFile,
      testFile,
      kind: input.kind,
      sourceEpisodeIds: input.sourceEpisodeIds,
      stats: { ...DEFAULT_STATS },
      status: input.status ?? 'shadow',
      createdAt: Date.now()
    };
    writeFileSync(join(dir, 'manifest.json'), JSON.stringify(tool, null, 2) + '\n', 'utf8');
    writeFileSync(join(dir, entryFile), input.entryCode, 'utf8');
    writeFileSync(join(dir, testFile), input.testCode, 'utf8');
    return { tool, dir };
  }

  listTools(filter?: { status?: RsiToolAsset['status']; archetypeId?: string }): RsiToolAsset[] {
    const dir = this.paths.toolsDir();
    if (!existsSync(dir)) return [];
    const out: RsiToolAsset[] = [];
    for (const entry of readdirSync(dir)) {
      const manifestPath = join(dir, entry, 'manifest.json');
      if (!existsSync(manifestPath)) continue;
      try {
        const parsed = JSON.parse(readFileSync(manifestPath, 'utf8')) as RsiToolAsset;
        if (filter?.status && parsed.status !== filter.status) continue;
        if (filter?.archetypeId && parsed.archetypeId !== filter.archetypeId && parsed.archetypeId !== '*') continue;
        out.push(parsed);
      } catch { /* skip */ }
    }
    out.sort((a, b) => a.id.localeCompare(b.id) || b.version - a.version);
    return out;
  }

  setToolStatus(id: string, version: number, status: RsiToolAsset['status']): RsiToolAsset | null {
    const dir = this.paths.toolDir(id, version);
    const manifestPath = join(dir, 'manifest.json');
    if (!existsSync(manifestPath)) return null;
    const tool = JSON.parse(readFileSync(manifestPath, 'utf8')) as RsiToolAsset;
    tool.status = status;
    writeFileSync(manifestPath, JSON.stringify(tool, null, 2) + '\n', 'utf8');
    if (status === 'active') {
      for (const prev of this.listTools()) {
        if (prev.id === id && prev.version !== version && prev.status === 'active') {
          const prevPath = join(this.paths.toolDir(prev.id, prev.version), 'manifest.json');
          if (existsSync(prevPath)) {
            prev.status = 'pruned';
            writeFileSync(prevPath, JSON.stringify(prev, null, 2) + '\n', 'utf8');
          }
        }
      }
    }
    return tool;
  }

  recordToolUsage(
    id: string,
    version: number,
    delta: { triggered?: number; followed?: number; stepsSaved?: number; humanAccepted?: number; humanRejected?: number }
  ): RsiToolAsset | null {
    const manifestPath = join(this.paths.toolDir(id, version), 'manifest.json');
    if (!existsSync(manifestPath)) return null;
    const tool = JSON.parse(readFileSync(manifestPath, 'utf8')) as RsiToolAsset;
    if (tool.status === 'pruned') return null;
    tool.stats.triggered += delta.triggered ?? 0;
    tool.stats.followed += delta.followed ?? 0;
    tool.stats.stepsSavedTotal += delta.stepsSaved ?? 0;
    tool.stats.humanAccepted += delta.humanAccepted ?? 0;
    tool.stats.humanRejected += delta.humanRejected ?? 0;
    tool.stats.lastTriggeredAt = Date.now();
    writeFileSync(manifestPath, JSON.stringify(tool, null, 2) + '\n', 'utf8');
    return tool;
  }

  /** Resolve the EXACT shortcuts & tools referenced by an immutable bundle record (skipping pruned assets by default). */
  resolveBundleAssets(
    bundle: Pick<RsiBundleRecord, 'includedShortcuts' | 'includedTools'>,
    archetypeFilter?: string,
    opts?: { includePruned?: boolean }
  ): { shortcuts: RsiShortcutAsset[]; tools: RsiToolAsset[] } {
    const includePruned = opts?.includePruned === true;
    const parseRef = (ref: string): { id: string; ver: number } | null => {
      const idx = ref.lastIndexOf('@v');
      if (idx <= 0) return null;
      const ver = Number(ref.slice(idx + 2));
      return Number.isFinite(ver) ? { id: ref.slice(0, idx), ver } : null;
    };
    const allShortcuts = this.listShortcuts();
    const allTools = this.listTools();
    const shortcuts: RsiShortcutAsset[] = [];
    for (const ref of bundle.includedShortcuts) {
      const p = parseRef(ref);
      if (!p) continue;
      const sc = allShortcuts.find((s) => s.id === p.id && s.version === p.ver);
      if (!sc) continue;
      if (!includePruned && sc.status === 'pruned') continue;
      if (archetypeFilter && sc.archetypeId !== archetypeFilter && sc.archetypeId !== '*') continue;
      shortcuts.push(sc);
    }
    const tools: RsiToolAsset[] = [];
    for (const ref of bundle.includedTools) {
      const p = parseRef(ref);
      if (!p) continue;
      const tl = allTools.find((t) => t.id === p.id && t.version === p.ver);
      if (!tl) continue;
      if (!includePruned && tl.status === 'pruned') continue;
      if (archetypeFilter && tl.archetypeId !== archetypeFilter && tl.archetypeId !== '*') continue;
      tools.push(tl);
    }
    return { shortcuts, tools };
  }

  // ─── Overlays & Archetype Memory (L2 / L3) ───────────────────────────────

  writeRepoOverlay(repoId: string, markdown: string): string {
    const dir = this.paths.repoOverlayDir(repoId);
    mkdirSync(dir, { recursive: true });
    const fp = join(dir, 'overlay.md');
    writeFileSync(fp, markdown, 'utf8');
    return fp;
  }

  writeArchetypeMemory(archetypeId: string, markdown: string): string {
    const dir = this.paths.archetypeDir(archetypeId);
    mkdirSync(dir, { recursive: true });
    const fp = join(dir, 'memory.md');
    writeFileSync(fp, markdown, 'utf8');
    return fp;
  }

  // ─── Immutable Content-Addressed Bundle Snapshot (`bundles/<sha>/`) ──────

  /**
   * Build an immutable content-addressed snapshot directory under `bundles/<sha>/`.
   * Identical asset sets produce the exact same `sha` across Win and Mac.
   */
  assembleBundle(opts: {
    parentShas: string[];
    departmentId: string | null;
    shortcuts: readonly RsiShortcutAsset[];
    tools: readonly RsiToolAsset[];
    repoIds?: readonly string[];
    archetypeIds?: readonly string[];
    fitness: RsiFitnessVector;
    noveltyScore: number;
    diffFingerprint: string;
    status: RsiBundleRecord['status'];
    summary: string;
    forceSha?: string;
  }): { bundle: RsiBundleRecord; bundleDir: string } {
    // Deduplicate to latest numeric version per ID and sort deterministically (prevents v2 overwriting v10)
    const latestSc = new Map<string, RsiShortcutAsset>();
    for (const s of opts.shortcuts) {
      const prev = latestSc.get(s.id);
      if (!prev || s.version > prev.version) latestSc.set(s.id, s);
    }
    const sortedShortcuts = [...latestSc.values()].sort((a, b) => a.id.localeCompare(b.id) || a.version - b.version);
    const latestTl = new Map<string, RsiToolAsset>();
    for (const t of opts.tools) {
      const prev = latestTl.get(t.id);
      if (!prev || t.version > prev.version) latestTl.set(t.id, t);
    }
    const sortedTools = [...latestTl.values()].sort((a, b) => a.id.localeCompare(b.id) || a.version - b.version);
    const repoIds = [...new Set(opts.repoIds ?? [])].sort();
    const archetypeIds = [...new Set(opts.archetypeIds ?? [])].sort();

    // Compute deterministic content hash (scoped by departmentId so different depts never collide on metadata)
    const hash = createHash('sha256');
    hash.update(JSON.stringify({
      departmentId: opts.forceSha === 'genesis' ? null : (opts.departmentId ?? null),
      shortcuts: sortedShortcuts.map((s) => ({ id: s.id, v: s.version, t: s.triggerPattern, r: s.recommendedPath })),
      tools: sortedTools.map((t) => {
        const entryPath = join(this.paths.toolDir(t.id, t.version), t.entryFile);
        const code = existsSync(entryPath) ? readFileSync(entryPath, 'utf8') : '';
        return { id: t.id, v: t.version, name: t.name, code };
      }),
      overlays: repoIds.map((r) => {
        const fp = join(this.paths.repoOverlayDir(r), 'overlay.md');
        return { r, md: existsSync(fp) ? readFileSync(fp, 'utf8') : '' };
      }),
      archetypes: archetypeIds.map((a) => {
        const fp = join(this.paths.archetypeDir(a), 'memory.md');
        return { a, md: existsSync(fp) ? readFileSync(fp, 'utf8') : '' };
      })
    }));
    const sha = opts.forceSha ?? hash.digest('hex').slice(0, 16);

    const bundleDir = this.paths.bundleDir(sha);
    const existingManifest = join(bundleDir, 'bundle.json');
    // For `genesis`, strictly return existing write-once snapshot untouched.
    if (opts.forceSha === 'genesis' && existsSync(existingManifest)) {
      try {
        const existing = JSON.parse(readFileSync(existingManifest, 'utf8')) as RsiBundleRecord;
        return { bundle: existing, bundleDir };
      } catch { /* fall through and recreate if corrupt */ }
    }

    const bundle: RsiBundleRecord = {
      sha,
      parentShas: [...opts.parentShas],
      departmentId: opts.departmentId,
      paretoRank: 0,
      childrenCount: 0,
      noveltyScore: opts.noveltyScore,
      fitness: opts.fitness,
      includedShortcuts: sortedShortcuts.map((s) => `${s.id}@v${s.version}`),
      includedTools: sortedTools.map((t) => `${t.id}@v${t.version}`),
      includedOverlays: repoIds,
      includedArchetypes: archetypeIds,
      diffFingerprint: opts.diffFingerprint,
      status: opts.status,
      summary: opts.summary,
      createdAt: Date.now()
    };

    // Keep materialized asset directories (`skills/`, `tools/`, `memory/`) write-once immutable on disk,
    // while ALWAYS returning fresh metadata (status/fitness/summary) so candidate->active promotions never stick!
    if (!existsSync(existingManifest)) {
      const skillsDir = join(bundleDir, 'skills');
      const toolsDir = join(bundleDir, 'tools');
      const memDir = join(bundleDir, 'memory');
      for (const d of [bundleDir, skillsDir, toolsDir, memDir]) mkdirSync(d, { recursive: true });

      // Materialize skills
      for (const sc of sortedShortcuts) {
        const sd = join(skillsDir, sc.id);
        mkdirSync(sd, { recursive: true });
        writeFileSync(
          join(sd, 'SKILL.md'),
          `---\nname: ${sc.id}\ndescription: ${sc.title}\n---\n\n# ${sc.title}\n\n- Trigger: ${sc.triggerPattern}\n- Avoid: ${sc.antiPattern}\n- Recommended: ${sc.recommendedPath}\n`,
          'utf8'
        );
      }

      // Materialize Alita-G tools
      for (const tl of sortedTools) {
        const src = this.paths.toolDir(tl.id, tl.version);
        const dst = join(toolsDir, `${tl.id}@v${tl.version}`);
        if (existsSync(src)) {
          cpSync(src, dst, { recursive: true, force: true });
        }
      }

      // Materialize overlays & archetype memories
      for (const r of repoIds) {
        const fp = join(this.paths.repoOverlayDir(r), 'overlay.md');
        if (existsSync(fp)) {
          const dst = join(memDir, 'repo-overlays', sanitizeSegment(r, 'repoId'));
          mkdirSync(dst, { recursive: true });
          cpSync(fp, join(dst, 'overlay.md'), { force: true });
        }
      }
      for (const a of archetypeIds) {
        const fp = join(this.paths.archetypeDir(a), 'memory.md');
        if (existsSync(fp)) {
          const dst = join(memDir, 'archetypes', sanitizeSegment(a, 'archetypeId'));
          mkdirSync(dst, { recursive: true });
          cpSync(fp, join(dst, 'memory.md'), { force: true });
        }
      }
    }

    writeFileSync(existingManifest, JSON.stringify(bundle, null, 2) + '\n', 'utf8');
    return { bundle, bundleDir };
  }

  /** Serialize a bundle directory into a portable JSON file map for remote node distribution. */
  exportBundlePayload(sha: string): { ok: true; sha: string; files: Record<string, string> } | { ok: false; error: string } {
    const root = this.paths.bundleDir(sha);
    if (!existsSync(root)) return { ok: false, error: `Bundle "${sha}" not found on disk` };
    const files: Record<string, string> = {};
    const walk = (dir: string, prefix: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
        const abs = join(dir, entry.name);
        if (entry.isDirectory()) walk(abs, rel);
        else if (entry.isFile()) files[rel] = readFileSync(abs, 'utf8');
      }
    };
    walk(root, '');
    return { ok: true, sha, files };
  }
}
