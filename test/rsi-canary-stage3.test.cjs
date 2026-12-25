'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('./load-ts.cjs');

const { PersistStore } = loadTs('src/main/db.ts');
const { openNodeSqliteDriver } = loadTs('src/main/superagent/sqliteAdapter.ts');
const { RsiCanaryService } = loadTs('src/main/rsi/service.ts');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function initGitRepo(dir, file = 'hello.txt', content = 'v1\n') {
  fs.mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir, stdio: 'pipe' });
  fs.writeFileSync(path.join(dir, file), content, 'utf8');
  execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'pipe' });
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim();
}

test('Stage 3: Scheme B git bundle bidirectional Win<->Mac sync + remote rsi_bundle_sha parity', async () => {
  const root = makeTempDir('rsi-s3-sync-');
  const winRepo = path.join(root, 'win-repo');
  const macBaseline = path.join(root, 'mac-repo');
  const macRsiRoot = path.join(root, 'mac-home', '.munder-difflin', 'rsi-canary');
  const hiveRoot = path.join(root, 'win-hive');

  // Controller (Win) has commit 1 and commit 2; Mac starts behind at commit 1!
  const sha1 = initGitRepo(winRepo, 'shared.txt', 'commit-1\n');
  execFileSync('git', ['clone', winRepo, macBaseline], { stdio: 'pipe' });
  execFileSync('git', ['config', 'user.email', 'mac@example.com'], { cwd: macBaseline, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.name', 'Mac Worker'], { cwd: macBaseline, stdio: 'pipe' });
  // Disconnect origin on macBaseline so ZERO remote GitHub/origin fetch is possible!
  execFileSync('git', ['remote', 'remove', 'origin'], { cwd: macBaseline, stdio: 'pipe' });

  // Advance Win baseline to commit 2
  fs.writeFileSync(path.join(winRepo, 'shared.txt'), 'commit-2-from-win\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: winRepo, stdio: 'pipe' });
  execFileSync('git', ['commit', '-m', 'win baseline commit 2'], { cwd: winRepo, stdio: 'pipe' });
  const sha2 = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: winRepo, encoding: 'utf8' }).trim();
  assert.notEqual(sha1, sha2);

  // Simulated md-remote-worker transport executing the exact same git bundle + bundle cache logic on Mac disk
  const macTransport = {
    async pushRsiBundle(_nodeId, payload) {
      const targetDir = path.join(macRsiRoot, 'cache', 'bundles', payload.sha);
      fs.mkdirSync(targetDir, { recursive: true });
      for (const [rel, content] of Object.entries(payload.files)) {
        const abs = path.join(targetDir, rel);
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, content, 'utf8');
      }
      return { ok: true, cachedDir: targetDir };
    },
    async pushGitBundle(_nodeId, payload) {
      const buf = Buffer.from(payload.bundleBase64, 'base64');
      const actualSha = crypto.createHash('sha256').update(buf).digest('hex');
      assert.equal(actualSha, payload.sha256);
      const tmpBundle = path.join(macRsiRoot, 'in.bundle');
      fs.mkdirSync(path.dirname(tmpBundle), { recursive: true });
      fs.writeFileSync(tmpBundle, buf);
      execFileSync('git', ['bundle', 'verify', tmpBundle], { cwd: payload.remoteBaselinePath, stdio: 'pipe' });
      const heads = execFileSync('git', ['bundle', 'list-heads', tmpBundle], { cwd: payload.remoteBaselinePath, encoding: 'utf8' }).trim();
      const firstRef = heads.split(/\r?\n/)[0].trim().split(/\s+/)[1];
      execFileSync('git', ['fetch', tmpBundle, `${firstRef}:refs/heads/${payload.branch}`, '--force'], { cwd: payload.remoteBaselinePath, stdio: 'pipe' });
      const wtDir = path.join(macRsiRoot, 'worktrees', 'dept-s3', 'wt-T301-core');
      fs.mkdirSync(path.dirname(wtDir), { recursive: true });
      execFileSync('git', ['worktree', 'add', '-B', payload.branch, wtDir, payload.baseSha], { cwd: payload.remoteBaselinePath, stdio: 'pipe' });
      fs.unlinkSync(tmpBundle);
      return { ok: true, worktreePath: wtDir, headSha: payload.baseSha };
    },
    async pullGitBundle(_nodeId, payload) {
      const outBundle = path.join(macRsiRoot, 'out.bundle');
      execFileSync('git', ['bundle', 'create', outBundle, `${payload.baseSha}..HEAD`], { cwd: payload.remoteWorktreePath, stdio: 'pipe' });
      const buf = fs.readFileSync(outBundle);
      const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
      const headSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: payload.remoteWorktreePath, encoding: 'utf8' }).trim();
      fs.unlinkSync(outBundle);
      return { ok: true, bundleBase64: buf.toString('base64'), sha256, headSha };
    }
  };

  const dbStore = new PersistStore(path.join(root, 'harness.db'), openNodeSqliteDriver);
  dbStore.open();
  const svc = new RsiCanaryService({ db: dbStore.driver, hiveRoot, remoteTransport: macTransport });

  const dept = {
    id: 'dept-s3',
    name: 'Multi-Machine Canary',
    leadId: 'lead-s3',
    executionMode: 'rsi_canary',
    rsiCanary: {
      worktreePolicy: 'strict',
      gitSyncTransport: 'git_bundle',
      autonomyLevel: 'L3_org_autoevolve',
      computePool: {
        allowedNodeIds: ['local', 'mac-studio'],
        maxConcurrentWorkers: 4,
        maxWorkersPerNode: { local: 2, 'mac-studio': 2 },
        allowedProviders: ['claude', 'codex', 'antigravity']
      },
      repoMatrix: [{
        repoId: 'core',
        displayName: 'Core',
        baseBranch: 'main',
        nodeBindings: [
          { nodeId: 'local', baselinePath: winRepo },
          { nodeId: 'mac-studio', baselinePath: macBaseline }
        ]
      }]
    }
  };
  const boot = await svc.bootstrapDepartment(dept);
  assert.equal(boot.ok, true);

  // 1. Outbound sync pushes both rsi_bundle_sha AND git bundle commit 2 to Mac!
  const pushed = await svc.gitSync.syncOutboundToRemote({
    departmentId: dept.id,
    nodeId: 'mac-studio',
    taskId: 'T301',
    repoId: 'core',
    localBaselinePath: winRepo,
    remoteBaselinePath: macBaseline,
    baseSha: sha2,
    branch: 'rsi/T301/mac',
    rsiBundleSha: boot.activeBundleSha
  });
  assert.equal(pushed.ok, true);
  assert.ok(fs.existsSync(path.join(pushed.remoteBundleDir, 'bundle.json')));
  assert.equal(fs.readFileSync(path.join(pushed.remoteWorktreePath, 'shared.txt'), 'utf8').trim(), 'commit-2-from-win');

  // 2. Mac Replica makes a commit on its worktree
  fs.writeFileSync(path.join(pushed.remoteWorktreePath, 'mac-feature.txt'), 'built on macOS\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: pushed.remoteWorktreePath, stdio: 'pipe' });
  execFileSync('git', ['commit', '-m', 'mac worktree commit'], { cwd: pushed.remoteWorktreePath, stdio: 'pipe' });
  const macHead = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: pushed.remoteWorktreePath, encoding: 'utf8' }).trim();

  // 3. Inbound pull fetches Mac's commit into isolated controller branch without touching Win main!
  const pulled = await svc.gitSync.pullInboundFromRemote({
    nodeId: 'mac-studio',
    taskId: 'T301',
    workerId: 'rsi-emp-mac',
    repoId: 'core',
    localRepoPath: winRepo,
    remoteWorktreePath: pushed.remoteWorktreePath,
    remoteBranch: 'rsi/T301/mac',
    baseSha: sha2
  });
  assert.equal(pulled.ok, true);
  assert.equal(pulled.headSha, macHead);
  assert.equal(pulled.localBranch, 'rsi/remote/mac-studio/T301/core');
  // Controller main is STILL at sha2 and has no mac-feature.txt!
  assert.equal(execFileSync('git', ['rev-parse', 'main'], { cwd: winRepo, encoding: 'utf8' }).trim(), sha2);
  const fetchedFile = execFileSync('git', ['show', `${pulled.localBranch}:mac-feature.txt`], { cwd: winRepo, encoding: 'utf8' });
  assert.equal(fetchedFile.trim(), 'built on macOS');

  dbStore.close();
});

test('Stage 3: Win+Mac Parallel Replicas, Compute Quotas, and OrgAdvisor Role Split / Coalesce', async () => {
  const root = makeTempDir('rsi-s3-org-');
  const repoDir = path.join(root, 'repo');
  const hiveRoot = path.join(root, 'hive');
  initGitRepo(repoDir);

  const dbStore = new PersistStore(path.join(root, 'harness.db'), openNodeSqliteDriver);
  dbStore.open();
  const svc = new RsiCanaryService({ db: dbStore.driver, hiveRoot });

  const dept = {
    id: 'dept-org',
    name: 'Org Evolve Dept',
    leadId: 'lead-org',
    executionMode: 'rsi_canary',
    rsiCanary: {
      worktreePolicy: 'strict',
      gitSyncTransport: 'git_bundle',
      autonomyLevel: 'L3_org_autoevolve',
      computePool: {
        allowedNodeIds: ['local', 'mac-studio'],
        maxConcurrentWorkers: 2,
        maxWorkersPerNode: { local: 1, 'mac-studio': 1 },
        allowedProviders: ['claude', 'codex']
      },
      repoMatrix: [{
        repoId: 'core',
        displayName: 'Core',
        baseBranch: 'main',
        nodeBindings: [{ nodeId: 'local', baselinePath: repoDir }]
      }]
    }
  };
  assert.equal((await svc.bootstrapDepartment(dept)).ok, true);

  // Create primary Win worker and spawn a Mac Replica sharing archetype & bundle
  const w1 = svc.createPrivateWorker(dept, { archetypeId: 'fullstack', displayName: 'Fullstack Primary', nodeId: 'local', provider: 'claude' });
  assert.equal(w1.ok, true);
  const rep = svc.spawnWorkerReplica(dept, w1.worker.id, { nodeId: 'mac-studio' });
  assert.equal(rep.ok, true);
  assert.equal(rep.worker.replicaOf, w1.worker.id);
  assert.equal(rep.worker.nodeId, 'mac-studio');

  // Enforce per-node concurrency quota (`maxWorkersPerNode.local = 1`)
  assert.equal(svc.workers.setWorkerStatus(dept, w1.worker.id, 'working').ok, true);
  const wLocal2 = svc.createPrivateWorker(dept, { archetypeId: 'extra', displayName: 'Local Two', nodeId: 'local', provider: 'codex' });
  assert.equal(wLocal2.ok, true);
  const overQuota = svc.workers.setWorkerStatus(dept, wLocal2.worker.id, 'working');
  assert.equal(overQuota.ok, false);
  assert.match(overQuota.error, /maxWorkersPerNode/);

  // Feed 4 episodes across 2 distinct domains (`conpty` + `renderer`) with high steer rate & compactions -> triggers Role Split!
  const compactJsonl = JSON.stringify({ type: 'compact' }) + '\n';
  for (const [idx, tag] of ['conpty', 'conpty', 'renderer', 'renderer'].entries()) {
    svc.traces.recordEpisode({
      department: dept,
      workerId: w1.worker.id,
      archetypeId: 'fullstack',
      taskId: `T-org-${idx}`,
      taskTitle: `Fix ${tag} #${idx}`,
      problemTags: [tag],
      determinism: 'open_interactive',
      provider: 'claude',
      rsiBundleSha: 'genesis',
      baseShaByRepo: { core: 'abc' },
      rawJsonlInline: compactJsonl,
      humanSignals: [{ ts: Date.now(), origin: 'human_direct', trust: 'trusted_human', kind: 'steer', text: `focus on ${tag}` }],
      fitness: { passed: true, passRate: 1, toolCalls: 16 }
    });
  }

  const analysis = svc.orgAdvisor.analyzeDepartment(dept, { pendingQueueByWorker: { [w1.worker.id]: 2 } });
  assert.equal(analysis.ok, true);
  const splitProp = analysis.proposals.find((p) => p.kind === 'role_split');
  assert.ok(splitProp, 'OrgAdvisor should propose role_split on domain thrashing + high steers + compactions');
  assert.deepEqual(splitProp.proposedArchetypes.sort(), ['fullstack-conpty', 'fullstack-renderer']);

  // Apply role_split -> creates 2 new dedicated persistent specialists
  const applied = svc.orgAdvisor.applyProposal(dept, splitProp.id);
  assert.equal(applied.ok, true);
  assert.equal(applied.affectedWorkerIds.length, 2);
  const allWorkers = svc.workers.listByDepartment(dept.id);
  assert.ok(allWorkers.some((w) => w.archetypeId === 'fullstack-conpty'));
  assert.ok(allWorkers.some((w) => w.archetypeId === 'fullstack-renderer'));

  dbStore.close();
});
