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
  buildImportedSubtasks,
  buildLeadPromptLines,
  buildTaskTree,
  computeLeadSubtreeIds,
  departmentsForLead,
  filterTasksForScope,
  isWithinSubtree,
  leadConfigsEqual,
  previewPrivateTaskImport,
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

test('filterTasksForScope, computeLeadSubtreeIds, departmentsForLead, and alias-aware buildTaskTree work together', () => {
  const depts = [
    { id: 'cli', name: 'CLI Dept', leadId: 'andy' },
    { id: 'web', name: 'Web Dept', leadId: 'pam' }
  ];
  const agents = {
    god: { id: 'god', name: 'Michael', isGod: true },
    andy: { id: 'andy', name: 'Andy', tier: 'lead', departmentId: 'cli', parentId: 'god' },
    'andy-dev': { id: 'andy-dev', name: 'Andy-Dev', departmentId: 'cli', parentId: 'andy' },
    pam: { id: 'pam', name: 'Pam', tier: 'lead', departmentId: 'web', parentId: 'god' },
    kelly: { id: 'kelly', name: 'Kelly', parentId: 'god' }
  };

  assert.deepEqual([...computeLeadSubtreeIds(agents, 'andy', depts, 'god')].sort(), ['andy', 'andy-dev']);
  assert.deepEqual(departmentsForLead('andy', agents, depts).map((d) => d.id), ['cli']);

  const tasks = [
    { id: 'HAG-1', status: 'doing', assignee: 'andy', departmentId: 'cli' },
    { id: 'HAG-2', status: 'done', assignee: 'archived-temp-1', parentId: 'HAG-1' },
    { id: 'HAG-3', status: 'todo', assignee: 'pam', departmentId: 'web' },
    { id: 'HAG-4', status: 'doing', assignee: 'kelly' },
    { id: 'HAG-5', alias: 'XDEV-008', status: 'done', assignee: 'andy-dev' },
    { id: 'HAG-6', status: 'todo', parentId: 'XDEV-008' }
  ];

  // Descendant assigned to an archived temp still stays in CLI scope via ancestor HAG-1; alias parent links in tree.
  const cliTasks = filterTasksForScope(tasks, {
    departmentIds: ['cli'],
    memberIds: computeLeadSubtreeIds(agents, 'andy', depts, 'god')
  });
  assert.deepEqual(cliTasks.map((t) => t.id), ['HAG-1', 'HAG-2', 'HAG-5']);

  // Boss-only unassigned filter excludes all department tasks and department-member tasks.
  const bossOnly = filterTasksForScope(tasks, {
    unassignedDepartmentOnly: true,
    knownDepartmentMemberIds: new Set(['andy', 'andy-dev', 'pam'])
  });
  assert.deepEqual(bossOnly.map((t) => t.id), ['HAG-4', 'HAG-6']);

  // buildTaskTree resolves parentId via alias so HAG-6 attaches under HAG-5 (alias XDEV-008).
  const tree = buildTaskTree(tasks);
  assert.equal(tree.orphans.length, 0);
  assert.deepEqual((tree.childrenByParent.get('HAG-5') || []).map((c) => c.id), ['HAG-6']);
});

test('previewPrivateTaskImport and buildImportedSubtasks parse HarnessAgents private format without dangling parents', () => {
  const globalTasks = [
    { id: 'HAG-291', status: 'done', title: 'zcode-acp' },
    { id: 'HAG-299', alias: 'XDEV-001', status: 'done', title: 'already imported' }
  ];
  const privateRaw = {
    owner: 'xwing-develop',
    tasks: [
      { id: 'XDEV-001', title: 'Init', status: 'done', assignee: 'xwing-develop' },
      { id: 'XDEV-003', title: 'Upgrade zcode', status: 'in_progress', priority: 'P0', hifoxTaskId: 'HF-17891', globalCardId: 'HAG-291', assignee: 'andy-qa', branch: 'fix/hf17891' },
      { id: 'XDEV-008', title: 'Audit', status: 'done', priority: 'P1', assignee: 'andy-bugfix3' },
      { id: 'XDEV-030', title: 'P2-3 bug', status: 'todo', priority: 'urgent', hifoxTaskId: 'HF-17913', auditSource: 'XDEV-008', assignee: 'xwing-develop' }
    ]
  };

  const preview = previewPrivateTaskImport('xwing-develop', privateRaw, globalTasks);
  assert.equal(preview.exists, true);
  assert.equal(preview.total, 4);
  assert.equal(preview.skippedCount, 1);
  assert.equal(preview.importableCount, 3);

  const item003 = preview.items.find((i) => i.id === 'XDEV-003');
  assert.equal(item003.status, 'doing');
  assert.equal(item003.priority, 5);
  assert.equal(item003.externalKey, 'HF-17891');
  assert.equal(item003.suggestedParentId, 'HAG-291');

  const item030 = preview.items.find((i) => i.id === 'XDEV-030');
  assert.equal(item030.priority, 5);
  assert.equal(item030.suggestedParentId, 'XDEV-008');

  // If user imports ONLY active item XDEV-030 (excluding done XDEV-008), parentId must NOT dangle on XDEV-008.
  const activeOnly = buildImportedSubtasks(preview, globalTasks, {
    selectedIds: ['XDEV-030'],
    defaultParentId: 'HAG-291',
    departmentId: 'xwing-develop'
  });
  assert.equal(activeOnly.cards.length, 1);
  assert.equal(activeOnly.cards[0].parentId, 'HAG-291');
  assert.equal(activeOnly.cards[0].departmentId, 'xwing-develop');

  // If both XDEV-008 and XDEV-030 are selected, XDEV-030 links to XDEV-008.
  const withAudit = buildImportedSubtasks(preview, globalTasks, {
    selectedIds: ['XDEV-008', 'XDEV-030'],
    departmentId: 'xwing-develop'
  });
  assert.equal(withAudit.cards.find((c) => c.id === 'XDEV-030').parentId, 'XDEV-008');
});

test('HiveManager.previewPrivateTasks and importPrivateTasks stay read-only on source, remap keyed aliases, and are idempotent', async (t) => {
  const { home, hive } = await makeHive(t);
  assert.equal(hive.previewPrivateTasks('../god').ok, false);
  assert.equal(hive.previewPrivateTasks('missing-agent').ok, false);

  const absent = hive.previewPrivateTasks('lead-cli');
  assert.equal(absent.ok, true);
  assert.equal(absent.preview.exists, false);

  // Seed one global parent card and one private ledger with 4-letter IDs (XDEV-*) that assignTicketKeys will key!
  hive.addTask({ id: 'HAG-291', title: 'Parent', status: 'doing', dependsOn: [], priority: 4, createdAt: new Date().toISOString() });
  const privPath = path.join(home, 'hive', 'agents', 'lead-cli', 'tasks.json');
  const privJson = JSON.stringify({
    owner: 'lead-cli',
    tasks: [
      { id: 'XDEV-008', title: 'Audit', status: 'done', assignee: 'lead-cli' },
      { id: 'XDEV-030', title: 'Follow-up bug', status: 'todo', priority: 'urgent', hifoxTaskId: 'HF-17913', auditSource: 'XDEV-008', assignee: 'dev-cli' },
      { id: 'XDEV-003', title: 'Linked to HAG-291', status: 'doing', globalCardId: 'HAG-291', assignee: 'dev-cli' }
    ]
  }, null, 2);
  fs.writeFileSync(privPath, privJson, 'utf8');

  const firstPreview = hive.previewPrivateTasks('lead-cli');
  assert.equal(firstPreview.ok, true);
  assert.equal(firstPreview.preview.importableCount, 3);

  const imported = hive.importPrivateTasks('lead-cli', { departmentId: 'cli' });
  assert.equal(imported.ok, true);
  assert.equal(imported.imported, 3);
  assert.equal(imported.skipped, 0);

  // Source private file MUST remain untouched byte-for-byte.
  assert.equal(fs.readFileSync(privPath, 'utf8'), privJson);

  // Global ledger must hold keyed cards with intra-batch alias parentId remapped to real key!
  const globalAfter = hive.tasks().tasks;
  const auditCard = globalAfter.find((c) => c.alias === 'XDEV-008' || c.id === 'XDEV-008');
  const bugCard = globalAfter.find((c) => c.alias === 'XDEV-030' || c.id === 'XDEV-030');
  const child291 = globalAfter.find((c) => c.alias === 'XDEV-003' || c.id === 'XDEV-003');
  assert.ok(auditCard && bugCard && child291);
  assert.equal(bugCard.parentId, auditCard.id);
  assert.equal(bugCard.departmentId, 'cli');
  assert.equal(bugCard.externalKey, 'HF-17913');
  assert.equal(child291.parentId, 'HAG-291');

  // Re-running preview & import is 100% idempotent (0 newly imported, 3 skipped).
  const secondPreview = hive.previewPrivateTasks('lead-cli');
  assert.equal(secondPreview.ok, true);
  assert.equal(secondPreview.preview.importableCount, 0);
  assert.equal(secondPreview.preview.skippedCount, 3);
  const secondImport = hive.importPrivateTasks('lead-cli', { departmentId: 'cli' });
  assert.equal(secondImport.ok, true);
  assert.equal(secondImport.imported, 0);
  assert.equal(secondImport.skipped, 3);
});
