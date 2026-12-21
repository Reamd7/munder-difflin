'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('./load-ts.cjs');

const {
  checkLeadRequestGovernance,
  resolveLeadChildDefaults
} = loadTs('src/shared/orgHierarchy.ts');
const {
  askMeBadgeForSubtree,
  asksForSubtree
} = loadTs('src/shared/askMeBadge.ts');

test('resolveLeadChildDefaults prefers leadConfig over department defaults and inherits upward', () => {
  const depts = [
    {
      id: 'cli',
      name: 'CLI Dept',
      leadId: 'cli-lead',
      childDefaults: { defaultChildProvider: 'omp', defaultChildModel: 'dept-model', maxConcurrentChildren: 6, childTokenCap: 200000 }
    }
  ];
  const agents = {
    god: { id: 'god', name: 'Michael', isGod: true },
    'cli-lead': { id: 'cli-lead', name: 'Andy', tier: 'lead', departmentId: 'cli', parentId: 'god', leadConfig: { defaultChildModel: 'lead-override' } },
    'cli-sublead': { id: 'cli-sublead', name: 'AndySub', tier: 'lead', parentId: 'cli-lead', leadConfig: { maxConcurrentChildren: 2 } },
    'plain': { id: 'plain', name: 'Plain', parentId: 'god' }
  };

  const leadDef = resolveLeadChildDefaults(agents, 'cli-lead', depts);
  assert.equal(leadDef.defaultChildProvider, 'omp');
  assert.equal(leadDef.defaultChildModel, 'lead-override');
  assert.equal(leadDef.maxConcurrentChildren, 6);
  assert.equal(leadDef.childTokenCap, 200000);

  // Nested sub-lead merges field-by-field: overrides only maxConcurrentChildren while inheriting parent defaults
  const subDef = resolveLeadChildDefaults(agents, 'cli-sublead', depts);
  assert.equal(subDef.defaultChildProvider, 'omp');
  assert.equal(subDef.defaultChildModel, 'lead-override');
  assert.equal(subDef.maxConcurrentChildren, 2);
  assert.equal(subDef.childTokenCap, 200000);

  assert.equal(resolveLeadChildDefaults(agents, 'plain', depts), null);
});

test('checkLeadRequestGovernance enforces god / self / subtree boundaries', () => {
  const depts = [{ id: 'cli', name: 'CLI', leadId: 'andy' }];
  const agents = {
    god: { id: 'god', name: 'Michael', isGod: true },
    andy: { id: 'andy', name: 'Andy', tier: 'lead', departmentId: 'cli', parentId: 'god' },
    'andy-dev': { id: 'andy-dev', name: 'Andy-Dev', departmentId: 'cli', parentId: 'andy' },
    dwight: { id: 'dwight', name: 'Dwight', parentId: 'god' }
  };

  assert.equal(checkLeadRequestGovernance({ agents, requesterId: 'god', targetId: 'dwight', godId: 'god', departments: depts }).allowed, true);
  assert.equal(checkLeadRequestGovernance({ agents, requesterId: 'dwight', targetId: 'dwight', godId: 'god', departments: depts }).allowed, true);
  assert.equal(checkLeadRequestGovernance({ agents, requesterId: 'andy', targetId: 'andy-dev', godId: 'god', departments: depts }).allowed, true);

  const crossDept = checkLeadRequestGovernance({ agents, requesterId: 'andy', targetId: 'dwight', godId: 'god', departments: depts });
  assert.equal(crossDept.allowed, false);
  assert.match(crossDept.reason, /outside/);

  const nonLead = checkLeadRequestGovernance({ agents, requesterId: 'andy-dev', targetId: 'dwight', godId: 'god', departments: depts });
  assert.equal(nonLead.allowed, false);
  assert.match(nonLead.reason, /not a lead/);

  // Non-god requester (even a lead) can never target godId
  const customGod = { ...agents, 'boss-x': { id: 'boss-x', name: 'BossX' } };
  const targetGod = checkLeadRequestGovernance({ agents: customGod, requesterId: 'andy', targetId: 'boss-x', godId: 'boss-x', departments: depts });
  assert.equal(targetGod.allowed, false);
  assert.match(targetGod.reason, /root god/);
});

test('asksForSubtree bubbles child asks to lead without leaking sibling asks', () => {
  const depts = [{ id: 'cli', name: 'CLI', leadId: 'andy' }];
  const agents = {
    god: { id: 'god', name: 'Michael', isGod: true },
    andy: { id: 'andy', name: 'Andy', tier: 'lead', departmentId: 'cli', parentId: 'god' },
    'andy-dev': { id: 'andy-dev', name: 'Andy-Dev', departmentId: 'cli', parentId: 'andy' },
    pam: { id: 'pam', name: 'Pam', parentId: 'god' }
  };
  const waiting = [
    { assignee: 'god', humanQA: [{ q: 'Global budget?' }] },
    { assignee: 'andy-dev', humanQA: [{ q: 'Which branch?' }] },
    { assignee: 'pam', humanQA: [{ q: 'UI copy?' }] }
  ];

  const andyAsks = asksForSubtree(waiting, 'andy', agents, depts);
  assert.equal(andyAsks.length, 1);
  assert.equal(andyAsks[0].assignee, 'andy-dev');
  assert.deepEqual(askMeBadgeForSubtree(waiting, 'andy', agents, depts), { total: 3, mine: 1 });

  const godAsks = asksForSubtree(waiting, 'god', agents, depts, 'Michael', true);
  assert.equal(godAsks.length, 1);
  assert.equal(godAsks[0].assignee, 'god');

  const pamAsks = asksForSubtree(waiting, 'pam', agents, depts);
  assert.equal(pamAsks.length, 1);
  assert.equal(pamAsks[0].assignee, 'pam');
});
