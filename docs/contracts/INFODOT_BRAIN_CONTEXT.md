# Contract: what InfoDot and the platforms must add for Dot.Brains

Brains is built against the contracts below. None of them exists yet. Until they do, Brains runs on seeded test
businesses (`BRAINS_CONTEXT_SOURCE=fixtures`). Each item is a small PR in the repository named, done one platform at
a time. InfoDot goes first. Finance goes last.

## 1. InfoDot: register Brains as a Connect platform

- `config/connect.php` `connections`:
  - `brain` → `infodot: [context.read]`
  - `brain` → `tasks: [summary.read, work.create, work.read]`
  - `brain` → `projects`, `finance`, `sheet`, `forms`, `docs`, `hr`, `analytics`: `[summary.read]`
  - `infodot` → `brain: [brain.ask, brain.actions, brain.knowledge]`
- `config/ecosystem.php` `service_secrets`: `brain` → `ECOSYSTEM_SECRET_BRAIN` (with the `_NEXT` rotation slot).
  The same value goes into Brains' `BRAINS_CONNECT_SECRET`.
- On-behalf tokens for `brain`: today the person must have signed in to the *calling* platform within 30 days.
  Brains has no sign-in. **Rule to add:** InfoDot issues `brain` an on-behalf token for a person and company only
  when that person signed in to InfoDot within 30 days and is an active member of that company. Brains asks for
  such tokens only while handling a request from that person, so there is no background access.

## 2. InfoDot: business context endpoint

`GET /api/connect/v1/companies/{company_uuid}/brain-context`. Auth: a Connect on-behalf token with audience
`infodot` and scope `context.read`, whose `company` claim equals `{company_uuid}`; otherwise 404. Cache it per
company for 60 s (the shared host is throttled). It must stay light.

```json
{
  "contract": 1,
  "as_of": "2026-12-12T10:00:00Z",
  "company": {"uuid": "…", "name": "Kasi Fresh Grocers"},
  "maturity": "small",
  "profile": {
    "trading_name": "…", "industry": "Retail", "business_type": "Private company", "size_band": "2-10",
    "employee_count": 6, "stage": "Operating", "registration_number": "…", "offering": "…",
    "regions": ["Tembisa"], "objectives": ["…"], "challenges": ["…"]
  },
  "goals": [{"title": "…", "target": "…", "progress": "…", "due": "2027-03-31"}],
  "processes": [{"name": "Cash flow tracking", "status": "running", "level": "Essential", "steps_done": 2, "steps_total": 3}],
  "journey": {"level": "Running"},
  "templates": [{"name": "…", "level": "Essential", "for": ["small"], "steps": [{"step": "…", "platform": "sheet", "kind": "cash-flow"}]}],
  "solutions": [{"id": 77, "title": "…", "summary": "…", "verified": true}],
  "platforms": ["tasks", "finance", "forms"]
}
```

| Field | Rule |
|---|---|
| `maturity` | One of `idea, registered, small, growing, established, large`. If it is absent, Brains derives it from stage and headcount. |
| `processes[].status` | `adopted, running, draft, todo, not_for_us`, mapped from the journey desk states. |
| `templates` | Only the templates that fit this business, with each step's platform and work kind from `connect.work_kinds`. |
| `solutions` | The business's own questions with solutions. `verified` marks established knowledge; everything else is treated as discussed. |
| `platforms` | The platforms this company uses and this person may open. |

## 3. InfoDot: push approved knowledge

When a process is adopted, a solution is verified or a business document is published, InfoDot calls
`POST {brains}/v1/knowledge/upsert` with a service token (scope `brain.knowledge`):

```json
{"company_uuid": "…", "ref": "process:42", "title": "…", "text": "…", "trust": "established", "version": "3"}
```

- **Withdrawing knowledge:** when an item is unpublished or deleted, InfoDot calls `/v1/knowledge/remove` with the
  same `company_uuid` and `ref`.
- **Closing a company:** InfoDot calls `/v1/businesses/{uuid}/erase`.

Queue all three calls on the existing outbox, so they retry.

## 4. InfoDot: the ask screen

InfoDot calls `POST {brains}/v1/ask` with a Connect on-behalf token for the signed-in person and active company:
audience `brain`, scopes `brain.ask brain.actions`. The body is `{"question": "...", "conversation_id": "..."}`.

The screen must show:
- the trust label of every source
- claims marked unsupported, as unverified
- unavailable sources
- each prepared action with its reason, and Approve and Reject buttons. These call `/v1/actions/{id}/approve` and
  `/reject` with a fresh token.

Put the screen behind a feature switch, for a pilot business first.

## 5. dot-connect package (every platform, via sync.sh)

- **`WorkController::create`** today refuses any caller other than `infodot`, and `WorkOrder::SOURCE_PATTERN`
  requires `infodot:…`.
  - Allow `brain` as a caller (the Connect matrix still decides who may send work where).
  - Accept sources matching `brain:action:<uuid>`.
- **`summary`** answers 501 unless a `SummaryProvider` is bound. Brains reads summaries in this shape:

  ```json
  {"as_of": "…", "figures": [{"label": "Overdue", "value": "4", "note": "oldest 16 days"}], "items": [{"title": "…", "state": "overdue", "due": "2026-12-01"}]}
  ```

  Platforms to bind one, in order:
  1. Tasks (open, overdue, due this week)
  2. Projects (active, behind schedule with reasons, milestones due)
  3. Forms (responses and complaint themes)
  4. Sheet (exists)
  5. docs
  6. HR (counts only, no personal details)
  7. Finance (income and expenses by month, the largest changes), last
