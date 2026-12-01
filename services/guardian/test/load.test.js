import test from 'node:test';
import assert from 'node:assert/strict';
import { runPoll } from '../src/guardian.js';
import { fetchHealth, MAX_BODY_CHARS } from '../src/health.js';
import { fakeFetch, fakeRun, healthDoc, jsonResponse, manifest, noSleep, tempStore } from './helpers.js';

const ENV = { TEST_GUARDIAN_TOKEN: 'tok', DOT_MEMORY_URL: 'https://memory.test', DOT_MEMORY_TOKEN: 'm' };
const MIN = 60 * 1000;

function scene() {
  const store = tempStore();
  const writes = [];
  let recalls = 0;
  const fetchImpl = fakeFetch({
    'https://mines.test/guardian/health': () => jsonResponse(healthDoc({ queue: { status: 'warning' } })),
    'https://memory.test/api/ops/recall': () => { recalls += 1; return jsonResponse({ data: { matches: 0 } }); },
    'https://memory.test/api/ops/incidents': (url, options) => { writes.push(JSON.parse(options.body)); return jsonResponse({ data: {} }, 201); },
  });
  const run = fakeRun([
    { match: (cmd, args) => args[0] === 'issue' && args[1] === 'list', stdout: '[]' },
    { match: (cmd, args) => args[0] === 'issue' && args[1] === 'create', stdout: 'https://github.com/x/issues/1\n' },
  ]);
  let clock = Date.parse('2026-12-01T12:00:00Z');
  const poll = () => runPoll({ store, manifests: [manifest({ autonomy_level: 2 })], fetchImpl, run, env: ENV, sleepImpl: noSleep, now: () => new Date(clock) });
  return { poll, writes, recalls: () => recalls, advance: (ms) => { clock += ms; } };
}

test('an unchanged ongoing incident is written to Dot.Memory once an hour, not every poll (EA-4, P-01)', async () => {
  const s = scene();
  for (let i = 0; i < 12; i += 1) { await s.poll(); s.advance(5 * MIN); } // one hour of polls
  assert.equal(s.writes.length, 1, '12 polls, 1 write');
  assert.equal(s.recalls(), 1, '12 polls, 1 recall');
  await s.poll(); // 60 minutes after the first
  assert.equal(s.writes.length, 2, 'the hourly heartbeat');
});

test('an oversized health body is a contract failure, not parsed (EA-4, P-03)', async () => {
  const big = 'x'.repeat(MAX_BODY_CHARS + 1);
  const fetchImpl = fakeFetch({ 'https://mines.test/guardian/health': () => ({ ok: true, status: 200, text: async () => big }) });
  const result = await fetchHealth(manifest(), fetchImpl, { TEST_GUARDIAN_TOKEN: 't' });
  assert.equal(result.kind, 'contract');
  assert.match(result.reason, /larger than/);
});
