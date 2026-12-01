#!/usr/bin/env node
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';
import { loadManifests } from './registry.js';
import { assertTokenHosts } from './token-hosts.js';
import { CURRENT_STATUSES, openStore, listIncidents, listEscalations, breakerFor, resetBreaker } from './store.js';
import { runPoll } from './guardian.js';
import { memoryConfig, flush } from './memory-client.js';
import { writeReport, summarize, publicSummary, newSev1Escalations } from './report.js';
import { planBacklogCleanup } from './issues.js';
import { appendFileSync } from 'node:fs';

const execFileAsync = promisify(execFile);

const HERE = dirname(fileURLToPath(import.meta.url));
const DEFAULT_DB = process.env.GUARDIAN_DB ?? join(HERE, '..', 'data', 'guardian.sqlite');
const DEFAULT_MANIFEST_DIR = process.env.GUARDIAN_MANIFESTS ?? join(HERE, '..', '..', '..', 'platforms', 'guardian');
const DEFAULT_REPORT = process.env.GUARDIAN_REPORT ?? join(HERE, '..', 'dashboard', 'index.html');

async function run(cmd, args, opts = {}) {
  const { stdout } = await execFileAsync(cmd, args, { maxBuffer: 10 * 1024 * 1024, ...opts });
  return { stdout };
}

function usage() {
  console.log(`Usage: guardian <command>

Commands:
  poll [--platform <name>]   One detect/decide/act cycle for all (or one) platform(s)
                             exit 0 quiet, 1 incidents active, 3 a NEW sev1 was escalated, 2+ crash
  watch                      Poll forever, each platform on its own poll_interval_s
  status                     Platform health-at-a-glance from the local store
  incidents [--platform p]   List incidents in the local store
  escalations                List escalations / recommendations
  reset-breaker <platform>   Close an open circuit breaker (human acknowledgment)
  flush-memory               Retry queued Dot.Memory writes
  report                     Write the HTML dashboard (dashboard/index.html)
  dedupe-backlog [--apply]   Plan (default) or apply closing duplicate [guardian] issues,
                             keeping the oldest open issue per signature in each repo

Environment:
  GUARDIAN_DB          sqlite path (default: services/guardian/data/guardian.sqlite)
  GUARDIAN_MANIFESTS   manifest dir (default: platforms/guardian)
  GUARDIAN_REPORT      dashboard output path
  DOT_MEMORY_URL       Dot.Memory base URL (optional; outbox queues without it)
  DOT_MEMORY_TOKEN     Dot.Memory service token
  <token_env>          per-manifest platform health token (e.g. DOT_MINES_GUARDIAN_TOKEN)`);
}

function loadContext(argv) {
  const store = openStore(resolve(DEFAULT_DB));
  let manifests = assertTokenHosts(loadManifests(resolve(DEFAULT_MANIFEST_DIR)));
  const platformFlag = argv.indexOf('--platform');
  if (platformFlag !== -1) {
    const platform = argv[platformFlag + 1];
    manifests = manifests.filter((manifest) => manifest.platform === platform);
    if (manifests.length === 0) {
      throw new Error(`No manifest for platform "${platform}" in ${DEFAULT_MANIFEST_DIR}`);
    }
  }
  return { store, manifests };
}

async function main() {
  const [command, ...argv] = process.argv.slice(2);

  if (!command || command === 'help' || command === '--help') {
    usage();
    return 0;
  }

  if (command === 'poll') {
    const { store, manifests } = loadContext(argv);
    // In a public Actions log (GUARDIAN_PUBLIC_LOG=1) print counts only and
    // keep the policy lines; per-incident lines and the full JSON stay local.
    const publicLog = process.env.GUARDIAN_PUBLIC_LOG === '1';
    const log = publicLog ? (line) => { if (String(line).startsWith('policy:')) console.error(line); } : console.error;
    const summary = await runPoll({ store, manifests, run, log });
    console.log(publicLog ? publicSummary(summary) : JSON.stringify(summary, null, 2));
    // A glanceable status per poll on the run page (EA-4, U-02); counts only.
    if (publicLog && process.env.GITHUB_STEP_SUMMARY) {
      appendFileSync(process.env.GITHUB_STEP_SUMMARY, `## Guardian poll\n\n\`\`\`\n${publicSummary(summary)}\n\`\`\`\n`);
    }
    // Exit 3: a NEW sev1 was escalated this poll. The workflow fails the run
    // on it (once per incident), which is what emails the owner (EA-5).
    const sev1 = newSev1Escalations(summary);
    if (sev1.length > 0) {
      console.error(`SEV1: ${sev1.length} new sev1 escalation(s) on ${[...new Set(sev1.map((e) => e.platform))].join(', ')} -- see the guardian issue(s) on those repositories, or this run's log if an issue could not be opened.`);
      return 3;
    }
    const anyActive = summary.some((platform) => platform.opened + platform.ongoing > 0 || !platform.reachable);
    return anyActive ? 1 : 0;
  }

  if (command === 'watch') {
    const { store, manifests } = loadContext(argv);
    console.error(`guardian: watching ${manifests.length} platform(s)`);
    // Poll each platform on its own cadence; a failing cycle never kills the watcher.
    await Promise.all(manifests.map(async (manifest) => {
      for (;;) {
        try {
          await runPoll({ store, manifests: [manifest], run, log: console.error });
        } catch (error) {
          console.error(`guardian: poll failed for ${manifest.platform}: ${error.message}`);
        }
        await new Promise((resolveSleep) => setTimeout(resolveSleep, manifest.poll_interval_s * 1000));
      }
    }));
    return 0;
  }

  if (command === 'status') {
    const { store, manifests } = loadContext(argv);
    for (const manifest of manifests) {
      const active = listIncidents(store, { platform: manifest.platform, statuses: CURRENT_STATUSES });
      const breaker = breakerFor(store, manifest.platform);
      console.log(`${manifest.platform}: ${active.length} active incident(s), breaker ${breaker.state}`);
      for (const incident of active) {
        console.log(`  - ${incident.severity} ${incident.signature} [${incident.status}] (attempts ${incident.attempts}, since ${incident.first_seen})`);
      }
    }
    return 0;
  }

  if (command === 'incidents') {
    const { store } = loadContext(argv);
    console.log(JSON.stringify(listIncidents(store), null, 2));
    return 0;
  }

  if (command === 'escalations') {
    const { store } = loadContext(argv);
    console.log(JSON.stringify(listEscalations(store), null, 2));
    return 0;
  }

  if (command === 'reset-breaker') {
    const platform = argv[0];
    if (!platform) {
      throw new Error('Usage: guardian reset-breaker <platform>');
    }
    const { store } = loadContext([]);
    resetBreaker(store, platform);
    console.log(`Breaker closed for ${platform}.`);
    return 0;
  }

  if (command === 'flush-memory') {
    const { store } = loadContext(argv);
    const result = await flush(memoryConfig(), store);
    console.log(`Flushed ${result.flushed}; ${result.remaining} remaining.`);
    return result.remaining > 0 ? 1 : 0;
  }

  if (command === 'dedupe-backlog') {
    // One-off clean-up of the duplicates raised before EA-1. Dry run unless
    // --apply; closes (never deletes) with a pointer to the kept issue, one
    // call per second to stay far from GitHub's secondary rate limits.
    const manifests = loadManifests(resolve(DEFAULT_MANIFEST_DIR));
    const apply = argv.includes('--apply');
    const issuesByRepo = {};
    for (const manifest of manifests) {
      const { stdout } = await run('gh', [
        'issue', 'list', '-R', manifest.repo, '--state', 'open',
        '--search', '"[guardian]" in:title', '--json', 'number,title,url', '--limit', '1000',
      ]);
      issuesByRepo[manifest.repo] = JSON.parse(stdout || '[]');
    }
    const plan = planBacklogCleanup(issuesByRepo);
    const total = plan.reduce((n, entry) => n + entry.close.length, 0);
    for (const entry of plan) {
      console.log(`${entry.repo}  ${entry.signature}  keep #${entry.keep}  close ${entry.close.length}`);
    }
    console.log(`${apply ? 'Closing' : 'Would close'} ${total} duplicate issue(s) across ${plan.length} signature(s).`);
    if (!apply) return 0;
    // Closing is a state change; a comment is content, which GitHub limits
    // far more tightly (and the limit is shared). So duplicates are closed as
    // "not planned" WITHOUT a comment, and each kept issue gets ONE comment
    // listing what was closed. Stops at the first failure: re-running
    // re-plans from what is still open, so it is resumable.
    let done = 0;
    for (const entry of plan) {
      const closed = [];
      try {
        for (const number of entry.close) {
          await run('gh', ['issue', 'close', String(number), '-R', entry.repo, '--reason', 'not planned']);
          closed.push(number);
          done += 1;
          if (done % 50 === 0) console.log(`  closed ${done}/${total}`);
          await new Promise((r) => setTimeout(r, 1200));
        }
      } finally {
        if (closed.length > 0) {
          await run('gh', ['issue', 'comment', String(entry.keep), '-R', entry.repo, '--body',
            `The one-off clean-up (Dot.Brain EA-1/EA-8) closed ${closed.length} duplicate(s) of this issue as not planned: `
            + `${closed.map((n) => `#${n}`).join(', ')}. Before EA-1 the guardian opened one issue per incident; this issue now carries the signature \`${entry.signature}\`.`]).catch((e) => console.error(`  could not comment on #${entry.keep}: ${e.message}`));
        }
      }
    }
    console.log(`Closed ${done}.`);
    return 0;
  }

  if (command === 'report') {
    const { store } = loadContext(argv);
    const summary = writeReport(store, resolve(DEFAULT_REPORT));
    console.log(`Dashboard written to ${DEFAULT_REPORT} (${summary.totals.incidents} incidents).`);
    return 0;
  }

  if (command === 'summary') {
    const { store } = loadContext(argv);
    console.log(JSON.stringify(summarize(store), null, 2));
    return 0;
  }

  usage();
  return 2;
}

main().then(
  (code) => process.exit(code),
  (error) => {
    console.error(`guardian: ${error.message}`);
    process.exit(2);
  },
);
