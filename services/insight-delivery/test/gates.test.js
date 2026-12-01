import test from 'node:test';
import assert from 'node:assert/strict';
import { runEthicsGate, runSecurityGate, PROHIBITED_TARGET_METRICS } from '../src/gates.js';

test('an insight with no declared target metric passes the ethics gate', () => {
  const result = runEthicsGate({ statement: 'Three platforms hit the same onboarding bottleneck last week.' });
  assert.equal(result.passed, true);
});

test('an insight declaring a prohibited target metric fails the ethics gate', () => {
  const result = runEthicsGate({ statement: 'x', targetMetric: 'app_open_count' });
  assert.equal(result.passed, false);
  assert.match(result.reason, /app_open_count/);
});

test('every prohibited metric in the list is individually rejected', () => {
  for (const metric of PROHIBITED_TARGET_METRICS) {
    const result = runEthicsGate({ statement: 'x', targetMetric: metric });
    assert.equal(result.passed, false, `expected ${metric} to be rejected`);
  }
});

test('a public insight passes the security gate for a public-cleared platform', () => {
  const result = runSecurityGate({ classification: 'public' }, ['public']);
  assert.equal(result.passed, true);
});

test('a restricted insight fails the security gate for a public-only-cleared platform', () => {
  const result = runSecurityGate({ classification: 'restricted' }, ['public']);
  assert.equal(result.passed, false);
  assert.match(result.reason, /not cleared/);
});

test('a restricted insight passes the security gate for a platform cleared for restricted', () => {
  const result = runSecurityGate({ classification: 'restricted' }, ['public', 'restricted']);
  assert.equal(result.passed, true);
});

test('an insight with no declared classification defaults to public and passes for any clearance', () => {
  const result = runSecurityGate({}, ['public']);
  assert.equal(result.passed, true);
});

test('gates.js exposes no governance function -- Governance is never invoked for an Insight candidate by construction', async () => {
  const exported = await import('../src/gates.js');
  const exportNames = Object.keys(exported);
  assert.ok(!exportNames.some((name) => /governance/i.test(name)), `found a governance-named export: ${exportNames.join(', ')}`);
});

test('with requireDeclaredMetric, a payload that names no metric is refused (EA-7, S-14)', async () => {
  const { runEthicsGate } = await import('../src/gates.js');
  assert.equal(runEthicsGate({ statement: 'x' }, { requireDeclaredMetric: true }).passed, false);
  assert.equal(runEthicsGate({ statement: 'x', targetMetric: 'none' }, { requireDeclaredMetric: true }).passed, true);
  assert.equal(runEthicsGate({ statement: 'x' }).passed, true, 'the library default is unchanged');
});

test('the CLI clearance is public only and cannot be widened by a payload (EA-7, S-14)', async () => {
  const { spawnSync } = await import('node:child_process');
  const cli = new URL('../src/cli.js', import.meta.url).pathname;
  const payload = JSON.stringify({ statement: 'x', targetMetric: 'none', classification: 'restricted', targetPlatformClearance: ['public', 'restricted'] });
  const r = spawnSync(process.execPath, [cli, 'record'], { input: payload, env: { PATH: process.env.PATH }, encoding: 'utf8' });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /security gate rejected/);
  assert.match(r.stderr, /is ignored/);
});
