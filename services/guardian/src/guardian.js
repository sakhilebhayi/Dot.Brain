import { fetchHealth } from './health.js';
import { reconcile } from './detect.js';
import { evaluate } from './decide.js';
import * as memory from './memory-client.js';
import { execute, rollback } from './remediate.js';
import { postDeploy } from './verify.js';
import * as escalation from './escalate.js';
import { closeIssuesForResolved } from './issues.js';
import { acknowledgementFor } from './registry.js';
import { applyPolicy, loadPolicy } from './policy.js';
import {
  breakerFor,
  clearIssueFailure,
  deploymentsSince,
  hasEscalation,
  hasHumanEscalation,
  issueUrlsForIncident,
  issueRetryDelayMs,
  issueRetryWaitMs,
  recordIssueFailure,
  recordVerification,
  setIncidentStatus,
  touchIncident,
  recordReachability,
  reachabilityFor,
  recordVerifiedFix,
  verifiedFixesFor,
  stateCreatedAt,
  memoryWriteDue,
  markMemoryWritten,
  cachedRecall,
  cacheRecall,
} from './store.js';

/**
 * A store younger than this has no proven continuity: it may be a lost cache
 * that silently reset the breaker, the attempt counters and the deploy budget.
 * Autonomous action waits until the store has lived this long (EA-4, O-02).
 */
export const STATE_CONTINUITY_MS = 24 * 60 * 60 * 1000;

const SIX_HOURS_MS = 6 * 60 * 60 * 1000;

/**
 * One full guardian cycle for every registered platform:
 *
 *   flush memory outbox -> fetch health -> reconcile incidents ->
 *   for each active incident: recall history -> decide -> act
 *   (observe / recommend / auto-remediate+verify+rollback / escalate) ->
 *   record everything to Dot.Memory.
 *
 * All I/O is injected (fetchImpl, run, sleepImpl, env) so the entire
 * lifecycle is testable against mock servers and a fake gh/git exec.
 */
export async function runPoll({
  store,
  manifests,
  fetchImpl = fetch,
  run,
  env = process.env,
  sleepImpl,
  now = () => new Date(),
  log = () => {},
}) {
  const memoryCfg = memory.memoryConfig(env);
  const summary = [];

  // The owner's switches, read once per poll from repository variables
  // (EA-2). 'stop' skips the poll entirely; 'observe' polls and records but
  // raises nothing and acts on nothing.
  const policy = loadPolicy(env);
  for (const problem of policy.problems) log(`policy: ${problem}`);
  if (policy.mode === 'stop') {
    log('policy: GUARDIAN_KILL_SWITCH is set to stop -- no poll, no action.');
    return [];
  }
  if (policy.mode === 'observe') {
    log('policy: GUARDIAN_KILL_SWITCH is set to observe -- recording only, no issues, no actions.');
  }

  const bornAt = Date.parse(stateCreatedAt(store) ?? now().toISOString());
  const stateIsNew = now().getTime() - bornAt < STATE_CONTINUITY_MS;
  policy.stateProven = !stateIsNew;

  for (const declared of manifests) {
    const manifest = applyPolicy(declared, policy);
    if (manifest !== declared) {
      log(`[${manifest.platform}] manifest asks for autonomy level ${declared.autonomy_level}; acting at ${manifest.autonomy_level} (owner grant in GUARDIAN_AUTONOMY_ALLOW decides)`);
    }
    await memory.flush(memoryCfg, store, fetchImpl);

    const health = await fetchHealth(manifest, fetchImpl, env);
    // Record the outcome BEFORE reconciling: the streak that gates an
  // availability incident has to include the poll being reconciled.
  // When this platform was last polled, read BEFORE this poll is recorded:
  // an escalated incident is over only if a poll ran after it was last seen
  // failing (EA-8), however far apart the polls are.
  const previousPollAt = reachabilityFor(store, manifest.platform).last_seen_at;
  const reachability = recordReachability(store, manifest.platform, {
    ok: health.reachable,
    kind: health.reachable ? null : (health.kind ?? 'unreachable'),
    at: now(),
  });

  const { opened, ongoing, resolved } = reconcile(store, manifest, health, now(), {
    failureStreak: reachability.streak,
    failureElapsedMs: reachability.elapsedMs,
    availabilityWindowMs: (manifest.availability_window_s ?? 600) * 1000,
    previousPollAt,
  });
    const actions = [];

    for (const incident of resolved) {
      await memory.record(memoryCfg, store, memory.toMemoryRecord(incident, manifest, {
        validation_result: 'healthy',
      }), fetchImpl);
      // Close the issue the guardian opened for it (F-02): before EA-1 a
      // resolved incident left its issue open forever.
      const issues = await closeIssuesForResolved({
        manifest, incident, urls: issueUrlsForIncident(store, incident.incident_uid), run, now: now(),
      });
      for (const failure of issues.failed) {
        log(`[${manifest.platform}] could not close ${failure.url}: ${failure.error}`);
      }
      actions.push({ incident_uid: incident.incident_uid, action: 'resolved', issues_closed: issues.closed.length });
      log(`[${manifest.platform}] resolved ${incident.signature} (${incident.incident_uid})`);
    }

    for (const incident of [...opened, ...ongoing]) {
      // Recall is cached for an hour per signature: it can only lower
      // confidence now, and every poll used to ask again (EA-4, P-01).
      let recall = cachedRecall(store, incident.platform, incident.signature, now());
      if (!recall) {
        recall = await memory.recall(memoryCfg, { platform: incident.platform, signature: incident.signature }, fetchImpl);
        if (!recall.unavailable) cacheRecall(store, incident.platform, incident.signature, recall, now());
      }

      const sinceIso = new Date(now().getTime() - SIX_HOURS_MS).toISOString();
      const evaluated = evaluate({
        incident,
        manifest,
        recall,
        breakerOpen: breakerFor(store, manifest.platform).state === 'open',
        deploysLast6h: deploymentsSince(store, manifest.platform, sinceIso).length,
        acknowledgement: acknowledgementFor(manifest, incident.check_key, now(), incident.severity),
        verified: verifiedFixesFor(store, manifest.platform, incident.signature),
      });
      let decision = policy.mode === 'observe'
        ? { ...evaluated, action: 'observe', reasons: [...evaluated.reasons, 'kill switch: observe only'] }
        : evaluated;
      if (decision.action === 'auto_remediate' && stateIsNew) {
        decision = {
          ...decision,
          action: 'recommend',
          reasons: [...decision.reasons, 'guardian state is less than 24 h old (possibly a lost cache that reset the breaker and attempt counters): no autonomous action until continuity is proven'],
        };
      }

      log(`[${manifest.platform}] ${incident.signature} -> ${decision.action} (confidence ${decision.confidence}, risk ${decision.risk})`);

      // Upsert on EVERY poll, not only at open: Dot.Memory upserts by
      // incident_uid, and an incident opened while memory was disabled or
      // unreachable would otherwise never be archived until it closed.
      const fingerprint = JSON.stringify([incident.status, incident.severity, decision.action]);
      if (memoryWriteDue(store, incident.incident_uid, fingerprint, now())) {
        await memory.record(memoryCfg, store, memory.toMemoryRecord(incident, manifest, {
          record: { decision },
        }), fetchImpl);
        markMemoryWritten(store, incident.incident_uid, fingerprint, now());
      }

      // Per-incident error boundary: one failed action (gh unavailable, a
      // push rejected, a network blip) must not abort the rest of the poll
      // -- the remaining incidents still deserve detection and action.
      let acted;
      try {
        acted = await act({
          incident, decision, recall, manifest, store, memoryCfg, fetchImpl, run, env, sleepImpl, now, log, policy,
        });
      } catch (error) {
        acted = { error: error.message };
        log(`[${manifest.platform}] action failed for ${incident.signature}: ${error.message}`);
      }
      actions.push({ incident_uid: incident.incident_uid, action: decision.action, severity: incident.severity, ...acted });
    }

    summary.push({
      platform: manifest.platform,
      reachable: health.reachable,
      status: health.reachable ? health.status : 'unreachable',
      opened: opened.length,
      ongoing: ongoing.length,
      resolved: resolved.length,
      actions,
    });
  }

  return summary;
}

async function act({ incident, decision, recall, manifest, store, memoryCfg, fetchImpl, run, env, sleepImpl, now, log, policy }) {
  if (decision.action === 'observe') {
    return {};
  }

  if (decision.action === 'recommend') {
    if (hasEscalation(store, incident.incident_uid)) {
      return { issue: 'already-open' };
    }
    // A failed advice issue is retried with a growing delay, not every poll.
    const waitMs = issueRetryWaitMs(store, incident.incident_uid, now());
    if (waitMs > 0) {
      return { issue: 'retry-later', retry_in_s: Math.ceil(waitMs / 1000) };
    }
    try {
      const issueUrl = await escalation.recommend({ store, manifest, incident, decision, recall, run, now: now() });
      clearIssueFailure(store, incident.incident_uid);
      return { issue: issueUrl };
    } catch (error) {
      const reason = firstLine(error.stderr || error.message);
      const attempts = recordIssueFailure(store, incident.incident_uid, reason, now());
      const retryMin = Math.round(issueRetryDelayMs(attempts) / 60000);
      const hint = /not accessible|not found|404|403|permission|resource/i.test(reason)
        ? ` Check that GUARDIAN_GH_TOKEN can create issues in ${manifest.repo}.`
        : '';
      log(`[${manifest.platform}] could not open an advice issue for ${incident.signature} on ${manifest.repo}: ${reason}. The incident is still recorded in Dot.Memory. Next attempt in ${retryMin} min.${hint}`);
      return { issue: null, issue_error: reason, attempts };
    }
  }

  if (decision.action === 'escalate') {
    if (hasHumanEscalation(store, incident.incident_uid)) {
      return { issue: 'already-open' };
    }
    const issueUrl = await escalation.raise({
      store, manifest, incident, decision, recall, run,
      reason: decision.reasons.join('; '),
      now: now(),
    });
    const escalated = setIncidentStatus(store, incident.incident_uid, 'escalated', now());
    await memory.record(memoryCfg, store, memory.toMemoryRecord(escalated, manifest, {
      record: { decision, escalation_issue: issueUrl },
    }), fetchImpl);
    return { issue: issueUrl };
  }

  // auto_remediate
  const result = await execute({ incident, decision, manifest, store, run, policy, now: now() });

  if (!result.deployed) {
    return { pr_url: result.pr_url, deployed: false };
  }

  const verification = await postDeploy({
    manifest,
    checkKey: incident.check_key,
    fetchImpl,
    env,
    sleepImpl,
  });
  recordVerification(store, manifest.platform, verification.ok, now());
  recordVerifiedFix(store, {
    platform: manifest.platform, signature: incident.signature, incident_uid: incident.incident_uid, ok: verification.ok,
  }, now());

  if (verification.ok) {
    const closed = setIncidentStatus(store, incident.incident_uid, 'resolved', now());
    await memory.record(memoryCfg, store, memory.toMemoryRecord(closed, manifest, {
      deploy_result: 'success',
      validation_result: 'healthy',
      record: { decision, runbook: decision.runbook.key, pr_url: result.pr_url },
    }), fetchImpl);
    log(`[${manifest.platform}] ${incident.signature} remediated and verified`);
    return { deployed: true, verified: true, pr_url: result.pr_url };
  }

  // Verification failed: undo our own change where one exists, keep the
  // incident OPEN so the attempt counter (already incremented) still
  // gates the next try, and record the failure to Dot.Memory.
  const undone = await rollback({ incident, decision, manifest, store, run, policy, now: now() });
  const reopened = setIncidentStatus(store, incident.incident_uid, 'open', now());
  touchIncident(store, incident.incident_uid, {
    detail: { ...safeDetail(reopened), last_verification: verification.observations },
  }, now());

  await memory.record(memoryCfg, store, memory.toMemoryRecord(reopened, manifest, {
    deploy_result: 'success',
    validation_result: 'failed',
    rollback_occurred: undone.rolledBack,
    record: { decision, runbook: decision.runbook.key, pr_url: result.pr_url, rollback: undone },
  }), fetchImpl);

  log(`[${manifest.platform}] ${incident.signature} verification FAILED; rolled back: ${undone.rolledBack}`);
  return { deployed: true, verified: false, rolled_back: undone.rolledBack, pr_url: result.pr_url };
}

function firstLine(text) {
  const line = String(text ?? '').split('\n').map((l) => l.trim()).find((l) => l && !l.startsWith('Command failed')) ?? String(text ?? '').trim();
  return line.slice(0, 220);
}

function safeDetail(incident) {
  try {
    return typeof incident.detail === 'string' ? JSON.parse(incident.detail) : {};
  } catch {
    return {};
  }
}
