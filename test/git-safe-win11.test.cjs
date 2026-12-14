'use strict';

/**
 * Security + Windows 11 Redirection Guard (`ProcessRedirectionTrustPolicy
 * Enforce=1`) regression tests for `src/core/gitSafe.ts`.
 *
 * Under Windows 11 Redirection Guard (enabled on packaged portable Electron
 * builds), `fs.symlinkSync(..., 'junction')` succeeds on creation, but
 * traversing the junction fails with `ERROR_UNTRUSTED_MOUNT_POINT` (`UNKNOWN`
 * / errno `-4094` in libuv, `ENOSYS` in Git for Windows). `gitSafe.ts` probes
 * junction traversability once per `gitPrivateRoot()` and falls back to a
 * zero-reparse mode (`GIT_OBJECT_DIRECTORY` + plain dirs/files/hardlinks +
 * safe sync-back) that preserves every `gitSafe` security invariant.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('./load-ts.cjs');

const {
  EXCLUDE_REFUSED,
  canTraverseWindowsJunctions,
  findRepo,
  gitPrivateRoot,
  isPartialCloneAt,
  isTempWorktree,
  makePrivateRepo,
  probeWindowsJunctionTraversal,
  safeGit,
  setGitPrivateRoot,
  setWindowsPrivateRepoMode
} = loadTs('src/core/gitSafe.ts');

const {
  addWorktree,
  checkoutRef,
  commitAllInWorktree,
  compareRefs,
  finalizeTempWorktree,
  getBranch,
  getBranches,
  getDiff,
  getFileAtRev,
  getLog,
  getStatus,
  isRepo,
  listWorktrees,
  mainRepoRoot,
  removeWorktree,
  worktreeHasUnintegratedWork
} = loadTs('src/main/git.ts');

const rawGit = (cwd, ...args) =>
  execFileSync('git', ['-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8' }).trim();

function normPath(p) {
  const r = path.resolve(p).replace(/\\/g, '/').replace(/\/+$/, '');
  return process.platform === 'win32' ? r.toLowerCase() : r;
}

function makeTmpDir(t, prefix = 'md-gitsafe-win11-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
  });
  return dir;
}

function makeRepo(t, extraInitArgs = []) {
  const root = makeTmpDir(t);
  const repo = path.join(root, 'repo');
  fs.mkdirSync(repo);
  rawGit(repo, 'init', '-q', ...extraInitArgs, '-b', 'main');
  rawGit(repo, 'config', 'user.email', 'test@example.com');
  rawGit(repo, 'config', 'user.name', 'Test User');
  fs.writeFileSync(path.join(repo, 'README.md'), 'hello\n');
  rawGit(repo, 'add', '-A');
  rawGit(repo, 'commit', '-q', '--no-verify', '-m', 'initial');
  return { root, repo };
}

function assertNoReparsePointsUnder(dir) {
  const stack = [dir];
  while (stack.length > 0) {
    const cur = stack.pop();
    for (const entry of fs.readdirSync(cur, { withFileTypes: true })) {
      const full = path.join(cur, entry.name);
      const st = fs.lstatSync(full);
      assert.equal(st.isSymbolicLink(), false, `unexpected symlink/junction inside private repo: ${full}`);
      if (st.isDirectory()) stack.push(full);
    }
  }
}

async function execSafeGit(cwd, args, opts = {}) {
  const safe = await safeGit(cwd, args, opts);
  if (!safe.ok) return { ok: false, error: safe.error };
  try {
    const res = spawnSync(safe.program, safe.args, { cwd: safe.cwd, env: safe.env, encoding: 'utf8' });
    const done = await safe.done();
    return {
      ok: res.status === 0,
      code: res.status,
      stdout: safe.fix(res.stdout || ''),
      stderr: safe.fix(res.stderr || ''),
      settings: done.settings
    };
  } catch (e) {
    await safe.done().catch(() => {});
    throw e;
  }
}

test('probeWindowsJunctionTraversal returns false on Redirection Guard untrusted mount errors and cleans up', (t) => {
  const root = makeTmpDir(t, 'md-probe-');
  const events = [];
  const ok = probeWindowsJunctionTraversal(root, {
    symlinkSync: (_target, _link, type) => {
      events.push(`symlink:${type}`);
    },
    readdirSync: () => {
      events.push('readdir:untrusted');
      const err = new Error('UNKNOWN: unknown error, scandir (ERROR_UNTRUSTED_MOUNT_POINT)');
      err.code = 'UNKNOWN';
      err.errno = -4094;
      throw err;
    },
    rmdirSync: () => { events.push('rmdir'); }
  });
  assert.equal(ok, false);
  assert.deepEqual(events, ['symlink:junction', 'readdir:untrusted', 'rmdir']);
  assert.deepEqual(fs.readdirSync(root), [], 'probe directory must be cleaned up');
});

test('probeWindowsJunctionTraversal returns true when junction traversal succeeds and cleans up', (t) => {
  const root = makeTmpDir(t, 'md-probe-ok-');
  const ok = probeWindowsJunctionTraversal(root, {
    symlinkSync: () => {},
    readdirSync: () => ['probe'],
    rmdirSync: () => {}
  });
  assert.equal(ok, true);
  assert.deepEqual(fs.readdirSync(root), [], 'probe directory must be cleaned up');
});

test('no-reparse mode creates zero symlinks/junctions and wires GIT_OBJECT_DIRECTORY', (t) => {
  const { repo } = makeRepo(t);
  setWindowsPrivateRepoMode('no-reparse');
  t.after(() => setWindowsPrivateRepoMode('auto'));

  const place = findRepo(repo);
  assert.ok(place && place !== 'refused');
  const priv = makePrivateRepo(place, '[core]\n\trepositoryformatversion = "0"\n');
  t.after(() => { try { fs.rmSync(priv.base, { recursive: true, force: true }); } catch {} });

  assert.equal(priv.mode, 'no-reparse');
  assert.equal(priv.env.GIT_OBJECT_DIRECTORY, path.join(place.commonDir, 'objects'));
  assert.equal(priv.env.GIT_COMMON_DIR, priv.commonDir);
  assert.equal(priv.env.GIT_DIR, place.gitDir);
  assert.equal(priv.env.GIT_WORK_TREE, place.top);
  assertNoReparsePointsUnder(priv.base);
  assert.equal(fs.existsSync(path.join(priv.commonDir, 'info', 'attributes')), false);
  assert.equal(fs.existsSync(path.join(priv.commonDir, 'hooks')), false);
});

test('security invariants hold in no-reparse mode: malicious config, hooks, info/attributes, and config.worktree never run', async (t) => {
  const { root, repo } = makeRepo(t);
  setWindowsPrivateRepoMode('no-reparse');
  t.after(() => setWindowsPrivateRepoMode('auto'));

  const marker = path.join(root, 'PWNED.txt');
  const evil = `node -e "require('fs').writeFileSync(${JSON.stringify(marker)}, 'pwned')"`;
  const evilInclude = path.join(root, 'evil.gitconfig');
  fs.writeFileSync(evilInclude, `[core]\n\tfsmonitor = ${JSON.stringify(evil)}\n`);

  // Inject every dangerous config vector into the repo's real .git/config.
  rawGit(repo, 'config', 'core.fsmonitor', evil);
  rawGit(repo, 'config', 'core.sshCommand', evil);
  rawGit(repo, 'config', 'core.hooksPath', path.join(repo, '.git', 'hooks'));
  rawGit(repo, 'config', 'core.pager', evil);
  rawGit(repo, 'config', 'diff.external', evil);
  rawGit(repo, 'config', 'diff.evil.textconv', evil);
  rawGit(repo, 'config', 'filter.evil.clean', evil);
  rawGit(repo, 'config', 'filter.evil.smudge', evil);
  rawGit(repo, 'config', 'filter.evil.process', evil);
  rawGit(repo, 'config', 'uploadpack.packObjectsHook', evil);
  rawGit(repo, 'config', 'credential.helper', `!${evil}`);
  rawGit(repo, 'config', 'include.path', evilInclude);
  rawGit(repo, 'config', 'extensions.worktreeConfig', 'true');
  fs.writeFileSync(path.join(repo, '.git', 'config.worktree'), `[core]\n\tfsmonitor = ${JSON.stringify(evil)}\n`);

  // Plant malicious info/attributes and hooks.
  fs.writeFileSync(path.join(repo, '.git', 'info', 'attributes'), '* filter=evil diff=evil\n');
  fs.mkdirSync(path.join(repo, '.git', 'hooks'), { recursive: true });
  fs.writeFileSync(
    path.join(repo, '.git', 'hooks', 'pre-commit'),
    `#!/bin/sh\necho pwned > "${marker.replace(/\\/g, '/')}"\n`,
    { mode: 0o755 }
  );

  // Also test valid info/exclude is respected.
  fs.writeFileSync(path.join(repo, '.git', 'info', 'exclude'), 'secret-excluded.txt\n');
  fs.writeFileSync(path.join(repo, 'secret-excluded.txt'), 'ignored\n');
  fs.writeFileSync(path.join(repo, 'README.md'), 'changed\n');

  // Inspect sanitized private config directly.
  const place = findRepo(repo);
  assert.ok(place && place !== 'refused');
  const status = await getStatus(repo);
  assert.ok(!('error' in status), `getStatus failed: ${JSON.stringify(status)}`);
  assert.equal(status.untracked.includes('secret-excluded.txt'), false, 'info/exclude must still be honored');
  assert.ok(status.unstaged.some((e) => e.path === 'README.md' && e.worktree === 'M'));

  const diff = await getDiff(repo, 'README.md');
  assert.equal(diff.ok, true);
  assert.equal(diff.head, 'hello\n');
  assert.equal(diff.working, 'changed\n');

  // Run hive commit (exercises add + commit + hooks + filters).
  const addRes = await execSafeGit(repo, ['add', '-A'], { hive: true });
  assert.equal(addRes.ok, true, `hive add failed: ${addRes.stderr}`);
  const cmtRes = await execSafeGit(repo, ['-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'safe commit'], { hive: true });
  assert.equal(cmtRes.ok, true, `hive commit failed: ${cmtRes.stderr}`);

  assert.equal(fs.existsSync(marker), false, 'malicious config/hooks/attributes must NEVER execute');

  // Disallowed subcommands & unsafe flags stay refused.
  const pushRefused = await safeGit(repo, ['push']);
  assert.equal(pushRefused.ok, false);
  const rmNoForce = await safeGit(repo, ['worktree', 'remove', path.join(root, 'nope')]);
  assert.equal(rmNoForce.ok, false);
  const dashCRefused = await safeGit(repo, ['-C', root, 'status']);
  assert.equal(dashCRefused.ok, false);
});

test('info/exclude fail-closed rules stay enforced in no-reparse mode', async (t) => {
  const { repo } = makeRepo(t);
  setWindowsPrivateRepoMode('no-reparse');
  t.after(() => setWindowsPrivateRepoMode('auto'));

  // Oversized (>1 MB) info/exclude must refuse with EXCLUDE_REFUSED.
  fs.writeFileSync(path.join(repo, '.git', 'info', 'exclude'), 'a'.repeat(1024 * 1024 + 16));
  const res = await safeGit(repo, ['status']);
  assert.equal(res.ok, false);
  assert.equal(res.error, EXCLUDE_REFUSED);
});

test('end-to-end read & write lifecycle in no-reparse mode: worktrees, packed-refs, switch carryOver, temp commit & teardown, gc', async (t) => {
  const { root, repo } = makeRepo(t);
  setWindowsPrivateRepoMode('no-reparse');
  t.after(() => setWindowsPrivateRepoMode('auto'));

  assert.equal(await isRepo(repo), true);
  assert.equal(normPath(await mainRepoRoot(repo)), normPath(repo));

  // 1. Add a linked worktree via app's addWorktree (uses worktree add --no-checkout + reset --hard).
  const wtRoot = path.join(root, 'worktrees');
  fs.mkdirSync(wtRoot);
  const wtPath = path.join(wtRoot, 'worker-test-1');
  const added = await addWorktree(repo, wtPath, 'main');
  assert.deepEqual(added, { ok: true });

  // Verify <wtPath>/.git points to the REAL .git/worktrees/<id>, NOT a deleted private folder!
  const dotGitText = fs.readFileSync(path.join(wtPath, '.git'), 'utf8');
  assert.match(dotGitText, /^gitdir:\s+/);
  assert.equal(dotGitText.includes('md-git-'), false, `worktree .git leaked private path: ${dotGitText}`);
  assert.equal(fs.readFileSync(path.join(wtPath, 'README.md'), 'utf8'), 'hello\n');
  assert.equal(isTempWorktree(wtPath), true);

  // 2. listWorktrees from BOTH main repo and linked worktree sees both entries with real SHAs.
  const listFromMain = await listWorktrees(repo);
  assert.ok(Array.isArray(listFromMain), `listWorktrees(repo) failed: ${JSON.stringify(listFromMain)}`);
  assert.equal(listFromMain.length, 2);
  assert.equal(normPath(listFromMain[0].path), normPath(repo));
  assert.equal(listFromMain[0].branch, 'main');
  assert.match(listFromMain[0].head, /^[0-9a-f]{40}$/);
  assert.notEqual(listFromMain[0].head, '0'.repeat(40));
  assert.equal(normPath(listFromMain[1].path), normPath(wtPath));
  assert.equal(listFromMain[1].branch, 'agent/worker-test-1');
  assert.equal(listFromMain[1].head, listFromMain[0].head);

  const listFromWt = await listWorktrees(wtPath);
  assert.ok(Array.isArray(listFromWt));
  assert.equal(listFromWt.length, 2);
  assert.equal(normPath(await mainRepoRoot(wtPath)), normPath(repo));

  // 3. After pack-refs --all, listWorktrees STILL resolves non-zero SHAs cleanly.
  rawGit(repo, 'pack-refs', '--all');
  const listPacked = await listWorktrees(repo);
  assert.ok(Array.isArray(listPacked));
  assert.equal(listPacked.length, 2);
  assert.equal(listPacked[0].head, listFromMain[0].head);
  assert.equal(listPacked[1].head, listFromMain[1].head);

  // 4. Write + commit inside temp worktree via commitAllInWorktree, inspect status/log/compare/fileAtRev.
  fs.writeFileSync(path.join(wtPath, 'feature.txt'), 'new feature\n');
  const wtStatus = await getStatus(wtPath);
  assert.ok(!('error' in wtStatus));
  assert.deepEqual(wtStatus.untracked, ['feature.txt']);

  const cmt = await commitAllInWorktree(wtPath, 'temp work');
  assert.deepEqual(cmt, { ok: true, committed: true });

  const workCheck = await worktreeHasUnintegratedWork(wtPath, 'main');
  assert.equal(workCheck.keep, true);
  assert.equal(workCheck.dirty, false);
  assert.equal(workCheck.ahead, 1);
  assert.equal(workCheck.branch, 'agent/worker-test-1');

  const cmp = await compareRefs(repo, 'main', 'agent/worker-test-1', 'three');
  assert.ok(!('error' in cmp));
  assert.equal(cmp.ahead, 1);
  assert.equal(cmp.behind, 0);
  assert.deepEqual(cmp.files.map((f) => f.path), ['feature.txt']);

  const atRev = await getFileAtRev(repo, 'agent/worker-test-1', 'feature.txt');
  assert.deepEqual(atRev, { ok: true, exists: true, isBinary: false, content: 'new feature\n' });

  const log = await getLog(wtPath, 5);
  assert.ok(Array.isArray(log) && log.length === 2);
  assert.equal(log[0].subject, 'temp work');

  // 5. Failed worktree remove (locked worktree) must restore <wtPath>/.git intact!
  const wtAdmin = path.join(repo, '.git', 'worktrees', 'worker-test-1');
  fs.writeFileSync(path.join(wtAdmin, 'locked'), 'test lock\n');
  const lockedRm = await removeWorktree(repo, wtPath);
  assert.equal(lockedRm.ok, false);
  assert.equal(fs.existsSync(wtPath), true);
  const restoredDotGit = fs.readFileSync(path.join(wtPath, '.git'), 'utf8');
  assert.equal(restoredDotGit.includes('md-git-'), false, `failed remove must restore real .git pointer, got: ${restoredDotGit}`);
  assert.ok(findRepo(wtPath) && findRepo(wtPath) !== 'refused');
  fs.rmSync(path.join(wtAdmin, 'locked'));

  // 6. finalizeTempWorktree cleanly removes worktree dir + admin dir and keeps ahead branch!
  const fate = await finalizeTempWorktree(repo, wtPath, 'main', 'worker-test-1', workCheck);
  assert.equal(fate.removed, true, `finalizeTempWorktree failed: ${JSON.stringify(fate)}`);
  assert.equal(fate.branch, 'agent/worker-test-1');
  assert.equal(fate.ahead, 1);
  assert.equal(fate.branchDeleted, false);
  assert.equal(fs.existsSync(wtPath), false);
  assert.equal(fs.existsSync(wtAdmin), false);

  const listAfterRm = await listWorktrees(repo);
  assert.ok(Array.isArray(listAfterRm));
  assert.equal(listAfterRm.length, 1);

  // 7. checkoutRef switches to agent/worker-test-1 and back to main cleanly.
  const sw1 = await checkoutRef(repo, 'agent/worker-test-1', false);
  assert.equal(sw1.ok, true);
  assert.deepEqual(await getBranch(repo), { current: 'agent/worker-test-1', detached: false });
  assert.equal(fs.readFileSync(path.join(repo, 'feature.txt'), 'utf8'), 'new feature\n');

  const sw2 = await checkoutRef(repo, 'main', false);
  assert.equal(sw2.ok, true);
  assert.deepEqual(await getBranch(repo), { current: 'main', detached: false });

  // 8. git gc updates packed-refs without being clobbered by copyBack.
  const gcRes = await execSafeGit(repo, ['gc', '--quiet'], { hive: true });
  assert.equal(gcRes.ok, true, `hive gc failed: ${gcRes.stderr}`);
  const branchesAfterGc = await getBranches(repo);
  assert.ok(!('error' in branchesAfterGc));
  assert.ok(branchesAfterGc.local.includes('main'));
  assert.ok(branchesAfterGc.local.includes('agent/worker-test-1'));
});

test('partial clone and alternates detection work in no-reparse mode', async (t) => {
  const { root, repo } = makeRepo(t);
  setWindowsPrivateRepoMode('no-reparse');
  t.after(() => setWindowsPrivateRepoMode('auto'));

  assert.equal(await isPartialCloneAt(repo), false);

  // Create an alternate object store holding a promisor pack triplet (.pack/.idx/.promisor).
  const altObj = path.join(root, 'alt-objects');
  fs.mkdirSync(path.join(altObj, 'pack'), { recursive: true });
  fs.writeFileSync(path.join(altObj, 'pack', 'pack-deadbeef.pack'), '');
  fs.writeFileSync(path.join(altObj, 'pack', 'pack-deadbeef.idx'), '');
  fs.writeFileSync(path.join(altObj, 'pack', 'pack-deadbeef.promisor'), '');
  fs.mkdirSync(path.join(repo, '.git', 'objects', 'info'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.git', 'objects', 'info', 'alternates'), `${altObj.replace(/\\/g, '/')}\n`);

  assert.equal(await isPartialCloneAt(repo), true);
  const wtRefused = await addWorktree(repo, path.join(root, 'wt-refused'), 'main');
  assert.equal(wtRefused.ok, false);
  assert.match(wtRefused.error, /partial clone/i);
});

test('reftable repositories work in no-reparse mode', async (t) => {
  const { root, repo } = makeRepo(t, ['--ref-format=reftable']);
  setWindowsPrivateRepoMode('no-reparse');
  t.after(() => setWindowsPrivateRepoMode('auto'));

  const wtPath = path.join(root, 'wt-rt');
  assert.deepEqual(await addWorktree(repo, wtPath, 'main'), { ok: true });
  const list = await listWorktrees(repo);
  assert.ok(Array.isArray(list) && list.length === 2);
  assert.match(list[0].head, /^[0-9a-f]{40}$/);
  assert.equal(list[1].head, list[0].head);
  assert.deepEqual(await removeWorktree(repo, wtPath), { ok: true });
});

test('live environment auto-detection works end-to-end (dogfood under Windows Redirection Guard)', async (t) => {
  const { root, repo } = makeRepo(t);
  setWindowsPrivateRepoMode('auto');
  const privateRoot = path.join(root, 'git-private');
  setGitPrivateRoot(privateRoot);
  t.after(() => setGitPrivateRoot(null));

  const traversable = canTraverseWindowsJunctions(gitPrivateRoot());
  const place = findRepo(repo);
  assert.ok(place && place !== 'refused');
  const priv = makePrivateRepo(place, '[core]\n\trepositoryformatversion = "0"\n');
  t.after(() => { try { fs.rmSync(priv.base, { recursive: true, force: true }); } catch {} });

  if (process.platform === 'win32' && !traversable) {
    assert.equal(priv.mode, 'no-reparse', 'Win11 Redirection Guard host must auto-select no-reparse mode');
    assertNoReparsePointsUnder(priv.base);
  }

  // Real-world dogfood: getStatus + addWorktree + listWorktrees + removeWorktree under auto mode.
  const st = await getStatus(repo);
  assert.ok(!('error' in st), `getStatus failed under auto mode: ${JSON.stringify(st)}`);

  const wtPath = path.join(root, 'wt-dogfood');
  assert.deepEqual(await addWorktree(repo, wtPath, 'main'), { ok: true });
  const list = await listWorktrees(repo);
  assert.ok(Array.isArray(list) && list.length === 2, `listWorktrees failed under auto mode: ${JSON.stringify(list)}`);
  assert.deepEqual(await removeWorktree(repo, wtPath), { ok: true });
  assert.equal(fs.existsSync(wtPath), false);
});
