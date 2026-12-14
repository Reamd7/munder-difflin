'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('./load-ts.cjs');

const { setOfficePaths } = loadTs('src/core/paths.ts');
const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'md-temp-conc-'));
setOfficePaths({
  userData: () => userData,
  bundled: (name) => path.join(__dirname, '..', 'resources', name)
});
const { writeConfig, readConfig } = loadTs('src/main/config.ts');
test.after(() => fs.rmSync(userData, { recursive: true, force: true }));

const {
  MAX_CONCURRENT_WORKERS_MIN,
  MAX_CONCURRENT_WORKERS_MAX,
  MAX_CONCURRENT_WORKERS_DEFAULT,
  MAX_TEMPS_PER_AGENT_MIN,
  MAX_TEMPS_PER_AGENT_MAX,
  MAX_TEMPS_PER_AGENT_DEFAULT,
  resolveMaxConcurrentWorkers,
  resolveMaxTempsPerAgent
} = loadTs('src/shared/responder.ts');

const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');

test('resolveMaxConcurrentWorkers enforces 1..20 with default 4', () => {
  assert.equal(MAX_CONCURRENT_WORKERS_MIN, 1);
  assert.equal(MAX_CONCURRENT_WORKERS_MAX, 20);
  assert.equal(MAX_CONCURRENT_WORKERS_DEFAULT, 4);
  assert.equal(resolveMaxConcurrentWorkers(undefined), 4);
  assert.equal(resolveMaxConcurrentWorkers(1), 1);
  assert.equal(resolveMaxConcurrentWorkers(12.9), 12);
  assert.equal(resolveMaxConcurrentWorkers(20), 20);
  assert.equal(resolveMaxConcurrentWorkers(0), 4);
  assert.equal(resolveMaxConcurrentWorkers(21), 4);
  assert.equal(resolveMaxConcurrentWorkers(NaN), 4);
});

test('resolveMaxTempsPerAgent enforces 0..10 with default 2 and respects 0 (disabled)', () => {
  assert.equal(MAX_TEMPS_PER_AGENT_MIN, 0);
  assert.equal(MAX_TEMPS_PER_AGENT_MAX, 10);
  assert.equal(MAX_TEMPS_PER_AGENT_DEFAULT, 2);
  assert.equal(resolveMaxTempsPerAgent(undefined), 2);
  assert.equal(resolveMaxTempsPerAgent(0), 0);
  assert.equal(resolveMaxTempsPerAgent(5.7), 5);
  assert.equal(resolveMaxTempsPerAgent(10), 10);
  assert.equal(resolveMaxTempsPerAgent(-1), 2);
  assert.equal(resolveMaxTempsPerAgent(11), 2);
});

test('config.ts writeConfig/readConfig persists maxConcurrentWorkers and maxTempsPerAgent (including 0)', () => {
  const initial = readConfig();
  assert.equal(initial.maxConcurrentWorkers, 4);
  assert.equal(initial.maxTempsPerAgent, 2);

  writeConfig({ maxConcurrentWorkers: 12, maxTempsPerAgent: 0 });
  const after = readConfig();
  assert.equal(after.maxConcurrentWorkers, 12);
  assert.equal(after.maxTempsPerAgent, 0);
  assert.equal(resolveMaxConcurrentWorkers(after.maxConcurrentWorkers), 12);
  assert.equal(resolveMaxTempsPerAgent(after.maxTempsPerAgent), 0);

  writeConfig({ maxConcurrentWorkers: 20, maxTempsPerAgent: 10 });
  const maxxed = readConfig();
  assert.equal(resolveMaxConcurrentWorkers(maxxed.maxConcurrentWorkers), 20);
  assert.equal(resolveMaxTempsPerAgent(maxxed.maxTempsPerAgent), 10);
});

test('SettingsModal renders and stages maxConcurrentWorkers and maxTempsPerAgent via single updateConfig flow', () => {
  const modal = read('src/renderer/src/components/SettingsModal.tsx');
  assert.match(modal, /data-max-concurrent-workers/);
  assert.match(modal, /data-max-temps-per-agent/);
  assert.match(modal, /stage\(\{ maxConcurrentWorkers:/);
  assert.match(modal, /stage\(\{ maxTempsPerAgent:/);
  assert.equal((modal.match(/window\.cth\.updateConfig\(/g) ?? []).length, 1);
});

test('en, zh-CN, and ar locales all define the temp concurrency keys', () => {
  for (const locale of ['en', 'zh-CN', 'ar']) {
    const json = JSON.parse(read(`src/renderer/src/i18n/locales/${locale}.json`));
    const a = json.settings.autonomy;
    for (const k of [
      'tempConcurrency',
      'maxConcurrentWorkers',
      'maxConcurrentWorkersDesc',
      'maxTempsPerAgent',
      'maxTempsPerAgentDesc'
    ]) {
      assert.ok(typeof a[k] === 'string' && a[k].trim().length > 0, `${locale} missing settings.autonomy.${k}`);
    }
  }
});
