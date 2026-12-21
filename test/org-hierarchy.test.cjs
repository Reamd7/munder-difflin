'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('./load-ts.cjs');

const {
  buildOrgView,
  buildTaskTree,
  buildWorktreeGroups,
  computeSubtaskProgress,
  groupMemberPools,
  parseWorktreePath,
  poolKeyForAgent
} = loadTs('src/shared/orgHierarchy.ts');

test('parseWorktreePath and buildWorktreeGroups separate main checkout from linked .worktrees', () => {
  const main = parseWorktreePath('C:\\Users\\Admin\\code\\xwing');
  assert.equal(main.isWorktree, false);
  assert.equal(main.repoName, 'xwing');

  const wt = parseWorktreePath('C:\\Users\\Admin\\code\\xwing\\.worktrees\\nsh-native-preview-v2');
  assert.equal(wt.isWorktree, true);
  assert.equal(wt.repoName, 'xwing');
  assert.equal(wt.worktreeName, 'nsh-native-preview-v2');

  const { bosses, groups } = buildWorktreeGroups([
    { id: 'god', name: 'Michael', isGod: true, cwd: 'C:\\HarnessAgents' },
    { id: 'xwing-develop', name: 'Andy', cwd: 'C:\\Users\\Admin\\code\\xwing', status: 'idle' },
    { id: 'andy-dev', name: 'Andy-Dev', cwd: 'C:\\Users\\Admin\\code\\xwing', status: 'working' },
    { id: 'core-architect', name: 'Dwight', cwd: 'C:\\Users\\Admin\\code\\xwing\\.worktrees\\nsh-native-preview-v2', status: 'blocked' }
  ]);
  assert.equal(bosses.length, 1);
  assert.equal(groups.length, 2);
  assert.equal(groups[0].label, 'xwing');
  assert.equal(groups[0].members.length, 2);
  assert.equal(groups[0].stats.working, 1);
  assert.equal(groups[1].label, 'xwing · nsh-native-preview-v2');
  assert.equal(groups[1].members.length, 1);
  assert.equal(groups[1].stats.blocked, 1);
});

test('poolKeyForAgent and groupMemberPools collapse numbered workers like Andy-BugFix~9', () => {
  assert.equal(poolKeyForAgent('Andy-BugFix'), null);
  assert.equal(poolKeyForAgent('Andy-BugFix2'), 'Andy-BugFix');
  assert.equal(poolKeyForAgent('Andy-BugFix-9'), 'Andy-BugFix');

  const entries = groupMemberPools([
    { id: 'andy-dev', name: 'Andy-Dev', status: 'idle' },
    { id: 'andy-bugfix', name: 'Andy-BugFix', status: 'working' },
    { id: 'andy-bugfix2', name: 'Andy-BugFix2', status: 'idle' },
    { id: 'andy-bugfix-4', name: 'Andy-BugFix-4', status: 'blocked' }
  ]);
  assert.equal(entries.length, 2);
  assert.equal(entries[0].kind, 'agent');
  assert.equal(entries[1].kind, 'pool');
  assert.equal(entries[1].label, 'Andy-BugFix');
  assert.equal(entries[1].members.length, 3);
  assert.equal(entries[1].stats.working, 1);
  assert.equal(entries[1].stats.blocked, 1);
});

test('buildOrgView supports single repo with multiple departments AND boss direct reports', () => {
  const depts = [
    { id: 'cli', name: 'CLI Dept', leadId: 'cli-lead', repoPath: 'C:\\code\\xwing', baseBranch: 'develop', worktreePrefix: 'cli-', writeScopes: ['rust-cli/**'] },
    { id: 'web', name: 'Web Maint', leadId: 'web-lead', repoPath: 'C:\\code\\xwing', baseBranch: 'develop', worktreePrefix: 'web-' },
    { id: 'nsh', name: 'NSH Refactor', leadId: 'nsh-lead', repoPath: 'C:\\code\\xwing', baseBranch: 'develop', worktreePrefix: 'nsh-' }
  ];
  const agents = [
    { id: 'god', name: 'Michael', isGod: true, status: 'idle' },
    { id: 'kelly', name: 'Kelly', parentId: 'god', status: 'idle' },
    { id: 'jim', name: 'Jim', parentId: 'god', status: 'working' },
    { id: 'cli-lead', name: 'Andy', tier: 'lead', departmentId: 'cli', status: 'idle' },
    { id: 'cli-1', name: 'Andy-Dev', parentId: 'cli-lead', status: 'working' },
    { id: 'web-lead', name: 'Pam', tier: 'lead', departmentId: 'web', status: 'idle' },
    { id: 'nsh-lead', name: 'Dwight', tier: 'lead', departmentId: 'nsh', status: 'blocked' },
    // Orphan cycle test: never disappears!
    { id: 'cyc-a', name: 'CycA', parentId: 'cyc-b', status: 'idle' },
    { id: 'cyc-b', name: 'CycB', parentId: 'cyc-a', status: 'idle' }
  ];

  const view = buildOrgView(agents, depts, 'god');
  assert.equal(view.usedInference, false);
  assert.equal(view.boss.id, 'god');
  // Both explicit boss direct reports and cycle orphans safely land in directReports (no arbitrary cycle lead).
  assert.deepEqual(view.directReports.map((a) => a.id), ['kelly', 'jim', 'cyc-a', 'cyc-b']);
  assert.equal(view.departments.find((d) => d.id === 'cli').members.length, 1);
  assert.equal(view.departments.find((d) => d.id === 'cli').stats.working, 1);
  assert.equal(view.departments.find((d) => d.id === 'nsh').stats.blocked, 1);
  // Every agent is placed somewhere (zero lost nodes)
  const placedCount = 1 + view.directReports.length + view.departments.reduce((n, d) => n + (d.lead ? 1 : 0) + d.members.length, 0);
  assert.equal(placedCount, agents.length);
});

test('buildOrgView infers legacy flat hive purely structurally without hardcoded names', () => {
  const legacy = [
    { id: 'god', name: 'Michael', isGod: true, cwd: 'C:\\HarnessAgents', status: 'idle' },
    { id: 'product-research', name: 'Kelly', cwd: 'C:\\HarnessAgents', status: 'idle' },
    { id: 'lead-a', name: 'Andy', cwd: 'C:\\code\\xwing', status: 'idle' },
    { id: 'dev-a', name: 'Andy-Dev', cwd: 'C:\\code\\xwing', status: 'working' },
    { id: 'core-architect', name: 'Dwight', cwd: 'C:\\code\\xwing\\.worktrees\\nsh-native-preview-v2', status: 'idle' },
    { id: 'tasks-engine', name: 'Stanley', cwd: 'C:\\code\\xwing\\.worktrees\\nsh-native-preview-v2', status: 'working' }
  ];

  const view = buildOrgView(legacy, [], 'god');
  assert.equal(view.usedInference, true);
  // Without explicit org metadata, main checkout agents stay direct reports (no hardcoded 'andy' magic!)
  assert.deepEqual(view.directReports.map((a) => a.id), ['product-research', 'lead-a', 'dev-a']);
  assert.equal(view.departments.length, 1);
  assert.equal(view.departments[0].name, 'nsh-native-preview-v2');
  assert.equal(view.departments[0].members.length, 2);
});

test('poolKeyForAgent rejects short/ticket/generic prefixes and version suffixes', () => {
  assert.equal(poolKeyForAgent('PR-101'), null);
  assert.equal(poolKeyForAgent('GPT-4'), null);
  assert.equal(poolKeyForAgent('Phase-1'), null);
  assert.equal(poolKeyForAgent('Analyst-1'), null);
  assert.equal(poolKeyForAgent('Backend-API-v2'), null);
  assert.equal(poolKeyForAgent('Release-v1'), null);
  assert.equal(poolKeyForAgent('Core_v3'), null);
  assert.equal(poolKeyForAgent('Tool v1'), null);
  assert.equal(poolKeyForAgent('Andy-BugFix-9'), 'Andy-BugFix');
  assert.equal(poolKeyForAgent('Andy-BugFix2'), 'Andy-BugFix');
});

test('buildOrgView propagates implicit departmentId through parentId and keeps Step 3 order-independent', () => {
  // Implicit departmentId propagation
  const implicitView = buildOrgView([
    { id: 'god', name: 'Michael', isGod: true, status: 'idle' },
    { id: 'l1', name: 'Lead1', tier: 'lead', departmentId: 'platform', status: 'idle' },
    { id: 'w1', name: 'Worker1', parentId: 'l1', status: 'working' }
  ], [], 'god');
  assert.equal(implicitView.departments.length, 1);
  assert.equal(implicitView.departments[0].id, 'platform');
  assert.deepEqual(implicitView.departments[0].members.map((m) => m.id), ['w1']);

  // Order-independent Step 3 root-lead selection (subLead BEFORE topLead)
  const subFirst = buildOrgView([
    { id: 'god', name: 'Michael', isGod: true, status: 'idle' },
    { id: 'sub', name: 'SubLead', tier: 'lead', parentId: 'top', status: 'idle' },
    { id: 'leaf', name: 'Leaf', parentId: 'sub', status: 'working' },
    { id: 'top', name: 'TopLead', tier: 'lead', parentId: 'god', status: 'idle' }
  ], [], 'god');
  const topFirst = buildOrgView([
    { id: 'god', name: 'Michael', isGod: true, status: 'idle' },
    { id: 'top', name: 'TopLead', tier: 'lead', parentId: 'god', status: 'idle' },
    { id: 'sub', name: 'SubLead', tier: 'lead', parentId: 'top', status: 'idle' },
    { id: 'leaf', name: 'Leaf', parentId: 'sub', status: 'working' }
  ], [], 'god');
  assert.deepEqual(subFirst.departments.map((d) => d.id), ['lead:top']);
  assert.deepEqual(topFirst.departments.map((d) => d.id), ['lead:top']);
  assert.deepEqual(subFirst.departments[0].members.map((m) => m.id).sort(), ['leaf', 'sub']);
});

test('buildTaskTree and computeSubtaskProgress roll up nested sub-tasks and reject cycles', () => {
  const tasks = [
    { id: 'HF-1', status: 'doing' },
    { id: 'S-1', status: 'done', parentId: 'HF-1' },
    { id: 'S-2', status: 'doing', parentId: 'HF-1' },
    { id: 'S-3', status: 'blocked', parentId: 'S-2' },
    { id: 'S-4', status: 'done', parentId: 'S-2' },
    { id: 'C-1', status: 'todo', parentId: 'C-2' },
    { id: 'C-2', status: 'todo', parentId: 'C-1' }
  ];
  const tree = buildTaskTree(tasks);
  assert.deepEqual(tree.topLevel.map((t) => t.id), ['HF-1', 'C-1', 'C-2']);
  const prog = computeSubtaskProgress('HF-1', tree);
  assert.deepEqual(prog, { total: 4, done: 2, doing: 1, blocked: 1, todo: 0 });
  // Parent card status is never auto-mutated
  assert.equal(tree.byId.get('HF-1').status, 'doing');
});
