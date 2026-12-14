/**
 * Live local `agy models` discovery & parser.
 *
 * `agy models` fetches the signed-in account's real model catalog (including
 * internal/preview models like `gemini-4-neon-high`, `gemini-4-carbon-high`,
 * `gemini-4-hydrogen-high`, `gemini-pro-orchestrator-neon`, `claude-opus-5-5-high`)
 * in TSV format (`<id>\t<label>`).
 *
 * Runs with the app's resolved proxy environment (`ptyManager.childEnv()`),
 * caches in memory + on disk (`agy-models-cache.json`) so pickers work offline
 * and never block startup.
 *
 * Zero Electron imports.
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { CatalogModel } from '../shared/modelCatalogPayload';

const AGY_CACHE_TTL_MS = 10 * 60 * 1000;
const MAX_ID_LEN = 120;
const MAX_LABEL_LEN = 60;
const ANSI_RE = /\x1b\[[0-9;]*[a-zA-Z]/g;

let memCache: { at: number; models: CatalogModel[] } | null = null;
let inFlight: Promise<CatalogModel[]> | null = null;

function cleanText(raw: string, cap: number): string {
  const s = raw.replace(ANSI_RE, '').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
  return s.length > cap ? s.slice(0, cap) : s;
}

const SKIP_LINE_RE = /^(fetching\b|usage:|list available|flags:|available models|-h\b|--help\b|error:|warn:)/i;
const VALID_SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9._:/() -]*$/;

/** Parse `agy models` stdout into validated `CatalogModel[]` (prepends `CLI default`). */
export function parseAgyModelsOutput(stdout: string): CatalogModel[] {
  const models: CatalogModel[] = [];
  const seen = new Set<string>();

  for (const rawLine of stdout.split(/\r?\n/)) {
    const stripped = rawLine.replace(ANSI_RE, '').trim();
    if (!stripped || SKIP_LINE_RE.test(stripped)) continue;

    let id = '';
    let label = '';

    if (stripped.includes('\t')) {
      const parts = stripped.split('\t').map((p) => p.trim()).filter(Boolean);
      if (parts.length >= 2) {
        id = cleanText(parts[0], MAX_ID_LEN);
        label = cleanText(parts.slice(1).join(' '), MAX_LABEL_LEN);
      }
    } else {
      const multiSpace = /^([A-Za-z0-9._:/-]+)\s{2,}(.+)$/.exec(stripped);
      if (multiSpace) {
        id = cleanText(multiSpace[1], MAX_ID_LEN);
        label = cleanText(multiSpace[2], MAX_LABEL_LEN);
      }
    }

    if (!id || !label || !VALID_SLUG_RE.test(id) || id.startsWith('-')) continue;
    if (seen.has(id)) continue;
    seen.add(id);
    models.push({ id, label });
  }

  if (models.length === 0) return [];
  return [{ label: 'CLI default' }, ...models];
}

function readDiskCache(cachePath?: string): CatalogModel[] {
  if (!cachePath || !existsSync(cachePath)) return [];
  try {
    const raw = JSON.parse(readFileSync(cachePath, 'utf8')) as { models?: unknown };
    if (!Array.isArray(raw?.models)) return [];
    const out: CatalogModel[] = [];
    for (const item of raw.models) {
      if (!item || typeof item !== 'object') continue;
      const o = item as { id?: unknown; label?: unknown };
      const label = typeof o.label === 'string' ? cleanText(o.label, MAX_LABEL_LEN) : '';
      if (!label) continue;
      if (typeof o.id === 'string' && o.id.trim()) {
        out.push({ id: cleanText(o.id, MAX_ID_LEN), label });
      } else {
        out.push({ label });
      }
    }
    return out.length > 1 ? out : [];
  } catch {
    return [];
  }
}

function writeDiskCache(cachePath: string | undefined, models: CatalogModel[]): void {
  if (!cachePath || models.length <= 1) return;
  try {
    mkdirSync(dirname(cachePath), { recursive: true });
    writeFileSync(cachePath, JSON.stringify({ fetchedAt: Date.now(), models }, null, 2), 'utf8');
  } catch {
    // Disk cache is best-effort.
  }
}

function runAgyModelsCommand(
  bin: string,
  env: Record<string, string>,
  cwd: string,
  timeoutMs: number
): Promise<string | null> {
  return new Promise((resolve) => {
    const viaShell = process.platform === 'win32' && /\.(cmd|bat)$/i.test(bin);
    let child: ReturnType<typeof spawn> | null = null;
    try {
      child = spawn(viaShell ? `"${bin}"` : bin, ['models'], {
        cwd,
        env,
        shell: viaShell,
        stdio: ['ignore', 'pipe', 'ignore'],
        windowsHide: true
      });
    } catch {
      resolve(null);
      return;
    }

    let settled = false;
    const chunks: Buffer[] = [];
    let totalBytes = 0;

    const finish = (value: string | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (child && child.exitCode === null && child.signalCode === null) {
        try { child.kill(); } catch { /* already gone */ }
      }
      resolve(value);
    };

    const timer = setTimeout(() => finish(null), timeoutMs);
    timer.unref?.();

    child.stdout?.on('data', (chunk: Buffer) => {
      totalBytes += chunk.length;
      if (totalBytes > 512 * 1024) {
        finish(null);
        return;
      }
      chunks.push(chunk);
    });
    child.on('error', () => finish(null));
    child.on('close', (code) => {
      finish(code === 0 ? Buffer.concat(chunks).toString('utf8') : null);
    });
  });
}

/** Probe local `agy models` using the provided proxy-aware environment. Never throws. */
export async function probeLocalAgyModels(opts: {
  bin: string | null;
  env: Record<string, string>;
  cwd: string;
  cachePath?: string;
  force?: boolean;
  timeoutMs?: number;
}): Promise<CatalogModel[]> {
  const now = Date.now();
  if (!opts.force && memCache && now - memCache.at < AGY_CACHE_TTL_MS && memCache.models.length > 1) {
    return memCache.models;
  }
  if (!opts.force && inFlight) {
    return inFlight;
  }

  const job = (async (): Promise<CatalogModel[]> => {
    if (opts.bin) {
      const out = await runAgyModelsCommand(opts.bin, opts.env, opts.cwd, opts.timeoutMs ?? 15_000);
      if (out) {
        const parsed = parseAgyModelsOutput(out);
        if (parsed.length > 1) {
          memCache = { at: Date.now(), models: parsed };
          writeDiskCache(opts.cachePath, parsed);
          return parsed;
        }
      }
    }
    if (memCache && memCache.models.length > 1) return memCache.models;
    const disk = readDiskCache(opts.cachePath);
    if (disk.length > 1) {
      memCache = { at: Date.now(), models: disk };
      return disk;
    }
    return [];
  })().finally(() => {
    if (inFlight === job) inFlight = null;
  });

  inFlight = job;
  return job;
}

/** Test helper to clear the in-memory probe cache. */
export function resetAgyModelsCache(): void {
  memCache = null;
  inFlight = null;
}
