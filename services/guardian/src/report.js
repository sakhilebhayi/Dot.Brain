import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { CURRENT_STATUSES, listEscalations, listIncidents } from './store.js';

/**
 * Aggregate guardian state into the dashboard's numbers.
 */
export function summarize(store, now = new Date()) {
  const incidents = listIncidents(store);
  const escalations = listEscalations(store);
  const deployments = store.prepare('SELECT * FROM deployments ORDER BY id DESC').all();
  const breakers = store.prepare('SELECT * FROM breaker').all();

  const active = incidents.filter((incident) => CURRENT_STATUSES.includes(incident.status)); // escalated counts: it is waiting for a human (EA-8)
  const resolved = incidents.filter((incident) => incident.status === 'resolved');
  const autoFixed = resolved.filter((incident) => incident.attempts > 0);
  const attempted = incidents.filter((incident) => incident.attempts > 0);

  const mttrMinutes = resolved.length === 0 ? null : Math.round(
    resolved.reduce((sum, incident) => {
      const opened = Date.parse(incident.first_seen);
      const closed = Date.parse(incident.resolved_at ?? incident.last_seen);
      return sum + Math.max(0, closed - opened);
    }, 0) / resolved.length / 60000,
  );

  const signatureCounts = {};
  for (const incident of incidents) {
    signatureCounts[incident.signature] = (signatureCounts[incident.signature] ?? 0) + 1;
  }
  const topSignatures = Object.entries(signatureCounts)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 10);

  return {
    generated_at: now.toISOString(),
    totals: {
      incidents: incidents.length,
      active: active.length,
      resolved: resolved.length,
      escalated: incidents.filter((incident) => incident.status === 'escalated').length,
      auto_fixed: autoFixed.length,
      rollbacks: deployments.filter((deployment) => deployment.kind === 'rollback').length,
      deployments: deployments.length,
      escalations: escalations.length,
      success_rate: attempted.length > 0 ? Number((autoFixed.length / attempted.length).toFixed(2)) : null,
      mttr_minutes: mttrMinutes,
    },
    active,
    recent: incidents.slice(0, 25),
    breakers,
    top_signatures: topSignatures,
    recent_deployments: deployments.slice(0, 10),
    recent_escalations: escalations.slice(0, 10),
  };
}

// Each colour carries white text at >= 4.5:1 (WCAG AA for small text); EA-3 darkened the two that did not.
export const STATUS_COLORS = {
  open: '#c0392b',
  remediating: '#8a5a00',
  resolved: '#1e7a43',
  escalated: '#7d3c98',
  rolled_back: '#8a5a00',
};

/**
 * Everything in the store can come from a platform's health document (check
 * keys, messages, reasons), so every value is escaped before it reaches HTML
 * (EA-3, S-07). Links are kept only when they are https.
 */
export function esc(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function link(url) {
  return /^https:\/\/[^\s"'<>]+$/.test(String(url ?? '')) ? `<a href="${esc(url)}">${esc(url)}</a>` : esc(url);
}

function table(caption, headers, rows) {
  return `<table>
<caption>${esc(caption)}</caption>
<thead><tr>${headers.map((h) => `<th scope="col">${esc(h)}</th>`).join('')}</tr></thead>
<tbody>
${rows.join('\n')}
</tbody>
</table>`;
}

/**
 * Render the guardian dashboard as one self-contained HTML file.
 */
export function renderHtml(summary) {
  const t = summary.totals;
  const stat = (label, value) => `<div class="stat"><div class="v">${esc(value ?? '--')}</div><div class="l">${esc(label)}</div></div>`;
  const row = (incident) => `<tr>
    <td><code>${esc(incident.incident_uid)}</code></td>
    <td>${esc(incident.platform)}</td>
    <td><code>${esc(incident.signature)}</code></td>
    <td>${esc(incident.severity)}</td>
    <td><span class="badge" style="background:${STATUS_COLORS[incident.status] ?? '#555'}">${esc(incident.status)}</span></td>
    <td>${esc(incident.attempts)}</td>
    <td>${esc(incident.first_seen)}</td>
  </tr>`;

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Dot Guardian</title>
<style>
  :root { color-scheme: light; }
  body { font-family: ui-sans-serif, system-ui, sans-serif; margin: 2rem; background: #f6f4ef; color: #1c1c1c; }
  h1 { margin: 0 0 .25rem; } .sub { color: #595959; margin-bottom: 2rem; }
  .stats { display: flex; flex-wrap: wrap; gap: 1rem; margin-bottom: 2rem; }
  .stat { background: #fff; border: 1px solid #e3ded2; border-radius: 8px; padding: 1rem 1.5rem; min-width: 8rem; }
  .stat .v { font-size: 1.8rem; font-weight: 700; } .stat .l { color: #595959; font-size: .85rem; }
  table { border-collapse: collapse; width: 100%; background: #fff; border: 1px solid #e3ded2; border-radius: 8px; overflow: hidden; }
  caption { text-align: left; font-weight: 600; padding: .5rem .75rem; }
  th, td { text-align: left; padding: .5rem .75rem; border-bottom: 1px solid #eee9dd; font-size: .9rem; }
  th { background: #efe9da; }
  .badge { color: #fff; border-radius: 4px; padding: .1rem .5rem; font-size: .8rem; }
  code { font-size: .85em; }
  section { margin-bottom: 2.5rem; overflow-x: auto; }
  a:focus-visible { outline: 2px solid #1c1c1c; outline-offset: 2px; }
</style>
</head>
<body>
<main>
<h1>Dot Guardian</h1>
<p class="sub">Production guardian &middot; generated ${esc(summary.generated_at)}</p>
<div class="stats">
  ${stat('Active incidents', t.active)}
  ${stat('Resolved', t.resolved)}
  ${stat('Auto-fixed', t.auto_fixed)}
  ${stat('Escalated', t.escalated)}
  ${stat('Rollbacks', t.rollbacks)}
  ${stat('Deployments', t.deployments)}
  ${stat('Fix success rate', t.success_rate === null ? '--' : `${Math.round(t.success_rate * 100)}%`)}
  ${stat('MTTR (min)', t.mttr_minutes)}
</div>
<section>
<h2>Circuit breakers</h2>
${summary.breakers.length === 0 ? '<p>All closed.</p>' : table('Circuit breaker per platform', ['Platform', 'State', 'Consecutive failures', 'Opened', 'Reason'],
    summary.breakers.map((breaker) => `<tr><td>${esc(breaker.platform)}</td><td>${esc(breaker.state)}</td><td>${esc(breaker.consecutive_failures)}</td><td>${esc(breaker.opened_at)}</td><td>${esc(breaker.reason)}</td></tr>`))}
</section>
<section>
<h2>Recent incidents</h2>
${table('Most recent incidents, newest first', ['Incident', 'Platform', 'Signature', 'Severity', 'Status', 'Attempts', 'First seen'], summary.recent.map(row))}
</section>
<section>
<h2>Most recurring signatures</h2>
${table('Signatures by number of incidents', ['Signature', 'Occurrences'],
    summary.top_signatures.map(([signature, count]) => `<tr><td><code>${esc(signature)}</code></td><td>${esc(count)}</td></tr>`))}
</section>
<section>
<h2>Recent deployments</h2>
${table('Deployments the guardian triggered', ['Platform', 'Kind', 'Workflow', 'Incident', 'Triggered'],
    summary.recent_deployments.map((deployment) => `<tr><td>${esc(deployment.platform)}</td><td>${esc(deployment.kind)}</td><td>${esc(deployment.workflow)}</td><td><code>${esc(deployment.incident_uid)}</code></td><td>${esc(deployment.triggered_at)}</td></tr>`))}
</section>
<section>
<h2>Escalations &amp; recommendations</h2>
${table('Issues the guardian raised', ['Platform', 'Incident', 'Reason', 'Issue', 'Raised'],
    summary.recent_escalations.map((escalationRow) => `<tr><td>${esc(escalationRow.platform)}</td><td><code>${esc(escalationRow.incident_uid)}</code></td><td>${esc(escalationRow.reason)}</td><td>${link(escalationRow.issue_url)}</td><td>${esc(escalationRow.raised_at)}</td></tr>`))}
</section>
</main>
</body>
</html>`;
}

export function writeReport(store, outPath, now = new Date()) {
  const summary = summarize(store, now);
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, renderHtml(summary));
  return summary;
}

/**
 * What a poll may print to a PUBLIC Actions log (EA-3, S-05): per platform its
 * overall status and counts, never check names, incident ids, issue links or
 * error text. The detail is in Dot.Memory and in the issues.
 */
export function publicSummary(summary) {
  const lines = summary.map((p) => {
    const active = p.opened + p.ongoing;
    const failed = (p.actions ?? []).filter((a) => a.error || a.issue_error).length;
    return `${p.platform}: ${p.reachable ? p.status : 'unreachable'}, ${active} active (${p.opened} new), ${p.resolved} resolved${failed ? `, ${failed} action(s) failed` : ''}`;
  });
  const active = summary.reduce((n, p) => n + p.opened + p.ongoing, 0);
  lines.push(`total: ${summary.length} platform(s), ${active} active incident(s)`);
  return lines.join('\n');
}

/**
 * Sev1 escalations this poll raised for the FIRST time (EA-5, N-01). The CLI
 * fails the run for these, and GitHub emails a failed run to whoever
 * triggered it: the Worker dispatches with the owner's token, so the owner
 * gets an email. Issues alone reach nobody: they are opened with the owner's
 * own token, and GitHub does not notify you of your own actions.
 */
export function newSev1Escalations(summary) {
  return summary.flatMap((p) => (p.actions ?? [])
    // A sev1 whose issue could NOT be opened (token expired, API down) alarms
    // too, every poll until it succeeds: the email must not depend on the
    // issue it is about (EA-8).
    .filter((a) => a.action === 'escalate' && a.severity === 'sev1' && ((a.issue && a.issue !== 'already-open') || a.error))
    .map((a) => ({ platform: p.platform, incident_uid: a.incident_uid, issue: a.issue })));
}
