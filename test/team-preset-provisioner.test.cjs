'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('./load-ts.cjs');

const {
  buildLeadPromptLines,
  validateDepartments
} = loadTs('src/shared/orgHierarchy.ts');
const {
  AGENTIC_SDLC_PRESET_ID,
  TEAM_PRESETS,
  buildTeamProvisioningBrief,
  findTeamPreset,
  findTeamPresetTier
} = loadTs('src/shared/teamPresets.ts');
const {
  inspectLocalRepo,
  inspectLocalRepos
} = loadTs('src/main/superagent/repoInspector.ts');
const {
  executeTeamPresetLaunch,
  resolveGodProvisionerLaunch
} = loadTs('src/main/superagent/teamProvisioner.ts');
const { executeOrgDepartmentOp } = loadTs('src/main/superagent/orgControl.ts');
const { SuperAgentRuntime } = loadTs('src/main/superagent/runtime.ts');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('validateDepartments and buildLeadPromptLines support multi-repo repoPaths and preset metadata', () => {
  const res = validateDepartments([
    {
      id: 'sdlc-core',
      name: 'SDLC Core',
      description: 'Cross-repo API + Web team',
      repoPaths: ['/repos/api', '/repos/web', '/repos/api'],
      presetId: 'agentic-sdlc',
      presetTier: 'standard'
    }
  ]);
  assert.equal(res.ok, true);
  assert.deepEqual(res.departments[0].repoPaths, ['/repos/api', '/repos/web']);
  assert.equal(res.departments[0].presetId, 'agentic-sdlc');
  assert.equal(res.departments[0].presetTier, 'standard');

  const lines = buildLeadPromptLines({
    agent: { id: 'sdlc-lead', name: 'Lead', tier: 'lead', departmentId: 'sdlc-core', parentId: 'god' },
    departments: [{ ...res.departments[0], leadId: 'sdlc-lead' }]
  });
  const scopeLine = lines.find((l) => l.includes('Department scope:'));
  assert.ok(scopeLine && scopeLine.includes('repos=/repos/api, /repos/web'));

  const bad = validateDepartments([{ id: 'x', name: 'X', repoPaths: 'not-an-array' }]);
  assert.equal(bad.ok, false);
});

test('executeOrgDepartmentOp creates, updates, and clears repoPaths & preset fields', () => {
  let savedDepts = [];
  const deps = {
    isHiveEnabled: () => true,
    getRegistry: () => ({ godId: 'god', departments: savedDepts, agents: { god: { id: 'god', name: 'Michael', isGod: true } } }),
    saveDepartments: (next) => { savedDepts = next; return { ok: true }; },
    setAgentOrg: () => ({ ok: true })
  };

  const created = executeOrgDepartmentOp({
    action: 'create',
    id: 'platform-sdlc',
    name: 'Platform SDLC',
    repoPaths: ['/tmp/repo-a', '/tmp/repo-b'],
    presetId: 'agentic-sdlc',
    presetTier: 'lightweight'
  }, deps);
  assert.equal(created.ok, true);
  assert.deepEqual(created.department.repoPaths, ['/tmp/repo-a', '/tmp/repo-b']);
  assert.equal(created.department.presetId, 'agentic-sdlc');
  assert.equal(created.department.presetTier, 'lightweight');

  const cleared = executeOrgDepartmentOp({
    action: 'update',
    id: 'platform-sdlc',
    repoPaths: null
  }, deps);
  assert.equal(cleared.ok, true);
  assert.equal(cleared.department.repoPaths, undefined);
});

test('inspectLocalRepos extracts git branch, stacks, verifyCommands, docs, and deduplicates paths', () => {
  const root = makeTempDir('md-repo-inspect-');
  try {
    const repoA = path.join(root, 'web-app');
    fs.mkdirSync(path.join(repoA, '.git'), { recursive: true });
    fs.writeFileSync(path.join(repoA, '.git', 'HEAD'), 'ref: refs/heads/develop\n', 'utf8');
    fs.mkdirSync(path.join(repoA, 'src'), { recursive: true });
    fs.mkdirSync(path.join(repoA, '.worktrees'), { recursive: true });
    fs.writeFileSync(
      path.join(repoA, 'package.json'),
      JSON.stringify({
        name: 'web-app',
        scripts: { typecheck: 'tsc --noEmit', test: 'node --test', build: 'vite build' },
        dependencies: { react: '^18.0.0' },
        devDependencies: { typescript: '^5.6.0', vite: '^5.0.0' }
      }),
      'utf8'
    );
    fs.writeFileSync(path.join(repoA, 'AGENTS.md'), '# Agents\nUse npm run typecheck.\n', 'utf8');
    fs.writeFileSync(path.join(repoA, 'README.md'), '# Web App\nFrontend client for checkout.\n', 'utf8');

    const repoB = path.join(root, 'rust-worker');
    fs.mkdirSync(repoB, { recursive: true });
    fs.writeFileSync(path.join(repoB, 'Cargo.toml'), '[package]\nname = "rust-worker"\n', 'utf8');

    const profiles = inspectLocalRepos([repoA, repoA, repoB]);
    assert.equal(profiles.length, 2);

    const pA = profiles[0];
    assert.equal(pA.exists, true);
    assert.equal(pA.isDirectory, true);
    assert.equal(pA.isGitRepo, true);
    assert.equal(pA.defaultBranch, 'develop');
    assert.equal(pA.hasWorktrees, true);
    assert.ok(pA.stacks.includes('node'));
    assert.ok(pA.stacks.includes('typescript'));
    assert.ok(pA.stacks.includes('react'));
    assert.deepEqual(pA.verifyCommands, ['npm run typecheck', 'npm test']);
    assert.equal(pA.hasAgentsMd, true);
    assert.ok(pA.topLevelDirs.includes('src'));
    assert.ok(pA.readmeSummary && pA.readmeSummary.includes('Frontend client'));

    const pB = profiles[1];
    assert.equal(pB.exists, true);
    assert.equal(pB.isGitRepo, false);
    assert.ok(pB.stacks.includes('rust'));
    assert.deepEqual(pB.verifyCommands, ['cargo check']);

    const missing = inspectLocalRepo(path.join(root, 'does-not-exist'));
    assert.equal(missing.exists, false);
    assert.match(missing.error, /not found/i);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('buildTeamProvisioningBrief compiles single-dept multi-repo SDLC + RSI brief cleanly', () => {
  const preset = findTeamPreset(AGENTIC_SDLC_PRESET_ID);
  assert.ok(preset);
  assert.equal(TEAM_PRESETS.length >= 1, true);
  const standardTier = findTeamPresetTier(preset, 'standard');
  assert.ok(standardTier);

  const brief = buildTeamProvisioningBrief({
    preset,
    tier: standardTier,
    repoProfiles: [
      {
        path: '/work/api',
        name: 'api',
        exists: true,
        isDirectory: true,
        isGitRepo: true,
        defaultBranch: 'main',
        hasWorktrees: false,
        stacks: ['node', 'typescript'],
        packageScripts: ['test', 'typecheck'],
        topLevelDirs: ['src'],
        verifyCommands: ['npm run typecheck', 'npm test'],
        hasAgentsMd: true,
        hasClaudeMd: false,
        hasSkillsDir: false
      },
      {
        path: '/work/web',
        name: 'web',
        exists: true,
        isDirectory: true,
        isGitRepo: true,
        defaultBranch: 'main',
        hasWorktrees: false,
        stacks: ['react', 'vite'],
        packageScripts: ['build'],
        topLevelDirs: ['src'],
        verifyCommands: [],
        hasAgentsMd: false,
        hasClaudeMd: false,
        hasSkillsDir: false
      }
    ],
    departmentName: 'Commerce Pod',
    goal: 'Ship checkout v2 across API and Web',
    includeRsiSteward: true,
    memberProvider: 'codex',
    memberModel: 'gpt-5.4',
    existingDepartments: [{ id: 'ops', name: 'Ops' }],
    existingAgentIds: ['god', 'ops-lead'],
    godId: 'god'
  });

  assert.match(brief, /SINGLE DEPARTMENT ONLY/);
  assert.match(brief, /--repos-json '\["\/work\/api","\/work\/web"\]'/);
  assert.match(brief, /--preset "agentic-sdlc"/);
  assert.match(brief, /--preset-tier "standard"/);
  assert.match(brief, /--provider codex --model gpt-5\.4/);
  assert.match(brief, /Harness & Compound RSI Steward/);
  assert.match(brief, /md-work skill propose/);
  assert.match(brief, /ops \("Ops"\)/);

  const briefNoRsi = buildTeamProvisioningBrief({
    preset,
    tier: standardTier,
    repoProfiles: [{
      path: '/work/api', name: 'api', exists: true, isDirectory: true, isGitRepo: true,
      hasWorktrees: false, stacks: ['node'], packageScripts: [], topLevelDirs: [], verifyCommands: [],
      hasAgentsMd: false, hasClaudeMd: false, hasSkillsDir: false
    }],
    includeRsiSteward: false,
    existingDepartments: [],
    existingAgentIds: ['god'],
    godId: 'god'
  });
  assert.doesNotMatch(briefNoRsi, /Harness & Compound RSI Steward/);
});

test('resolveGodProvisionerLaunch mirrors God command/provider/model and guards stale conflicts', () => {
  const claudeLaunch = resolveGodProvisionerLaunch({
    godProvider: 'claude',
    godModel: 'claude-opus-5-5',
    godCommand: 'claude --effort high',
    autoMode: true
  });
  assert.equal(claudeLaunch.provider, 'claude');
  assert.equal(claudeLaunch.bin, 'claude');
  assert.ok(claudeLaunch.args.includes('--effort'));
  assert.ok(claudeLaunch.args.includes('--model'));
  assert.ok(claudeLaunch.args.includes('claude-opus-5-5'));

  // Stale claude godCommand is ignored when godProvider switched to codex
  const codexLaunch = resolveGodProvisionerLaunch({
    godProvider: 'codex',
    godModel: 'gpt-5.4',
    godCommand: 'claude --effort high',
    autoMode: true
  });
  assert.equal(codexLaunch.provider, 'codex');
  assert.equal(codexLaunch.bin, 'codex');
  assert.ok(codexLaunch.args.includes('--model'));
  assert.ok(codexLaunch.args.includes('gpt-5.4'));
});

test('executeTeamPresetLaunch grants scoped provisioner auth, spawns with God command, and revokes fail-closed on error', async () => {
  const root = makeTempDir('md-prov-launch-');
  const repoDir = path.join(root, 'demo-repo');
  fs.mkdirSync(path.join(repoDir, '.git'), { recursive: true });
  fs.writeFileSync(path.join(repoDir, '.git', 'HEAD'), 'ref: refs/heads/main\n', 'utf8');

  try {
    const activeProvisioners = new Set();
    let spawnedOpts = null;
    let delivered = null;
    let liveRegistered = null;

    const okRes = await executeTeamPresetLaunch(
      {
        presetId: AGENTIC_SDLC_PRESET_ID,
        tier: 'lightweight',
        repoPaths: [repoDir],
        departmentName: 'Demo SDLC',
        includeRsiSteward: true
      },
      {
        isHiveEnabled: () => true,
        isOrchestratorHireAllowed: () => true,
        getGodLaunchConfig: () => ({
          godProvider: 'codex',
          godModel: 'gpt-5.4',
          autoMode: true
        }),
        getRegistry: () => ({
          godId: 'god',
          departments: [],
          agents: { god: { id: 'god', name: 'Michael', isGod: true } }
        }),
        isCommandAvailable: (bin) => bin === 'codex',
        grantProvisioner: (id) => activeProvisioners.add(id),
        revokeProvisioner: (id) => activeProvisioners.delete(id),
        spawnArchitect: async (opts) => {
          spawnedOpts = opts;
          assert.equal(activeProvisioners.has(opts.id), true);
          return { ok: true, cwd: opts.cwd };
        },
        registerLiveArchitect: (rec) => { liveRegistered = rec; },
        deliverBrief: (d) => { delivered = d; }
      }
    );

    assert.equal(okRes.ok, true);
    assert.ok(okRes.architectId.startsWith('worker-architect-'));
    assert.equal(activeProvisioners.has(okRes.architectId), true);
    assert.equal(spawnedOpts.command, 'codex');
    assert.equal(spawnedOpts.isolate, false);
    assert.equal(liveRegistered.architectId, okRes.architectId);
    assert.equal(delivered.architectId, okRes.architectId);
    assert.match(delivered.brief, /Demo SDLC/);

    // Spawn failure revokes provisioner grant immediately
    const activeOnFail = new Set();
    const failSpawn = await executeTeamPresetLaunch(
      { presetId: AGENTIC_SDLC_PRESET_ID, tier: 'lightweight', repoPaths: [repoDir] },
      {
        isHiveEnabled: () => true,
        isOrchestratorHireAllowed: () => true,
        getGodLaunchConfig: () => ({ godProvider: 'claude', autoMode: true }),
        getRegistry: () => ({ godId: 'god', departments: [], agents: {} }),
        isCommandAvailable: () => true,
        grantProvisioner: (id) => activeOnFail.add(id),
        revokeProvisioner: (id) => activeOnFail.delete(id),
        spawnArchitect: async () => ({ ok: false, error: 'pty boom' }),
        deliverBrief: () => {}
      }
    );
    assert.equal(failSpawn.ok, false);
    assert.equal(activeOnFail.size, 0);

    // Brief delivery failure revokes grant AND kills spawned architect
    const activeOnDeliverFail = new Set();
    let killedId = null;
    const failDeliver = await executeTeamPresetLaunch(
      { presetId: AGENTIC_SDLC_PRESET_ID, tier: 'lightweight', repoPaths: [repoDir] },
      {
        isHiveEnabled: () => true,
        isOrchestratorHireAllowed: () => true,
        getGodLaunchConfig: () => ({ godProvider: 'claude', autoMode: true }),
        getRegistry: () => ({ godId: 'god', departments: [], agents: {} }),
        isCommandAvailable: () => true,
        grantProvisioner: (id) => activeOnDeliverFail.add(id),
        revokeProvisioner: (id) => activeOnDeliverFail.delete(id),
        spawnArchitect: async (opts) => ({ ok: true, cwd: opts.cwd }),
        deliverBrief: () => { throw new Error('disk full'); },
        killFailedArchitect: (id) => { killedId = id; }
      }
    );
    assert.equal(failDeliver.ok, false);
    assert.equal(activeOnDeliverFail.size, 0);
    assert.ok(killedId && killedId.startsWith('worker-architect-'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('SuperAgentRuntime scoped provisioner auth allows dept create/update & hire, blocks dept delete, and enforces revocation', async () => {
  const activeProvisioners = new Set(['worker-architect-1234']);
  let savedDepts = [];
  const agents = { god: { id: 'god', name: 'Michael', isGod: true } };

  const orgDeps = {
    isHiveEnabled: () => true,
    getRegistry: () => ({ godId: 'god', departments: savedDepts, agents }),
    saveDepartments: (next) => { savedDepts = next; return { ok: true }; },
    setAgentOrg: (id, patch) => {
      if (agents[id]) Object.assign(agents[id], patch);
      return { ok: true };
    }
  };

  const rt = new SuperAgentRuntime({
    getDb: () => null,
    isOrchestratorCaller: (id) => id === 'god',
    isProvisionerCaller: (id) => activeProvisioners.has(id),
    onOrgList: () => ({ ok: true, departments: savedDepts, agents: Object.values(agents) }),
    onOrgDepartment: (req) => executeOrgDepartmentOp(req, orgDeps),
    onHirePermanentAgent: async (req) => {
      const id = req.id || 'hired-1';
      agents[id] = { id, name: req.name || id, tier: req.tier, departmentId: req.departmentId, parentId: req.parentId };
      return { ok: true, agent: agents[id] };
    }
  });

  const { endpoint: url } = await rt.start(0);
  const provToken = rt.workerEnv({ workerId: 'worker-architect-1234' }).MD_WORK_TOKEN;
  const post = async (pathname, body) => {
    const res = await fetch(`${url}${pathname}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${provToken}`,
        'content-type': 'application/json'
      },
      body: JSON.stringify(body)
    });
    return { status: res.status, json: await res.json() };
  };

  try {
    // 1. Provisioner can create a multi-repo department
    const createRes = await post('/work/org/departments', {
      from: 'worker-architect-1234',
      action: 'create',
      id: 'checkout-sdlc',
      name: 'Checkout SDLC',
      repoPaths: ['/repos/api', '/repos/web'],
      presetId: 'agentic-sdlc',
      presetTier: 'lightweight'
    });
    assert.equal(createRes.status, 200);
    assert.equal(createRes.json.ok, true);
    assert.deepEqual(createRes.json.department.repoPaths, ['/repos/api', '/repos/web']);

    // 2. Provisioner can hire a tier: 'lead' permanent agent
    const hireLead = await post('/work/hire', {
      from: 'worker-architect-1234',
      id: 'checkout-lead',
      name: 'Checkout Lead',
      tier: 'lead',
      departmentId: 'checkout-sdlc',
      parentId: 'god'
    });
    assert.equal(hireLead.status, 200);
    assert.equal(hireLead.json.ok, true);

    // 3. Provisioner CANNOT delete departments (strictly orchestrator-only!)
    const delRes = await post('/work/org/departments', {
      from: 'worker-architect-1234',
      action: 'delete',
      id: 'checkout-sdlc',
      confirm: true
    });
    assert.equal(delRes.status, 403);
    assert.match(delRes.json.error, /not permitted to delete/i);

    // 4. After teardown revocation, provisioner is immediately blocked on both dept & hire
    activeProvisioners.delete('worker-architect-1234');
    const afterRevokeDept = await post('/work/org/departments', {
      from: 'worker-architect-1234',
      action: 'update',
      id: 'checkout-sdlc',
      name: 'Hijack'
    });
    assert.equal(afterRevokeDept.status, 403);

    const afterRevokeHire = await post('/work/hire', {
      from: 'worker-architect-1234',
      id: 'rogue',
      name: 'Rogue'
    });
    assert.equal(afterRevokeHire.status, 403);
  } finally {
    await rt.stop();
  }
});
