/**
 * The guardian's safety policy in one place (EA-2: S-01, S-03, S-04, O-01, Q-02).
 *
 * Before this, the autonomy ceiling was a number in each manifest guarded by
 * a unit test, and CI was not a required check: one merged edit could turn on
 * autonomous production deploys at the next 5-minute poll. Now the ceiling is
 * enforced at runtime from values only the repository owner can set
 * (GitHub repository variables, outside the code):
 *
 *   GUARDIAN_KILL_SWITCH      '' / 'off'  normal
 *                             'observe'   poll and record to Dot.Memory, but
 *                                         open no issue and take no action
 *                             'stop'      do not poll at all
 *                             anything else is read as 'stop' (fail closed)
 *
 *   GUARDIAN_AUTONOMY_ALLOW   comma list of `<platform>:<level>`, e.g.
 *                             `dot-mines:3`. A platform's effective level is
 *                             the LOWER of its manifest and this grant; with
 *                             no grant it is capped at 2 (recommend). Level 4
 *                             is never granted: it is reserved and undesigned.
 *
 * A manifest at level 3 therefore does nothing more than level 2 until the
 * owner also sets the variable, and the variable alone does nothing either.
 */

export const DEFAULT_CEILING = 2;
export const HARD_MAX_LEVEL = 3;
export const KILL_SWITCH_MODES = ['run', 'observe', 'stop'];

/** Read the policy from the environment. Pure. */
export function loadPolicy(env = {}) {
  const raw = String(env.GUARDIAN_KILL_SWITCH ?? '').trim().toLowerCase();
  let mode;
  if (raw === '' || raw === 'off' || raw === 'run') mode = 'run';
  else if (raw === 'observe') mode = 'observe';
  else mode = 'stop'; // 'stop', 'on', a typo: fail closed

  const grants = {};
  const problems = [];
  for (const part of String(env.GUARDIAN_AUTONOMY_ALLOW ?? '').split(',').map((s) => s.trim()).filter(Boolean)) {
    const match = part.match(/^([a-z0-9-]+):([1-9])$/);
    if (!match) {
      problems.push(`ignored malformed autonomy grant "${part}"`);
      continue;
    }
    const level = Number(match[2]);
    if (level > HARD_MAX_LEVEL) {
      problems.push(`grant ${part} capped at ${HARD_MAX_LEVEL}: level 4 is reserved`);
    }
    grants[match[1]] = Math.min(level, HARD_MAX_LEVEL);
  }
  return { mode, grants, problems };
}

/** The level the guardian may actually act at for this platform. */
export function effectiveLevel(manifest, policy) {
  const granted = policy.grants?.[manifest.platform] ?? DEFAULT_CEILING;
  return Math.max(1, Math.min(manifest.autonomy_level, granted, HARD_MAX_LEVEL));
}

/** The manifest the decision engine sees: same file, level clamped by policy. */
export function applyPolicy(manifest, policy) {
  const level = effectiveLevel(manifest, policy);
  return level === manifest.autonomy_level ? manifest : { ...manifest, autonomy_level: level, declared_autonomy_level: manifest.autonomy_level };
}

/** Throw unless an autonomous action is allowed right now. Defence in depth for remediate.js. */
export function assertMayAct(manifest, policy) {
  if (!policy) {
    throw new Error('refusing autonomous action: no policy supplied');
  }
  if (policy.mode !== 'run') {
    throw new Error(`refusing autonomous action: kill switch is "${policy.mode}"`);
  }
  // The 24 h continuity gate lives here too (EA-8), so no future caller of
  // execute() can skip it: the poll sets stateProven only for a store that
  // has lived 24 h.
  if (policy.stateProven !== true) {
    throw new Error('refusing autonomous action: guardian state has no proven continuity (stateProven is not set)');
  }
  if (effectiveLevel(manifest, policy) < 3) {
    throw new Error(`refusing autonomous action on ${manifest.platform}: effective autonomy level ${effectiveLevel(manifest, policy)} (owner grant required)`);
  }
}

/**
 * Glob match for protected areas: `**` spans directories, `*` stays inside
 * one segment. Paths are repo-relative with forward slashes.
 */
export function globToRegExp(glob) {
  let out = '';
  for (let i = 0; i < glob.length; i += 1) {
    const ch = glob[i];
    if (ch === '*' && glob[i + 1] === '*') {
      out += '.*';
      i += 1;
      if (glob[i + 1] === '/') i += 1;
    } else if (ch === '*') {
      out += '[^/]*';
    } else if (ch === '?') {
      out += '[^/]';
    } else {
      out += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
  }
  return new RegExp(`^${out}$`);
}

/** Changed paths that fall in a protected area. */
export function protectedPathsTouched(paths, protectedAreas = []) {
  const patterns = protectedAreas.map(globToRegExp);
  return paths.filter((path) => patterns.some((re) => re.test(path)));
}

/**
 * Confidence the guardian has EARNED for a signature, from its own verified
 * outcomes in the local store (S-03). Dot.Memory's recall is still read, but
 * it can only LOWER confidence (prior rollbacks): anyone holding a Memory
 * token could otherwise manufacture "prior successful fixes".
 */
export function earnedBoost(verified) {
  const ok = verified.filter((v) => v.ok).length;
  const total = verified.length;
  const rate = total > 0 ? ok / total : 0;
  if (ok >= 2 && rate >= 0.8) return { boost: 0.3, reason: `${ok}/${total} of the guardian's own verified fixes for this signature held (+0.3)` };
  if (ok >= 1 && rate >= 0.5) return { boost: 0.1, reason: `${ok}/${total} of the guardian's own verified fixes for this signature held (+0.1)` };
  return { boost: 0, reason: total === 0 ? 'no verified fix by the guardian for this signature yet' : `${ok}/${total} verified fixes held (no boost)` };
}
