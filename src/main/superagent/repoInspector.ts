/**
 * Deterministic, read-only local repository inspector for Team Presets.
 *
 * Extracts high-signal structural facts (git branch, worktrees, language stacks,
 * top-level dirs, package scripts, monorepo workspaces, auto-detected verify commands,
 * and existing AGENTS.md / CLAUDE.md / README.md hints) in milliseconds with zero tokens.
 *
 * Zero Electron imports. Safe in main and `node:test`.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, join, normalize, resolve } from 'node:path';
import type { RepoProfile } from '../../shared/teamPresets';
import { expandTilde } from '../fs';
import { detectVerifyCommands } from './verifyDelivery';

const IGNORED_DIRS = new Set([
  '.git',
  '.worktrees',
  'node_modules',
  'dist',
  'out',
  'build',
  'target',
  '.next',
  '.nuxt',
  '.turbo',
  '.cache',
  '.venv',
  'venv',
  '__pycache__',
  'coverage',
  '.idea',
  '.vscode'
]);

function readGitBranchFast(repoDir: string): string | undefined {
  const dotGit = join(repoDir, '.git');
  try {
    const st = statSync(dotGit);
    if (st.isDirectory()) {
      const head = readFileSync(join(dotGit, 'HEAD'), 'utf8').trim();
      const m = /^ref:\s*refs\/heads\/(.+)$/.exec(head);
      if (m) return m[1].trim();
    }
  } catch { /* fall through to git CLI */ }
  try {
    const out = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
      cwd: repoDir,
      encoding: 'utf8',
      timeout: 2000,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore']
    }).trim();
    if (out && out !== 'HEAD') return out;
  } catch { /* ignore */ }
  return undefined;
}

function readShortDocSummary(filePath: string, maxChars = 220): string | undefined {
  if (!existsSync(filePath)) return undefined;
  try {
    const raw = readFileSync(filePath, 'utf8').slice(0, 2048);
    const lines = raw
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith('![') && !l.startsWith('<img') && !/^[-=*_]{3,}$/.test(l))
      .map((l) => l.replace(/^#+\s*/, '').replace(/[`*_]+/g, '').trim())
      .filter(Boolean);
    const joined = lines.slice(0, 3).join(' — ').replace(/\s+/g, ' ').trim();
    if (!joined) return undefined;
    return joined.length > maxChars ? `${joined.slice(0, maxChars - 1)}…` : joined;
  } catch {
    return undefined;
  }
}

function extractNodeInfo(repoDir: string): {
  stacks: string[];
  scripts: string[];
  workspaces: string[];
} {
  const stacks = new Set<string>();
  const scripts: string[] = [];
  const workspaces: string[] = [];
  const pkgPath = join(repoDir, 'package.json');
  if (!existsSync(pkgPath)) return { stacks: [], scripts: [], workspaces: [] };
  stacks.add('node');
  try {
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as {
      scripts?: Record<string, unknown>;
      dependencies?: Record<string, unknown>;
      devDependencies?: Record<string, unknown>;
      workspaces?: string[] | { packages?: string[] };
    };
    const deps = { ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) };
    if (deps.typescript || existsSync(join(repoDir, 'tsconfig.json'))) stacks.add('typescript');
    if (deps.electron) stacks.add('electron');
    if (deps.react) stacks.add('react');
    if (deps.next) stacks.add('nextjs');
    if (deps.vue) stacks.add('vue');
    if (deps.svelte) stacks.add('svelte');
    if (deps.vite) stacks.add('vite');
    if (deps.express || deps.fastify || deps.hono || deps['@nestjs/core']) stacks.add('node-backend');

    if (pkg.scripts && typeof pkg.scripts === 'object') {
      for (const k of Object.keys(pkg.scripts)) {
        if (scripts.length >= 16) break;
        scripts.push(k);
      }
    }
    const rawWs = Array.isArray(pkg.workspaces)
      ? pkg.workspaces
      : (pkg.workspaces && typeof pkg.workspaces === 'object' && Array.isArray(pkg.workspaces.packages)
        ? pkg.workspaces.packages
        : []);
    for (const w of rawWs) {
      if (typeof w === 'string' && w.trim()) workspaces.push(w.trim());
    }
    if (workspaces.length > 0 || existsSync(join(repoDir, 'pnpm-workspace.yaml'))) {
      stacks.add('monorepo');
    }
  } catch { /* malformed package.json */ }
  return { stacks: [...stacks], scripts, workspaces };
}

function detectOtherStacks(repoDir: string): string[] {
  const stacks: string[] = [];
  if (existsSync(join(repoDir, 'Cargo.toml'))) stacks.push('rust');
  if (existsSync(join(repoDir, 'go.mod'))) stacks.push('go');
  if (
    existsSync(join(repoDir, 'pyproject.toml'))
    || existsSync(join(repoDir, 'requirements.txt'))
    || existsSync(join(repoDir, 'setup.py'))
  ) {
    stacks.push('python');
  }
  if (existsSync(join(repoDir, 'pom.xml')) || existsSync(join(repoDir, 'build.gradle')) || existsSync(join(repoDir, 'build.gradle.kts'))) {
    stacks.push('java');
  }
  if (existsSync(join(repoDir, 'Dockerfile')) || existsSync(join(repoDir, 'docker-compose.yml')) || existsSync(join(repoDir, 'compose.yaml'))) {
    stacks.push('docker');
  }
  try {
    const entries = readdirSync(repoDir);
    if (entries.some((f) => f.endsWith('.csproj') || f.endsWith('.sln'))) stacks.push('dotnet');
  } catch { /* ignore */ }
  return stacks;
}

/** Inspect a single local path (read-only) and return its structural `RepoProfile`. */
export function inspectLocalRepo(rawPath: string): RepoProfile {
  const expanded = expandTilde(String(rawPath ?? '').trim());
  const abs = expanded ? resolve(expanded) : '';
  const name = abs ? (basename(abs) || abs) : '(empty)';
  if (!abs) {
    return {
      path: '',
      name,
      exists: false,
      isDirectory: false,
      error: 'Empty repository path',
      isGitRepo: false,
      hasWorktrees: false,
      stacks: [],
      packageScripts: [],
      topLevelDirs: [],
      verifyCommands: [],
      hasAgentsMd: false,
      hasClaudeMd: false,
      hasSkillsDir: false
    };
  }

  let st: ReturnType<typeof statSync> | null = null;
  try {
    st = statSync(abs);
  } catch {
    return {
      path: abs,
      name,
      exists: false,
      isDirectory: false,
      error: `Directory not found: ${abs}`,
      isGitRepo: false,
      hasWorktrees: false,
      stacks: [],
      packageScripts: [],
      topLevelDirs: [],
      verifyCommands: [],
      hasAgentsMd: false,
      hasClaudeMd: false,
      hasSkillsDir: false
    };
  }
  if (!st.isDirectory()) {
    return {
      path: abs,
      name,
      exists: true,
      isDirectory: false,
      error: `Path is not a directory: ${abs}`,
      isGitRepo: false,
      hasWorktrees: false,
      stacks: [],
      packageScripts: [],
      topLevelDirs: [],
      verifyCommands: [],
      hasAgentsMd: false,
      hasClaudeMd: false,
      hasSkillsDir: false
    };
  }

  const isGitRepo = existsSync(join(abs, '.git'));
  const defaultBranch = isGitRepo ? readGitBranchFast(abs) : undefined;
  const hasWorktrees = existsSync(join(abs, '.worktrees'));

  const nodeInfo = extractNodeInfo(abs);
  const otherStacks = detectOtherStacks(abs);
  const stacks = Array.from(new Set([...nodeInfo.stacks, ...otherStacks]));

  const topLevelDirs: string[] = [];
  try {
    const ents = readdirSync(abs, { withFileTypes: true });
    for (const e of ents) {
      if (!e.isDirectory()) continue;
      if (IGNORED_DIRS.has(e.name) || e.name.startsWith('.')) continue;
      topLevelDirs.push(e.name);
      if (topLevelDirs.length >= 16) break;
    }
  } catch { /* ignore */ }

  const verifyCommands = detectVerifyCommands(abs);
  const hasAgentsMd = existsSync(join(abs, 'AGENTS.md'));
  const hasClaudeMd = existsSync(join(abs, 'CLAUDE.md'));
  const hasSkillsDir = existsSync(join(abs, '.claude', 'skills'));
  const readmeSummary = readShortDocSummary(join(abs, 'README.md'))
    ?? readShortDocSummary(join(abs, 'AGENTS.md'));

  return {
    path: abs,
    name,
    exists: true,
    isDirectory: true,
    isGitRepo,
    ...(defaultBranch ? { defaultBranch } : {}),
    hasWorktrees,
    stacks,
    packageScripts: nodeInfo.scripts,
    topLevelDirs,
    verifyCommands,
    hasAgentsMd,
    hasClaudeMd,
    hasSkillsDir,
    ...(readmeSummary ? { readmeSummary } : {}),
    ...(nodeInfo.workspaces.length > 0 ? { workspaces: nodeInfo.workspaces } : {})
  };
}

/** Deduplicate and inspect 1..N local repository paths in order. */
export function inspectLocalRepos(rawPaths: readonly string[]): RepoProfile[] {
  const seen = new Set<string>();
  const out: RepoProfile[] = [];
  for (const raw of rawPaths) {
    const trimmed = String(raw ?? '').trim();
    if (!trimmed) continue;
    const expanded = expandTilde(trimmed);
    const abs = resolve(expanded);
    const normKey = process.platform === 'win32' ? normalize(abs).toLowerCase() : normalize(abs);
    if (seen.has(normKey)) continue;
    seen.add(normKey);
    out.push(inspectLocalRepo(abs));
  }
  return out;
}
