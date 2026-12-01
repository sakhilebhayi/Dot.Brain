import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runPoll } from '../src/guardian.js';
import { evaluate } from '../src/decide.js';
import { acknowledgementFor, validateManifest } from '../src/registry.js';
import { pickIssue, planBacklogCleanup, signatureFromTitle } from '../src/issues.js';
import { fakeFetch, healthDoc, jsonResponse, manifest, noSleep, tempStore } from './helpers.js';

const ENV = { TEST_GUARDIAN_TOKEN: 'tok' };
const MIN = 60 * 1000;
const REPO = 'sakhilebhayi/Dot.Mines';

/**
 * A fake GitHub for gh issue list/create/comment/reopen/close: issues persist
 * across polls, so lookups see what earlier polls did. `fail` makes the
 * lookup throw (GitHub search down).
 */
function fakeGitHub(seed = []) {
  const issues = seed.map((issue) => ({ ...issue }));
  const ops = [];
  const state = { failLookup: false, clock: () => new Date() };
  const run = async (cmd, args) => {
    const [, verb] = args;
    if (cmd !== 'gh' || args[0] !== 'issue') return { stdout: '' };
    ops.push(verb);
    if (verb === 'list') {
      if (state.failLookup) throw new Error('HTTP 403: secondary rate limit');
      return { stdout: JSON.stringify(issues) };
    }
    if (verb === 'create') {
      const title = args[args.indexOf('--title') + 1];
      const number = issues.length + 1;
      const url = `https://github.com/${REPO}/issues/${number}`;
      issues.push({ number, url, title, state: 'OPEN', closedAt: null, comments: 0 });
      return { stdout: `${url}\n` };
    }
    if (verb === 'comment') {
      issues.find((issue) => issue.number === Number(args[2])).comments += 1;
      return { stdout: '' };
    }
    if (verb === 'reopen') {
      const issue = issues.find((i) => i.number === Number(args[2]));
      issue.state = 'OPEN';
      issue.closedAt = null;
      return { stdout: '' };
    }
    if (verb === 'close') {
      const issue = issues.find((i) => i.url === args[2]);
      issue.state = 'CLOSED';
      issue.closedAt = state.clock().toISOString();
      return { stdout: '' };
    }
    return { stdout: '' };
  };
  return { run, issues, ops, state };
}

function world({ checks, autonomy = 2, extra = {}, seed = [] } = {}) {
  const store = tempStore();
  let clock = Date.parse('2026-12-01T12:00:00Z');
  let current = checks;
  const gh = fakeGitHub(seed);
  gh.state.clock = () => new Date(clock);
  const fetchImpl = fakeFetch({ 'https://mines.test/guardian/health': () => jsonResponse(healthDoc(current)) });
  const logs = [];
  const m = manifest({ autonomy_level: autonomy, ...extra });
  const poll = () => runPoll({
    store, manifests: [m], fetchImpl, run: gh.run, env: ENV, sleepImpl: noSleep,
    now: () => new Date(clock), log: (line) => logs.push(line),
  });
  return {
    store, gh, logs, poll,
    set: (next) => { current = next; },
    advance: (ms) => { clock += ms; },
  };
}

test('signatureFromTitle reads the signature out of a guardian title', () => {
  assert.equal(signatureFromTitle('[guardian] sev3 dot-press:queue:warning -- proposed remediation'), 'dot-press:queue:warning');
  assert.equal(signatureFromTitle('[guardian] sev1 dot-docs:availability:critical -- human needed'), 'dot-docs:availability:critical');
  assert.equal(signatureFromTitle('Some other issue about dot-press:queue:warning'), null);
  assert.equal(signatureFromTitle(undefined), null);
});

test('pickIssue prefers the oldest open issue, then a recently closed one, never another signature', () => {
  const now = new Date('2026-12-01T12:00:00Z');
  const t = (sig, tail = 'proposed remediation') => `[guardian] sev3 ${sig} -- ${tail}`;
  const issues = [
    { number: 9, title: t('dot-mines:queue:warning'), state: 'OPEN' },
    { number: 4, title: t('dot-mines:queue:warning'), state: 'OPEN' },
    { number: 2, title: t('dot-mines:queue:critical'), state: 'OPEN' },
  ];
  assert.equal(pickIssue(issues, 'dot-mines:queue:warning', now).number, 4);
  assert.equal(pickIssue(issues, 'dot-mines:scheduler:warning', now), null);

  const closed = [
    { number: 5, title: t('dot-mines:queue:warning'), state: 'CLOSED', closedAt: '2026-12-01T06:00:00Z' },
    { number: 3, title: t('dot-mines:queue:warning'), state: 'CLOSED', closedAt: '2026-11-20T06:00:00Z' },
  ];
  const picked = pickIssue(closed, 'dot-mines:queue:warning', now);
  assert.equal(picked.number, 5);
  assert.equal(picked.reuse, 'reopen');
  assert.equal(pickIssue([closed[1]], 'dot-mines:queue:warning', now), null, 'closed more than 24 h ago: a new issue');
  assert.equal(pickIssue('not a list', 'x', now), null);
});

test('a new incident whose signature already has an open issue comments on it instead of opening another', async () => {
  const w = world({
    checks: { queue: { status: 'warning' } },
    seed: [{ number: 1, url: `https://github.com/${REPO}/issues/1`, title: '[guardian] sev3 dot-mines:queue:warning -- proposed remediation', state: 'OPEN', comments: 0 }],
  });
  const summary = await w.poll();
  assert.equal(summary[0].actions[0].issue, `https://github.com/${REPO}/issues/1`);
  assert.equal(w.gh.issues.length, 1, 'no new issue');
  assert.equal(w.gh.issues[0].comments, 1);
  assert.ok(!w.gh.ops.includes('create'));
});

test('a flapping check reuses one issue: open, close on recovery, reopen on recurrence', async () => {
  const w = world({ checks: { queue: { status: 'warning' } } });

  for (let cycle = 0; cycle < 5; cycle += 1) {
    w.set({ queue: { status: 'warning' } });
    await w.poll();
    w.advance(5 * MIN);
    w.set({ queue: { status: 'healthy' } });
    await w.poll();
    w.advance(5 * MIN);
  }

  assert.equal(w.gh.issues.length, 1, 'five flaps, one issue');
  assert.equal(w.gh.issues[0].state, 'CLOSED', 'closed after the last recovery');
  assert.equal(w.gh.ops.filter((op) => op === 'reopen').length, 4);
  assert.equal(w.gh.ops.filter((op) => op === 'close').length, 5);
});

test('resolving an incident closes the issue the guardian opened for it', async () => {
  const w = world({ checks: { queue: { status: 'warning' } } });
  await w.poll();
  assert.equal(w.gh.issues[0].state, 'OPEN');

  w.advance(5 * MIN);
  w.set({ queue: { status: 'healthy' } });
  const summary = await w.poll();
  assert.equal(w.gh.issues[0].state, 'CLOSED');
  assert.equal(summary[0].actions[0].issues_closed, 1);
});

test('with the local state lost, a recovery still closes the open issue found on GitHub', async () => {
  const w = world({ checks: { queue: { status: 'warning' } } });
  await w.poll();
  // Simulate an Actions cache miss: same GitHub, brand-new store, then the check recovers
  // while an incident is active again in the new store.
  const w2 = world({ checks: { queue: { status: 'warning' } }, seed: w.gh.issues });
  await w2.poll(); // reuses issue 1 (comment), records it for the new incident
  assert.equal(w2.gh.issues.length, 1);
  w2.advance(5 * MIN);
  w2.set({ queue: { status: 'healthy' } });
  await w2.poll();
  assert.equal(w2.gh.issues[0].state, 'CLOSED');
});

test('when the GitHub lookup fails the guardian still opens an issue (a duplicate beats a silent miss)', async () => {
  const w = world({ checks: { queue: { status: 'warning' } } });
  w.gh.state.failLookup = true;
  const summary = await w.poll();
  assert.match(summary[0].actions[0].issue, /issues\/1$/);
  assert.equal(w.gh.issues.length, 1);
});

test('an acknowledged check is observed and recorded, never raised as an issue', async () => {
  const w = world({
    checks: { telemetry_ingestion: { status: 'critical' } },
    extra: { acknowledged: [{ check: 'telemetry_ingestion', since: '2026-11-27', until: '2026-12-31', reason: 'Owner essential-only cron order: Mines scheduler paused.', max_status: 'critical' }] },
  });
  const summary = await w.poll();
  assert.equal(summary[0].actions[0].action, 'observe');
  assert.equal(w.gh.ops.length, 0, 'no GitHub call at all');
  assert.match(w.logs.join('\n'), /observe/);
});

test('an expired acknowledgement no longer suppresses the issue', async () => {
  const w = world({
    checks: { telemetry_ingestion: { status: 'critical' } },
    extra: { acknowledged: [{ check: 'telemetry_ingestion', since: '2026-10-01', until: '2026-11-30', reason: 'Owner essential-only cron order: Mines scheduler paused.' }] },
  });
  const summary = await w.poll();
  assert.equal(summary[0].actions[0].action, 'recommend');
  assert.equal(w.gh.issues.length, 1);
});

test('acknowledgements cannot hide an outage, and must be bounded and explained', () => {
  const base = {
    platform: 'dot-mines', health_url: 'https://mines.test/guardian/health', token_env: 'T',
    repo: REPO, default_branch: 'main', deploy: { workflow: 'deploy.yml' }, autonomy_level: 2,
  };
  const ack = (over) => ({ ...base, acknowledged: [{ check: 'queue', since: '2026-12-01', until: '2026-12-31', reason: 'An owner decision, written down.', ...over }] });
  assert.doesNotThrow(() => validateManifest(ack({})));
  assert.throws(() => validateManifest(ack({ check: 'availability' })), /never be acknowledged/);
  assert.throws(() => validateManifest(ack({ check: 'database' })), /never be acknowledged/);
  assert.throws(() => validateManifest(ack({ reason: 'x' })), /needs a reason/);
  assert.throws(() => validateManifest(ack({ until: '2027-06-30' })), /at most 92 days/);
  assert.throws(() => validateManifest(ack({ until: '31/12/2026' })), /YYYY-MM-DD/);
  assert.throws(() => validateManifest({ ...base, acknowledged: 'queue' }), /must be an array/);
});

test('a sev1 is escalated even if an acknowledgement were passed in', () => {
  const d = evaluate({
    incident: { check_key: 'queue', severity: 'sev1', attempts: 0 },
    manifest: manifest({ autonomy_level: 2 }),
    acknowledgement: { until: '2026-12-31', reason: 'x' },
  });
  assert.equal(d.action, 'escalate');
});

test('acknowledgementFor honours the window, inclusive of the last day', () => {
  const m = { acknowledged: [{ check: 'queue', since: '2026-12-01', until: '2026-12-31', reason: 'r' }] };
  assert.ok(acknowledgementFor(m, 'queue', new Date('2026-12-31T23:00:00Z')));
  assert.equal(acknowledgementFor(m, 'queue', new Date('2027-01-01T00:00:01Z')), null);
  assert.equal(acknowledgementFor(m, 'queue', new Date('2026-11-30T23:59:59Z')), null);
  assert.equal(acknowledgementFor(m, 'scheduler', new Date('2026-12-10T00:00:00Z')), null);
});

test('planBacklogCleanup keeps the oldest open issue per signature and closes the rest', () => {
  const t = (sig) => `[guardian] sev1 ${sig} -- human needed`;
  const plan = planBacklogCleanup({
    'sakhilebhayi/Dot.Charts': [
      { number: 30, title: t('dot-charts:availability:critical'), url: 'u30' },
      { number: 12, title: t('dot-charts:availability:critical'), url: 'u12' },
      { number: 31, title: t('dot-charts:availability:critical'), url: 'u31' },
      { number: 40, title: '[guardian] sev3 dot-charts:access:warning -- proposed remediation', url: 'u40' },
      { number: 41, title: 'unrelated', url: 'u41' },
    ],
  });
  assert.deepEqual(plan, [{
    repo: 'sakhilebhayi/Dot.Charts', signature: 'dot-charts:availability:critical', keep: 12, keep_url: 'u12', close: [30, 31],
  }]);
});

test('the committed manifests validate, including their acknowledgements', async () => {
  const { loadManifests } = await import('../src/registry.js');
  const dir = new URL('../../../platforms/guardian', import.meta.url).pathname;
  const manifests = loadManifests(dir);
  for (const m of manifests) {
    for (const ack of m.acknowledged ?? []) {
      assert.ok(ack.reason.length >= 10, m.platform);
    }
  }
  assert.ok(readFileSync(new URL('../src/issues.js', import.meta.url), 'utf8').includes('REOPEN_WINDOW_MS'));
});

test('a sustained sev1 is ONE incident and ONE issue for the whole outage, closed on recovery (F-01 root cause)', async () => {
  const { listIncidents } = await import('../src/store.js');
  const w = world({ checks: { database: { status: 'critical' } } });
  for (let i = 0; i < 10; i += 1) { await w.poll(); w.advance(5 * MIN); }
  assert.equal(listIncidents(w.store).length, 1, 'ten polls of the same outage, one incident');
  assert.equal(w.gh.issues.length, 1);
  assert.equal(w.gh.ops.filter((op) => op === 'create').length, 1);
  assert.equal(w.gh.ops.filter((op) => op === 'comment').length, 0, 'not even a comment per poll');
  w.set({ database: { status: 'healthy' } });
  await w.poll();
  assert.equal(listIncidents(w.store)[0].status, 'resolved');
  assert.equal(w.gh.issues[0].state, 'CLOSED');
});

test('an acknowledgement covers warnings only unless it says max_status critical (EA-8)', () => {
  const m = { acknowledged: [
    { check: 'scheduler', since: '2026-12-01', until: '2026-12-31', reason: 'r' },
    { check: 'telemetry_ingestion', since: '2026-12-01', until: '2026-12-31', reason: 'r', max_status: 'critical' },
  ] };
  const at = new Date('2026-12-10T00:00:00Z');
  assert.ok(acknowledgementFor(m, 'scheduler', at, 'sev3'));
  assert.equal(acknowledgementFor(m, 'scheduler', at, 'sev2'), null, 'a critical scheduler failure is raised');
  assert.ok(acknowledgementFor(m, 'telemetry_ingestion', at, 'sev2'));
  assert.equal(acknowledgementFor(m, 'telemetry_ingestion', at, 'sev1'), null);
});

test('fetch-failure checks can never be acknowledged (EA-8)', () => {
  const base = { platform: 'dot-mines', health_url: 'https://mines.test/guardian/health', token_env: 'T', repo: REPO, default_branch: 'main', deploy: { workflow: 'deploy.yml' }, autonomy_level: 2 };
  for (const check of ['access', 'maintenance', 'contract', 'config']) {
    assert.throws(() => validateManifest({ ...base, acknowledged: [{ check, since: '2026-12-01', until: '2026-12-31', reason: 'An owner decision, written down.' }] }), /fetch-failure/);
  }
  assert.throws(() => validateManifest({ ...base, acknowledged: [{ check: 'queue', since: '2026-12-01', until: '2026-12-31', reason: 'An owner decision, written down.', max_status: 'sev1' }] }), /max_status/);
});

test('a check first recommended at warning that becomes a sev1 is escalated: issue retitled, run fails (EA-8)', async () => {
  const { listIncidents } = await import('../src/store.js');
  const { newSev1Escalations } = await import('../src/report.js');
  const w = world({ checks: { database: { status: 'warning' } } });
  const first = await w.poll();
  assert.equal(first[0].actions[0].action, 'recommend');
  w.advance(5 * MIN);
  w.set({ database: { status: 'critical' } });
  const second = await w.poll();
  assert.equal(second[0].actions[0].action, 'escalate');
  assert.notEqual(second[0].actions[0].issue, 'already-open');
  assert.equal(listIncidents(w.store)[0].status, 'escalated');
  assert.equal(newSev1Escalations(second).length, 1, 'the owner is emailed');
  assert.equal(w.gh.issues.length, 1, 'same issue');
  assert.ok(w.gh.ops.includes('edit'), 'retitled to human needed');
  w.advance(5 * MIN);
  const third = await w.poll();
  assert.equal(newSev1Escalations(third).length, 0, 'once per outage');
});

test('an issue a human closed as not planned gets a comment, not a reopen (EA-8)', async () => {
  const w = world({
    checks: { queue: { status: 'warning' } },
    seed: [{ number: 1, url: `https://github.com/${REPO}/issues/1`, title: '[guardian] sev3 dot-mines:queue:warning -- proposed remediation', state: 'CLOSED', stateReason: 'NOT_PLANNED', closedAt: '2026-12-01T11:00:00Z', comments: 0 }],
  });
  await w.poll();
  assert.equal(w.gh.issues[0].state, 'CLOSED');
  assert.equal(w.gh.issues[0].comments, 1);
  assert.ok(!w.gh.ops.includes('reopen'));
  assert.equal(w.gh.issues.length, 1);
});

test('legacy escalated rows cannot absorb a new outage, and a recovery clears them in one poll (EA-8)', async () => {
  const { insertIncident, setIncidentStatus, listIncidents } = await import('../src/store.js');
  const { newSev1Escalations } = await import('../src/report.js');
  const w = world({ checks: { database: { status: 'healthy' } } });
  // Three stray escalated rows from the pre-EA-5 flood, last seen days ago.
  for (let i = 0; i < 3; i += 1) {
    insertIncident(w.store, { incident_uid: `old-${i}`, platform: 'dot-mines', check_key: 'database', signature: 'dot-mines:database:critical', severity: 'sev1', detail: {} }, new Date('2026-11-23T10:00:00Z'));
    setIncidentStatus(w.store, `old-${i}`, 'escalated', new Date('2026-11-23T10:00:00Z'));
  }
  // The guardian has been polling since (production always has a previous poll).
  const { recordReachability } = await import('../src/store.js');
  recordReachability(w.store, 'dot-mines', { ok: true, at: new Date('2026-12-01T11:55:00Z') });
  // A NEW outage now: a fresh incident, a fresh alarm.
  w.set({ database: { status: 'critical' } });
  const outage = await w.poll();
  assert.equal(outage[0].opened, 1);
  assert.equal(newSev1Escalations(outage).length, 1);
  // Recovery: the newest owner resolves; nothing old is left owning the check.
  w.advance(5 * MIN);
  w.set({ database: { status: 'healthy' } });
  const healed = await w.poll();
  assert.equal(healed[0].resolved, 1);
  const statuses = listIncidents(w.store).map((i) => i.status).sort();
  assert.deepEqual(statuses, ['resolved', 'superseded', 'superseded', 'superseded']);
});

test('a recovery with several stray owners resolves the newest and supersedes the rest, closing one issue (EA-8)', async () => {
  const { insertIncident, setIncidentStatus, listIncidents } = await import('../src/store.js');
  const w = world({ checks: { queue: { status: 'healthy' } } });
  for (let i = 0; i < 4; i += 1) {
    insertIncident(w.store, { incident_uid: `q-${i}`, platform: 'dot-mines', check_key: 'queue', signature: 'dot-mines:queue:warning', severity: 'sev3', detail: {} }, new Date('2026-12-01T11:00:00Z'));
  }
  setIncidentStatus(w.store, 'q-0', 'escalated');
  const summary = await w.poll();
  assert.equal(summary[0].resolved, 1);
  assert.deepEqual(listIncidents(w.store).map((i) => i.status).sort(), ['resolved', 'superseded', 'superseded', 'superseded']);
  assert.ok(w.gh.ops.filter((op) => op === 'close').length <= 1, 'no burst of issue closes');
});

test('platform check keys are reduced to plain identifiers before they reach titles or search (EA-8)', async () => {
  const { sanitizeCheckKey } = await import('../src/health.js');
  assert.equal(sanitizeCheckKey('queue'), 'queue');
  assert.equal(sanitizeCheckKey('Queue "x" @owner'), 'queue__x___owner');
  assert.equal(sanitizeCheckKey(''), 'unnamed_check');
  assert.equal(sanitizeCheckKey('a'.repeat(100)).length, 64);
});

test('a continuing sev1 polled hours apart stays ONE incident and ONE alarm (EA-8 verifier, slow polls)', async () => {
  const { listIncidents } = await import('../src/store.js');
  const { newSev1Escalations } = await import('../src/report.js');
  const w = world({ checks: { database: { status: 'critical' } } });
  let alarms = 0;
  for (let i = 0; i < 4; i += 1) {
    alarms += newSev1Escalations(await w.poll()).length;
    w.advance(70 * MIN); // the Worker died: polls are 70 minutes apart
  }
  assert.equal(alarms, 1);
  assert.equal(listIncidents(w.store).length, 1);
});

test('two raw check keys that clean to the same name keep the worse status (EA-8 verifier)', async () => {
  const { normalizeChecks } = await import('../src/health.js');
  const checks = normalizeChecks({ reachable: true, status: 'critical', checks: {
    'Queue-Depth': { status: 'critical' }, queue_depth: { status: 'healthy' },
  } });
  assert.equal(checks.queue_depth.status, 'critical');
});
