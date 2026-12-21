'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('./load-ts.cjs');

const {
  buildLeadPromptLines,
  isWithinSubtree,
  resolveBounceTarget
} = loadTs('src/shared/orgHierarchy.ts');

test('isWithinSubtree enforces strict department and descendant governance boundaries', () => {
  const depts = [
    { id: 'cli', name: 'CLI Dept', leadId: 'cli-lead' },
    { id: 'web', name: 'Web Dept', leadId: 'web-lead' }
  ];
  const agents = {
    god: { id: 'god', name: 'Michael', isGod: true },
    'cli-lead': { id: 'cli-lead', name: 'Andy', tier: 'lead', departmentId: 'cli', parentId: 'god' },
    'cli-dev': { id: 'cli-dev', name: 'Andy-Dev', parentId: 'cli-lead', departmentId: 'cli' },
    'cli-sub': { id: 'cli-sub', name: 'Andy-Sub', parentId: 'cli-dev' },
    'web-lead': { id: 'web-lead', name: 'Pam', tier: 'lead', departmentId: 'web', parentId: 'god' },
    'web-dev': { id: 'web-dev', name: 'Pam-Dev', parentId: 'web-lead', departmentId: 'web' },
    kelly: { id: 'kelly', name: 'Kelly', parentId: 'god' },
    'cyc-a': { id: 'cyc-a', name: 'CycA', parentId: 'cyc-b' },
    'cyc-b': { id: 'cyc-b', name: 'CycB', parentId: 'cyc-a' }
  };

  assert.equal(isWithinSubtree(agents, 'cli-lead', 'cli-dev', depts), true);
  assert.equal(isWithinSubtree(agents, 'cli-lead', 'cli-sub', depts), true);
  // Cannot govern self, god, sibling department, or boss direct report
  assert.equal(isWithinSubtree(agents, 'cli-lead', 'cli-lead', depts), false);
  assert.equal(isWithinSubtree(agents, 'cli-lead', 'god', depts), false);
  assert.equal(isWithinSubtree(agents, 'cli-lead', 'web-lead', depts), false);
  assert.equal(isWithinSubtree(agents, 'cli-lead', 'web-dev', depts), false);
  assert.equal(isWithinSubtree(agents, 'cli-lead', 'kelly', depts), false);
  // Cycles terminate cleanly
  assert.equal(isWithinSubtree(agents, 'cli-lead', 'cyc-a', depts), false);
});

test('isWithinSubtree supports nested topLead -> subLead -> worker and rejects stale departmentId', () => {
  const depts = [
    { id: 'cli', name: 'CLI Dept', leadId: 'top-lead' },
    { id: 'sub', name: 'Sub Dept', leadId: 'sub-lead' },
    { id: 'web', name: 'Web Dept', leadId: 'web-lead' }
  ];
  const agents = {
    god: { id: 'god', name: 'Michael', isGod: true },
    'top-lead': { id: 'top-lead', name: 'Top', tier: 'lead', departmentId: 'cli', parentId: 'god' },
    'sub-lead': { id: 'sub-lead', name: 'Sub', tier: 'lead', departmentId: 'sub', parentId: 'top-lead' },
    worker: { id: 'worker', name: 'Worker', departmentId: 'sub', parentId: 'sub-lead' },
    'web-lead': { id: 'web-lead', name: 'Pam', tier: 'lead', departmentId: 'web', parentId: 'god' },
    'moved-to-god': { id: 'moved-to-god', name: 'Direct', departmentId: 'cli', parentId: 'god' },
    'moved-to-web': { id: 'moved-to-web', name: 'Transferred', departmentId: 'cli', parentId: 'web-lead' }
  };

  assert.equal(isWithinSubtree(agents, 'top-lead', 'worker', depts, 'god'), true);
  assert.equal(isWithinSubtree(agents, 'top-lead', 'sub-lead', depts, 'god'), true);
  assert.equal(isWithinSubtree(agents, 'sub-lead', 'worker', depts, 'god'), true);
  assert.equal(isWithinSubtree(agents, 'top-lead', 'moved-to-god', depts, 'god'), false);
  assert.equal(isWithinSubtree(agents, 'top-lead', 'moved-to-web', depts, 'god'), false);
  assert.equal(isWithinSubtree(agents, 'web-lead', 'moved-to-web', depts, 'god'), true);
  assert.equal(isWithinSubtree(agents, 'top-lead', 'god', depts, 'god'), false);
});

test('resolveBounceTarget routes worker bounces to nearest live parent lead before falling back to god', () => {
  const agents = {
    god: { id: 'god', name: 'Michael', isGod: true },
    andy: { id: 'andy', name: 'Andy', tier: 'lead', parentId: 'god' },
    'andy-dev': { id: 'andy-dev', name: 'Andy-Dev', parentId: 'andy' },
    'dead-lead': { id: 'dead-lead', name: 'DeadLead', tier: 'lead', parentId: 'god', archived: true },
    'orphan-child': { id: 'orphan-child', name: 'Orphan', parentId: 'dead-lead' },
    'assist-lead': { id: 'assist-lead', name: 'Assist', isAssistant: true, parentId: 'god' },
    'assist-child': { id: 'assist-child', name: 'AssistChild', parentId: 'assist-lead' }
  };

  assert.equal(resolveBounceTarget(agents, 'andy-dev', 'god'), 'andy');
  assert.equal(resolveBounceTarget(agents, 'andy', 'god'), 'god');
  assert.equal(resolveBounceTarget(agents, 'orphan-child', 'god'), 'god');
  assert.equal(resolveBounceTarget(agents, 'assist-child', 'god'), 'god');
  assert.equal(resolveBounceTarget(agents, 'unknown', 'god'), 'god');
});

test('buildLeadPromptLines emits scoped department, writeScopes, childDefaults, and team list only for leads', () => {
  const lead = {
    id: 'cli-lead',
    name: 'Andy',
    tier: 'lead',
    parentId: 'god',
    departmentId: 'cli'
  };
  const dept = {
    id: 'cli',
    name: 'CLI Dept',
    leadId: 'cli-lead',
    baseBranch: 'develop',
    worktreePrefix: 'cli-',
    writeScopes: ['rust-cli/**'],
    childDefaults: { defaultChildProvider: 'omp', defaultChildModel: 'magpie-113/gemini-4-neon:high', maxConcurrentChildren: 8, childTokenCap: 500000 }
  };
  const lines = buildLeadPromptLines({
    agent: lead,
    department: dept,
    directMembers: [{ id: 'cli-dev', name: 'Andy-Dev' }],
    godId: 'god'
  });
  const text = lines.join('\n');
  assert.match(text, /Department \/ Squad Lead/);
  assert.match(text, /baseBranch=develop/);
  assert.match(text, /writeScopes=rust-cli\/\*\*/);
  assert.match(text, /provider=omp/);
  assert.match(text, /maxConcurrent=8/);
  assert.match(text, /Andy-Dev \(cli-dev\)/);

  // Regular members and god get zero lead lines
  assert.deepEqual(buildLeadPromptLines({ agent: { id: 'm1', name: 'M1', tier: 'member' } }), []);
  assert.deepEqual(buildLeadPromptLines({ agent: { id: 'god', name: 'Michael', isGod: true, tier: 'lead' } }), []);
});
