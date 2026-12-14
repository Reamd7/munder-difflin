'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('./load-ts.cjs');

const {
  WORKTREE_DEPS_MARKER,
  isManagedWorktreeDepsDir,
  linkWorktreeDeps,
  unlinkWorktreeDeps
} = loadTs('src/main/worktreeDeps.ts');
const { listWorktrees, removeWorktree, unlinkLinksUnder } = loadTs('src/main/git.ts');

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

function normalizePath(p) {
  const resolved = path.resolve(p);
  return process.platform === 'win32' ? resolved.replace(/[\\/]+$/, '').toLowerCase() : resolved.replace(/\/+$/, '') || '/';
}

function makeHarness(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-worktree-deps-'));
  if (t && typeof t.after === 'function') {
    t.after(() => {
      try { fs.rmSync(home, { recursive: true, force: true }); } catch { /* best effort */ }
    });
  }
  const repo = path.join(home, 'repo');
  fs.mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.email', 'test@example.com');
  git(repo, 'config', 'user.name', 'Test');
  fs.writeFileSync(path.join(repo, 'README.md'), 'base\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'base');
  const wtRoot = path.join(home, 'worktrees');
  fs.mkdirSync(wtRoot);
  return { repo, wtRoot };
}

function addWorktree(repo, wtRoot, name) {
  const wtPath = path.join(wtRoot, name);
  git(repo, 'worktree', 'add', '-q', wtPath, '-b', `agent/${name}`, 'main');
  return wtPath;
}

test('links the base node_modules into an isolated worktree and ensures it is traversable', async (t) => {
  const { repo, wtRoot } = makeHarness(t);
  const baseNodeModules = path.join(repo, 'node_modules');
  fs.mkdirSync(baseNodeModules);
  fs.writeFileSync(path.join(baseNodeModules, 'sentinel.txt'), 'base\n');
  const wtPath = addWorktree(repo, wtRoot, 'agent-a');

  const result = await linkWorktreeDeps(repo, wtPath);

  assert.deepEqual(result, { ok: true, skipped: false });
  const worktreeNodeModules = path.join(wtPath, 'node_modules');
  const st = fs.lstatSync(worktreeNodeModules);
  if (st.isSymbolicLink()) {
    assert.equal(normalizePath(fs.readlinkSync(worktreeNodeModules)), normalizePath(baseNodeModules));
  } else {
    assert.equal(process.platform, 'win32', 'non-symlink fallback should only be used on Windows');
    assert.equal(st.isDirectory(), true);
    assert.equal(await isManagedWorktreeDepsDir(worktreeNodeModules, repo), true);
  }
  // Traversal and reading through worktree/node_modules must actually succeed.
  assert.ok(fs.readdirSync(worktreeNodeModules).includes('sentinel.txt'));
  assert.equal(fs.readFileSync(path.join(worktreeNodeModules, 'sentinel.txt'), 'utf8'), 'base\n');
});

test('skips linking when the base checkout has no node_modules', async (t) => {
  const { repo, wtRoot } = makeHarness(t);
  const wtPath = addWorktree(repo, wtRoot, 'agent-b');

  const result = await linkWorktreeDeps(repo, wtPath);

  assert.deepEqual(result, { ok: true, skipped: true });
  assert.throws(() => fs.lstatSync(path.join(wtPath, 'node_modules')), /ENOENT/);
});

test('does not replace an existing worktree node_modules entry', async (t) => {
  const { repo, wtRoot } = makeHarness(t);
  fs.mkdirSync(path.join(repo, 'node_modules'));
  const wtPath = addWorktree(repo, wtRoot, 'agent-c');
  const worktreeNodeModules = path.join(wtPath, 'node_modules');
  fs.mkdirSync(worktreeNodeModules);
  fs.writeFileSync(path.join(worktreeNodeModules, 'own.txt'), 'own\n');

  const result = await linkWorktreeDeps(repo, wtPath);

  assert.deepEqual(result, { ok: true, skipped: true });
  assert.equal(fs.lstatSync(worktreeNodeModules).isSymbolicLink(), false);
  assert.equal(fs.readFileSync(path.join(worktreeNodeModules, 'own.txt'), 'utf8'), 'own\n');
});

test('does not delete base dependencies when removing a worktree', async (t) => {
  const { repo, wtRoot } = makeHarness(t);
  const baseNodeModules = path.join(repo, 'node_modules');
  fs.mkdirSync(baseNodeModules);
  const sentinel = path.join(baseNodeModules, 'must-survive.txt');
  fs.writeFileSync(sentinel, 'still here\n');
  const wtPath = addWorktree(repo, wtRoot, 'agent-d');

  assert.deepEqual(await linkWorktreeDeps(repo, wtPath), { ok: true, skipped: false });
  const worktreeNodeModules = path.join(wtPath, 'node_modules');
  assert.equal(fs.existsSync(worktreeNodeModules), true, 'worktree deps must exist before removal');

  // Check if safeGit's own junctions can see linked worktrees in this process
  // (Windows 11 Redirection Guard on packaged portable hosts blocks gitSafe.ts junctions).
  const listed = await listWorktrees(repo);
  const safeGitSeesWorktree = Array.isArray(listed) && listed.length > 1;
  if (safeGitSeesWorktree) {
    assert.deepEqual(await removeWorktree(repo, wtPath), { ok: true });
    assert.equal(fs.existsSync(wtPath), false);
  } else {
    t.diagnostic('listWorktrees cannot traverse gitSafe junctions under Windows Redirection Guard; verifying unlinkWorktreeDeps + unlinkLinksUnder directly');
    assert.deepEqual(await unlinkWorktreeDeps(repo, wtPath), { ok: true, removed: true });
    assert.throws(() => fs.lstatSync(worktreeNodeModules), /ENOENT/);
    const links = await unlinkLinksUnder(wtPath);
    assert.deepEqual(links.failed, []);
  }

  assert.equal(fs.readFileSync(sentinel, 'utf8'), 'still here\n');
});

test('leaves a dangling worktree dependency symlink untouched', async (t) => {
  const { repo, wtRoot } = makeHarness(t);
  fs.mkdirSync(path.join(repo, 'node_modules'));
  const wtPath = addWorktree(repo, wtRoot, 'agent-e');
  const worktreeNodeModules = path.join(wtPath, 'node_modules');
  const danglingTarget = process.platform === 'win32' ? path.join(wtRoot, 'does-not-exist') : '/does-not-exist';
  fs.symlinkSync(danglingTarget, worktreeNodeModules, process.platform === 'win32' ? 'junction' : undefined);

  const result = await linkWorktreeDeps(repo, wtPath);

  assert.deepEqual(result, { ok: true, skipped: true });
  assert.equal(normalizePath(fs.readlinkSync(worktreeNodeModules)), normalizePath(danglingTarget));
});

test('reports a failed link without throwing', async (t) => {
  const { repo } = makeHarness(t);
  fs.mkdirSync(path.join(repo, 'node_modules'));
  const notADirectory = path.join(repo, 'not-a-directory');
  fs.writeFileSync(notADirectory, 'file\n');

  const result = await linkWorktreeDeps(repo, notADirectory);

  assert.equal(result.ok, false);
  assert.match(result.error, /EEXIST|ENOTDIR/);
});

test('removes only the linked dependencies before checking worktree status', async (t) => {
  const { repo, wtRoot } = makeHarness(t);
  const baseNodeModules = path.join(repo, 'node_modules');
  fs.mkdirSync(baseNodeModules);
  fs.writeFileSync(path.join(baseNodeModules, 'pkg.txt'), 'ok\n');
  const wtPath = addWorktree(repo, wtRoot, 'agent-f');
  const worktreeNodeModules = path.join(wtPath, 'node_modules');

  assert.deepEqual(await linkWorktreeDeps(repo, wtPath), { ok: true, skipped: false });
  assert.notEqual(git(wtPath, 'status', '--porcelain'), '', 'the unignored deps make the worktree dirty');

  assert.deepEqual(await unlinkWorktreeDeps(repo, wtPath), { ok: true, removed: true });
  assert.throws(() => fs.lstatSync(worktreeNodeModules), /ENOENT/);
  assert.equal(git(wtPath, 'status', '--porcelain'), '', 'removing the deps restores a clean worktree');
  assert.equal(fs.readFileSync(path.join(baseNodeModules, 'pkg.txt'), 'utf8'), 'ok\n', 'the base dependencies must remain');
});

test('does not pollute git status when node_modules is gitignored', async (t) => {
  const { repo, wtRoot } = makeHarness(t);
  fs.writeFileSync(path.join(repo, '.gitignore'), 'node_modules/\n');
  git(repo, 'add', '.gitignore');
  git(repo, 'commit', '-q', '-m', 'ignore node_modules');
  const baseNodeModules = path.join(repo, 'node_modules');
  fs.mkdirSync(baseNodeModules);
  fs.writeFileSync(path.join(baseNodeModules, 'pkg.txt'), 'ok\n');
  const wtPath = addWorktree(repo, wtRoot, 'agent-ignored');

  assert.deepEqual(await linkWorktreeDeps(repo, wtPath), { ok: true, skipped: false });
  assert.equal(git(wtPath, 'status', '--porcelain'), '', 'gitignored worktree deps must leave git status clean');
});

test('does not remove a real worktree node_modules directory', async (t) => {
  const { repo, wtRoot } = makeHarness(t);
  fs.mkdirSync(path.join(repo, 'node_modules'));
  const wtPath = addWorktree(repo, wtRoot, 'agent-g');
  const worktreeNodeModules = path.join(wtPath, 'node_modules');
  fs.mkdirSync(worktreeNodeModules);
  const sentinel = path.join(worktreeNodeModules, 'must-survive.txt');
  fs.writeFileSync(sentinel, 'worktree dependencies\n');

  const result = await unlinkWorktreeDeps(repo, wtPath);
  assert.equal(fs.lstatSync(worktreeNodeModules).isDirectory(), true);
  assert.equal(fs.readFileSync(sentinel, 'utf8'), 'worktree dependencies\n');
  assert.deepEqual(result, { ok: true, removed: false });
  assert.equal(await isManagedWorktreeDepsDir(worktreeNodeModules, repo), false);
});

test('does not remove a worktree node_modules link to another directory', async (t) => {
  const { repo, wtRoot } = makeHarness(t);
  fs.mkdirSync(path.join(repo, 'node_modules'));
  const foreignNodeModules = path.join(repo, 'foreign-node-modules');
  fs.mkdirSync(foreignNodeModules);
  const sentinel = path.join(foreignNodeModules, 'must-survive.txt');
  fs.writeFileSync(sentinel, 'foreign dependencies\n');
  const wtPath = addWorktree(repo, wtRoot, 'agent-h');
  const worktreeNodeModules = path.join(wtPath, 'node_modules');
  fs.symlinkSync(foreignNodeModules, worktreeNodeModules, process.platform === 'win32' ? 'junction' : undefined);

  const result = await unlinkWorktreeDeps(repo, wtPath);
  assert.equal(fs.lstatSync(worktreeNodeModules).isSymbolicLink(), true);
  assert.equal(normalizePath(fs.readlinkSync(worktreeNodeModules)), normalizePath(foreignNodeModules));
  assert.equal(fs.readFileSync(sentinel, 'utf8'), 'foreign dependencies\n');
  assert.deepEqual(result, { ok: true, removed: false });
});

test('Windows: falls back from untraversable junction to traversable dir symlink', async (t) => {
  const { repo, wtRoot } = makeHarness(t);
  const baseNodeModules = path.join(repo, 'node_modules');
  fs.mkdirSync(baseNodeModules);
  const wtPath = addWorktree(repo, wtRoot, 'win-dir-fallback');
  const worktreeNodeModules = path.join(wtPath, 'node_modules');

  const calls = [];
  let createdType = null;
  const fakeFs = {
    symlink: async (_target, _p, type) => {
      calls.push(`symlink:${type}`);
      createdType = type;
    },
    readdir: async (p, opts) => {
      if (p === worktreeNodeModules && !opts) {
        calls.push(`probe:${createdType}`);
        if (createdType === 'junction') {
          const err = new Error(`UNKNOWN: unknown error, scandir '${p}'`);
          err.code = 'UNKNOWN';
          throw err;
        }
        return ['sentinel.txt'];
      }
      return opts ? fsp.readdir(p, opts) : fsp.readdir(p);
    },
    rmdir: async (p) => {
      calls.push(`rmdir:${path.basename(p)}`);
      createdType = null;
    }
  };

  const result = await linkWorktreeDeps(repo, wtPath, { platform: 'win32', fs: fakeFs });
  assert.deepEqual(result, { ok: true, skipped: false });
  assert.deepEqual(calls, ['symlink:junction', 'probe:junction', 'rmdir:node_modules', 'symlink:dir', 'probe:dir']);
});

test('Windows: falls back to managed hardlink mirror when both junction and dir symlink fail traversal', async (t) => {
  const { repo, wtRoot } = makeHarness(t);
  const baseNodeModules = path.join(repo, 'node_modules');
  fs.mkdirSync(path.join(baseNodeModules, 'pkg-a', 'sub'), { recursive: true });
  fs.writeFileSync(path.join(baseNodeModules, 'pkg-a', 'sub', 'index.js'), 'module.exports = 42;\n');
  const wtPath = addWorktree(repo, wtRoot, 'win-mirror-fallback');
  const worktreeNodeModules = path.join(wtPath, 'node_modules');

  const events = [];
  let activeLinkType = null;
  const fakeFs = {
    symlink: async (_target, _p, type) => {
      events.push(`symlink:${type}`);
      activeLinkType = type;
    },
    rmdir: async (_p) => {
      events.push(`rmdir:${activeLinkType}`);
      activeLinkType = null;
    },
    readdir: async (p, opts) => {
      if (p === worktreeNodeModules && !opts && activeLinkType) {
        events.push(`probe-fail:${activeLinkType}`);
        const err = new Error(`UNKNOWN: unknown error, scandir '${p}'`);
        err.code = 'UNKNOWN';
        throw err;
      }
      return opts ? fsp.readdir(p, opts) : fsp.readdir(p);
    }
  };

  const result = await linkWorktreeDeps(repo, wtPath, { platform: 'win32', fs: fakeFs });
  assert.deepEqual(result, { ok: true, skipped: false });
  assert.deepEqual(events, [
    'symlink:junction',
    'probe-fail:junction',
    'rmdir:junction',
    'symlink:dir',
    'probe-fail:dir',
    'rmdir:dir'
  ]);

  // Real directory with marker + hardlinked file content.
  assert.equal(fs.lstatSync(worktreeNodeModules).isDirectory(), true);
  assert.equal(fs.lstatSync(worktreeNodeModules).isSymbolicLink(), false);
  assert.equal(fs.existsSync(path.join(worktreeNodeModules, WORKTREE_DEPS_MARKER)), true);
  assert.equal(await isManagedWorktreeDepsDir(worktreeNodeModules, repo, { platform: 'win32' }), true);
  assert.equal(
    fs.readFileSync(path.join(worktreeNodeModules, 'pkg-a', 'sub', 'index.js'), 'utf8'),
    'module.exports = 42;\n'
  );
  // No staging directory left behind.
  const siblings = fs.readdirSync(wtPath);
  assert.equal(siblings.some((n) => n.includes('staging')), false);

  // Unlinking removes the managed mirror while leaving base node_modules intact.
  const unlinked = await unlinkWorktreeDeps(repo, wtPath, { platform: 'win32' });
  assert.deepEqual(unlinked, { ok: true, removed: true });
  assert.throws(() => fs.lstatSync(worktreeNodeModules), /ENOENT/);
  assert.equal(
    fs.readFileSync(path.join(baseNodeModules, 'pkg-a', 'sub', 'index.js'), 'utf8'),
    'module.exports = 42;\n'
  );
});

test('Windows: self-heals an existing untraversable junction pointing to base node_modules', async (t) => {
  const { repo, wtRoot } = makeHarness(t);
  const baseNodeModules = path.join(repo, 'node_modules');
  fs.mkdirSync(baseNodeModules);
  fs.writeFileSync(path.join(baseNodeModules, 'healed.txt'), 'healed\n');
  const wtPath = addWorktree(repo, wtRoot, 'win-self-heal');
  const worktreeNodeModules = path.join(wtPath, 'node_modules');

  let existingBroken = true;
  const actions = [];
  const fakeFs = {
    lstat: async (p) => {
      if (p === worktreeNodeModules && existingBroken) {
        return { isSymbolicLink: () => true, isDirectory: () => false, isFile: () => false };
      }
      return fsp.lstat(p);
    },
    readlink: async (p) => {
      if (p === worktreeNodeModules && existingBroken) return baseNodeModules;
      return fsp.readlink(p);
    },
    readdir: async (p, opts) => {
      if (p === worktreeNodeModules && !opts && existingBroken) {
        actions.push('probe-existing-failed');
        const err = new Error('ERROR_UNTRUSTED_MOUNT_POINT');
        err.code = 'UNKNOWN';
        throw err;
      }
      return opts ? fsp.readdir(p, opts) : fsp.readdir(p);
    },
    rmdir: async (p) => {
      if (p === worktreeNodeModules && existingBroken) {
        actions.push('removed-broken-junction');
        existingBroken = false;
        return;
      }
      return fsp.rmdir(p);
    },
    symlink: async (_target, _p, type) => {
      actions.push(`symlink-failed:${type}`);
      const err = new Error('EPERM: operation not permitted');
      err.code = 'EPERM';
      throw err;
    }
  };

  const result = await linkWorktreeDeps(repo, wtPath, { platform: 'win32', fs: fakeFs });
  assert.deepEqual(result, { ok: true, skipped: false });
  assert.deepEqual(actions, ['probe-existing-failed', 'removed-broken-junction', 'symlink-failed:dir']);
  assert.equal(fs.readFileSync(path.join(worktreeNodeModules, 'healed.txt'), 'utf8'), 'healed\n');
  assert.equal(await isManagedWorktreeDepsDir(worktreeNodeModules, repo, { platform: 'win32' }), true);
});

test('Windows: unlinkWorktreeDeps uses rmdir for junctions/dir-symlinks and avoids unlink EPERM', async (t) => {
  const { repo, wtRoot } = makeHarness(t);
  const baseNodeModules = path.join(repo, 'node_modules');
  fs.mkdirSync(baseNodeModules);
  const wtPath = addWorktree(repo, wtRoot, 'win-rmdir-unlink');
  const worktreeNodeModules = path.join(wtPath, 'node_modules');

  let rmdirCalled = false;
  let unlinkCalled = false;
  const fakeFs = {
    lstat: async (p) => {
      if (p === worktreeNodeModules) {
        return { isSymbolicLink: () => true, isDirectory: () => false, isFile: () => false };
      }
      return fsp.lstat(p);
    },
    readlink: async (p) => (p === worktreeNodeModules ? baseNodeModules + path.sep : fsp.readlink(p)),
    rmdir: async (p) => {
      assert.equal(p, worktreeNodeModules);
      rmdirCalled = true;
    },
    unlink: async () => {
      unlinkCalled = true;
      const err = new Error('EPERM: operation not permitted');
      err.code = 'EPERM';
      throw err;
    }
  };

  const result = await unlinkWorktreeDeps(repo, wtPath, { platform: 'win32', fs: fakeFs });
  assert.deepEqual(result, { ok: true, removed: true });
  assert.equal(rmdirCalled, true);
  assert.equal(unlinkCalled, false);
});

test('Windows: hardlink mirror falls back to copyFile on EXDEV', async (t) => {
  const { repo, wtRoot } = makeHarness(t);
  const baseNodeModules = path.join(repo, 'node_modules');
  fs.mkdirSync(baseNodeModules);
  fs.writeFileSync(path.join(baseNodeModules, 'cross-vol.txt'), 'copied-ok\n');
  const wtPath = addWorktree(repo, wtRoot, 'win-exdev');
  const worktreeNodeModules = path.join(wtPath, 'node_modules');

  let copyCount = 0;
  const fakeFs = {
    symlink: async () => {
      const err = new Error('EPERM');
      err.code = 'EPERM';
      throw err;
    },
    link: async () => {
      const err = new Error('EXDEV: cross-device link not permitted');
      err.code = 'EXDEV';
      throw err;
    },
    copyFile: async (src, dst) => {
      copyCount++;
      return fsp.copyFile(src, dst);
    }
  };

  const result = await linkWorktreeDeps(repo, wtPath, { platform: 'win32', fs: fakeFs });
  assert.deepEqual(result, { ok: true, skipped: false });
  assert.equal(copyCount, 1);
  assert.equal(fs.readFileSync(path.join(worktreeNodeModules, 'cross-vol.txt'), 'utf8'), 'copied-ok\n');
});

test('does not remove a managed worktree node_modules directory belonging to a different base repo', async (t) => {
  const { repo, wtRoot } = makeHarness(t);
  const otherBase = path.join(wtRoot, 'other-repo');
  fs.mkdirSync(path.join(otherBase, 'node_modules'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'node_modules'));
  const wtPath = addWorktree(repo, wtRoot, 'foreign-managed');
  const worktreeNodeModules = path.join(wtPath, 'node_modules');
  fs.mkdirSync(worktreeNodeModules);
  fs.writeFileSync(
    path.join(worktreeNodeModules, WORKTREE_DEPS_MARKER),
    JSON.stringify({
      version: 1,
      strategy: 'hardlink-mirror',
      baseDir: otherBase,
      baseNodeModules: path.join(otherBase, 'node_modules')
    })
  );
  fs.writeFileSync(path.join(worktreeNodeModules, 'keep.txt'), 'keep\n');

  const result = await unlinkWorktreeDeps(repo, wtPath);
  assert.deepEqual(result, { ok: true, removed: false });
  assert.equal(fs.readFileSync(path.join(worktreeNodeModules, 'keep.txt'), 'utf8'), 'keep\n');
});

test('wires dependency linking into successful isolated worktree creation', () => {
  const spawnSource = fs.readFileSync(path.join(__dirname, '..', 'src/core/spawnAgent.ts'), 'utf8');
  const activeSource = spawnSource
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .filter((line) => !line.trimStart().startsWith('//'))
    .join('\n');

  assert.match(activeSource, /from ['"]\.\.\/main\/worktreeDeps['"]/);
  const successBranch = activeSource.slice(
    activeSource.indexOf('if (wt.ok)'),
    activeSource.indexOf('} else {', activeSource.indexOf('if (wt.ok)'))
  );
  assert.match(successBranch, /await linkWorktreeDeps\(origCwd, wtPath\)/);
});

test('removes linked dependencies before worker retention checks', () => {
  const indexSource = fs.readFileSync(path.join(__dirname, '..', 'src/main/index.ts'), 'utf8');
  const activeSource = indexSource
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .filter((line) => !line.trimStart().startsWith('//'))
    .join('\n');

  const beforeRetention = activeSource.slice(0, activeSource.indexOf('const work = await worktreeHasUnintegratedWork'));
  assert.match(beforeRetention, /await unlinkWorktreeDeps\(origCwd, wtPath\)/);
  const beforeGc = activeSource.slice(0, activeSource.indexOf('safe = await worktreeIsGcSafe'));
  assert.match(beforeGc, /await unlinkWorktreeDeps\(e\.origCwd, e\.wtPath\)/);
});
