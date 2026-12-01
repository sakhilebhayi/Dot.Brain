import test from 'node:test';
import assert from 'node:assert/strict';
import { runPoll } from '../src/guardian.js';
import { applyPolicy, earnedBoost, effectiveLevel, globToRegExp, loadPolicy, protectedPathsTouched } from '../src/policy.js';
import { recordVerifiedFix, setStateCreatedAt } from '../src/store.js';
import { fakeFetch, fakeRun, healthDoc, jsonResponse, manifest, noSleep, tempStore } from './helpers.js';

test('the kill switch reads off/empty as run, observe as observe, and anything else as stop', () => {
  assert.equal(loadPolicy({}).mode, 'run');
  assert.equal(loadPolicy({ GUARDIAN_KILL_SWITCH: 'off' }).mode, 'run');
  assert.equal(loadPolicy({ GUARDIAN_KILL_SWITCH: ' Observe ' }).mode, 'observe');
  assert.equal(loadPolicy({ GUARDIAN_KILL_SWITCH: 'stop' }).mode, 'stop');
  assert.equal(loadPolicy({ GUARDIAN_KILL_SWITCH: 'on' }).mode, 'stop', 'fail closed');
  assert.equal(loadPolicy({ GUARDIAN_KILL_SWITCH: 'stpo' }).mode, 'stop', 'a typo fails closed');
});

test('without an owner grant every platform is capped at recommend, whatever its manifest says', () => {
  const policy = loadPolicy({});
  assert.equal(effectiveLevel(manifest({ autonomy_level: 3 }), policy), 2);
  assert.equal(effectiveLevel(manifest({ autonomy_level: 4 }), policy), 2);
  assert.equal(effectiveLevel(manifest({ autonomy_level: 1 }), policy), 1, 'a lower manifest level is kept');
});

test('a grant raises only its own platform, only up to the manifest, and never to 4', () => {
  const policy = loadPolicy({ GUARDIAN_AUTONOMY_ALLOW: 'dot-mines:4, dot-farms:3, junk, dot-x:9z' });
  assert.equal(policy.grants['dot-mines'], 3);
  assert.equal(effectiveLevel(manifest({ autonomy_level: 4 }), policy), 3);
  assert.equal(effectiveLevel(manifest({ autonomy_level: 2 }), policy), 2, 'the grant alone does not raise a level-2 manifest');
  assert.equal(effectiveLevel(manifest({ platform: 'dot-sheet', autonomy_level: 3 }), policy), 2);
  assert.ok(policy.problems.some((p) => /junk/.test(p)));
  assert.ok(policy.problems.some((p) => /reserved/.test(p)));
  const clamped = applyPolicy(manifest({ autonomy_level: 3, platform: 'dot-sheet' }), policy);
  assert.equal(clamped.autonomy_level, 2);
  assert.equal(clamped.declared_autonomy_level, 3);
});

test('protected-area globs: ** spans directories, * stays in one segment', () => {
  assert.ok(globToRegExp('database/migrations/**').test('database/migrations/2026/x.php'));
  assert.ok(globToRegExp('app/Http/Middleware/Authenticate*').test('app/Http/Middleware/AuthenticateGuardian.php'));
  assert.ok(!globToRegExp('app/Http/Middleware/Authenticate*').test('app/Http/Middleware/Auth/Authenticate.php'));
  assert.ok(globToRegExp('config/fortify.php').test('config/fortify.php'));
  assert.ok(!globToRegExp('config/fortify.php').test('config/fortifyXphp'), 'dots are literal');
  assert.deepEqual(protectedPathsTouched(['a.php', 'app/Policies/X.php'], ['app/Policies/**']), ['app/Policies/X.php']);
});

test('earned confidence comes only from verified fixes', () => {
  assert.equal(earnedBoost([]).boost, 0);
  assert.equal(earnedBoost([{ ok: true }]).boost, 0.1);
  assert.equal(earnedBoost([{ ok: true }, { ok: true }]).boost, 0.3);
  assert.equal(earnedBoost([{ ok: true }, { ok: false }, { ok: false }]).boost, 0);
});

function scene({ env, autonomy = 3, fresh = false }) {
  const store = tempStore();
  if (!fresh) setStateCreatedAt(store, '2026-01-01T00:00:00Z');
  for (let i = 0; i < 3; i += 1) recordVerifiedFix(store, { platform: 'dot-mines', signature: 'dot-mines:integration_sync:critical', ok: true });
  const fetchImpl = fakeFetch({ 'https://mines.test/guardian/health': () => jsonResponse(healthDoc({ integration_sync: { status: 'critical' } })) });
  const run = fakeRun([{ match: (cmd, args) => cmd === 'gh' && args[0] === 'issue' && args[1] === 'list', stdout: '[]' }]);
  const logs = [];
  const poll = () => runPoll({
    store, manifests: [manifest({ autonomy_level: autonomy })], fetchImpl, run,
    env: { TEST_GUARDIAN_TOKEN: 'tok', ...env }, sleepImpl: noSleep, log: (l) => logs.push(l),
  });
  return { store, fetchImpl, run, logs, poll };
}

test('a level-3 manifest with every gate met still only recommends without the owner grant', async () => {
  const s = scene({ env: {} });
  const summary = await s.poll();
  assert.equal(summary[0].actions[0].action, 'recommend');
  assert.equal(s.run.find('workflow run').length, 0);
  assert.match(s.logs.join('\n'), /acting at 2/);
});

test('with the owner grant the same scene auto-remediates (the grant is the only switch)', async () => {
  const s = scene({ env: { GUARDIAN_AUTONOMY_ALLOW: 'dot-mines:3' } });
  const summary = await s.poll();
  assert.equal(summary[0].actions[0].action, 'auto_remediate');
  assert.equal(s.run.find('workflow run deploy.yml').length, 1);
});

test('kill switch stop: no health fetch, no GitHub call, nothing recorded', async () => {
  const s = scene({ env: { GUARDIAN_AUTONOMY_ALLOW: 'dot-mines:3', GUARDIAN_KILL_SWITCH: 'stop' } });
  const summary = await s.poll();
  assert.deepEqual(summary, []);
  assert.equal(s.fetchImpl.calls.length, 0);
  assert.equal(s.run.calls.length, 0);
  assert.match(s.logs.join('\n'), /stop/);
});

test('kill switch observe: polls and records, but opens no issue and deploys nothing', async () => {
  const s = scene({ env: { GUARDIAN_AUTONOMY_ALLOW: 'dot-mines:3', GUARDIAN_KILL_SWITCH: 'observe' } });
  const summary = await s.poll();
  assert.equal(summary[0].opened, 1);
  assert.equal(summary[0].actions[0].action, 'observe');
  assert.equal(s.run.calls.length, 0);
});

test('guardian-cron.yml passes both owner switches to the poll step', async () => {
  const { readFileSync } = await import('node:fs');
  const yml = readFileSync(new URL('../../../.github/workflows/guardian-cron.yml', import.meta.url), 'utf8');
  assert.match(yml, /GUARDIAN_KILL_SWITCH: \$\{\{ vars\.GUARDIAN_KILL_SWITCH \}\}/);
  assert.match(yml, /GUARDIAN_AUTONOMY_ALLOW: \$\{\{ vars\.GUARDIAN_AUTONOMY_ALLOW \}\}/);
});

test('a store with no proven continuity (new or a lost cache) never acts autonomously (EA-4, O-02)', async () => {
  const s = scene({ env: { GUARDIAN_AUTONOMY_ALLOW: 'dot-mines:3' }, fresh: true });
  const summary = await s.poll();
  assert.equal(summary[0].actions[0].action, 'recommend');
  assert.equal(s.run.find('workflow run').length, 0);
});
