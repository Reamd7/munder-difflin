'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('./load-ts.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
const {
  applyLeadChildDefaults,
  buildLeadPromptLines,
  isWithinSubtree,
  leadConfigsEqual,
  resolveBounceTarget,
  validateAgentOrgPatch,
  validateDepartments
} = loadTs('src/shared/orgHierarchy.ts');

async function makeHive(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-org-int-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god', name: 'Michael', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'lead-cli', name: 'Andy', provider: 'claude', cwd: home });
  await hive.ensureAgent({ id: 'dev-cli', name: 'Andy-Dev', provider: 'claude', cwd: home });
  await hive.ensureAgent({ id: 'hookless-lead', name: 'KimiLead', provider: 'kimi', cwd: home });
  await hive.ensureAgent({ id: 'dev-hookless', name: 'KimiDev', provider: 'claude', cwd: home });
  await hive.ensureAgent({ id: 'other', name: 'Pam', provider: 'claude', cwd: home });
  return { home, hive };
}

test('validateAgentOrgPatch and validateDepartments reject invalid inputs, self-parent, root escalation, and cycles', () => {
  const agents = {
    god: { id: 'god', name: 'Michael', isGod: true },
    a: { id: 'a', name: 'A', parentId: 'god' },
    b: { id: 'b', name: 'B', parentId: 'a' },
    helper: { id: 'helper', name: 'Helper', isAssistant: true },
    worker: { id: 'worker', name: 'Temp', tier: 'temp' }
  };
  assert.equal(validateAgentOrgPatch(agents, 'a', { tier: 'root' }, 'god').ok, false);
  assert.equal(validateAgentOrgPatch(agents, 'a', { tier: 'bogus' }, 'god').ok, false);
  assert.equal(validateAgentOrgPatch(agents, 'a', { parentId: 'a' }, 'god').ok, false);
  assert.equal(validateAgentOrgPatch(agents, 'a', { parentId: 'b' }, 'god').ok, false);
  assert.equal(validateAgentOrgPatch(agents, 'a', { parentId: 'missing' }, 'god').ok, false);
  assert.equal(validateAgentOrgPatch(agents, 'a', { parentId: 'helper' }, 'god').ok, false);
  assert.equal(validateAgentOrgPatch(agents, 'a', { parentId: 'worker' }, 'god').ok, false);
  assert.equal(validateAgentOrgPatch(agents, 'god', { parentId: 'a' }, 'god').ok, false);
  assert.equal(validateAgentOrgPatch(agents, 'god', { tier: 'lead' }, 'god').ok, false);
  assert.equal(validateAgentOrgPatch(agents, 'a', { leadConfig: { maxConcurrentChildren: 0 } }, 'god').ok, false);
  assert.equal(validateAgentOrgPatch(agents, 'a', { leadConfig: { maxConcurrentChildren: 11 } }, 'god').ok, false);
  assert.equal(validateAgentOrgPatch(agents, 'a', { leadConfig: { maxConcurrentChildren: true } }, 'god').ok, false);
  assert.equal(validateAgentOrgPatch(agents, 'a', { leadConfig: { maxConcurrentChildren: '3' } }, 'god').ok, false);
  assert.equal(validateAgentOrgPatch(agents, 'a', { leadConfig: { childTokenCap: -10 } }, 'god').ok, false);
  assert.equal(validateAgentOrgPatch(agents, 'a', { leadConfig: { childTokenCap: '500' } }, 'god').ok, false);
  assert.equal(validateAgentOrgPatch(agents, 'a', { tier: 'lead', parentId: 'god' }, 'god').ok, true);

  // Explicit undefined leaves fields untouched; null clears them
  const partial = validateAgentOrgPatch(agents, 'a', { parentId: undefined, departmentId: null }, 'god');
  assert.equal(partial.ok, true);
  assert.equal('parentId' in partial.clean, false);
  assert.equal(partial.clean.departmentId, null);

  assert.equal(validateDepartments([{ id: '', name: 'Bad' }]).ok, false);
  assert.equal(validateDepartments([{ id: 'cli', name: 'A' }, { id: 'cli', name: 'B' }]).ok, false);
  assert.equal(validateDepartments([{ id: 'cli', name: 'CLI', writeScopes: 'rust-cli/**' }]).ok, false);
  assert.equal(validateDepartments([{ id: 'cli', name: 'CLI', leadId: 'god' }], agents).ok, false);
  assert.equal(validateDepartments([{ id: 'cli', name: 'CLI', leadId: 'helper' }], agents).ok, false);
  assert.equal(validateDepartments([{ id: 'cli', name: 'CLI', leadId: 'worker' }], agents).ok, false);
  assert.equal(validateDepartments([{ id: 'cli', name: 'CLI', leadId: 'missing' }], agents).ok, false);
  assert.equal(validateDepartments([{ id: 'cli', name: 'CLI', leadId: 'a', writeScopes: ['rust-cli/**', ' '] }], agents).ok, true);
});

test('applyLeadChildDefaults never leaks defaultChildModel onto a different explicit provider or command', () => {
  const leadDefs = { defaultChildProvider: 'omp', defaultChildModel: 'omp/neon:high', maxConcurrentChildren: 4 };
  assert.deepEqual(
    applyLeadChildDefaults({ objective: 'x' }, leadDefs),
    { objective: 'x', provider: 'omp', model: 'omp/neon:high' }
  );
  assert.deepEqual(
    applyLeadChildDefaults({ objective: 'x', provider: 'codex' }, leadDefs),
    { objective: 'x', provider: 'codex' }
  );
  assert.deepEqual(
    applyLeadChildDefaults({ objective: 'x', command: 'claude --model sonnet' }, leadDefs),
    { objective: 'x', command: 'claude --model sonnet' }
  );
  assert.deepEqual(
    applyLeadChildDefaults({ objective: 'x', provider: 'omp' }, leadDefs),
    { objective: 'x', provider: 'omp', model: 'omp/neon:high' }
  );

  // Even when defaultChildProvider is unset, defaultChildModel must not leak onto an explicit provider
  const modelOnlyDefs = { defaultChildModel: 'claude-opus-4-6' };
  assert.deepEqual(
    applyLeadChildDefaults({ objective: 'x', provider: 'codex' }, modelOnlyDefs),
    { objective: 'x', provider: 'codex' }
  );
  assert.deepEqual(
    applyLeadChildDefaults({ objective: 'x' }, modelOnlyDefs),
    { objective: 'x', model: 'claude-opus-4-6' }
  );
});

test('HiveManager.saveDepartments clears dangling departmentId on removal (no ghost resurrection)', async (t) => {
  const { hive } = await makeHive(t);
  assert.equal(hive.saveDepartments([{ id: 'cli', name: 'CLI Dept', leadId: 'lead-cli', baseBranch: 'develop' }]).ok, true);
  assert.equal(hive.setAgentOrg('lead-cli', { tier: 'lead', departmentId: 'cli', parentId: 'god' }).ok, true);
  assert.equal(hive.setAgentOrg('dev-cli', { departmentId: 'cli', parentId: 'lead-cli' }).ok, true);

  // Removing department clears `departmentId` on both lead and member
  assert.equal(hive.saveDepartments([]).ok, true);
  const reg = hive.registry();
  assert.equal(reg.agents['lead-cli'].departmentId, undefined);
  assert.equal(reg.agents['dev-cli'].departmentId, undefined);
});

test('HiveManager.ensureAgent respawn preserves org metadata and keeps lead section in identity.md', async (t) => {
  const { home, hive } = await makeHive(t);
  assert.equal(hive.saveDepartments([{
    id: 'cli',
    name: 'CLI Dept',
    leadId: 'lead-cli',
    baseBranch: 'develop',
    childDefaults: { defaultChildProvider: 'omp', defaultChildModel: 'dept-model' }
  }]).ok, true);
  assert.equal(hive.setAgentOrg('lead-cli', {
    tier: 'lead',
    departmentId: 'cli',
    parentId: 'god',
    leadConfig: { defaultChildModel: 'override-model' }
  }).ok, true);
  assert.equal(hive.setAgentOrg('dev-cli', { departmentId: 'cli', parentId: 'lead-cli' }).ok, true);

  // Respawn with minimal spawn meta (no org fields)
  await hive.ensureAgent({ id: 'lead-cli', name: 'Andy', provider: 'claude', cwd: home });
  const identity = fs.readFileSync(path.join(home, 'hive', 'agents', 'lead-cli', 'identity.md'), 'utf8');
  assert.match(identity, /Department \/ Squad Lead/);
  assert.match(identity, /override-model/, 'prompt must match runtime precedence (lead override beats dept)');
  assert.match(identity, /Andy-Dev \(dev-cli\)/);
  assert.equal(hive.registry().agents['lead-cli'].tier, 'lead');
});

test('bounceToGod routes member bounce to live inbox-capable lead and falls back to god for hookless/sleeping leads', async (t) => {
  const { home, hive } = await makeHive(t);
  assert.equal(hive.saveDepartments([
    { id: 'cli', name: 'CLI', leadId: 'lead-cli' },
    { id: 'kimi', name: 'Kimi', leadId: 'hookless-lead' }
  ]).ok, true);
  assert.equal(hive.setAgentOrg('lead-cli', { tier: 'lead', departmentId: 'cli', parentId: 'god' }).ok, true);
  assert.equal(hive.setAgentOrg('dev-cli', { departmentId: 'cli', parentId: 'lead-cli' }).ok, true);
  assert.equal(hive.setAgentOrg('hookless-lead', { tier: 'lead', departmentId: 'kimi', parentId: 'god' }).ok, true);
  assert.equal(hive.setAgentOrg('dev-hookless', { departmentId: 'kimi', parentId: 'hookless-lead' }).ok, true);

  // Live inbox-capable lead receives bounce from its member
  hive.send({ to: 'no-such-agent', act: 'request', subject: 'ping-cli', body: 'x' }, 'dev-cli');
  const leadInbox = fs.readdirSync(path.join(home, 'hive', 'agents', 'lead-cli', 'inbox')).filter((f) => f.endsWith('.json'));
  assert.equal(leadInbox.length, 1);

  // Hookless lead is skipped -> falls back straight to god
  hive.send({ to: 'no-such-agent', act: 'request', subject: 'ping-kimi', body: 'x' }, 'dev-hookless');
  const godInbox = fs.readdirSync(path.join(home, 'hive', 'agents', 'god', 'inbox')).filter((f) => f.endsWith('.json'));
  assert.equal(godInbox.length, 1);

  // Direct test of multi-dept lead & sleeping fallback
  const reg = hive.registry();
  assert.equal(
    isWithinSubtree(
      { ...reg.agents, 'dev-other': { id: 'dev-other', name: 'Other', departmentId: 'd2' } },
      'lead-cli',
      'dev-other',
      [{ id: 'd1', name: 'D1', leadId: 'lead-cli' }, { id: 'd2', name: 'D2', leadId: 'lead-cli' }]
    ),
    true
  );
  assert.equal(resolveBounceTarget({ ...reg.agents, 'lead-cli': { ...reg.agents['lead-cli'], sleeping: true } }, 'dev-cli', 'god', reg.departments), 'god');
  assert.equal(leadConfigsEqual({ defaultChildProvider: 'omp' }, { defaultChildProvider: 'omp' }), true);
  assert.equal(leadConfigsEqual({ defaultChildProvider: 'omp' }, { defaultChildProvider: 'claude' }), false);

  // Prompt uses merged precedence consistently
  const lines = buildLeadPromptLines({
    agent: { id: 'lead-cli', name: 'Andy', tier: 'lead', departmentId: 'cli', leadConfig: { defaultChildModel: 'override' } },
    departments: [{ id: 'cli', name: 'CLI', leadId: 'lead-cli', childDefaults: { defaultChildProvider: 'omp', defaultChildModel: 'dept' } }]
  }).join('\n');
  assert.match(lines, /provider=omp/);
  assert.match(lines, /model=override/);
});

test('HiveManager refreshes old and new lead identity.md on lead replacement and departmentId changes', async (t) => {
  const { home, hive } = await makeHive(t);
  assert.equal(hive.saveDepartments([
    { id: 'cli', name: 'CLI Dept', leadId: 'lead-cli' },
    { id: 'web', name: 'Web Dept', leadId: 'other' }
  ]).ok, true);
  assert.equal(hive.setAgentOrg('lead-cli', { tier: 'lead', departmentId: 'cli', parentId: 'god' }).ok, true);
  assert.equal(hive.setAgentOrg('other', { tier: 'lead', departmentId: 'web', parentId: 'god' }).ok, true);
  assert.equal(hive.setAgentOrg('dev-cli', { departmentId: 'cli', parentId: 'lead-cli' }).ok, true);

  // Move dev-cli from cli -> web: both old and new lead identity.md must update
  assert.equal(hive.setAgentOrg('dev-cli', { departmentId: 'web', parentId: 'other' }).ok, true);
  const oldLeadIdMd = fs.readFileSync(path.join(home, 'hive', 'agents', 'lead-cli', 'identity.md'), 'utf8');
  const newLeadIdMd = fs.readFileSync(path.join(home, 'hive', 'agents', 'other', 'identity.md'), 'utf8');
  assert.doesNotMatch(oldLeadIdMd, /Andy-Dev \(dev-cli\)/);
  assert.match(newLeadIdMd, /Andy-Dev \(dev-cli\)/);

  // Replace cli department lead from lead-cli -> dev-cli: old lead-cli identity.md must refresh (lose department=cli scope)
  assert.equal(hive.saveDepartments([
    { id: 'cli', name: 'CLI Dept', leadId: 'dev-cli' },
    { id: 'web', name: 'Web Dept', leadId: 'other' }
  ]).ok, true);
  const replacedOldLeadMd = fs.readFileSync(path.join(home, 'hive', 'agents', 'lead-cli', 'identity.md'), 'utf8');
  assert.doesNotMatch(replacedOldLeadMd, /department=cli \(CLI Dept\)/);
});
