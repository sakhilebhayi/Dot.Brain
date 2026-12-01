import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const REQUIRED_KEYS = ['platform', 'health_url', 'token_env', 'repo', 'default_branch', 'deploy', 'autonomy_level'];

const DEFAULTS = {
  environment: 'production',
  poll_interval_s: 300,
  timeout_ms: 15000,
  max_fix_attempts: 2,
  max_deploys_per_6h: 3,
  protected_areas: [],
  verification: { polls: 5, interval_s: 60 },
};

/**
 * Validate one platform guardian manifest (platforms/guardian/<name>.json)
 * and fill defaults. Registry-driven by design: enrolling a new platform
 * is one manifest file, never an architecture change.
 */
export function validateManifest(raw) {
  for (const key of REQUIRED_KEYS) {
    if (raw[key] === undefined || raw[key] === null || raw[key] === '') {
      throw new Error(`Manifest for "${raw.platform ?? '?'}" is missing required key: ${key}`);
    }
  }
  if (!Number.isInteger(raw.autonomy_level) || raw.autonomy_level < 1 || raw.autonomy_level > 4) {
    throw new Error(`Manifest for "${raw.platform}" has invalid autonomy_level (must be integer 1-4).`);
  }
  if (typeof raw.deploy.workflow !== 'string' || raw.deploy.workflow === '') {
    throw new Error(`Manifest for "${raw.platform}" must declare deploy.workflow.`);
  }
  validateAcknowledgements(raw);
  return {
    ...DEFAULTS,
    ...raw,
    verification: { ...DEFAULTS.verification, ...(raw.verification ?? {}) },
    deploy: { confirm_inputs: {}, ...raw.deploy },
  };
}

export function loadManifests(dir) {
  const files = readdirSync(dir).filter((name) => name.endsWith('.json'));
  return files.map((name) => {
    const raw = JSON.parse(readFileSync(join(dir, name), 'utf8'));
    try {
      return validateManifest(raw);
    } catch (error) {
      throw new Error(`${name}: ${error.message}`);
    }
  });
}

/** The longest an acknowledgement may run: a pause must be looked at again. */
export const MAX_ACK_DAYS = 92;

function validateAcknowledgements(raw) {
  if (raw.acknowledged === undefined) return;
  if (!Array.isArray(raw.acknowledged)) {
    throw new Error(`Manifest for "${raw.platform}": acknowledged must be an array.`);
  }
  for (const ack of raw.acknowledged) {
    if (typeof ack?.check !== 'string' || ack.check === '') {
      throw new Error(`Manifest for "${raw.platform}": every acknowledgement needs a check.`);
    }
    if (['availability', 'database'].includes(ack.check)) {
      throw new Error(`Manifest for "${raw.platform}": ${ack.check} can never be acknowledged (an outage is never expected).`);
    }
    // The synthetic fetch-failure checks say something about reaching the
    // platform at all (a revoked token, a wrong URL, a broken contract):
    // never expected, never acknowledged (EA-8).
    if (['access', 'maintenance', 'contract', 'config'].includes(ack.check)) {
      throw new Error(`Manifest for "${raw.platform}": ${ack.check} is a fetch-failure check and can never be acknowledged.`);
    }
    if (ack.max_status !== undefined && !['warning', 'critical'].includes(ack.max_status)) {
      throw new Error(`Manifest for "${raw.platform}": acknowledgement of ${ack.check} has max_status "${ack.max_status}" (warning or critical).`);
    }
    if (typeof ack.reason !== 'string' || ack.reason.trim().length < 10) {
      throw new Error(`Manifest for "${raw.platform}": acknowledgement of ${ack.check} needs a reason.`);
    }
    const since = Date.parse(ack.since);
    const until = Date.parse(ack.until);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(ack.since)) || !/^\d{4}-\d{2}-\d{2}$/.test(String(ack.until)) || Number.isNaN(since) || Number.isNaN(until)) {
      throw new Error(`Manifest for "${raw.platform}": acknowledgement of ${ack.check} needs since and until as YYYY-MM-DD.`);
    }
    if (until <= since || until - since > MAX_ACK_DAYS * 24 * 60 * 60 * 1000) {
      throw new Error(`Manifest for "${raw.platform}": acknowledgement of ${ack.check} must end after it starts and last at most ${MAX_ACK_DAYS} days.`);
    }
  }
}

/**
 * The acknowledgement covering this check right now, or null. `until` is
 * inclusive (end of that UTC day). An acknowledgement covers WARNINGS only
 * unless it says `max_status: "critical"` (EA-8): the expected failure is
 * usually a warning, and a critical with an unrelated cause must not hide
 * behind it. Severity sev3 = warning, sev2 = critical (sev1 is never covered).
 */
export function acknowledgementFor(manifest, checkKey, now = new Date(), severity = 'sev3') {
  for (const ack of manifest.acknowledged ?? []) {
    if (ack.check !== checkKey) continue;
    if (severity === 'sev1') continue;
    if (severity !== 'sev3' && ack.max_status !== 'critical') continue;
    const start = Date.parse(`${ack.since}T00:00:00Z`);
    const end = Date.parse(`${ack.until}T23:59:59Z`);
    if (now.getTime() >= start && now.getTime() <= end) {
      return ack;
    }
  }
  return null;
}
