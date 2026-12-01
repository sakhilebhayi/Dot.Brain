import {
  activeIncidentForCheck,
  owningIncidentsForCheck,
  insertIncident,
  newIncidentUid,
  setIncidentStatus,
  touchIncident,
} from './store.js';
import { normalizeChecks, SYNTHETIC_CHECK_KEYS } from './health.js';

/**
 * Checks whose critical failure means the platform itself is down (sev1).
 *
 * Membership here is what turns an incident into an unattended 3am page,
 * so it is limited to the two checks that can only fail when the platform
 * genuinely cannot serve. The synthetic `access`, `maintenance` and
 * `contract` checks are deliberately absent: each of them means something
 * DID answer, which is the opposite of an outage.
 */
const INFRASTRUCTURE_CHECKS = ['availability', 'database'];

/**
 * An escalated incident is over when a poll has run SINCE it was last seen
 * failing -- i.e. the previous poll saw the check not failing -- even if no
 * healthy poll closed it (EA-8). Without this, escalated rows left by the
 * pre-EA-5 flood would absorb a NEW outage of the same check ("already open",
 * no alarm). Tied to polls, not to the clock: a continuing outage polled
 * hours apart (Worker dead, throttled schedule) stays ONE incident and one
 * alarm. It is marked `superseded` (quietly: its issue is left alone, the new
 * incident reuses it) and a new incident opens.
 */
export function isStaleEscalation(incident, previousPollAt) {
  if (!incident || incident.status !== 'escalated' || !previousPollAt) return false;
  return Date.parse(incident.last_seen) < Date.parse(previousPollAt);
}

export function severityFor(checkKey, status) {
  if (status === 'critical') {
    return INFRASTRUCTURE_CHECKS.includes(checkKey) ? 'sev1' : 'sev2';
  }
  return 'sev3';
}

/**
 * Reconcile one health document against the incident store.
 *
 * Identity for dedupe is (platform, check_key): one active incident per
 * failing check, however many polls see it. warning->critical upgrades the
 * same incident's severity in place; healthy closes it; unknown neither
 * opens nor closes (no signal is not proof either way). Incidents on the
 * synthetic fetch-failure checks close when the platform answers validly.
 *
 * Returns { opened, ongoing, resolved } of incident rows.
 */
/**
 * A recovered check: the newest owning incident is resolved (and its issue
 * closed by the caller); any older owners -- strays from the pre-EA-5 flood
 * -- are marked `superseded` quietly, in one go, so they can neither linger
 * and hide a new outage nor trigger a burst of issue closes. Their issues
 * stay for the owner-approved backlog clean-up (EA-8).
 */
function resolveOwners(store, platform, checkKey, resolved, now) {
  const [newest, ...older] = owningIncidentsForCheck(store, platform, checkKey);
  if (newest) resolved.push(setIncidentStatus(store, newest.incident_uid, 'resolved', now));
  for (const stray of older) setIncidentStatus(store, stray.incident_uid, 'superseded', now);
}

export function reconcile(store, manifest, healthResult, now = new Date(), options = {}) {
  const checks = normalizeChecks(healthResult, options);
  const opened = [];
  const ongoing = [];
  const resolved = [];

  for (const [checkKey, check] of Object.entries(checks)) {
    let active = activeIncidentForCheck(store, manifest.platform, checkKey);

    if (check.status === 'critical' || check.status === 'warning') {
      if (isStaleEscalation(active, options.previousPollAt)) {
        for (const stale of owningIncidentsForCheck(store, manifest.platform, checkKey)) {
          setIncidentStatus(store, stale.incident_uid, 'superseded', now);
        }
        active = null;
      }
      const severity = severityFor(checkKey, check.status);
      if (active) {
        const worse = severity < active.severity; // 'sev1' < 'sev2' lexicographically
        ongoing.push(touchIncident(store, active.incident_uid, {
          severity: worse ? severity : active.severity,
          detail: { check: checkKey, health: check },
        }, now));
      } else {
        opened.push(insertIncident(store, {
          incident_uid: newIncidentUid(manifest.platform, now),
          platform: manifest.platform,
          check_key: checkKey,
          signature: `${manifest.platform}:${checkKey}:${check.status}`,
          severity,
          detail: { check: checkKey, health: check },
        }, now));
      }
      continue;
    }

    if (check.status === 'healthy') {
      resolveOwners(store, manifest.platform, checkKey, resolved, now);
    }
  }

  // A fetch failure is filed under a synthetic check (access, availability,
  // maintenance, contract). Once the platform answers with a valid document
  // those keys are simply absent from it, so the loop above never sees a
  // `healthy` entry for them and the incident would stay open forever: that is
  // how four access warnings from 2026-10-17's WAF blips, and an old
  // Dot.Mines one, sat open in Dot.Memory long after the platforms recovered.
  // A valid document IS the proof of recovery, so close them here.
  if (healthResult.reachable) {
    for (const checkKey of SYNTHETIC_CHECK_KEYS) {
      if (checkKey in checks) continue; // a platform check that happens to share the name was handled above
      resolveOwners(store, manifest.platform, checkKey, resolved, now);
    }
  }

  return { opened, ongoing, resolved };
}
