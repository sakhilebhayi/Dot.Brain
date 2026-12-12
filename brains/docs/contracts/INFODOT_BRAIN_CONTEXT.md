# Contract: how InfoDot and the platforms connect to Dot.Brains

As built on 2026-12-12. Merged on 2026-12-12, or merging as their checks pass (Finance always last). A merge does not
deploy, except in Dot.docs, which deploys on merge:

- InfoDot #609: dot-connect 0.5.0, Brains as a Connect companion, the business context endpoint, the ask page, the knowledge
  push. Not deployed.
- The summary provider: Dot.Tasks #110, Dot.Projects #217, Dot.Forms #196, Dot.docs #261 (live) and Dot.HR #103. Dot.Finance
  #101 merges last.
- dot-connect 0.5.0 synced into Tasks #113, Projects #219, Forms #199, Sheet #489, docs #264, HR #107 and Finance #103
  (Finance last).
- The service itself: Dot.Brain #55, under `brains/`.

Everything is off until the owner sets `BRAINS_ENABLED=true`, `BRAINS_URL` and `BRAINS_PILOT_COMPANIES` in InfoDot's `.env`
and makes the `brains_ask` feature available.

## 1. Brains is a Connect companion, not a platform

`config/connect.php` `companions.brain`: no sign-in, not in the catalogue, never given a service token by the token endpoint
(`client_credentials` answers `unauthorized_client`). Its shared secret is in `ecosystem.service_secrets` like a platform's; it
counts as live only while Brains is enabled.

Connections:

| Caller → receiver | Scopes | Used for |
|---|---|---|
| infodot → brain | `brain.ask`, `brain.actions` | the person's browser asks and decides (token minted by InfoDot, `Brains::askToken`) |
| infodot → brain | `brain.knowledge` | InfoDot pushes, removes and erases knowledge (service token) |
| brain → infodot | `context.read` | the business context (§2) |
| brain → tasks | `summary.read`, `work.create` | totals; a task once the person approves it |
| brain → projects, forms, sheet, docs, hr, finance | `summary.read` | totals |

## 2. Acting for a person: always bound to the person's own request

Brains gets a token for a person only by exchange at InfoDot's token endpoint with `subject_token` set to the token InfoDot
gave the person's browser (`aud=brain`, `azp=infodot`, unexpired). InfoDot checks the person and company match, the person is
a member, and the company is in the pilot. So Brains has no access in anyone's name except while that person is asking.

## 3. Business context

`GET /api/connect/v1/companies/{uuid}/brain-context` on InfoDot, with an on-behalf token (`aud=infodot`, `azp=brain`, scope
`context.read`, same company). 404 for anything else. Cached 60 s per company and person; own rate limit (120 a minute).

Body (`contract: 1`): `as_of`, `company`, `maturity`, `profile` (labels only, no VAT or contact details), open `goals` (if
the person may read them), `processes` (adopted and running, with step counts), journey `level`, `templates` (to do at the
current and next level, `fits: true`), the company's own verified `solutions` (at most 10), `platforms` it holds.
Read by `src/brains/context/infodot.py`; tested against this shape in `tests/test_infodot_context.py`.

## 4. Knowledge push

`App\Services\Brains\BrainsKnowledge` in InfoDot. Pilot companies only, Brains enabled only.

- Adopted procedure (process `approved` with a current version) → `POST /v1/knowledge/upsert`, `ref` `process:{uuid}`, trust
  `established`, text = purpose, trigger, outcome, completion criteria, common mistakes and the steps at its level.
- Retired or deleted procedure → `POST /v1/knowledge/remove`.
- Verified company solution → upsert `solution:{id}`; verification withdrawn or deleted → remove.
- Company closed → `POST /v1/businesses/{uuid}/erase`.

Changes wait in `brains_outbox` (a newer change replaces an unsent one) and are sent by `connect:flush-events`, already in
InfoDot's essential cron. 5xx and 429 retry with growing delays; other 4xx are parked and logged.

## 5. The ask page

`/business/{uuid}/ask` in InfoDot, behind the `brains_ask` feature (registered in `development`) and the pilot list. The
browser fetches a five-minute token from `POST …/ask/token` and calls Brains directly (`/v1/ask`,
`/v1/actions/{id}/approve|reject`), because an answer can take minutes and the host has few PHP processes. Brains must list
InfoDot's origin in `BRAINS_CORS_ORIGINS`. InfoDot's CSP `connect-src` already allows any `https:` address.

Each answer is shown as a ledger: summary, claims with their kind (fact, calculation, estimate, assumption) and sources,
recommendations, actions (only `confirm_and_execute` ones get Approve and Reject; restricted ones show "Not allowed" with the
reason), what is not known, sources with their trust, follow-up questions.

## 6. Platform summaries (dot-connect `summary.read`)

`GET /api/connect/v1/summary` answers `{company_uuid, summary: {…}}`, totals only, for a person in the company. Brains renders
each pair as a line. Done: Sheet and Files (earlier); added on 2026-12-12 (PR numbers above):

- Tasks: open, overdue, due today, due in the next 7 days, open with nobody assigned, open for this person, done in the last 30 days.
- Projects: open, past due, on hold, waiting for closure approval, completed in the last 90 days, open and overdue tasks in open
  projects, live risks. A private project counts only for its members, its owner and the business owner.
- Forms: published, not published yet, responses new / in review / open given to this person / in the last 7 and 30 days, counted
  only over the forms the person may manage.
- Docs: documents, final, not final yet, changed in the last 30 days, open comments.
- HR: employees, on leave today, leave waiting for a decision, approved leave starting in the next 14 days, vacancies open, applications
  in progress, certifications expired and expiring in 60 days, open onboarding and leaving tasks. Only for the owner, an admin or a
  manager (the employee-list line); an employee with only their own record gets 404.
- Finance: cash available, owed by customers and to suppliers (in total and overdue), invoices unpaid and overdue, supplier bills and
  claims overdue, invoices, bills and expense claims waiting for approval, tax deadlines overdue and due in the next 14 days. Figures
  are Finance's own ageing and cash position, formatted in the ledger's base currency. Only for a person with `view-finance` in the
  company's ledger; personal ledgers are never read.

Each answers 404 to a platform acting as itself and to anyone outside the business, and names nothing.

## 7. Work from Brains

dot-connect 0.5.0: caller `brain` may create work under sources `brain:action:{uuid}` only; work from Brains is never reported
to InfoDot's process runs. Synced on 2026-12-12 into the seven platforms Brains reads (PRs above). Only Tasks accepts `work.create` from Brains today.
