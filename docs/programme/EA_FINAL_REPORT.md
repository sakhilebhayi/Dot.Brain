# Enterprise readiness — final report (Dot.Brain, EA-0 to EA-8)

**Brief:** `~/Dot/briefs/ENTERPRISE_READINESS_AUDIT.md`. **Baseline:** `EA_ENTERPRISE_AUDIT.md` (EA-0, 5.1/10).
**Programme run:** 2026-12-01, by owner order ("merge #44, start EA-1 and continue until everything is done").
**Independent re-score:** two fresh reviewers, who had not written the code, read the tree at `9c93ecf`
(everything through EA-7), ran every test suite and checked live production evidence. Their scores stand
below as given. Their defects were then fixed in EA-8 (`#53`), so the post-review fixes are marked
**fixed and retested** (by tests, and by a third, read-only check of the fixes, section 4), not as
re-scored.

## 1. Executive summary

Dot.Brain is not a hosted web app: it is a specification repository plus thirteen dependency-free Node
services run by GitHub Actions, the most important being the **Dot Guardian**, which polls 11 production
platforms every 5 minutes, records to Dot.Memory and raises issues on the platform repositories, and could,
at autonomy level 3, deploy and revert production. Three of the brief's areas were adapted (UX as operator
experience, Accessibility as the dashboard and issue Markdown, Email as "does the right human learn of an
incident"); the weights were kept.

**Score: 5.1 → 6.6 / 10 (independent).** Short of the 9.5 target, honestly: what is left is mostly owner
action (token scope, branch protection, the backlog clean-up, rotation) and two structural limits (state on
an evictable cache; alerting by GitHub's failed-run email).

What changed in practice:
- **The guardian could not tell anyone anything.** It had opened **2,773** issues, mostly duplicates. Root
  cause found in EA-5: an escalated incident stopped counting as active, so every poll of an outage opened
  a new incident and a new sev1 issue (about 78 per platform on 2026-11-23). And none of those issues
  notified anyone: they are opened with the owner's own token. Now: one issue per signature, closed on
  recovery; a new sev1 fails the run, which emails the owner once per outage; an hourly heartbeat fails if
  the guardian or its clock stops.
- **The autonomy ceiling is enforced at runtime.** Before, one merged edit could turn on autonomous
  production deploys at the next poll. Now the effective level needs an owner-held repository variable,
  the store's proven continuity and the kill switch's consent, checked again at every action site.
- **A kill switch exists** (`GUARDIAN_KILL_SWITCH`), no merge needed.
- **Monitored content is treated as data**: public logs carry counts only, issue excerpts are labelled
  untrusted and capped, the dashboard escapes everything, check keys are sanitised, Memory's history can
  only lower confidence, the research extractor fences web pages and caps what a page can claim.
- **Credentials are bound to their hosts** in code (the collector holds eleven tokens in one process).

## 2. Final weighted scorecard

| Area | Weight | EA-0 | Final (independent, `9c93ecf`) | Status after EA-8 fixes |
| --- | ---: | ---: | ---: | --- |
| Security and data protection | 20% | 5.0 | **6.5** | Capped by S-02 (token scope, owner) and S-10 (cross-repo). Reviewer's new findings fixed and retested. |
| Functional correctness and regression stability | 15% | 4.5 | **6.5** | Dedupe, close-on-resolve, ownership verified; the sev1-after-recommendation and legacy-row defects fixed and retested. |
| UX/UI (adapted: operator experience) | 15% | 4.0 | **6.0** | U-01 not closed in practice until the owner approves the clean-up of ~2,666 duplicates. Status/dashboard now count escalated incidents. |
| Accessibility (adapted: dashboard and issue Markdown) | 10% | 6.0 | **7.5** | Partially verified: contrast measured, escaping tested; no screen-reader pass. |
| Email and notification reliability (adapted) | 10% | 3.5 | **5.0** | Two alarm-suppressing defects found by the reviewer, fixed and retested; still rests on the owner's GitHub Actions email settings. |
| Performance and scalability | 10% | 7.0 | **7.5** | Body caps bound parsing, not download size; host-side load on Dot.Memory not measured. |
| Code quality and architecture | 10% | 7.5 | **7.5** | 1,275 tests (1,268 at review, +7 in EA-8); three brand-engine wall-clock tests fail under heavy load (Q-04 open). |
| Infrastructure and operational reliability | 10% | 4.0 | **6.5** | State still on `actions/cache` (mitigated by failing closed); owner items O-03..O-05. |
| **Weighted total** | 100% | **5.1** | **6.6 / 10** | |

Arithmetic: 0.20×6.5 + 0.15×6.5 + 0.15×6.0 + 0.10×7.5 + 0.10×5.0 + 0.10×7.5 + 0.10×7.5 + 0.10×6.5 = 6.575.

No Critical finding was found at any point. The independent reviewer's gate note ("no score above 8 until
the sev1-after-recommendation defect is fixed and tested") is met by EA-8 for that defect; the scores above
were not raised for it.

## 3. What was delivered (one PR per phase, merged on green CI)

| Phase | PR | Findings | Result |
| --- | --- | --- | --- |
| EA-0 | #44 | — | Baseline 5.1, plan |
| EA-1 | #45 | F-01, F-02, F-03, U-01 | One issue per signature (GitHub lookup), close on resolve, owner acknowledgements, `dedupe-backlog` planner |
| EA-2 | #46 | S-01, S-03, S-04, O-01, Q-02 | `policy.js`: runtime ceiling (owner grant), kill switch, protected areas, earned confidence; CODEOWNERS |
| EA-3 | #47 | S-05, S-06, S-07, A-01 | Counts-only public log, untrusted excerpt, escaped accessible dashboard |
| EA-4 | #48 | O-02, P-01..P-03, U-02 | Fail closed on new state, Memory writes on change/hourly, body caps, step summary, cache pruning |
| EA-5 | #49 | N-01, N-02, O-03, O-04, F-01 root cause | Escalated incidents keep their check; sev1 fails the run (owner email); heartbeat; runbook |
| EA-6 | #50 | S-08 | SHA-pinned actions, no persisted credentials, Dependabot, `SECURITY.md` |
| EA-7 | #51 | S-11..S-16, Q-04 (collector) | Tokens bound to hosts, gated intelligence loop, fenced research extraction, honest insight gates |
| EA-8 | #53 | Reviewer findings | See section 4 |

Live checks after merge: the 15:55 UTC poll after EA-1 showed the acknowledged Mines and Central checks as
`observe` with no new issues and no errors; the public log after EA-3 shows counts only (confirmed by the
reviewer on run 46689904733).

## 4. Independent review findings and what EA-8 did

| # | Reviewer severity | Finding | EA-8 |
| --- | --- | --- | --- |
| R-1 | High (both reviewers) | A check first recommended at warning that became a sev1 was never escalated: no email | Fixed: `hasHumanEscalation` ignores recommendation rows; the reused issue is retitled "human needed". Test. |
| R-2 | Medium | Legacy escalated rows from the flood could absorb a new outage (no alarm) | Fixed: an escalated incident not seen for an hour is superseded; recovery resolves the newest owner and supersedes older strays quietly (no burst of issue closes). Tests. |
| R-3 | Medium | A sev1 whose issue could not be opened did not alarm | Fixed: it fails the run every poll until the issue opens. |
| R-4 | Medium | Lookup read only 50 results; the kept issue could be missed | Fixed: oldest open issue first (limit 100), then recently closed. |
| R-5 | Medium | `status` and the dashboard showed 0 active during a sev1 | Fixed: escalated counts as current. |
| R-6 | Medium | Acknowledgements matched any status; synthetic checks acknowledgeable | Fixed: warnings only unless `max_status: critical`; fetch-failure checks refused; sev1 refused in the function itself. |
| R-7 | Low | Human "not planned" closes were reopened | Fixed: commented, not reopened. |
| R-8 | Low | Continuity gate only in `guardian.js`; unchecked push path | Fixed: `assertMayAct` requires `stateProven`; every revert push is policy-checked. |
| R-9 | Low | Platform check keys reached titles and the search query raw | Fixed: sanitised to `[a-z0-9_]{1,64}`. |
| R-10 | Low | Docs drift (token scope text, runbook §3/§6/§7, heartbeat on disable) | Fixed. |
| R-11 | Low | Signature keeps its first status (`…:warning` on an escalated outage) | Not changed: the retitle (R-1) states the severity; changing signature identity would split dedupe. |
| R-12 | Low | Orphaned open issues after state loss on an already-healthy platform | Not changed: covered by the owner-approved clean-up. |
| R-13 | Low | Kill switch read once per poll (a running poll finishes) | Documented in the runbook. |
| R-14 | Note | With no guardian-verified fix, level 3 can never act ("safe, but the feature is dead") | Documented as an owner decision for when a level is raised. |

**Third check (read-only verifier on the EA-8 fixes, with reproduction scripts):** R-1 and R-3 to R-9 accepted
as fixed and retested; 138/138 tests. It found:

| # | Severity | Finding | Done |
| --- | --- | --- | --- |
| V-1 | Medium | The R-2 fix used a 60-minute clock: with polls over an hour apart (Worker dead), a continuing sev1 re-alarmed every poll | Fixed: an escalated incident is stale only if a poll ran after it was last seen failing, however far apart polls are. Test: four polls 70 minutes apart, one incident, one alarm. |
| V-2 | Low | Two raw check keys could clean to one name and a healthy twin hide a critical | Fixed: the worse status wins. Test. |
| V-3 | Low (latent at level 2) | A superseded incident restarts the attempt counter | Accepted: after V-1 a supersede only follows a poll that saw the check not failing, so the new incident is a new failure. |
| V-4 | Low | A superseded incident whose signature differs from the new one leaves its issue for the manual clean-up | Accepted; covered by owner item 3. |
| V-5 | Low | Repeated alarm every poll while issue creation fails | By design (a human must know); the run log names the platform. |

## 5. Outstanding risks and owner items (exact actions; none claimed as done)

1. **S-02 Re-issue `GUARDIAN_GH_TOKEN` as Issues: read and write only** on the 11 enrolled repos, then
   `pbpaste | gh secret set GUARDIAN_GH_TOKEN -R sakhilebhayi/Dot.Brain` and run `token-check.yml`.
2. **Branch protection on `main`:** require the 14 `tests` checks and code-owner review. Until then
   CODEOWNERS is advisory and one merged edit to `policy.js` or the workflow can still lift the ceiling.
3. **Approve the backlog clean-up** (`node services/guardian/src/cli.js dedupe-backlog --apply`): closes
   ~2,666 duplicate issues, never deletes. U-01 stays open in practice until then.
4. **S-10 HMAC v2** across InfoDot, Memory and Brain, in this order: receivers accept v2, Brain switches,
   v1 dropped, then split `KNOWLEDGE_SECRET_BRAIN` per receiver and rotate (hand-over written for those
   sessions).
5. **Rotate** `DOT_MINES_GUARDIAN_TOKEN` and `DOT_MEMORY_TOKEN` (unchanged since 2026-08-25); confirm the
   Worker PAT's expiry.
6. **Check GitHub notification settings** so failed Actions runs email you (the sev1 alarm relies on it).
7. **Delete the acknowledgements** in `platforms/guardian/dot-mines.json` and `dot-central.json` when the
   essential-only cron order ends (they expire on 2026-12-31 regardless).
8. **Dependabot alerts**: enable for the repository.
9. Any change to an autonomy level stays the owner's decision (runbook section 3).

Structural limits kept on purpose: guardian state on `actions/cache` (a lost cache now fails closed);
the sev1 alarm is GitHub's failed-run email (Dot.Notify routing needs Brain registered as a caller there).
Q-04: three brand-engine wall-clock tests fail under heavy local load (green in CI).

## 6. Ongoing maintenance

- Read `docs/ops/GUARDIAN_RUNBOOK.md` before touching the guardian; it holds the kill switch, rotation and
  acknowledgement procedures.
- Dependabot proposes action-pin updates weekly; merge them on green.
- Re-run this audit after the owner items above, starting from this report.
