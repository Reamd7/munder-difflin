/**
 * Built-in Team Presets (e.g. Agentic SDLC) and deterministic brief compiler for
 * the Ephemeral Team Provisioner Architect.
 *
 * Architecture:
 *   Template (role topology, SDLC/RSI invariants, worktree & verify rules)
 *   + 1..N target local repository profiles
 *   + Ephemeral Architect running on God's launch command (isolated terminal, zero God pollution)
 *   = ONE cohesive single-department, multi-repo Agentic SDLC team (all members launched live).
 *
 * Zero Electron / Node fs / React imports. Safe in main, preload, renderer, and `node:test`.
 */

import type { HiveDepartment } from './orgHierarchy';

export type TeamPresetTierId = 'lightweight' | 'standard';

export interface RepoProfile {
  path: string;
  name: string;
  exists: boolean;
  isDirectory: boolean;
  error?: string;
  isGitRepo: boolean;
  defaultBranch?: string;
  hasWorktrees: boolean;
  stacks: string[];
  packageScripts: string[];
  topLevelDirs: string[];
  verifyCommands: string[];
  hasAgentsMd: boolean;
  hasClaudeMd: boolean;
  hasSkillsDir: boolean;
  readmeSummary?: string;
  workspaces?: string[];
}

export interface TeamPresetRoleBlueprint {
  key: string;
  title: string;
  tier: 'lead' | 'member';
  isolate: boolean;
  cardinality: 'one' | 'per-repo-or-module' | 'optional';
  summary: string;
  responsibilities: string[];
  capabilities: string[];
  rsiRole?: boolean;
}

export interface TeamPresetTierSpec {
  id: TeamPresetTierId;
  labelKey: string;
  fallbackLabel: string;
  descriptionKey: string;
  fallbackDescription: string;
  recommendedSize: string;
  roles: TeamPresetRoleBlueprint[];
}

export interface TeamPresetDefinition {
  id: string;
  nameKey: string;
  fallbackName: string;
  taglineKey: string;
  fallbackTagline: string;
  descriptionKey: string;
  fallbackDescription: string;
  supportsMultiRepo: boolean;
  supportsRsi: boolean;
  tiers: TeamPresetTierSpec[];
}

export interface TeamProvisionRequest {
  presetId: string;
  tier: TeamPresetTierId;
  repoPaths: string[];
  departmentName?: string;
  goal?: string;
  includeRsiSteward?: boolean;
  memberProvider?: string;
  memberModel?: string;
}

export interface TeamProvisionResult {
  ok: boolean;
  architectId?: string;
  architectName?: string;
  provider?: string;
  model?: string;
  command?: string;
  repoProfiles?: RepoProfile[];
  error?: string;
}

export const AGENTIC_SDLC_PRESET_ID = 'agentic-sdlc';

export const TEAM_PRESETS: readonly TeamPresetDefinition[] = [
  {
    id: AGENTIC_SDLC_PRESET_ID,
    nameKey: 'teamPresets.agenticSdlc.name',
    fallbackName: 'Agentic SDLC',
    taglineKey: 'teamPresets.agenticSdlc.tagline',
    fallbackTagline: 'Spec-Driven · Worktree Parallel · Verify-on-Stop · Compound RSI',
    descriptionKey: 'teamPresets.agenticSdlc.description',
    fallbackDescription:
      'Provisions one unified engineering department across 1..N local repositories with isolated Git worktrees per builder, independent verification (Author != Verifier), and a Tier-1 Compound RSI loop via Managed Skills.',
    supportsMultiRepo: true,
    supportsRsi: true,
    tiers: [
      {
        id: 'lightweight',
        labelKey: 'teamPresets.tiers.lightweight.label',
        fallbackLabel: 'Lightweight Pod (3+)',
        descriptionKey: 'teamPresets.tiers.lightweight.description',
        fallbackDescription:
          'Fast, low-overhead pod: 1 Delivery Lead + 1..N Builders (isolated worktrees) + 1 Independent Verifier / Compound RSI.',
        recommendedSize: '3–4 agents',
        roles: [
          {
            key: 'delivery-lead',
            title: 'SDLC Delivery Lead',
            tier: 'lead',
            isolate: false,
            cardinality: 'one',
            summary: 'Owns Spec-Driven planning (Explore -> Plan), cross-repo contracts, task breakdown, merge ordering, and sign-off.',
            responsibilities: [
              'Decompose epics into small, testable, non-overlapping sub-tasks across all target repositories.',
              'Enforce Explore -> Plan -> Code discipline and prevent hotspot file collisions across parallel worktrees.',
              'Coordinate cross-repo contracts, sequential merging, and escalate global architecture decisions to God.'
            ],
            capabilities: ['spec-planning', 'architecture', 'cross-repo-coordination', 'merge-orchestration']
          },
          {
            key: 'builder',
            title: 'Worktree Builder',
            tier: 'member',
            isolate: true,
            cardinality: 'per-repo-or-module',
            summary: 'Implements changes inside an isolated Git worktree with mandatory local verification before reporting ready.',
            responsibilities: [
              'Work strictly inside assigned repository/module writeScopes in an isolated Git worktree.',
              'Run deterministic build, typecheck, and test commands (never masking failures with `|| true` or pipes).',
              'Deliver atomic, reviewable diffs and iterate quickly on Verify-on-Stop or Reviewer feedback.'
            ],
            capabilities: ['implementation', 'worktree-isolation', 'tdd', 'debugging']
          },
          {
            key: 'verifier-rsi',
            title: 'Verifier & Compound RSI',
            tier: 'member',
            isolate: false,
            cardinality: 'one',
            summary: 'Independent reviewer (Author != Verifier) who runs edge-case checks and distills failure traces into Managed Skills.',
            responsibilities: [
              'Independently review Builder diffs for logic flaws, regressions, security issues, and architectural drift.',
              'Verify real behavior beyond brittle unit tests; guard against reward hacking and shell masking.',
              'Run Tier-1 Compound RSI (zero-invasion): distill recurring bounces, failure traces, and repo conventions via `md-work skill propose` and external hive memory without mutating user repo `AGENTS.md` unless explicitly approved via PR.'
            ],
            capabilities: ['code-review', 'verification', 'regression-testing', 'compound-rsi', 'skill-proposals'],
            rsiRole: true
          }
        ]
      },
      {
        id: 'standard',
        labelKey: 'teamPresets.tiers.standard.label',
        fallbackLabel: 'Standard Multi-Module Team (5+)',
        descriptionKey: 'teamPresets.tiers.standard.description',
        fallbackDescription:
          'Full industrial Agentic SDLC department: 1 Delivery Lead + repo/module-scoped Worktree Builders + dedicated Independent Verifier/Reviewer + Harness & Compound RSI Steward.',
        recommendedSize: '5–7 agents',
        roles: [
          {
            key: 'delivery-lead',
            title: 'SDLC Delivery Lead',
            tier: 'lead',
            isolate: false,
            cardinality: 'one',
            summary: 'Spec Architect & Department Router governing all target repositories, task DAGs, and delivery quality.',
            responsibilities: [
              'Own living specifications, cross-repo API/schema contracts, and acceptance criteria across all linked repositories.',
              'Assign non-overlapping writeScopes to Builders and orchestrate sequential integration/merging.',
              'Gate delivery quality and report concise milestone digests to God.'
            ],
            capabilities: ['spec-planning', 'architecture', 'cross-repo-coordination', 'delivery-governance']
          },
          {
            key: 'builder',
            title: 'Repo / Module Builder',
            tier: 'member',
            isolate: true,
            cardinality: 'per-repo-or-module',
            summary: 'Dedicated worktree-isolated implementer per repository (when N > 1) or per non-overlapping subsystem (when N = 1).',
            responsibilities: [
              'Own implementation and unit/integration tests inside assigned repository and writeScopes.',
              'Keep PRs/diffs small and atomic; run deterministic local verification before reporting ready.',
              'Avoid editing shared hotspot files without Lead coordination.'
            ],
            capabilities: ['implementation', 'worktree-isolation', 'tdd', 'refactoring']
          },
          {
            key: 'verifier-reviewer',
            title: 'Independent Verifier & Reviewer',
            tier: 'member',
            isolate: false,
            cardinality: 'one',
            summary: 'Dedicated Author != Verifier gatekeeper performing first-pass code review, integration verification, and security checks.',
            responsibilities: [
              'Review every Builder deliverable across all department repos for subtle bugs, security/injection risks, and contract mismatches.',
              'Execute cross-repo/integration verification and reject brittle tests that only assert broken behavior.',
              'Report structured, actionable failure traces (ASI) back to Builders and Lead.'
            ],
            capabilities: ['code-review', 'integration-testing', 'security-audit', 'verification']
          },
          {
            key: 'harness-rsi-steward',
            title: 'Harness & Compound RSI Steward',
            tier: 'member',
            isolate: false,
            cardinality: 'optional',
            summary: 'Maintains externalized harness rules, verification checks, and runs continuous zero-invasion Compound RSI into Managed Skills.',
            responsibilities: [
              'Audit existing repo docs and verification commands read-only; maintain externalized harness rules and managed skills in hive without silently modifying user repo `AGENTS.md` (only propose a PR if explicitly requested).',
              'Analyze recurring Verify-on-Stop bounces and review rejections (ReasoningBank failure-memory discipline) to propose reusable skills via `md-work skill propose`.',
              'Prevent architectural drift and propose bounded harness improvements without modifying production feature code unilaterally.'
            ],
            capabilities: ['harness-engineering', 'context-engineering', 'compound-rsi', 'skill-proposals', 'lint-guardrails'],
            rsiRole: true
          }
        ]
      }
    ]
  }
];

export function findTeamPreset(presetId: string): TeamPresetDefinition | undefined {
  return TEAM_PRESETS.find((p) => p.id === presetId);
}

export function findTeamPresetTier(
  preset: TeamPresetDefinition,
  tierId: string
): TeamPresetTierSpec | undefined {
  return preset.tiers.find((t) => t.id === tierId);
}

function formatRepoProfileBlock(p: RepoProfile, idx: number): string {
  const lines: string[] = [
    `### Target Repo #${idx + 1}: ${p.name}`,
    `- Absolute Path: \`${p.path}\``,
    `- Git: ${p.isGitRepo ? `yes (branch: \`${p.defaultBranch ?? 'unknown'}\`, existing .worktrees: ${p.hasWorktrees ? 'yes' : 'no'})` : 'no (plain directory — do NOT pass --isolate for non-git dirs)'}`
  ];
  if (p.stacks.length > 0) lines.push(`- Detected Stacks: ${p.stacks.join(', ')}`);
  if (p.topLevelDirs.length > 0) lines.push(`- Top-Level Dirs: ${p.topLevelDirs.join(', ')}`);
  if (p.workspaces && p.workspaces.length > 0) lines.push(`- Workspaces: ${p.workspaces.join(', ')}`);
  if (p.packageScripts.length > 0) lines.push(`- Package Scripts: ${p.packageScripts.join(', ')}`);
  if (p.verifyCommands.length > 0) {
    lines.push(`- Auto-Detected Verify Commands: ${p.verifyCommands.map((c) => `\`${c}\``).join(', ')}`);
  } else {
    lines.push(`- Auto-Detected Verify Commands: (none auto-detected — inspect repo build/test config)`);
  }
  const docFlags = [
    p.hasAgentsMd ? 'AGENTS.md' : null,
    p.hasClaudeMd ? 'CLAUDE.md' : null,
    p.hasSkillsDir ? '.claude/skills/' : null
  ].filter(Boolean);
  lines.push(`- Existing Agent Docs: ${docFlags.length > 0 ? docFlags.join(', ') : 'none'}`);
  if (p.readmeSummary) lines.push(`- README Summary: ${p.readmeSummary}`);
  return lines.join('\n');
}

export interface BuildArchitectBriefArgs {
  preset: TeamPresetDefinition;
  tier: TeamPresetTierSpec;
  repoProfiles: readonly RepoProfile[];
  departmentName?: string;
  goal?: string;
  includeRsiSteward: boolean;
  memberProvider?: string;
  memberModel?: string;
  existingDepartments: readonly Pick<HiveDepartment, 'id' | 'name'>[];
  existingAgentIds: readonly string[];
  godId: string;
}

/**
 * Compile a deterministic, high-signal engineering brief for the Ephemeral Team Architect.
 * The Architect runs in its own isolated terminal (using God's launch command) with
 * temporary scoped provisioning permissions, explores the 1..N target repos, provisions
 * ONE cohesive multi-repo department with live permanent agents, notifies God once, and exits.
 */
export function buildTeamProvisioningBrief(args: BuildArchitectBriefArgs): string {
  const {
    preset,
    tier,
    repoProfiles,
    departmentName,
    goal,
    includeRsiSteward,
    memberProvider,
    memberModel,
    existingDepartments,
    existingAgentIds,
    godId
  } = args;

  const repoPathsJson = JSON.stringify(repoProfiles.map((r) => r.path));
  const primaryRepo = repoProfiles[0];
  const isMultiRepo = repoProfiles.length > 1;
  const activeRoles = tier.roles.filter((r) => {
    if (r.cardinality === 'optional' && r.rsiRole && !includeRsiSteward) return false;
    return true;
  });

  const roleLines = activeRoles.map((r, i) => {
    const reqs = r.responsibilities.map((x) => `    - ${x}`).join('\n');
    return `${i + 1}. **${r.title}** (\`tier: ${r.tier}\`, \`isolate: ${r.isolate ? 'true (when git repo)' : 'false'}\`, cardinality: \`${r.cardinality}\`)\n   - Summary: ${r.summary}\n   - Capabilities: \`${r.capabilities.join(',')}\`\n${reqs}`;
  }).join('\n');

  const existingDeptStr = existingDepartments.length > 0
    ? existingDepartments.map((d) => `${d.id} ("${d.name}")`).join(', ')
    : '(none)';
  const existingAgentStr = existingAgentIds.length > 0
    ? existingAgentIds.slice(0, 60).join(', ') + (existingAgentIds.length > 60 ? ` (+${existingAgentIds.length - 60} more)` : '')
    : '(none)';

  const memberEngineHint = memberProvider || memberModel
    ? `Pass ${[
        memberProvider ? `--provider ${memberProvider}` : '',
        memberModel ? `--model ${memberModel}` : ''
      ].filter(Boolean).join(' ')} on EVERY \`md-work hire\` call for this team.`
    : 'Leave `--provider` and `--model` omitted on `md-work hire` so members inherit the workspace default engine and model cleanly.';

  const builderSizingRule = tier.id === 'lightweight'
    ? (isMultiRepo
      ? `Target repos = ${repoProfiles.length} (Lightweight Pod). Keep total team lean (typically 1 Lead + ${Math.min(repoProfiles.length, 3)} Builder(s) covering the ${repoProfiles.length} repos + 1 Verifier/RSI = ${Math.min(repoProfiles.length, 3) + 2} agents). Assign each Builder to a concrete target repo path with \`--isolate\` (if git repo); if two repos are tiny/tightly coupled, one Builder may own a primary repo and coordinate the secondary repo.`
      : `Target repos = 1 (Lightweight Pod). Create exactly 3 permanent agents: 1 Delivery Lead + 1 Full-Stack Builder (\`--isolate\` if git repo) + 1 Independent Verifier & Compound RSI.`)
    : (isMultiRepo
      ? `Target repos = ${repoProfiles.length} (Standard Multi-Module Team). Create 1 Delivery Lead + 1 dedicated Worktree Builder per repository (or per major subsystem if a repo is a large monorepo, keeping total Builders <= ${Math.max(repoProfiles.length, 4)}) + 1 dedicated Independent Verifier & Reviewer${includeRsiSteward ? ' + 1 Harness & Compound RSI Steward' : ''}.`
      : `Target repos = 1 (Standard Multi-Module Team). Inspect the repository layout and split into 2–3 non-overlapping subsystem Builders (e.g., backend/main vs frontend/renderer vs core/shared, each with explicit non-overlapping \`writeScopes\` and \`--isolate\` if git repo) + 1 Delivery Lead + 1 dedicated Independent Verifier & Reviewer${includeRsiSteward ? ' + 1 Harness & Compound RSI Steward' : ''}.`);

  const sections: string[] = [
    `# [TEAM ARCHITECT MISSION] Provision "${preset.fallbackName}" (${tier.fallbackLabel})`,
    '',
    'You are an **Ephemeral Team Architect** running in an isolated terminal (using the orchestrator engine) so that deep repository exploration does NOT pollute the main God agent context.',
    'Your ONLY job is to inspect the target local repository/repositories below, tailor and provision **ONE unified multi-repo department** and its permanent team members via `node "$MD_WORK_CLI"`, launch every member live, send ONE concise handover summary to God, and exit cleanly.',
    '',
    '## Hard Guardrails (MUST OBEY)',
    '- **SINGLE DEPARTMENT ONLY**: Create **EXACTLY ONE** department covering ALL target repositories below. Even when N > 1 repos are listed, they belong to ONE cohesive department whose members operate across those repos in parallel Git worktrees.',
    '- **ZERO REPO EDITS**: Do NOT modify, create, or commit any files inside the target repositories during provisioning. Read-only exploration only.',
    '- **NEVER DELETE EXISTING ORG STATE**: Never delete or modify pre-existing departments or pre-existing unrelated agents.',
    '- **LAUNCH EVERYONE LIVE**: Every hired member via `md-work hire` launches immediately on the office floor. Give each member a crisp, repo-tailored `--standing-goal` and a safe, read-only onboarding `--task` (baseline audit / readiness check — never speculative feature coding).',
    '- **AUTHOR != VERIFIER**: Builders write code in isolated worktrees; the Verifier/Reviewer is always a separate permanent agent.',
    `- **ID COLLISION SAFETY**: Choose clean, descriptive lowercase kebab-case IDs (e.g. \`<dept-slug>-lead\`, \`<dept-slug>-<module>-dev\`, \`<dept-slug>-verifier\`) that do NOT collide with existing IDs.`,
    '',
    '## User Inputs',
    `- Preset: \`${preset.id}\` (${preset.fallbackName})`,
    `- Tier: \`${tier.id}\` (${tier.fallbackLabel} · target ${tier.recommendedSize})`,
    `- Compound RSI / Harness Steward: ${includeRsiSteward ? 'ENABLED' : 'DISABLED (keep basic verification discipline only)'}`,
    `- Requested Department Name: ${departmentName?.trim() ? `"${departmentName.trim()}"` : '(auto-name clearly from the target repos & goal)'}`,
    `- Team Goal / Context: ${goal?.trim() ? goal.trim() : '(derive a concrete cross-repo engineering charter from the repositories)'}`,
    `- Member Engine Policy: ${memberEngineHint}`,
    '',
    '## Target Local Repositories (1..N)',
    ...repoProfiles.map((p, idx) => formatRepoProfileBlock(p, idx)),
    '',
    '## Preset Role Topology & Sizing Rule',
    builderSizingRule,
    '',
    roleLines,
    '',
    '## Existing Floor State (Avoid ID Collisions)',
    `- Existing Departments: ${existingDeptStr}`,
    `- Existing Agent IDs: ${existingAgentStr}`,
    `- Root Orchestrator (God) ID: \`${godId}\``,
    '',
    '## Exact Provisioning Sequence (Execute Step by Step)',
    '',
    '### Step 1 — Fast, Targeted Repo Recon (Read-Only)',
    '- Inspect each target repo briefly (package manifests, directory structure, existing `AGENTS.md`/`CLAUDE.md`, test/build setup, and cross-repo dependencies if N > 1) so every role, `writeScopes`, `standingGoal`, and `initialTask` is genuinely tailored to these exact codebases.',
    '- Keep recon crisp and focused — do not read entire large repositories.',
    '',
    '### Step 2 — Create the Single Multi-Repo Department',
    'Run ONE `md-work org dept create` command (do NOT pass `--lead` yet because the Lead agent does not exist yet):',
    '```bash',
    `node "$MD_WORK_CLI" org dept create \\`,
    `  --id "<dept-slug>" \\`,
    `  --name "<Department Name>" \\`,
    `  --description "<Concise multi-repo SDLC charter & cross-repo workflow>" \\`,
    `  --repos-json '${repoPathsJson.replace(/'/g, "'\\''")}' \\`,
    ...(repoProfiles.length === 1 ? [`  --repo "${primaryRepo.path}" \\`] : []),
    `  --preset "${preset.id}" \\`,
    `  --preset-tier "${tier.id}" \\`,
    ...(primaryRepo.defaultBranch ? [`  --branch "${primaryRepo.defaultBranch}" \\`] : []),
    `  --prefix "<short-prefix>-" \\`,
    `  --write-scopes "<comma-separated top-level scopes>"`,
    '```',
    '',
    '### Step 3 — Hire & Bind the Delivery Lead',
    '1. Hire the Lead (no `--isolate` needed; set `--cwd` to the primary repo):',
    '```bash',
    `node "$MD_WORK_CLI" hire \\`,
    `  --id "<dept-slug>-lead" \\`,
    `  --name "<Lead Display Name>" \\`,
    `  --role "<Tailored SDLC Delivery Lead role naming the target repo(s)>" \\`,
    `  --cwd "${primaryRepo.path}" \\`,
    `  --department "<dept-slug>" \\`,
    `  --parent "${godId}" \\`,
    `  --tier lead \\`,
    `  --capabilities "spec-planning,architecture,cross-repo-coordination,merge-orchestration" \\`,
    `  --standing-goal "<Specific standing goal covering Explore->Plan->Code, cross-repo contracts, all target repo paths, Verify-on-Stop & sequential merge rules>" \\`,
    `  --task "<Concrete onboarding task: inspect linked repos, introduce yourself to your new team members, map cross-repo contracts and readiness baseline, report status to ${godId}>"`,
    '```',
    '2. Bind the newly hired Lead to the department:',
    '```bash',
    `node "$MD_WORK_CLI" org dept update --id "<dept-slug>" --lead "<dept-slug>-lead"`,
    '```',
    '',
    '### Step 4 — Hire & Launch All Department Members',
    'For EACH Builder, Verifier/Reviewer, and (if enabled) Harness/RSI Steward, run `node "$MD_WORK_CLI" hire`:',
    '- Always pass `--department "<dept-slug>" --parent "<dept-slug>-lead" --tier member`.',
    '- Pass `--cwd "<exact target repo absolute path>"` matching that member\'s primary repository.',
    '- For every **Builder** whose `--cwd` is a Git repository (`Git: yes`), ALWAYS pass `--isolate` so each Builder gets a physically isolated Git worktree.',
    '- Never pass `--isolate` for non-git directories or read-only Verifier/Steward roles unless they need an isolated scratch worktree.',
    '- Encode concrete, project-specific details in `--standing-goal`: exact repo path(s), exclusive `writeScopes`, exact verify commands (forbidding `|| true` or piped exit masking), and for RSI-enabled roles, instruct them to distill recurring bounces/review lessons via `node "$MD_WORK_CLI" skill propose`.',
    '- Give each member a safe, concrete onboarding `--task` (e.g., verify baseline build/test commands in their worktree, audit repo conventions/docs, and report readiness to `<dept-slug>-lead`).',
    '',
    '### Step 5 — Verify Org State & Hand Over to God',
    '1. Run `node "$MD_WORK_CLI" org list` and confirm the department, `leadId`, and every member are live and properly linked.',
    `2. Send ONE concise handover summary to \`${godId}\` via:`,
    '```bash',
    `node "$MD_WORK_CLI" mail send --to "${godId}" --act done --subject "[Team Provisioned] <Department Name>" --body "<Summary: dept id, target repos, lead id, member ids/roles/worktrees, verify commands, and any repo doc/harness gaps noticed>"`,
    '```',
    '3. After sending the handover mail, stop and conclude cleanly (this releases your temporary architect terminal).'
  ];

  return sections.join('\n');
}
