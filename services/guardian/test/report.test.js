import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { summarize, writeReport } from '../src/report.js';
import {
  insertIncident,
  recordDeployment,
  recordEscalation,
  setIncidentStatus,
  incrementAttempts,
} from '../src/store.js';
import { tempStore } from './helpers.js';

function seed(store) {
  const openIncident = insertIncident(store, {
    incident_uid: 'grd-a', platform: 'dot-mines', check_key: 'queue',
    signature: 'dot-mines:queue:critical', severity: 'sev2', detail: null,
  }, new Date('2026-08-25T10:00:00Z'));

  const fixed = insertIncident(store, {
    incident_uid: 'grd-b', platform: 'dot-mines', check_key: 'integration_sync',
    signature: 'dot-mines:integration_sync:critical', severity: 'sev2', detail: null,
  }, new Date('2026-08-25T09:00:00Z'));
  incrementAttempts(store, 'grd-b');
  setIncidentStatus(store, 'grd-b', 'resolved', new Date('2026-08-25T09:30:00Z'));

  insertIncident(store, {
    incident_uid: 'grd-c', platform: 'dot-mines', check_key: 'database',
    signature: 'dot-mines:database:critical', severity: 'sev1', detail: null,
  });
  setIncidentStatus(store, 'grd-c', 'escalated');

  recordDeployment(store, { platform: 'dot-mines', incident_uid: 'grd-b', kind: 'deploy', workflow: 'deploy.yml' });
  recordDeployment(store, { platform: 'dot-mines', incident_uid: 'grd-b', kind: 'rollback', workflow: 'deploy.yml' });
  recordEscalation(store, { incident_uid: 'grd-c', platform: 'dot-mines', reason: 'sev1', issue_url: 'https://github.com/x/issues/1' });

  return openIncident;
}

test('summarize computes the dashboard totals', () => {
  const store = tempStore();
  seed(store);

  const summary = summarize(store);

  assert.equal(summary.totals.incidents, 3);
  assert.equal(summary.totals.active, 2, "open + escalated: an escalated incident is still current (EA-8)");
  assert.equal(summary.totals.resolved, 1);
  assert.equal(summary.totals.escalated, 1);
  assert.equal(summary.totals.auto_fixed, 1);
  assert.equal(summary.totals.rollbacks, 1);
  assert.equal(summary.totals.escalations, 1);
  assert.equal(summary.totals.success_rate, 1);
  assert.equal(summary.totals.mttr_minutes, 30);
});

test('writeReport renders a self-contained html dashboard', () => {
  const store = tempStore();
  seed(store);
  const out = join(mkdtempSync(join(tmpdir(), 'guardian-report-')), 'index.html');

  writeReport(store, out);
  const html = readFileSync(out, 'utf8');

  assert.match(html, /Dot Guardian/);
  assert.match(html, /grd-a/);
  assert.match(html, /dot-mines:queue:critical/);
  assert.match(html, /github\.com\/x\/issues\/1/);
  assert.doesNotMatch(html, /<script src=|https:\/\/cdn/);
});

test('the dashboard escapes everything a platform could have written (EA-3, S-07)', async () => {
  const { renderHtml } = await import('../src/report.js');
  const evil = '<img src=x onerror=alert(1)>';
  const html = renderHtml({
    generated_at: 'now',
    totals: { active: 1, resolved: 0, auto_fixed: 0, escalated: 0, rollbacks: 0, deployments: 0, success_rate: null, mttr_minutes: null },
    breakers: [{ platform: 'p', state: 'open', consecutive_failures: 2, opened_at: 'x', reason: evil }],
    recent: [{ incident_uid: 'u', platform: 'p', signature: `p:${evil}:critical`, severity: 'sev2', status: 'open', attempts: 0, first_seen: 'x' }],
    top_signatures: [[evil, 1]],
    recent_deployments: [],
    recent_escalations: [{ platform: 'p', incident_uid: 'u', reason: evil, issue_url: 'javascript:alert(1)', raised_at: 'x' }],
  });
  assert.ok(!html.includes('<img'), 'no raw tag survives');
  assert.ok(!html.includes('href="javascript:'), 'only https links are linked');
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.match(html, /<caption>/);
  assert.match(html, /<th scope="col">/);
});

test('every status badge keeps white text at WCAG AA contrast', async () => {
  const { STATUS_COLORS } = await import('../src/report.js');
  const lum = (hex) => {
    const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
      .map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  for (const [status, hex] of Object.entries(STATUS_COLORS)) {
    const ratio = 1.05 / (lum(hex) + 0.05);
    assert.ok(ratio >= 4.5, `${status} ${hex} is ${ratio.toFixed(2)}:1`);
  }
});

test('the public poll summary carries counts, never check names, incident ids or links (EA-3, S-05)', async () => {
  const { publicSummary } = await import('../src/report.js');
  const text = publicSummary([
    { platform: 'dot-mines', reachable: true, status: 'critical', opened: 1, ongoing: 2, resolved: 0,
      actions: [{ incident_uid: 'grd-dot-mines-1', action: 'recommend', issue: 'https://github.com/x/issues/1' }, { incident_uid: 'grd-2', error: 'boom secret-ish detail' }] },
    { platform: 'dot-docs', reachable: false, status: 'unreachable', opened: 0, ongoing: 0, resolved: 1, actions: [] },
  ]);
  assert.match(text, /dot-mines: critical, 3 active \(1 new\), 0 resolved, 1 action\(s\) failed/);
  assert.match(text, /dot-docs: unreachable/);
  assert.match(text, /total: 2 platform\(s\), 3 active incident\(s\)/);
  for (const leak of ['grd-', 'github.com', 'boom', 'recommend']) assert.ok(!text.includes(leak), leak);
});

test('only a NEW sev1 escalation fails the run (EA-5, N-01)', async () => {
  const { newSev1Escalations } = await import('../src/report.js');
  const found = newSev1Escalations([
    { platform: 'dot-docs', actions: [
      { incident_uid: 'a', action: 'escalate', severity: 'sev1', issue: 'https://github.com/x/issues/1' },
      { incident_uid: 'b', action: 'escalate', severity: 'sev1', issue: 'already-open' },
      { incident_uid: 'c', action: 'escalate', severity: 'sev2', issue: 'https://github.com/x/issues/2' },
      { incident_uid: 'd', action: 'recommend', severity: 'sev1', issue: 'https://github.com/x/issues/3' },
      { incident_uid: 'e', action: 'escalate', severity: 'sev1', issue: null, error: 'gh failed' },
    ] },
  ]);
  // 'e' (the issue could not be opened) alarms too since EA-8: the email must not depend on the issue.
  assert.deepEqual(found.map((e) => e.incident_uid), ['a', 'e']);
});

test('guardian-cron.yml turns exit 3 into a failed run and the heartbeat workflow exists', async () => {
  const { readFileSync } = await import('node:fs');
  const cron = readFileSync(new URL('../../../.github/workflows/guardian-cron.yml', import.meta.url), 'utf8');
  assert.match(cron, /"\$rc" -eq 3[\s\S]*?exit 3/);
  const beat = readFileSync(new URL('../../../.github/workflows/guardian-heartbeat.yml', import.meta.url), 'utf8');
  assert.match(beat, /workflow_dispatch/);
  assert.match(beat, /MAX_AGE_MIN/);
});
