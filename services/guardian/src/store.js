import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, existsSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomBytes } from 'node:crypto';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS incidents (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  incident_uid TEXT NOT NULL UNIQUE,
  platform TEXT NOT NULL,
  check_key TEXT NOT NULL,
  signature TEXT NOT NULL,
  severity TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open',
  attempts INTEGER NOT NULL DEFAULT 0,
  first_seen TEXT NOT NULL,
  last_seen TEXT NOT NULL,
  resolved_at TEXT,
  detail TEXT
);
CREATE TABLE IF NOT EXISTS deployments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  platform TEXT NOT NULL,
  incident_uid TEXT,
  kind TEXT NOT NULL,
  workflow TEXT,
  pre_sha TEXT,
  head_sha TEXT,
  triggered_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS breaker (
  platform TEXT PRIMARY KEY,
  state TEXT NOT NULL DEFAULT 'closed',
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  opened_at TEXT,
  reason TEXT
);
CREATE TABLE IF NOT EXISTS reachability (
  platform TEXT PRIMARY KEY,
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  first_failure_at TEXT,
  last_kind TEXT,
  last_seen_at TEXT
);
CREATE TABLE IF NOT EXISTS memory_outbox (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  method TEXT NOT NULL,
  path TEXT NOT NULL,
  body TEXT NOT NULL,
  queued_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS escalations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  incident_uid TEXT NOT NULL,
  platform TEXT NOT NULL,
  reason TEXT NOT NULL,
  issue_url TEXT,
  raised_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS state_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS memory_sync (
  incident_uid TEXT PRIMARY KEY,
  fingerprint TEXT NOT NULL,
  at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS recall_cache (
  platform TEXT NOT NULL,
  signature TEXT NOT NULL,
  data TEXT NOT NULL,
  at TEXT NOT NULL,
  PRIMARY KEY (platform, signature)
);
CREATE TABLE IF NOT EXISTS verified_fixes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  platform TEXT NOT NULL,
  signature TEXT NOT NULL,
  incident_uid TEXT,
  ok INTEGER NOT NULL,
  at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS issue_attempts (
  incident_uid TEXT PRIMARY KEY,
  attempts INTEGER NOT NULL DEFAULT 0,
  last_attempt_at TEXT NOT NULL,
  last_error TEXT
);
`;

/** Statuses that mean "this incident is still being worked". */
export const ACTIVE_STATUSES = ['open', 'remediating'];

export function openStore(dbPath) {
  const dir = dirname(dbPath);
  if (dir && dir !== '.' && !existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }
  const db = new DatabaseSync(dbPath);
  db.exec(SCHEMA);
  migrate(db);
  // The first open of a database stamps its birth. A store that is new is a
  // store that may have been LOST (the Actions cache can miss or evict), and
  // with it the breaker, the attempt counters and the deploy budget (EA-4).
  db.prepare("INSERT OR IGNORE INTO state_meta (key, value) VALUES ('created_at', ?)").run(new Date().toISOString());
  return db;
}

/**
 * Additive migrations for databases that already exist.
 *
 * The schema above is all CREATE TABLE IF NOT EXISTS, which silently does
 * nothing to a table that is already there -- so a new column would be
 * missing on every existing database and every query touching it would
 * throw. The guardian's state survives between runs on actions/cache, so
 * "existing database" is the normal case in production, not the exception.
 *
 * Only ever adds; nothing here may drop or rewrite. Safe to run on every
 * open, and on a database that is already current.
 */
function migrate(db) {
  const additions = [
    ['reachability', 'first_failure_at', 'TEXT'],
  ];

  for (const [table, column, definition] of additions) {
    const columns = db.prepare(`PRAGMA table_info(${table})`).all();

    if (columns.length === 0) {
      continue; // Table not created yet; SCHEMA owns it.
    }

    if (!columns.some((existing) => existing.name === column)) {
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
    }
  }
}

export function newIncidentUid(platform, now = new Date()) {
  const stamp = now.toISOString().replace(/[-:TZ.]/g, '').slice(0, 14);
  return `grd-${platform}-${stamp}-${randomBytes(2).toString('hex')}`;
}

/**
 * Statuses that still own their check for dedupe. `escalated` is here on
 * purpose (EA-5): an escalated incident is waiting for a human, not over.
 * Before, the next poll that still saw the failure found no "active"
 * incident, opened a new one and escalated it again -- one new sev1 issue
 * per poll for as long as an outage lasted (about 78 per platform on
 * 2026-11-23, i.e. ~6.5 hours of 5-minute polls). It now stays the same
 * incident until the check is healthy, when reconcile resolves it.
 */
export const OWNING_STATUSES = [...ACTIVE_STATUSES, 'escalated'];

/** Statuses an operator should see as current (status, dashboard). */
export const CURRENT_STATUSES = OWNING_STATUSES;

/** Every incident that owns this check, newest first (EA-8: recovery resolves them all). */
export function owningIncidentsForCheck(store, platform, checkKey) {
  const placeholders = OWNING_STATUSES.map(() => '?').join(',');
  return store.prepare(
    `SELECT * FROM incidents WHERE platform = ? AND check_key = ? AND status IN (${placeholders}) ORDER BY id DESC`,
  ).all(platform, checkKey, ...OWNING_STATUSES);
}

export function activeIncidentForCheck(store, platform, checkKey) {
  const placeholders = OWNING_STATUSES.map(() => '?').join(',');
  return store.prepare(
    `SELECT * FROM incidents WHERE platform = ? AND check_key = ? AND status IN (${placeholders})
     ORDER BY id DESC LIMIT 1`,
  ).get(platform, checkKey, ...OWNING_STATUSES) ?? null;
}

export function insertIncident(store, { incident_uid, platform, check_key, signature, severity, detail }, now = new Date()) {
  const iso = now.toISOString();
  store.prepare(
    `INSERT INTO incidents (incident_uid, platform, check_key, signature, severity, first_seen, last_seen, detail)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(incident_uid, platform, check_key, signature, severity, iso, iso, JSON.stringify(detail ?? null));
  return getIncident(store, incident_uid);
}

export function getIncident(store, incidentUid) {
  return store.prepare('SELECT * FROM incidents WHERE incident_uid = ?').get(incidentUid) ?? null;
}

export function touchIncident(store, incidentUid, { severity, detail } = {}, now = new Date()) {
  const current = getIncident(store, incidentUid);
  if (!current) {
    return null;
  }
  store.prepare(
    'UPDATE incidents SET last_seen = ?, severity = ?, detail = ? WHERE incident_uid = ?',
  ).run(
    now.toISOString(),
    severity ?? current.severity,
    detail === undefined ? current.detail : JSON.stringify(detail),
    incidentUid,
  );
  return getIncident(store, incidentUid);
}

export function setIncidentStatus(store, incidentUid, status, now = new Date()) {
  const resolvedAt = ['resolved', 'rolled_back', 'escalated'].includes(status) ? now.toISOString() : null;
  store.prepare(
    'UPDATE incidents SET status = ?, last_seen = ?, resolved_at = COALESCE(?, resolved_at) WHERE incident_uid = ?',
  ).run(status, now.toISOString(), resolvedAt, incidentUid);
  return getIncident(store, incidentUid);
}

export function incrementAttempts(store, incidentUid) {
  store.prepare('UPDATE incidents SET attempts = attempts + 1 WHERE incident_uid = ?').run(incidentUid);
  return getIncident(store, incidentUid);
}

export function listIncidents(store, { platform, statuses } = {}) {
  const clauses = [];
  const args = [];
  if (platform) {
    clauses.push('platform = ?');
    args.push(platform);
  }
  if (statuses && statuses.length > 0) {
    clauses.push(`status IN (${statuses.map(() => '?').join(',')})`);
    args.push(...statuses);
  }
  const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
  return store.prepare(`SELECT * FROM incidents ${where} ORDER BY id DESC`).all(...args);
}

export function recordDeployment(store, { platform, incident_uid, kind, workflow, pre_sha, head_sha }, now = new Date()) {
  store.prepare(
    `INSERT INTO deployments (platform, incident_uid, kind, workflow, pre_sha, head_sha, triggered_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(platform, incident_uid ?? null, kind, workflow ?? null, pre_sha ?? null, head_sha ?? null, now.toISOString());
}

export function deploymentsSince(store, platform, sinceIso) {
  return store.prepare(
    'SELECT * FROM deployments WHERE platform = ? AND triggered_at >= ? ORDER BY id DESC',
  ).all(platform, sinceIso);
}

export function lastDeployment(store, platform) {
  return store.prepare(
    'SELECT * FROM deployments WHERE platform = ? ORDER BY id DESC LIMIT 1',
  ).get(platform) ?? null;
}

export function breakerFor(store, platform) {
  return store.prepare('SELECT * FROM breaker WHERE platform = ?').get(platform)
    ?? { platform, state: 'closed', consecutive_failures: 0, opened_at: null, reason: null };
}

/**
 * Track post-deploy verification outcomes; two consecutive failures open
 * the breaker, which then stays open until a human runs `guardian reset`.
 */
export function recordVerification(store, platform, ok, now = new Date()) {
  const current = breakerFor(store, platform);
  if (ok) {
    store.prepare(
      `INSERT INTO breaker (platform, state, consecutive_failures) VALUES (?, 'closed', 0)
       ON CONFLICT(platform) DO UPDATE SET consecutive_failures = 0
         WHERE breaker.state != 'open'`,
    ).run(platform);
    return breakerFor(store, platform);
  }
  const failures = current.consecutive_failures + 1;
  const opens = failures >= 2;
  store.prepare(
    `INSERT INTO breaker (platform, state, consecutive_failures, opened_at, reason)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(platform) DO UPDATE SET
       state = excluded.state,
       consecutive_failures = excluded.consecutive_failures,
       opened_at = COALESCE(excluded.opened_at, breaker.opened_at),
       reason = COALESCE(excluded.reason, breaker.reason)`,
  ).run(
    platform,
    opens ? 'open' : 'closed',
    failures,
    opens ? now.toISOString() : null,
    opens ? 'two consecutive failed post-deploy verifications' : null,
  );
  return breakerFor(store, platform);
}

export function resetBreaker(store, platform) {
  store.prepare(
    `INSERT INTO breaker (platform, state, consecutive_failures, opened_at, reason)
     VALUES (?, 'closed', 0, NULL, NULL)
     ON CONFLICT(platform) DO UPDATE SET state='closed', consecutive_failures=0, opened_at=NULL, reason=NULL`,
  ).run(platform);
}

export function queueMemoryWrite(store, method, path, body, now = new Date()) {
  store.prepare(
    'INSERT INTO memory_outbox (method, path, body, queued_at) VALUES (?, ?, ?, ?)',
  ).run(method, path, JSON.stringify(body), now.toISOString());
}

export function listMemoryOutbox(store) {
  return store.prepare('SELECT * FROM memory_outbox ORDER BY id ASC').all();
}

export function deleteMemoryOutbox(store, id) {
  store.prepare('DELETE FROM memory_outbox WHERE id = ?').run(id);
}

export function recordEscalation(store, { incident_uid, platform, reason, issue_url }, now = new Date()) {
  store.prepare(
    'INSERT INTO escalations (incident_uid, platform, reason, issue_url, raised_at) VALUES (?, ?, ?, ?, ?)',
  ).run(incident_uid, platform, reason, issue_url ?? null, now.toISOString());
}

/**
 * Failed attempts to open an ADVICE issue (the `recommend` action). Without
 * this the guardian retried `gh issue create` on every 5-minute poll for as
 * long as an incident stayed open, so a token that cannot reach a repository
 * produced a failed call and a log line forever. Escalations (a human must
 * know) are deliberately NOT backed off.
 */
export const ISSUE_RETRY_BASE_MS = 30 * 60 * 1000;
export const ISSUE_RETRY_MAX_MS = 6 * 60 * 60 * 1000;

export function issueRetryDelayMs(attempts) {
  return Math.min(ISSUE_RETRY_MAX_MS, ISSUE_RETRY_BASE_MS * 2 ** Math.max(0, attempts - 1));
}

/** Records a failed attempt and returns the new attempt count. */
export function recordIssueFailure(store, incidentUid, message, now = new Date()) {
  store.prepare(
    `INSERT INTO issue_attempts (incident_uid, attempts, last_attempt_at, last_error) VALUES (?, 1, ?, ?)
     ON CONFLICT(incident_uid) DO UPDATE SET attempts = attempts + 1, last_attempt_at = excluded.last_attempt_at, last_error = excluded.last_error`,
  ).run(incidentUid, now.toISOString(), String(message ?? '').slice(0, 500));
  return store.prepare('SELECT attempts FROM issue_attempts WHERE incident_uid = ?').get(incidentUid).attempts;
}

/** Milliseconds until the next attempt is allowed; 0 when never failed or already due. */
export function issueRetryWaitMs(store, incidentUid, now = new Date()) {
  const row = store.prepare('SELECT attempts, last_attempt_at FROM issue_attempts WHERE incident_uid = ?').get(incidentUid);
  if (!row) return 0;
  const dueAt = Date.parse(row.last_attempt_at) + issueRetryDelayMs(row.attempts);
  return Math.max(0, dueAt - now.getTime());
}

export function clearIssueFailure(store, incidentUid) {
  store.prepare('DELETE FROM issue_attempts WHERE incident_uid = ?').run(incidentUid);
}

/**
 * Has a HUMAN-NEEDED escalation been raised for this incident? Recommendation
 * rows share the table (reason 'recommendation: ...') and must not count:
 * before EA-8, an incident first recommended at warning and then turning into
 * a sev1 was never escalated -- no 'escalated' status, no failed run, no email.
 */
export function hasHumanEscalation(store, incidentUid) {
  return store.prepare("SELECT COUNT(*) AS n FROM escalations WHERE incident_uid = ? AND reason NOT LIKE 'recommendation:%'").get(incidentUid).n > 0;
}

export function hasEscalation(store, incidentUid) {
  return store.prepare('SELECT COUNT(*) AS n FROM escalations WHERE incident_uid = ?').get(incidentUid).n > 0;
}

/** Issue URLs the guardian recorded for one incident (recommendations and escalations). */
export function issueUrlsForIncident(store, incidentUid) {
  return store.prepare('SELECT DISTINCT issue_url FROM escalations WHERE incident_uid = ? AND issue_url IS NOT NULL')
    .all(incidentUid)
    .map((row) => row.issue_url);
}

export function listEscalations(store, platform) {
  return platform
    ? store.prepare('SELECT * FROM escalations WHERE platform = ? ORDER BY id DESC').all(platform)
    : store.prepare('SELECT * FROM escalations ORDER BY id DESC').all();
}

/**
 * Record one health-fetch outcome and return the state of the current
 * failure run: how many polls it spans and how long it has lasted.
 *
 * Duration is what callers gate on, not the count. The poll cadence is not
 * ours to control -- guardian-cron is scheduled every 5 minutes and GitHub
 * throttles it to 20-40 -- so "two failures" means anything between 10 and
 * 80 minutes of outage depending on how busy Actions is that day. Elapsed
 * time means the same thing whatever the cadence does.
 */
export function recordReachability(store, platform, { ok, kind = null, at = new Date() }) {
  if (ok) {
    store.prepare(
      `INSERT INTO reachability (platform, consecutive_failures, first_failure_at, last_kind, last_seen_at)
       VALUES (?, 0, NULL, NULL, ?)
       ON CONFLICT(platform) DO UPDATE SET
         consecutive_failures = 0, first_failure_at = NULL, last_kind = NULL, last_seen_at = excluded.last_seen_at`,
    ).run(platform, at.toISOString());
    return { streak: 0, firstFailureAt: null, elapsedMs: 0 };
  }

  const current = store.prepare('SELECT consecutive_failures, first_failure_at FROM reachability WHERE platform = ?').get(platform);
  const streak = (current?.consecutive_failures ?? 0) + 1;
  const firstFailureAt = current?.first_failure_at ?? at.toISOString();

  store.prepare(
    `INSERT INTO reachability (platform, consecutive_failures, first_failure_at, last_kind, last_seen_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(platform) DO UPDATE SET
       consecutive_failures = excluded.consecutive_failures,
       first_failure_at = excluded.first_failure_at,
       last_kind = excluded.last_kind,
       last_seen_at = excluded.last_seen_at`,
  ).run(platform, streak, firstFailureAt, kind, at.toISOString());

  return {
    streak,
    firstFailureAt,
    elapsedMs: Math.max(0, at.getTime() - new Date(firstFailureAt).getTime()),
  };
}

export function reachabilityFor(store, platform) {
  return store.prepare('SELECT * FROM reachability WHERE platform = ?').get(platform)
    ?? { platform, consecutive_failures: 0, first_failure_at: null, last_kind: null, last_seen_at: null };
}

/** One post-deploy verification of the guardian's own fix: the only source of earned confidence. */
export function recordVerifiedFix(store, { platform, signature, incident_uid = null, ok }, now = new Date()) {
  store.prepare('INSERT INTO verified_fixes (platform, signature, incident_uid, ok, at) VALUES (?, ?, ?, ?, ?)')
    .run(platform, signature, incident_uid, ok ? 1 : 0, now.toISOString());
}

export function verifiedFixesFor(store, platform, signature) {
  return store.prepare('SELECT ok, at FROM verified_fixes WHERE platform = ? AND signature = ? ORDER BY id DESC LIMIT 20')
    .all(platform, signature)
    .map((row) => ({ ok: row.ok === 1, at: row.at }));
}

/** When this store was first created (its continuity), as an ISO string. */
export function stateCreatedAt(store) {
  return store.prepare("SELECT value FROM state_meta WHERE key = 'created_at'").get()?.value ?? null;
}

/** For tests and for a deliberate restore: set the store's birth time. */
export function setStateCreatedAt(store, iso) {
  store.prepare("INSERT INTO state_meta (key, value) VALUES ('created_at', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(iso);
}

/** Write an ongoing incident to Dot.Memory only when it changed or once an hour (EA-4, P-01). */
export const MEMORY_HEARTBEAT_MS = 60 * 60 * 1000;

export function memoryWriteDue(store, incidentUid, fingerprint, now = new Date()) {
  const row = store.prepare('SELECT fingerprint, at FROM memory_sync WHERE incident_uid = ?').get(incidentUid);
  return !row || row.fingerprint !== fingerprint || now.getTime() - Date.parse(row.at) >= MEMORY_HEARTBEAT_MS;
}

export function markMemoryWritten(store, incidentUid, fingerprint, now = new Date()) {
  store.prepare(`INSERT INTO memory_sync (incident_uid, fingerprint, at) VALUES (?, ?, ?)
    ON CONFLICT(incident_uid) DO UPDATE SET fingerprint = excluded.fingerprint, at = excluded.at`)
    .run(incidentUid, fingerprint, now.toISOString());
}

export const RECALL_TTL_MS = 60 * 60 * 1000;

export function cachedRecall(store, platform, signature, now = new Date()) {
  const row = store.prepare('SELECT data, at FROM recall_cache WHERE platform = ? AND signature = ?').get(platform, signature);
  if (!row || now.getTime() - Date.parse(row.at) >= RECALL_TTL_MS) return null;
  try { return JSON.parse(row.data); } catch { return null; }
}

export function cacheRecall(store, platform, signature, data, now = new Date()) {
  store.prepare(`INSERT INTO recall_cache (platform, signature, data, at) VALUES (?, ?, ?, ?)
    ON CONFLICT(platform, signature) DO UPDATE SET data = excluded.data, at = excluded.at`)
    .run(platform, signature, JSON.stringify(data), now.toISOString());
}
