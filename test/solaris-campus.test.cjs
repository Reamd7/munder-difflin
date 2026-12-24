const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');

/** Lightweight CJS loader for pure renderer/shared TS modules under node:test. */
function loadTsModule(absPath, aliasMap = {}) {
  const cache = new Map();
  function resolveFile(fromDir, spec) {
    for (const [prefix, targetDir] of Object.entries(aliasMap)) {
      if (spec.startsWith(prefix)) {
        spec = path.join(targetDir, spec.slice(prefix.length));
        break;
      }
    }
    const base = path.isAbsolute(spec) ? spec : path.resolve(fromDir, spec);
    for (const cand of [base, `${base}.ts`, `${base}.tsx`, `${base}.js`, path.join(base, 'index.ts')]) {
      if (fs.existsSync(cand) && fs.statSync(cand).isFile()) return cand;
    }
    return null;
  }

  function load(filePath) {
    if (cache.has(filePath)) return cache.get(filePath).exports;
    const src = fs.readFileSync(filePath, 'utf8');
    const out = ts.transpileModule(src, {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
        esModuleInterop: true
      },
      fileName: filePath
    });
    const mod = { exports: {} };
    cache.set(filePath, mod);
    const localReq = (spec) => {
      const resolved = resolveFile(path.dirname(filePath), spec);
      if (resolved) return load(resolved);
      return require(spec);
    };
    const fn = new Function('require', 'module', 'exports', '__filename', '__dirname', out.outputText);
    fn(localReq, mod, mod.exports, filePath, path.dirname(filePath));
    return mod.exports;
  }

  return load(absPath);
}

const ROOT = path.resolve(__dirname, '..');
const ALIASES = {
  '@shared/': path.join(ROOT, 'src/shared/'),
  '@/': path.join(ROOT, 'src/renderer/src/')
};

const circadian = loadTsModule(path.join(ROOT, 'src/renderer/src/scene/solaris/circadian.ts'), ALIASES);
const adapter = loadTsModule(path.join(ROOT, 'src/renderer/src/scene/solaris/solarisAdapter.ts'), ALIASES);

test('circadian transitions cleanly across dawn, day, dusk, and real night moon mode', () => {
  const dawn = circadian.computeCircadian(6.25);
  assert.equal(dawn.phase, 'dawn');
  assert.equal(dawn.isNightMode, false);

  const day = circadian.computeCircadian(12.5);
  assert.equal(day.phase, 'day');
  assert.equal(day.isNightMode, false);
  assert.equal(day.nightness, 0);

  const dusk = circadian.computeCircadian(18.25);
  assert.equal(dusk.phase, 'dusk');
  assert.equal(dusk.isNightMode, false);
  assert.ok(dusk.goldenHour > 0.9);

  const night = circadian.computeCircadian(22.5);
  assert.equal(night.phase, 'night');
  assert.equal(night.isNightMode, true);
  assert.equal(night.nightness, 1);
});

test('computeDepartmentSlots is append-only stable and guarantees zero overlap across 35 departments', () => {
  const s4 = adapter.computeDepartmentSlots(4);
  const s35 = adapter.computeDepartmentSlots(35);

  assert.equal(s4.length, 4);
  assert.equal(s35.length, 35);

  // Append-only stability: adding B5..B35 never moves B1..B4
  for (let i = 0; i < 4; i++) {
    assert.deepEqual(s35[i], s4[i]);
  }

  // Southern Harbor Vista corridor stays strictly open (|angleDeg| <= 125°)
  for (const s of s35) {
    assert.ok(Math.abs(s.angleDeg) <= 125, `slot angle ${s.angleDeg} encroached harbor corridor`);
  }

  // Pairwise minimum 3D horizontal clearance between any two terraces >= 11.5m (zero overlap!)
  const coords = s35.map((s) => {
    const rad = (s.angleDeg * Math.PI) / 180;
    return { x: s.radius * Math.sin(rad), z: -s.radius * Math.cos(rad), tier: s.tier };
  });
  for (let i = 0; i < coords.length; i++) {
    for (let j = i + 1; j < coords.length; j++) {
      const dist = Math.hypot(coords[i].x - coords[j].x, coords[i].z - coords[j].z);
      assert.ok(dist >= 11.5, `slots ${i} and ${j} too close: ${dist.toFixed(2)}m`);
    }
  }
});

test('buildSolarisModel maps org departments, sleeping state, and remote desktop nodes cleanly', () => {
  const agents = [
    { id: 'god', name: 'Michael', isGod: true, status: 'working', tier: 'root' },
    { id: 'jim', name: 'Jim', status: 'idle', parentId: 'god', tier: 'member' },
    { id: 'temp-1', name: 'Temp', status: 'working', parentId: 'god', tier: 'temp' },
    { id: 'andy', name: 'Andy', status: 'working', departmentId: 'hifox', tier: 'lead' },
    { id: 'mac-1', name: 'MacFix', status: 'working', departmentId: 'hifox', parentId: 'andy', remoteMachineId: 'rm-mac' },
    { id: 'nsh-lead', name: 'NSH Lead', status: 'idle', sleeping: true, departmentId: 'nsh', tier: 'lead' },
    { id: 'archived-1', name: 'Ghost', archived: true, status: 'working', departmentId: 'hifox' }
  ];
  const departments = [
    { id: 'hifox', name: 'hifox 团队', leadId: 'andy' },
    { id: 'nsh', name: 'NSH 重构', leadId: 'nsh-lead' }
  ];
  const remotes = [
    { id: 'rm-mac', name: 'Mac Studio', status: 'offline', platform: 'darwin', mode: 'daemon' }
  ];

  const model = adapter.buildSolarisModel(agents, departments, remotes, 'god');
  assert.equal(model.god?.id, 'god');
  assert.equal(model.hqFloor.agents.length, 2); // Jim + Temp
  assert.equal(model.departments.length, 2);

  const hifox = model.departments.find((d) => d.id === 'hifox');
  assert.ok(hifox);
  assert.equal(hifox.agents.length, 2); // archived excluded!
  assert.equal(hifox.stats.offlineRemotes, 1);
  const macAgent = hifox.agents.find((a) => a.id === 'mac-1');
  assert.equal(macAgent?.remotePlatform, 'darwin');
  assert.equal(macAgent?.remoteOnline, false);

  const nsh = model.departments.find((d) => d.id === 'nsh');
  assert.ok(nsh);
  assert.equal(nsh.allSleeping, true);
  assert.equal(model.totals.total, 6);
});

test('computeTopologySignature stays invariant across high-frequency working/idle/blocked/remoteOnline flips (zero 3D rebuild leak)', () => {
  const baseDepts = [{ id: 'hifox', name: 'hifox', leadId: 'andy' }];
  const baseAgents = [
    { id: 'god', name: 'Michael', isGod: true, status: 'working', tier: 'root' },
    { id: 'andy', name: 'Andy', status: 'working', departmentId: 'hifox', tier: 'lead' },
    { id: 'mac-1', name: 'MacFix', status: 'working', departmentId: 'hifox', parentId: 'andy', remoteMachineId: 'rm-mac' }
  ];
  const mOnline = adapter.buildSolarisModel(baseAgents, baseDepts, [
    { id: 'rm-mac', name: 'Mac', status: 'online', platform: 'darwin', mode: 'daemon' }
  ], 'god');

  // Flip working -> idle / blocked AND remote online -> offline: MUST NOT alter topology signature!
  const flippedAgents = [
    { id: 'god', name: 'Michael', isGod: true, status: 'idle', tier: 'root' },
    { id: 'andy', name: 'Andy', status: 'blocked', departmentId: 'hifox', tier: 'lead' },
    { id: 'mac-1', name: 'MacFix', status: 'idle', departmentId: 'hifox', parentId: 'andy', remoteMachineId: 'rm-mac' }
  ];
  const mOffline = adapter.buildSolarisModel(flippedAgents, baseDepts, [
    { id: 'rm-mac', name: 'Mac', status: 'offline', platform: 'darwin', mode: 'daemon' }
  ], 'god');

  assert.equal(adapter.computeTopologySignature(mOnline), adapter.computeTopologySignature(mOffline));

  // Putting an agent to sleep (desk -> daybed swap) MUST alter topology signature!
  const sleepingAgents = [
    ...flippedAgents.slice(0, 2),
    { ...flippedAgents[2], sleeping: true }
  ];
  const mSleep = adapter.buildSolarisModel(sleepingAgents, baseDepts, [
    { id: 'rm-mac', name: 'Mac', status: 'offline', platform: 'darwin', mode: 'daemon' }
  ], 'god');
  assert.notEqual(adapter.computeTopologySignature(mOnline), adapter.computeTopologySignature(mSleep));
});

test('all 24 Sculta GLB assets exist in src/renderer/public/models/', () => {
  const dir = path.join(ROOT, 'src/renderer/public/models');
  const glbs = fs.readdirSync(dir).filter((f) => f.endsWith('.glb'));
  assert.equal(glbs.length, 24);
});
