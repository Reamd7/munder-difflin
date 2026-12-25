'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('./load-ts.cjs');

const { PersistStore } = loadTs('src/main/db.ts');
const { openNodeSqliteDriver } = loadTs('src/main/superagent/sqliteAdapter.ts');
const { buildOrgView, validateDepartments } = loadTs('src/shared/orgHierarchy.ts');
const { listOrgState } = loadTs('src/main/superagent/orgControl.ts');
const { isCanaryManagedCodexFolder } = loadTs('src/main/rsi/firewall.ts');
const { RsiCanaryService } = loadTs('src/main/rsi/service.ts');
const { computeHumanEditDiffLines } = loadTs('src/main/rsi/traceCollector.ts');
const { verifyBaselineClean, unmountWorktreeLink } = loadTs('src/main/rsi/worktreePool.ts');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function initGitRepo(dir, initialFile = 'README.md', content = '# Test Repo\n') {
  fs.mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir, stdio: 'pipe' });
  fs.writeFileSync(path.join(dir, initialFile), content, 'utf8');
  execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'pipe' });
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim();
}

function makeCanaryDept(repoPath) {
  return {
    id: 'canary-lab',
    name: 'Canary Lab',
    leadId: 'lead-canary',
    executionMode: 'rsi_canary',
    rsiCanary: {
      worktreePolicy: 'strict',
      gitSyncTransport: 'git_bundle',
      autonomyLevel: 'L1_propose_hitl',
      computePool: {
        allowedNodeIds: ['local'],
        maxConcurrentWorkers: 4,
        allowedProviders: ['claude', 'codex', 'antigravity']
      },
      repoMatrix: [
        {
          repoId: 'app-core',
          displayName: 'App Core',
          baseBranch: 'main',
          nodeBindings: [{ nodeId: 'local', baselinePath: repoPath }]
        }
      ]
    }
  };
}

test('Stage 1: Hard Canary Firewall blocks standard departments and validates Tier-1/strict rules', async () => {
  const root = makeTempDir('rsi-s1-fw-');
  const dbStore = new PersistStore(path.join(root, 'harness.db'), openNodeSqliteDriver);
  dbStore.open();
  const svc = new RsiCanaryService({ db: dbStore.driver, hiveRoot: path.join(root, 'hive') });

  const standardDept = { id: 'std-eng', name: 'Standard Eng', executionMode: 'standard' };
  assert.equal((await svc.bootstrapDepartment(standardDept)).ok, false);
  assert.equal(svc.getDepartmentOverview(standardDept).ok, false);
  assert.equal(svc.createPrivateWorker(standardDept, { archetypeId: 'fe', displayName: 'FE' }).ok, false);

  // validateDepartments rejects non-Tier-1 providers and rsiCanary on standard mode
  const badProvider = validateDepartments([{
    id: 'bad-prov',
    name: 'Bad Prov',
    executionMode: 'rsi_canary',
    rsiCanary: {
      worktreePolicy: 'strict',
      gitSyncTransport: 'git_bundle',
      autonomyLevel: 'L0_observe',
      computePool: { allowedNodeIds: ['local'], maxConcurrentWorkers: 2, allowedProviders: ['grok'] },
      repoMatrix: [{ repoId: 'r1', displayName: 'R1', baseBranch: 'main', nodeBindings: [{ nodeId: 'local', baselinePath: '/tmp/r1' }] }]
    }
  }]);
  assert.equal(badProvider.ok, false);
  assert.match(badProvider.error, /Tier-1/);

  const leakedCanaryOnStd = validateDepartments([{
    id: 'bad-std',
    name: 'Bad Std',
    executionMode: 'standard',
    rsiCanary: makeCanaryDept('/tmp/r1').rsiCanary
  }]);
  assert.equal(leakedCanaryOnStd.ok, false);

  // Fail-closed rejects non-Git directory on bootstrap
  const nonGitDir = makeTempDir('rsi-nongit-');
  const badRepoDept = makeCanaryDept(nonGitDir);
  const bootFail = await svc.bootstrapDepartment(badRepoDept);
  assert.equal(bootFail.ok, false);
  assert.match(bootFail.error, /not a Git repository/i);

  dbStore.close();
});

test('Stage 1: Department-private RSI workers are completely hidden from God and global floor', () => {
  const agents = [
    { id: 'god', name: 'Michael', isGod: true, tier: 'root' },
    { id: 'lead-canary', name: 'Canary Lead', tier: 'lead', departmentId: 'canary-lab', parentId: 'god' },
    { id: 'rsi-emp-1', name: 'ConPTY Specialist', tier: 'rsi_worker', visibility: 'dept_private', departmentId: 'canary-lab', parentId: 'lead-canary' },
    { id: 'std-dev', name: 'Alice', tier: 'member', departmentId: 'std-eng', parentId: 'god' }
  ];
  const depts = [
    { id: 'canary-lab', name: 'Canary Lab', leadId: 'lead-canary', executionMode: 'rsi_canary' },
    { id: 'std-eng', name: 'Standard Eng' }
  ];

  const orgView = buildOrgView(agents, depts, 'god');
  const allVisibleIds = [
    orgView.boss?.id,
    ...orgView.directReports.map((a) => a.id),
    ...orgView.departments.flatMap((d) => [d.lead?.id, ...d.members.map((m) => m.id)])
  ].filter(Boolean);
  assert.ok(allVisibleIds.includes('lead-canary'));
  assert.ok(allVisibleIds.includes('std-dev'));
  assert.ok(!allVisibleIds.includes('rsi-emp-1'), 'God/global floor must never see dept_private rsi_worker');

  const orgList = listOrgState({
    isHiveEnabled: () => true,
    getRegistry: () => ({
      godId: 'god',
      departments: depts,
      agents: Object.fromEntries(agents.map((a) => [a.id, a]))
    }),
    saveDepartments: () => ({ ok: true }),
    setAgentOrg: () => ({ ok: true })
  });
  assert.equal(orgList.ok, true);
  assert.ok(!orgList.agents.some((a) => a.id === 'rsi-emp-1'));

  // codexHold exemption applies ONLY to Canary-managed workspaces, never user repos
  const hiveRoot = path.join(os.tmpdir(), 'hive-codex-check');
  assert.equal(isCanaryManagedCodexFolder(hiveRoot, path.join(hiveRoot, 'rsi-canary', 'departments', 'canary-lab', 'lead-workspace', '.codex')), true);
  assert.equal(isCanaryManagedCodexFolder(hiveRoot, path.join(hiveRoot, 'rsi-canary', 'departments', 'canary-lab', 'workers', 'w1', 'workspace', '.codex')), true);
  assert.equal(isCanaryManagedCodexFolder(hiveRoot, path.join(hiveRoot, 'agents', 'std-dev', '.codex')), false);
  assert.equal(isCanaryManagedCodexFolder(hiveRoot, path.join(os.tmpdir(), 'user-repo', '.codex')), false);
});

test('Stage 1: Shared Worktree Pool (1 Writer + N Readers), workspace render, tamper check, and ASI trace capture', async () => {
  const root = makeTempDir('rsi-s1-e2e-');
  const repoDir = path.join(root, 'user-repo');
  const hiveRoot = path.join(root, 'hive');
  const headSha = initGitRepo(repoDir, 'app.js', 'console.log("v1");\n');

  const dbStore = new PersistStore(path.join(root, 'harness.db'), openNodeSqliteDriver);
  dbStore.open();
  const svc = new RsiCanaryService({ db: dbStore.driver, hiveRoot });
  const dept = makeCanaryDept(repoDir);

  const boot = await svc.bootstrapDepartment(dept);
  assert.equal(boot.ok, true);
  assert.ok(fs.existsSync(path.join(boot.leadWorkspaceDir, 'AGENTS.md')));
  assert.ok(fs.existsSync(path.join(boot.leadWorkspaceDir, '.codex', 'config.toml')));

  // Create Builder & Verifier private persistent RSI employees
  const bRes = svc.createPrivateWorker(dept, { archetypeId: 'builder', displayName: 'Builder One', provider: 'claude' });
  const vRes = svc.createPrivateWorker(dept, { archetypeId: 'verifier', displayName: 'Verifier One', provider: 'codex' });
  assert.equal(bRes.ok, true);
  assert.equal(vRes.ok, true);

  // Builder mounts rw, Verifier mounts ro on the EXACT same global physical worktree from separate pwds
  const m1 = await svc.mountWorktreeForWorker(dept, {
    taskId: 'T-101',
    repoId: 'app-core',
    workerId: bRes.worker.id,
    access: 'rw',
    task: { id: 'T-101', title: 'Update app', objective: 'Update app.js safely' }
  });
  assert.equal(m1.ok, true);
  assert.equal(m1.worktree.writerWorkerId, bRes.worker.id);

  // Concurrent second rw writer MUST be rejected
  const mConflict = await svc.mountWorktreeForWorker(dept, {
    taskId: 'T-101',
    repoId: 'app-core',
    workerId: vRes.worker.id,
    access: 'rw'
  });
  assert.equal(mConflict.ok, false);
  assert.match(mConflict.error, /1 Writer \+ N Readers/);

  // Verifier mounts ro on the same global worktree cleanly
  const m2 = await svc.mountWorktreeForWorker(dept, {
    taskId: 'T-101',
    repoId: 'app-core',
    workerId: vRes.worker.id,
    access: 'ro'
  });
  assert.equal(m2.ok, true);
  assert.equal(m2.mount.physicalPath, m1.mount.physicalPath);
  assert.notEqual(m2.workspaceDir, m1.workspaceDir);
  assert.ok(m2.worktree.readerWorkerIds.includes(vRes.worker.id));

  // Verify flat workspace artifacts exist
  for (const rel of ['.claude/settings.json', '.claude/hooks/pre-tool-guard.mjs', '.codex/config.toml', 'AGENTS.md', 'CLAUDE.md', 'task.md']) {
    assert.ok(fs.existsSync(path.join(m1.workspaceDir, rel)), `missing ${rel}`);
  }
  const codexToml = fs.readFileSync(path.join(m1.workspaceDir, '.codex', 'config.toml'), 'utf8');
  assert.ok(codexToml.includes('writable_roots'));

  // Builder edits file via its mounted junction/symlink; Verifier sees the exact change via its own ro mount!
  fs.writeFileSync(path.join(m1.mount.linkPath, 'app.js'), 'console.log("v2");\n', 'utf8');
  assert.equal(fs.readFileSync(path.join(m2.mount.linkPath, 'app.js'), 'utf8'), 'console.log("v2");\n');

  // Baseline user repo MUST remain 100% untouched & clean
  assert.equal(fs.readFileSync(path.join(repoDir, 'app.js'), 'utf8'), 'console.log("v1");\n');
  const cleanCheck = await verifyBaselineClean(repoDir);
  assert.equal(cleanCheck.clean, true);

  // Harness integrity check passes before tamper, fails after tamper
  assert.equal(svc.renderer.verifyWorkerHarnessIntegrity(dept.id, bRes.worker.id).ok, true);
  fs.appendFileSync(path.join(m1.workspaceDir, 'AGENTS.md'), '\n# TAMPERED\n', 'utf8');
  const tampered = svc.renderer.verifyWorkerHarnessIntegrity(dept.id, bRes.worker.id);
  assert.equal(tampered.ok, false);
  assert.ok(tampered.tamperedFiles.includes('AGENTS.md'));

  // Re-render restores integrity
  const remount = await svc.mountWorktreeForWorker(dept, {
    taskId: 'T-101',
    repoId: 'app-core',
    workerId: bRes.worker.id,
    access: 'rw'
  });
  assert.equal(remount.ok, true);
  assert.equal(svc.renderer.verifyWorkerHarnessIntegrity(dept.id, bRes.worker.id).ok, true);

  // Safe unmount removes ONLY link/junction, keeping physical worktree intact
  const um = svc.unmountWorktreeForWorker(dept, { worktreeId: m2.worktree.id, workerId: vRes.worker.id });
  assert.equal(um.ok, true);
  assert.equal(fs.existsSync(m2.mount.linkPath), false);
  assert.equal(fs.existsSync(m1.mount.physicalPath), true);

  // Safety guard: unmountWorktreeLink refuses to delete a real non-symlink folder
  const realDir = path.join(root, 'real-folder');
  fs.mkdirSync(realDir);
  assert.equal(unmountWorktreeLink(realDir).ok, false);

  // Record ASI episode with raw JSONL byte-range slice & human_direct vs machine_injected signals
  const transcriptPath = path.join(root, 'session.jsonl');
  const line1 = JSON.stringify({ type: 'tool_use', name: 'bash', input: { command: 'npm test' } }) + '\n';
  const line2 = JSON.stringify({ type: 'tool_result', is_error: false }) + '\n';
  fs.writeFileSync(transcriptPath, line1 + line2, 'utf8');

  const epRes = await svc.completeWorkerEpisode(dept, {
    workerId: bRes.worker.id,
    archetypeId: 'builder',
    taskId: 'T-101',
    taskTitle: 'Update app',
    problemTags: ['node', 'cli'],
    determinism: 'deterministic_local',
    provider: 'claude',
    model: 'claude-sonnet-4',
    cliVersion: '2.1.0',
    transcriptPath,
    transcriptStartOffset: 0,
    transcriptEndOffset: Buffer.byteLength(line1 + line2),
    humanSignals: [
      { ts: Date.now(), origin: 'machine_injected', trust: 'internal_host', kind: 'prompt', text: 'auto dispatch' },
      { ts: Date.now(), origin: 'human_direct', trust: 'trusted_human', kind: 'steer', text: 'use strict equality' }
    ],
    fitness: { passed: true, passRate: 1, toolCalls: 4 },
    autoEvolve: false
  });
  assert.equal(epRes.ok, true);
  assert.equal(epRes.baselineClean, true);
  assert.equal(epRes.harnessIntegrity.ok, true);
  assert.equal(epRes.episode.fitness.humanSteers, 1, 'must count human_direct steer and ignore machine_injected prompt');
  assert.ok(fs.existsSync(path.join(epRes.episode.traceDir, 'meta.json')));
  assert.ok(fs.existsSync(path.join(epRes.episode.traceDir, 'raw-jsonl-slice.jsonl')));
  assert.ok(fs.existsSync(path.join(epRes.episode.traceDir, 'human-signals.json')));

  // Human post-merge edit distance via real Git commits
  execFileSync('git', ['add', '.'], { cwd: m1.mount.physicalPath, stdio: 'pipe' });
  execFileSync('git', ['commit', '-m', 'worker commit'], { cwd: m1.mount.physicalPath, stdio: 'pipe' });
  const workerSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: m1.mount.physicalPath, encoding: 'utf8' }).trim();
  fs.writeFileSync(path.join(m1.mount.physicalPath, 'app.js'), 'console.log("v2");\nconsole.log("human-fix");\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: m1.mount.physicalPath, stdio: 'pipe' });
  execFileSync('git', ['commit', '-m', 'human edit before merge'], { cwd: m1.mount.physicalPath, stdio: 'pipe' });
  const mergeSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: m1.mount.physicalPath, encoding: 'utf8' }).trim();
  const editDist = await computeHumanEditDiffLines(m1.mount.physicalPath, workerSha, mergeSha);
  assert.equal(editDist.ok, true);
  assert.equal(editDist.diffLines, 1);
  assert.ok(headSha.length >= 7);

  dbStore.close();
});
