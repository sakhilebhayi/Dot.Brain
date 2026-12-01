import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * One GitHub issue per signature, not one per incident (EA-1, finding F-01).
 *
 * Before this, every open -> resolve -> open cycle made a new incident and a
 * new issue, and a resolved incident never closed its issue: by 2026-12-01
 * the guardian had 2,773 open issues across 11 platform repositories, most of
 * them duplicates (about 78 sev1 availability issues per platform from one
 * day). A real sev1 would have been issue number 2,774.
 *
 * The lookup asks GitHub, not the local store, because the store rides the
 * Actions cache and can be lost: GitHub is the only record that survives.
 */

export const TITLE_PREFIX = '[guardian]';

/** A closed issue for the same signature is reopened, not duplicated, within this window. */
export const REOPEN_WINDOW_MS = 24 * 60 * 60 * 1000;

/** `[guardian] sev3 dot-press:queue:warning -- proposed remediation` -> `dot-press:queue:warning`. */
export function signatureFromTitle(title) {
  const match = String(title ?? '').match(/^\[guardian\] sev\d (\S+) -- /);
  return match ? match[1] : null;
}

/**
 * Pick the issue to reuse for `signature` from a list of issues (gh JSON).
 * Prefers the OLDEST open one (the canonical thread); otherwise the most
 * recently closed one if it closed inside the reopen window. Pure.
 */
export function pickIssue(issues, signature, now = new Date()) {
  const mine = (Array.isArray(issues) ? issues : [])
    .filter((issue) => signatureFromTitle(issue?.title) === signature);

  const open = mine
    .filter((issue) => String(issue.state).toUpperCase() === 'OPEN')
    .sort((a, b) => a.number - b.number);
  if (open.length > 0) {
    return { ...open[0], reuse: 'open' };
  }

  const recent = mine
    .filter((issue) => String(issue.state).toUpperCase() === 'CLOSED' && issue.closedAt)
    .filter((issue) => now.getTime() - Date.parse(issue.closedAt) <= REOPEN_WINDOW_MS)
    .sort((a, b) => Date.parse(b.closedAt) - Date.parse(a.closedAt));
  return recent.length > 0 ? { ...recent[0], reuse: 'reopen' } : null;
}

/**
 * Ask GitHub for the issue this signature already has. Never throws: when the
 * lookup fails the caller opens a new issue, as before (a duplicate is better
 * than a silent miss).
 */
export async function findIssueForSignature({ manifest, signature, run, now = new Date() }) {
  // Two small queries instead of one (EA-8): the oldest OPEN issue first, so
  // it is found however many duplicates a signature once had (a single
  // 50-result query could miss the one the backlog clean-up kept), then the
  // most recently closed ones for the 24-hour reopen.
  const query = async (state, sort, limit) => {
    try {
      const { stdout } = await run('gh', [
        'issue', 'list',
        '-R', manifest.repo,
        '--state', state,
        '--search', `"${signature}" in:title ${sort}`,
        '--json', 'number,url,state,title,closedAt,stateReason',
        '--limit', String(limit),
      ]);
      const parsed = JSON.parse(String(stdout ?? '').trim() || '[]');
      return Array.isArray(parsed) ? parsed : null;
    } catch {
      return null;
    }
  };
  const open = await query('open', 'sort:created-asc', 100);
  if (open === null) return null;
  const openPick = pickIssue(open, signature, now);
  if (openPick?.reuse === 'open') return openPick;
  const closed = await query('closed', 'sort:updated-desc', 10);
  return closed === null ? null : pickIssue(closed, signature, now);
}

function bodyFile(text) {
  const file = join(mkdtempSync(join(tmpdir(), 'guardian-issue-')), 'body.md');
  writeFileSync(file, text);
  return file;
}

/**
 * Open the issue for an incident, or, when its signature already has one,
 * reopen it if needed and add a short comment. Returns the issue URL.
 */
export async function openOrReuseIssue({ manifest, incident, run, title, body, comment, now = new Date() }) {
  const existing = await findIssueForSignature({ manifest, signature: incident.signature, run, now });

  if (existing) {
    // A human closed it as "not planned": say it recurred, but do not undo
    // their decision by reopening it (EA-8).
    const humanDeclined = String(existing.stateReason ?? '').toUpperCase() === 'NOT_PLANNED';
    if (existing.reuse === 'reopen' && !humanDeclined) {
      await run('gh', ['issue', 'reopen', String(existing.number), '-R', manifest.repo]);
    }
    // An escalation reusing a recommendation issue makes the title say a
    // human is needed (EA-8): the comment alone would sit under "proposed
    // remediation".
    if (title && / -- human needed$/.test(title) && !/ -- human needed$/.test(existing.title ?? '')) {
      await run('gh', ['issue', 'edit', String(existing.number), '-R', manifest.repo, '--title', title]);
    }
    await run('gh', [
      'issue', 'comment', String(existing.number),
      '-R', manifest.repo,
      '--body-file', bodyFile(comment ?? body),
    ]);
    return existing.url ?? null;
  }

  const result = await run('gh', [
    'issue', 'create',
    '-R', manifest.repo,
    '--title', title,
    '--body-file', bodyFile(body),
  ]);
  return (result.stdout ?? '').trim() || null;
}

/**
 * Close the issue(s) of a resolved incident. `urls` are the issues the store
 * recorded for it; with none recorded (state lost) GitHub is asked for the
 * open issue of the signature. Never throws: returns what it closed and what
 * failed, for the log.
 */
export async function closeIssuesForResolved({ manifest, incident, urls = [], run, now = new Date() }) {
  let targets = [...new Set(urls.filter(Boolean))];
  if (targets.length === 0) {
    const existing = await findIssueForSignature({ manifest, signature: incident.signature, run, now });
    if (existing && existing.reuse === 'open' && existing.url) {
      targets = [existing.url];
    }
  }

  const closed = [];
  const failed = [];
  for (const url of targets) {
    try {
      await run('gh', [
        'issue', 'close', url,
        '--comment',
        `Resolved: \`${incident.check_key}\` on ${incident.platform} reported healthy at ${now.toISOString()} `
          + `(incident \`${incident.incident_uid}\`). Closed by the Dot.Brain guardian; `
          + 'it reopens this issue if the same signature fails again within 24 hours.',
      ]);
      closed.push(url);
    } catch (error) {
      failed.push({ url, error: String(error.stderr || error.message).split('\n')[0].slice(0, 200) });
    }
  }
  return { closed, failed };
}

/**
 * Plan the one-off backlog clean-up: per (repo, signature), keep the oldest
 * open issue and close every other one with a pointer to it. Pure; the CLI
 * prints this plan and applies it only with --apply.
 */
export function planBacklogCleanup(issuesByRepo) {
  const plan = [];
  for (const [repo, issues] of Object.entries(issuesByRepo)) {
    const groups = new Map();
    for (const issue of issues) {
      const signature = signatureFromTitle(issue.title);
      if (!signature) continue;
      if (!groups.has(signature)) groups.set(signature, []);
      groups.get(signature).push(issue);
    }
    for (const [signature, group] of groups) {
      const sorted = [...group].sort((a, b) => a.number - b.number);
      const [keep, ...close] = sorted;
      if (close.length > 0) {
        plan.push({ repo, signature, keep: keep.number, keep_url: keep.url, close: close.map((issue) => issue.number) });
      }
    }
  }
  return plan;
}
