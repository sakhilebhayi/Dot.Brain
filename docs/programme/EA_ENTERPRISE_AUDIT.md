# Enterprise readiness audit — EA-0 baseline and remediation plan (Dot.Brain)

**Brief:** `~/Dot/briefs/ENTERPRISE_READINESS_AUDIT.md` (owner brief 2026-11-26), run on Dot.Brain.
**Audited:** `main` at `ac7f3b4` (2026-10-29), which is the repository's default branch and what runs in
production (the guardian and the collector check out `main`). Audit date 2026-12-01.
**Method:** read-only. Source read, every service's test suite run, live GitHub Actions runs and logs read,
the live issue footprint counted, and branch protection read. Nothing was changed, triggered or deployed.
**Public repository:** exploit-level detail for the security findings is kept outside the repo, with the owner.
This report names each problem and its fix.

---

## 0. What Dot.Brain actually is (and why some phases are adapted)

Dot.Brain is **not a hosted Laravel application.** It is a specification repository (the `brain.*.md`
documents, 27 ADRs, schemas, templates, platform registry) plus thirteen small Node 22 services with no
third-party dependencies. Nothing in it is served from the cPanel host and it has no end users, no
login, no tenants and no web UI.

What runs, and where:

| Piece | Where it runs | Trigger | What it touches |
| --- | --- | --- | --- |
| **Guardian** (`services/guardian`) | GitHub Actions, `guardian-cron.yml` | Cloudflare Worker `dot-guardian-trigger` dispatches it every 5 min; a `*/5` schedule is the fallback | Reads 11 platforms' `/guardian/health`; writes incidents to Dot.Memory; opens issues on the 11 platform repos; at autonomy level 3+ would dispatch their `deploy.yml` and open, merge and deploy revert PRs |
| Guardian clock (`services/guardian-trigger`) | Cloudflare Workers (free plan), deployed by hand with wrangler | Cron `*/5` | `workflow_dispatch` on Dot.Brain only |
| Token check (`token-check.js`) | GitHub Actions, `token-check.yml` | Daily 06:17 UTC | Probes `GUARDIAN_GH_TOKEN` on each enrolled repo |
| Platform collector (`services/platform-collector`) | GitHub Actions, `platform-collector.yml` | Hourly `:17` | Reads the same 11 health endpoints; writes one observation per platform to Dot.Memory |
| InfoDot knowledge candidates | GitHub Actions, `infodot-knowledge.yml` | Manual only, dry run by default | Reads InfoDot; writes decisions to Dot.Memory |
| Brand Feeling Engine (`services/brand-engine`) | Reusable workflow `brand-assess.yml` and a local CLI / Claude Skill | Called or dispatched by hand | Reads a product checkout; writes reports outside it |
| Other services (intelligence, insight-delivery, revenue-*, market-research, ux-interactions, autonomy-score, intervention-log) | Libraries and CLIs | Run by hand or by tests | See §3.2 |

"Guardian, three repositories" means: **Dot.Brain** (the orchestrator, here), **Dot.Mines** and the other
platforms (each serves the `dot-guardian/v1` health contract and owns its `deploy.yml`), and **Dot.Memory**
(the ops-incident archive and recall the guardian learns from). Mines and Memory are audited in their own
sessions; this report covers their contract with Dot.Brain only.

**Is Dot.Brain paused by the owner's essential-only cron order?** No. Nothing in Dot.Brain runs on the
cPanel crontab and nothing reads `DOT_CRON_ESSENTIAL_ONLY` (searched). Verified live on 2026-12-01: the guardian
polled every 5 minutes all day (Worker dispatch at :00/:05/…, plus scheduled fallback runs), the collector ran
hourly, and the token check ran green at 06:43 UTC. **But** the order pauses the *platforms'* own schedulers,
and the guardian does not know that: it reports those deliberate pauses as incidents (finding F-03).

### How the brief's phases are applied here

| Brief phase / area | Applies? | How it is read for Dot.Brain |
| --- | --- | --- |
| 2 Security and data protection (20%) | **Fully, with extra weight** | Authentication becomes *credentials the guardian holds to act on other systems*. Tenant isolation becomes *blast radius*: which platforms one wrong decision or one leaked token can reach. Added: autonomy ceiling, prompt and data injection from monitored content, audit trail, kill switch. |
| 3 Functional correctness (15%) | Fully | Does each service do what it claims, live? The guardian's incident lifecycle is checked against what it actually did on GitHub. |
| 4 UX/UI (15%) | **Adapted** | There is no product UI. Scored as **operator experience**: the quality of what a human receives (issues, logs, CLI, dashboard, runbooks) and the signal-to-noise of it. |
| 5 Accessibility (10%) | **Adapted, narrow** | Only two human-facing surfaces: the locally generated guardian dashboard (`report.js`) and the Markdown of issues. WCAG is checked on those only; there is nothing else to check. |
| 6 Email and notifications (10%) | **Adapted** | Dot.Brain sends no email itself. Its notification system is GitHub issues (recommendations, escalations), Actions failure emails (token check) and the insight-delivery push through Dot.Notify. Scored on whether the right human learns the right thing at the right time. |
| 7 Performance and scalability (10%) | Fully | Poll duration, load placed on the shared host, Actions and cache growth, behaviour as platforms are enrolled. |
| 8 Code quality (10%) | Fully | |
| 9 Testing and CI | Fully (scored inside Code quality and Operations) | |
| 10 Operations (10%) | Fully, with extra weight | Kill switch, rollback, state durability, credential rotation, the Worker's deployment. |

The weights are unchanged. Where an area is adapted, the score says what it measured.

---

## 1. Measured baseline

| Measure | Result |
| --- | --- |
| Default branch | `main` (`origin/HEAD -> main`); local checkout was on a stale feature branch, not used |
| Services | 13, all Node ≥ 22.5, zero third-party dependencies |
| Test suites | 1,218 tests across 13 suites: 1,216 pass locally; 2 brand-engine wall-clock tests (`safety.test.js:167`, `scale.test.js:45`) timed out on a heavily loaded machine (load average ~40). CI on `ac7f3b4` was green for all 13 jobs (run 2026-10-29) |
| Guardian tests | 93 pass, 0 fail (`services/guardian`, `npm test`) |
| CI | `tests.yml`: one job per service + a "every service is covered" job, on every PR and push to main |
| Branch protection on `main` | Exists: no force push, no deletion, admins included. **No required status checks, no required reviews** |
| CODEOWNERS | Covers brand, scoring, governance and the brand workflow. **Does not cover `platforms/guardian/`, `services/guardian/` or `.github/workflows/guardian-cron.yml`** |
| Secret scanning / push protection | Enabled / enabled. Dependabot alerts and updates: disabled |
| Secrets in git history | None found (pattern scan of every commit for GitHub, Sanctum, AWS, OpenAI-style keys and private keys) |
| Guardian enrolment | 11 platforms (Central, Charts, docs, Dopemine, Engage, Forms, Memory, Mines, Press, Projects, Sheet), all at `autonomy_level: 2` (recommend only) |
| Guardian cadence (live, 2026-12-01) | Every 5 min, green; one poll of all 11 platforms takes ~13 s |
| Live incidents (poll 15:31 UTC) | Central `mines_sync` and `memory_outbox` critical (open since 23 and 27 Nov); Mines `telemetry_ingestion` critical, `integration_sync` and `provider_data_freshness` warning (since 27 Nov) |
| **Open `[guardian]` issues across the ecosystem** | **2,773 open (2,913 ever)**, counted by GitHub search on 2026-12-01 |
| `GUARDIAN_GH_TOKEN` | Valid, can create issues on all 11 repos, more than 14 days to expiry (daily check green) |
| Repository secrets | 13, the platform health tokens rotated 16–17 Oct, `DOT_MINES_GUARDIAN_TOKEN` and `DOT_MEMORY_TOKEN` unchanged since 25 Aug |

---

## 2. Initial scorecard (brief's weights)

| Area | Weight | Initial | Basis |
| --- | ---: | ---: | --- |
| Security and data protection | 20% | **5.0** | No Critical. Two High: the autonomy ceiling is a config value plus a test that CI does not enforce (S-01), and the guardian token likely holds deploy rights it does not need at level 2 (S-02). Mediums: recall-driven confidence (S-03), unenforced protected areas (S-04), public health map (S-05), unmarked platform text in issues (S-06), the services' HMAC replay and token-to-host binding (S-10, S-11), the intelligence loop's caller-set ceiling (S-12), prompt injection in market-research (S-13). Strong base: no secrets in history, scanning on, secrets step-scoped, no shell or eval in any service, the live system has never been able to act autonomously. |
| Functional correctness and regression stability | 15% | **4.5** | 1,218 tests, CI green on main, every service covered. But the guardian's main product, telling a human what is wrong, is broken in practice: 2,773 open duplicate issues (F-01), resolved incidents never close (F-02), owner-ordered pauses reported as critical (F-03). |
| UX/UI quality and usability (adapted: operator experience) | 15% | **4.0** | No product UI. The issue template is good (U-03), but the queue is unusable at 2,773 items (U-01) and there is no live status view the owner can open (U-02). |
| Accessibility (adapted: dashboard and issue Markdown only) | 10% | **6.0** (partially verified) | Narrow surface: the local dashboard has `lang`, headings and real tables but no captions or scope and unmeasured badge contrast (A-01); issues are plain Markdown. No screen-reader pass. |
| Email and notification reliability (adapted: how a human learns of an incident) | 10% | **3.5** | No direct path for a sev1 (N-01), no heartbeat on the guardian's own clock (N-02); the only emailing alarm is the token check. |
| Performance and scalability | 10% | **7.0** | Measured: a full poll of 11 platforms takes ~13 s; bounded timeouts. Lost on per-poll Memory writes for every incident against the shared host (P-01), cache-entry growth (P-02), uncapped bodies and fetches without timeouts in market-research (P-03, S-15). |
| Code quality and architecture | 10% | **7.5** | Pure decision function, injected I/O, zero dependencies, additive tested migrations, well-validated collector and brand engine. Lost on safety rules spread across three places (Q-02) and two timing-sensitive tests (Q-04). |
| Infrastructure and operational reliability | 10% | **4.0** | Independent of the host it watches and running on schedule. Lost on: no kill switch (O-01), safety state on an evictable cache (O-02), hand-deployed Worker (O-03), manual and partly overdue rotation (O-04), CI not required (O-05). |
| **Weighted total** | 100% | **5.1 / 10** | |

**Gate:** no Critical finding is open, so the score stands. The six High findings (S-01, S-02, F-01, N-01, O-01, O-02, with U-01 sharing F-01's root) must all close before any score above 8 can be claimed.

Arithmetic: 0.20×5.0 + 0.15×4.5 + 0.15×4.0 + 0.10×6.0 + 0.10×3.5 + 0.10×7.0 + 0.10×7.5 + 0.10×4.0 = 5.075.

---

## 3. Findings register

Severity per the brief: Critical (immediate security, data integrity or production failure risk), High, Medium, Low.

### 3.1 Guardian: autonomy, credentials, blast radius

| ID | Sev | Finding | Evidence | Fix (phase) |
| --- | --- | --- | --- | --- |
| **S-01** | **High** | **The autonomy ceiling is a configuration value guarded by a unit test, not a runtime control.** Every manifest says `autonomy_level: 2`, and `registry.test.js` fails CI if one goes above 2. But CI is not a required check on `main`, no review is required, CODEOWNERS does not cover the guardian, and the code itself accepts levels 1–4 (`registry.js:27`). One merged edit to a manifest and the test turns on autonomous production deploys on that platform at the next 5-minute poll. | `registry.js`, `decide.js:71-95`, `registry.test.js`, branch protection read 2026-12-01 | EA-2: a runtime ceiling in code (refuse level ≥ 3 unless an owner-held switch outside the repo is set, and per-platform allow-list), CODEOWNERS on guardian paths; owner: make `tests` a required check |
| **S-02** | **High** | **The guardian's GitHub token can probably do far more than level 2 needs.** Level 2 only opens issues. The workflow and README document `actions: write` (and "repo + workflow"), which is enough to dispatch `deploy.yml` with `confirm=deploy` on every enrolled production platform; the confirm value is public in the manifests. One token spans 11 repositories. The daily check proves only that it can create issues, so over-privilege is invisible. | `guardian-cron.yml` header, `services/guardian/README.md` Usage, `token-check.js` | Owner: re-issue as issues-only while every platform is at level 2. EA-2: token check reports and fails on scopes beyond what the highest enrolled level needs |
| **S-03** | Medium | **Decisions trust Dot.Memory's recall numbers.** Confidence rises from 0.5 to 0.8 when Memory reports ≥ 2 prior matches at ≥ 80 % success. Anyone who can write ops incidents to Memory (the guardian's own token) can manufacture that history. Latent at level 2; at level 3 it is the path from "data" to "deploy". | `decide.js:55-68`, `memory-client.js recall()` | EA-2: count only outcomes the guardian itself verified (its own deployments and verifications), signed or recorded locally; Memory recall advisory |
| **S-04** | Medium | **`protected_areas` is declared but never enforced, and level 4 is not distinct in code.** Every manifest lists protected paths (migrations, auth middleware, billing); no code reads them. The revert runbook reverts whatever commit range it recorded, or `HEAD`, protected or not. The README says level 4 still requires approval for protected areas; the code treats 4 exactly like 3. | `grep protected_areas` (only `registry.js` defaults), `remediate.js revertLastDeployment` | EA-2: refuse any revert or PR that touches a protected path; refuse level 4 until designed |
| **S-05** | Medium | **The guardian's view of the ecosystem is published every 5 minutes.** The poll prints each platform's status, failing checks and incident ids to the public Actions log, and recommendation issues on public platform repos carry the platform's health excerpt. No secret was found in either; it is an operational map an attacker would value (which platform is degraded, since when). | Run `46680119074` log; issue bodies (`escalate.js issueBody`) | EA-3: log counts only in public; full detail to Memory and to the step summary of a private sink, or a private ops repo for issues (owner choice) |
| S-06 | Medium | **Health text from platforms flows unmarked into issues that people and Claude sessions act on.** Guardian issues quote platform-supplied text (check messages that can carry exception text) and end with an instruction ("To apply: re-run `deploy.yml`"). Nothing marks the excerpt as untrusted data. This is an indirect prompt-injection channel into any agent asked to "fix the guardian issues". The Markdown itself is safe (verified: the JSON fence cannot be broken). | `escalate.js:25-66` | EA-3: label the excerpt as untrusted platform data, cap its length, keep instructions outside it |
| S-07 | Low | The local guardian dashboard interpolates database values into HTML without escaping (`report.js:118-150`). Check keys and reasons come from platform responses, so a malformed health document becomes script in a file the owner opens locally. | `report.js` | EA-3: escape all interpolated values |
| S-08 | Low | Workflow hygiene: actions pinned by tag, not commit; `checkout` keeps credentials in `guardian-cron`, `tests` and `token-check`; `waf-probe.yml` expands `inputs.samples` into the script before validating it (dispatch-only, so maintainers only); Dependabot off (no dependencies, but actions go unwatched); no `SECURITY.md`. | `.github/workflows/*` | EA-6 |
| S-09 | Low | The incident store rides `actions/cache`; pull-request runs can restore default-branch caches, so a PR workflow could read incident detail and queued Memory writes. No credentials are stored in it. | `guardian-cron.yml` cache steps | EA-4 (moving state off the cache removes it) |

### 3.2 The other services

Reviewed by a second reader, then spot-checked (S-10, S-11, S-12 confirmed in source). None of these services writes to InfoDot or Dopemine; the only production writes are to Dot.Memory.

| ID | Sev | Finding | Evidence | Fix (phase) |
| --- | --- | --- | --- | --- |
| S-10 | Medium | **The InfoDot/Memory HMAC signs only `timestamp.body`**, not method, path or query, and InfoDot and Memory share `KNOWLEDGE_SECRET_BRAIN`. A captured GET signature can be replayed for 5 minutes against any GET path on either. Server-side verifiers (other repos) not read. | `infodot-knowledge/src/hmac.js:18-22`, its README | EA-7, coordinated with InfoDot and Memory: sign method, path and query; one secret per receiver (owner rotates) |
| S-11 | Medium | **platform-collector does not bind a manifest's `token_env` to its host.** It requires https but accepts any host and any env name, and its hourly job holds ten platform tokens plus the Memory write token. A merged manifest pointing `DOT_MEMORY_TOKEN` at another host would send it there. The guardian has a test pinning hosts; the collector does not. Same pattern, dormant, in revenue-reader. | `platform-collector/src/registry.js:11-40` | EA-7: host allow-list (`*.infodot.co.za`) in code, and each token allowed only for its own host |
| S-12 | Medium | **The intelligence loop's ceiling is set by its caller** (`policy.autonomy_ceiling`, no allow-list), its confidence comes from Memory's history, and it runs `execute()` without checking that the decision was durably recorded. Library only: no caller in the repo today. | `intelligence/src/loop.js:62-78`, `reason.js:20,43-66` | EA-7: hard maximum in code, refuse to execute unless the decision write succeeded |
| S-13 | Medium | **Prompt injection in market-research.** Fetched pages, RSS items and repo descriptions go straight into the model prompt, and the model's `tier`, `confidence` and `recommended_action` are stored unvalidated. A page can plant a "recommendation, confidence 0.99". Manual CLI, local storage, and nothing reads the results yet. | `market-research/src/extract.js:44,64-78`, `cli.js:52-84` | EA-7: fence fetched content as data, validate the model's output against an enum and range, cap stored confidence |
| S-14 | Low | insight-delivery's security and ethics gates read their inputs from the same JSON they gate (a caller can declare its own clearance; omitting `targetMetric` passes ethics). `deliver` is not wired. | `insight-delivery/src/cli.js:41` | EA-7 |
| S-15 | Low | market-research fetches have no timeout or size cap, and robots.txt is checked against the URL before redirects. | `fetchWeb.js:28,33`, `fetchRss.js:27`, `robots.js:40` | EA-7 |
| S-16 | Low | brand-assess writes a resolved real path into `$GITHUB_OUTPUT` without filtering newlines (inputs are filtered). Read-only job, no secrets. | `brand-engine/ci/assess.js prepare` | EA-7 |
| S-17 | Low | intervention-log's audit trail is a local gitignored sqlite file: not shared, not durable, not tamper-evident. | `intervention-log/src/cli.js:26` | EA-7 |

Verified sound in the services: infodot-knowledge is dry-run by default in code and in the workflow, hard-codes `requires_approval: true`, redacts secrets from errors and enforces https; the collector validates and clips responses and keeps credentials out of URLs; revenue-intelligence defaults clearance to public and records before it delivers; the brand engine has no network, no LLM and no child processes, confines paths, runs checks in workers with an empty environment, and refuses to write into the product. No token appears in logs, argv or files in any service.

### 3.3 Functional correctness

| ID | Sev | Finding | Evidence | Fix (phase) |
| --- | --- | --- | --- | --- |
| **F-01** | **High** | **The guardian has flooded the platform repositories with 2,773 open issues.** Roughly 70–78 duplicate `sev1 … availability:critical -- human needed` issues per platform were opened on 23 Nov 2026, 125 duplicate `dot-press:queue:warning` and 77 `dot-sheet:queue:warning` recommendations, and 12–13 `access:warning` duplicates per platform since 26 Nov. Dedupe is per incident, so every open → resolve → open cycle (a flapping endpoint, or lost state) makes a new incident and a new issue, and resolved incidents never close their issue (F-02). The effect is the opposite of a guardian: a real sev1 today would be issue number 2,774. Root cause of the 23 Nov burst is **not yet confirmed** (flapping during a host incident and cache state loss are both consistent with the evidence). | GitHub search 2026-12-01 (counts by repo and title); `detect.js reconcile()`; `guardian.js act()` | EA-1: dedupe issues by signature against GitHub (find the open issue first), comment instead of reopening, close on resolve, and a one-off clean-up of the backlog (closing with a pointer, never deleting) |
| F-02 | Medium | Resolved incidents do not close the issue the guardian opened (known since 16 Oct; still true). | `guardian.js` resolved branch records to Memory only | EA-1 |
| F-03 | Medium | **Owner-ordered pauses are reported as incidents.** Since the essential-only cron order (27 Nov), Mines telemetry and Central's `mines_sync` and `memory_outbox` read critical every poll; they are the expected result of an owner decision, not faults, and the guardian proposes a redeploy that cannot help. There is no "acknowledged / suppressed until" state. | Poll log 2026-12-01 15:31 | EA-1: per-check acknowledgement with an expiry, recorded in the manifest or Memory, shown in the issue |
| F-04 | Low | Documentation drift in the guardian README: "48 tests" (93 now), Memory URL `memory.infodot.app` (the real host is `memory.infodot.co.za`). | `services/guardian/README.md:133,137` | EA-6 |

### 3.4 Operator experience (UX, adapted) and accessibility (adapted)

| ID | Sev | Finding | Fix (phase) |
| --- | --- | --- | --- |
| U-01 | High (same root as F-01) | The operator's only queue is GitHub issues, and it is unusable at 2,773 open items: nobody can tell today's sev1 from November's. | EA-1 |
| U-02 | Medium | No single place shows current state. `cli.js status` and the HTML dashboard read the sqlite file, which lives inside the Actions cache, so the owner cannot open them; the only live view is reading a public Actions log. | EA-4: publish a status summary (job summary or a Memory view) from each poll |
| U-03 | Low | Guardian issues are clear and well structured (decision, reasons, recall, excerpt, approval line). Verified sound; kept as the template. | — |
| A-01 | Low | The dashboard has `lang`, headings and real tables, but no `<caption>`/`scope` and white-on-colour badges whose contrast was not measured. | EA-3 |

### 3.5 Notifications (adapted)

| ID | Sev | Finding | Fix (phase) |
| --- | --- | --- | --- |
| N-01 | High | **A sev1 reaches no human directly.** Escalation is a GitHub issue; whether anyone is woken depends on the owner's GitHub notification settings for 11 repositories, and the flood (F-01) means those notifications are noise. There is no page, push or email path of the guardian's own, and no acknowledgement. | EA-5: sev1 escalations go through Dot.Notify (or email) once per incident, with an acknowledgement, and are rate-limited |
| N-02 | Medium | The token check is the only alarm that emails (by failing a scheduled run). If the Worker clock dies, the fallback schedule runs at GitHub's throttled cadence (hours) and nothing says so. | EA-5: heartbeat check (the newest poll's age) that fails loudly |

### 3.6 Performance and scalability

| ID | Sev | Finding | Fix (phase) |
| --- | --- | --- | --- |
| P-01 | Medium | Every poll upserts **every active incident** to Dot.Memory and recalls each one, on the same shared host that served 100 % CPU on 27 Nov. With 5 incidents that is 10 requests per poll, about 2,900 a day, on top of the 11 health checks per poll and the hourly collector. Not measured on the host side. | EA-4: upsert on change only, plus a daily heartbeat per open incident |
| P-02 | Low | One Actions cache entry per poll (`guardian-db-<run_id>`, about 288 a day), relying on GitHub's eviction. | EA-4 |
| P-03 | Low | Polls are sequential with a 15 s timeout each, so 11 platforms are bounded at under 3 minutes; fine today, linear as platforms are enrolled. Response bodies are read without a size cap. | EA-4 |

### 3.7 Code quality and architecture

| ID | Sev | Finding | Fix (phase) |
| --- | --- | --- | --- |
| Q-01 | Low | The guardian's core is good: decisions are a pure function, all I/O is injected, every runbook kind is enumerated, advisory runbooks are refused twice (decide and remediate), migrations are additive and tested against the prior shape. Kept. | — |
| Q-02 | Medium | Safety-critical rules live in three places that can drift: `decide.js` (gates), the manifests (levels), and a test (the ceiling). There is no single policy object to review. | EA-2 |
| Q-03 | Low | Every service duplicates small HTTP and config helpers; acceptable with zero dependencies, noted. | — |
| Q-04 | Low | Two brand-engine tests assert wall-clock limits (30 s, 10 s) and failed under heavy machine load (72.8 s, 64.5 s); green in CI. Timing tests that depend on the host are flaky by design. | EA-7 |

### 3.8 Operations

| ID | Sev | Finding | Fix (phase) |
| --- | --- | --- | --- |
| **O-01** | **High** | **There is no kill switch.** To stop the guardian today an owner must disable `guardian-cron.yml` *and* stop the Cloudflare Worker (or it keeps dispatching) *and* remember the fallback schedule, and nothing documents this. The circuit breaker is per platform, opens only after two failed verifications, and lives in the same cache as everything else. | EA-2: one switch (a repository variable read at the start of every poll, honoured before any action, and logged), documented in an operations runbook |
| **O-02** | **High** | **State, the breaker, attempt counters and the local audit trail live in `actions/cache`.** A cache miss or eviction silently resets them: the workflow itself says the worst case is "a duplicate recommendation issue", but it also resets the circuit breaker and `max_fix_attempts`, which are safety controls at level 3. Dot.Memory holds the durable copy of incidents, but not the breaker or the deployment budget. | EA-4: keep safety state somewhere durable (Dot.Memory or a state branch), fail closed (no autonomous action) when state is missing |
| O-03 | Medium | The Worker is deployed by hand from the owner's Mac with wrangler; its source is in the repo, but nothing proves the deployed version matches it, and its PAT is rotated by hand. | EA-5: document it; owner: consider a deploy workflow with a scoped Cloudflare token |
| O-04 | Medium | Rotation is manual and partly overdue: `DOT_MINES_GUARDIAN_TOKEN` and `DOT_MEMORY_TOKEN` have not changed since 25 Aug; the guardian PAT is checked daily but the Worker PAT and platform tokens are not. | Owner, with an EA-5 rotation runbook and a check for each token |
| O-05 | Low | `tests` is not a required check, so a red suite does not block a merge (also S-01). | Owner |

---

## 4. Verified sound (positive evidence)

- **No autonomous action has ever been possible in production:** every manifest is at level 2, sev1 always escalates, advisory runbooks are refused in two places, and the revert runbook's risk (0.5) is above the 0.4 ceiling, so it cannot auto-run even at level 3. Checked in code and by the 93 guardian tests.
- **Health tokens cannot be sent elsewhere by a manifest edit that passes CI:** the registry test pins every `health_url` to `https://<name>.infodot.co.za/(api/)guardian/health`.
- **Failure classification is honest:** 401/403 are access problems at sev3 and need to persist before opening; 503 is maintenance; only `availability` and `database` can be sev1 (ADR-0016).
- **Secrets stay in the Poll step's environment** (not job-wide), the `brand-assess` and `infodot-knowledge` workflows pass inputs through environment variables rather than script expansion, and both check out without persisted credentials.
- **Secret scanning and push protection are on; no secret found in history.**
- **CI covers every service** and fails if a new service with tests has no job.
- **The guardian is independent of the host it watches** (Actions plus Cloudflare), so a cPanel outage is reported rather than silenced, and the owner's cron order does not pause it.

---

## 5. Remediation plan (one PR per phase; merged on green CI and deployed only on the owner's word)

Dot.Brain has no server deploy: a merge to `main` **is** the deploy for the guardian and collector (the next
poll checks out `main`). So every phase below that touches `services/guardian` or a workflow takes effect
within five minutes of merging. Merges therefore need the same care as a deploy elsewhere; no backup applies
(there is no database on the host), but the incident store's current cache entry should be noted before EA-1
and EA-4.

| Phase | Scope | Findings | Done means |
| --- | --- | --- | --- |
| **EA-1** | Stop the flood | F-01, F-02, F-03, U-01 | Before opening an issue the guardian finds the open issue for the same signature on GitHub and comments on it; resolving an incident closes its issue with a note; acknowledged checks (owner pauses) are suppressed until an expiry. A dry-run script lists the backlog clean-up (close duplicates with a pointer to the kept issue), run only on the owner's word. Tests for flapping and for lost state. |
| **EA-2** | Make the ceiling real | S-01, S-03, S-04, O-01, Q-02 | One policy module: runtime refusal of level ≥ 3 unless an owner-held repository variable allows that platform; protected areas enforced on every revert/PR; level 4 refused; confidence counts only guardian-verified outcomes; a kill switch variable checked at the start of every poll and before every action; CODEOWNERS on guardian paths and workflows. Tests for each refusal. |
| **EA-3** | Treat monitored content as data | S-05, S-06, S-07, A-01 | Public logs carry counts only; issue excerpts are labelled as untrusted platform data, length-capped, with instructions outside them; dashboard escaped and given captions; tests. |
| **EA-4** | Durable state, lighter load | O-02, S-09, P-01, P-02, P-03, U-02 | Breaker, attempts and deploy budget persisted durably and fail closed when missing; Memory writes on change only; body size cap; one-line status summary per poll. |
| **EA-5** | Someone hears a sev1 | N-01, N-02, O-03, O-04 | Sev1 escalation through Dot.Notify or email, once, with acknowledgement; poll-age heartbeat alarm; operations runbook (kill switch, rotation of every token, Worker redeploy, rollback). |
| **EA-6** | Hygiene and docs | S-08, F-04, Q-03 | SHA-pinned actions, `persist-credentials: false`, `waf-probe` input via env, Dependabot for actions, `SECURITY.md`, README corrections. |
| **EA-7** | Services | S-10 to S-17, Q-04 | Each service fix with a test; S-10 lands together with the InfoDot and Memory verifiers |
| **EA-8** | Independent re-score | all | Fresh reviewers re-score from evidence; check that fixes added no new problems. |

### Owner items (exact actions; not claimed as done)

1. **Re-issue `GUARDIAN_GH_TOKEN` with Issues: read and write only** on the 11 enrolled repos (no Actions, no Contents write) while every platform is at level 2, then `gh secret set GUARDIAN_GH_TOKEN -R sakhilebhayi/Dot.Brain` from the clipboard. Re-run `token-check.yml` to confirm.
2. **Branch protection on `main`:** require the `tests` checks (all 13 service jobs plus "every service is covered") and code-owner review.
3. **Any change to the autonomy ceiling** stays the owner's decision; nothing in this programme raises a level.
4. **Rotate** `DOT_MINES_GUARDIAN_TOKEN` and `DOT_MEMORY_TOKEN` (unchanged since 25 Aug) and confirm the Worker's `GITHUB_TOKEN` expiry.
5. **Decide where guardian issues should live:** stay on the public platform repos (with EA-3's reduced excerpts) or move to one private ops repository.
6. **Approve the backlog clean-up** that EA-1 prepares (closing roughly 2,700 duplicates, never deleting).
7. **Enable Dependabot alerts** for the repository.

Accepted owner decisions (recorded, not scored as defects): the essential-only cron order on the platforms;
backups paused until the ecosystem is complete (Dot.Brain holds no host data); all platforms at level 2.

---

## 6. Progress (2026-12-01)

All phases EA-1 to EA-8 were built and merged on green CI on 2026-12-01, by owner order (#45 to #52).
A merge to `main` is Dot.Brain's deploy. The independent re-score is **6.6 / 10**. Per-phase results,
the reviewers' findings, and the remaining owner items are in [`EA_FINAL_REPORT.md`](EA_FINAL_REPORT.md).

One correction to the baseline: F-01's root cause is the store, not GitHub's search.
`activeIncidentForCheck` did not count `escalated` incidents. As a result, every poll during an outage
opened a new incident and a new sev1 issue. EA-5 fixed this, and EA-8 cleared out the stray rows the
bug had left behind.
