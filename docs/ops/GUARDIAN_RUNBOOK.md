# Guardian operations runbook

For whoever runs the Dot Guardian (Dot.Brain `services/guardian`). Written in EA-5 of the
enterprise readiness programme (`docs/programme/EA_ENTERPRISE_AUDIT.md`). Every command here is
run by the owner; none of it is done by the guardian itself.

## 1. What runs, and where

| Piece | Where | Cadence | Fails loudly when |
| --- | --- | --- | --- |
| `guardian-cron.yml` (the poll) | GitHub Actions, Dot.Brain | Every 5 min, dispatched by the Worker; `*/5` schedule as a fallback | A **new sev1** is escalated (exit 3: GitHub emails the failed run to the owner), or the poll crashes |
| `dot-guardian-trigger` (the clock) | Cloudflare Workers, owner's account | Cron `*/5` | Invocations error in Cloudflare metrics; the heartbeat fails |
| `guardian-heartbeat.yml` | GitHub Actions | Hourly at :41 | No finished poll for 30 min, or no Worker-dispatched poll in the last hour |
| `token-check.yml` | GitHub Actions | Daily 06:17 UTC | `GUARDIAN_GH_TOKEN` rejected or expiring within 7 days |
| `platform-collector.yml` | GitHub Actions | Hourly at :17 | The collector crashes |

Nothing here runs on the cPanel host, so the owner's essential-only cron order does not pause it.
A merge to `main` **is** the deploy: the next poll checks out `main`.

## 2. Stop the guardian (kill switch)

```bash
gh variable set GUARDIAN_KILL_SWITCH -R sakhilebhayi/Dot.Brain --body stop      # no poll at all
gh variable set GUARDIAN_KILL_SWITCH -R sakhilebhayi/Dot.Brain --body observe   # poll + record, no issues, no actions
gh variable delete GUARDIAN_KILL_SWITCH -R sakhilebhayi/Dot.Brain              # resume
```

Takes effect at the next poll (at most 5 minutes). Any value other than empty, `off`, `run` or
`observe` is read as `stop`. Belt and braces, if the code itself is in doubt:

```bash
gh workflow disable guardian-cron.yml -R sakhilebhayi/Dot.Brain   # also stops the schedule fallback
```

The Worker keeps dispatching into a disabled workflow (GitHub rejects it; harmless). To stop it
too, remove its cron trigger in the Cloudflare dashboard (Workers > dot-guardian-trigger >
Settings > Triggers).

## 3. Autonomy (who may let the guardian act)

Every manifest is at level 2 (recommend). A manifest level is only a request: the guardian acts at
the **lower** of the manifest and the owner's grant in the repository variable
`GUARDIAN_AUTONOMY_ALLOW` (`dot-mines:3`). Without a grant every platform stays at 2. Level 4 is
never granted.

Raising a platform to 3 is the owner's decision and takes all of:
1. the scenario suite exercised against that platform's staging (plan §15, ADR-0014);
2. a PR raising the manifest **and** `registry.test.js`, reviewed by the owner (CODEOWNERS);
3. `gh variable set GUARDIAN_AUTONOMY_ALLOW -R sakhilebhayi/Dot.Brain --body dot-mines:3`;
4. a GUARDIAN_GH_TOKEN that can dispatch `deploy.yml` on that repo (see §5).

Even then the guardian waits for 24 h of continuous state and for its own verified history
(two verified fixes for the same signature) before it acts alone.

## 4. A sev1 email arrived

The failed "Guardian Poll" run names the platform. Open the `[guardian] sev1 …` issue on that
platform's repository: it holds the decision, the reasons and the health excerpt. The guardian
never tries to fix a sev1 (infrastructure is not fixable from GitHub). The issue closes by itself
when the check is healthy again; the email does not repeat for the same outage.

## 5. Rotating credentials

Never paste a value into chat or a terminal history; pipe from the clipboard.

| Credential | Where it lives | Rotate | Verify |
| --- | --- | --- | --- |
| `GUARDIAN_GH_TOKEN` (fine-grained PAT) | Dot.Brain secret | New PAT on the 11 enrolled repos with **Issues: read and write only** while every platform is at level 2; `pbpaste \| gh secret set GUARDIAN_GH_TOKEN -R sakhilebhayi/Dot.Brain` | `gh workflow run token-check.yml -R sakhilebhayi/Dot.Brain` |
| Worker `GITHUB_TOKEN` (fine-grained PAT, Dot.Brain Actions: read and write) | Cloudflare Worker secret; local copy `~/.config/dot-guardian/github-trigger.pat` (0600) | New PAT, update the file, re-PUT the Worker secret (see the `dot-guardian-system` note for the API call; wrangler `secret put` breaks under a pseudo-TTY) | Heartbeat green; Worker invocations not erroring |
| `DOT_<PLATFORM>_GUARDIAN_TOKEN` (11) | Dot.Brain secrets + each platform's `GUARDIAN_TOKEN` | Platform's own provisioning workflow, then `gh secret set` here | Next poll: no `access` incident for that platform |
| `DOT_MEMORY_TOKEN` (Sanctum) | Dot.Brain secret; Memory stores its hash | Dot.Memory `provision-guardian-token.yml`, then `gh secret set` | Next poll records to Memory (no outbox growth) |
| `KNOWLEDGE_SECRET_BRAIN` | Dot.Brain secret, InfoDot and Memory `.env` | All three together (owner, host `.env`) | `infodot-knowledge.yml` dry run |

## 6. Owner acknowledgements (expected failures)

When an owner decision makes a check fail on purpose (the essential-only cron order), add to the
platform's manifest:

```json
"acknowledged": [{ "check": "memory_outbox", "since": "2026-11-27", "until": "2026-12-31",
                   "reason": "Owner order 2026-11-27: essential-only cron skips memory:flush." }]
```

The check is then observed and recorded, with no issue, until `until` (inclusive). At most 92
days; `availability` and `database` can never be acknowledged; a sev1 always escalates. When the
pause ends, delete the entry (or let it expire).

## 7. Rolling back a bad Dot.Brain change

A merge to `main` is live at the next poll. To undo one: `git revert <sha>` on a branch, PR, merge
on green. While that runs, set the kill switch to `observe`.

## 8. The issue backlog

Before EA-1 the guardian opened one issue per incident. To plan the clean-up (prints only):

```bash
cd services/guardian && node src/cli.js dedupe-backlog
```

`--apply` closes the duplicates (never deletes), keeping the oldest open issue per signature, one
call per second. Run it only on the owner's word.

## 9. Redeploying the Worker

Source: `services/guardian-trigger/`. From the owner's Mac:
`cd services/guardian-trigger && script -q /dev/null npx wrangler deploy`. A new cron trigger can
take ~15 minutes to fire the first time (documented Cloudflare behaviour).
