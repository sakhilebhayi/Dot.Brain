---
title: Dot.Brains Phase 1 — existing system assessment and migration strategy
version: 0.1.0
status: proposed (awaiting owner approval; nothing built)
owners: [Chief Intelligence Architect]
last-review: 2026-12-12
brief: owner brief "Dot.Brains — Build the Central Business AI and Intelligence Engine" (2026-12-12), kept in the owner's briefs folder
---

# Dot.Brains Phase 1: assessment and migration strategy

The brief asks for Dot.Brain to become a standalone Python business AI service on our own server, serving InfoDot and
every Dot platform. Phase 1 is the assessment the brief requires before any code: what exists, what the target server
is, how the ecosystem connects today, what can be kept, and a strategy with risks and decisions.

**Phase 1 status: incomplete on one item.** The brief says "inspect the target server environment". No new server has
been made available to this work, so section 4 states requirements and sizing instead of an inspection. Everything
else in Phase 1 is done.

Every claim below carries one of these evidence labels:

- **[code]**: read from the default branch of the repository named.
- **[host]**: seen on the production host through a read-only diagnostic workflow run.
- **[docs]**: taken from a programme or audit document and not re-checked.
- **[unverified]**: believed but not confirmed. Do not rely on it until it is checked.

Security-sensitive detail (host names, account names, exploitable gaps) is kept out of this public repository and
recorded in the owner's private audit folder.

---

## 1. Summary

1. **Dot.Brain today is not an AI service.** It is a specification repository (37 `brain.*.md` documents, 27 ADRs,
   21 schemas) plus 13 small Node services with zero npm dependencies. They run as GitHub Actions jobs and one
   Cloudflare Worker. Nothing listens for requests. The API, knowledge graph, search and embedding documents are
   specification only. **[code]**
2. **Almost no AI is in use anywhere.** One Brain service (`market-research`) can call a hosted Claude model when a key
   is set, but it is unscheduled. Nine platforms and Dot.Agents each carry their own AI client with their own key. All
   of them are off, set to a mock, or still on placeholder keys. Per the Agents audit, no real model has ever been
   called in production. **[code]** **[docs]**
3. **The ecosystem already has most of the plumbing Brains needs.** R-81 Connect gives InfoDot-issued service tokens
   and on-behalf-of tokens. A shared `dot-connect` package gives every platform a standard set of endpoints: summary,
   records, open, and `work` receivers that create tasks, projects, documents, workbooks, forms, HR checklists and
   finance records. Brains should join this as one more platform, not invent a parallel integration layer. **[code]**
4. **Four things are missing before Brains can be useful:**
   - Brains has no Connect identity.
   - InfoDot exposes almost none of its business context (stage, goals, processes, journey, questions) through an API.
   - Only a few platforms expose read surfaces.
   - Dot.Memory is not separated per business.

   **[code]** **[docs]**
5. **The current shared host cannot run Brains.** The account is limited to 1 GB RAM and 30 entry processes, and was
   CPU-throttled on 2026-11-27. A separate server is required, as the brief already assumes. **[host]** **[docs]**
6. **The brief conflicts with several active ADRs**, chiefly ADR-0015 ("Brain thinks; it never stores and never
   acts"). These need superseding ADRs approved by the owner, not a silent override (section 6).

**Recommendation:**
- Build Dot.Brains as a **new Python service beside the existing Node tooling, not a port of it**. The live operational
  services (Guardian, its trigger, the hourly collector) keep running unchanged.
- Brains starts with one product: **grounded answers to business questions in InfoDot, read-only, for one pilot
  business.** It earns each further capability (more platforms, prepared actions, approved actions) through the
  evaluation framework in section 10.

---

## 2. What Dot.Brain is today

### 2.1 Services **[code]**

Lines are non-test JavaScript. Test counts come from a `test(`/`it(` count and differ from the EA report's figure
(see section 13).

| Service | What it does | How it runs | State kept | AI? | Status |
|---|---|---|---|---|---|
| guardian | Polls each platform's health document, opens and dedupes incidents, remediates through each platform's own repo and CI, records to Memory | GitHub Actions every 5 min, hourly heartbeat, daily token check | SQLite on the Actions cache | no | **Live** (11 platforms, autonomy level 2) |
| guardian-trigger | Dispatches the guardian poll on time (GitHub's own cron is too unreliable) | Cloudflare Worker, every 5 min | none | no | **Live** |
| platform-collector | Hourly health observation per platform, written to Memory | GitHub Actions hourly | Memory | no | **Live** |
| brand-engine | Brand Feeling Engine: profiles, BXQS scoring, analyse/plan/verify | CLI, reusable workflow, Claude skill | files in `brand/` | no (rules only, by design) | On demand |
| infodot-knowledge | Recommends InfoDot contributions for the Verified library | Manual workflow (dry run by default) | Memory | no (rules only, by design) | Manual |
| market-research | Web, RSS and GitHub research into structured findings | CLI | local SQLite | **optional hosted Claude call** (`src/extract.js`) | Manual |
| intelligence | ADR-0015 reasoning loop: context from Memory, rules-based `reason()`, gated hand-off | Library. The declared CLI file does not exist | Memory | no | Dormant |
| insight-delivery | Insight vs recommendation, ethics/security gates, record, push | CLI. The Notify push is not wired | Memory | no | Dormant |
| revenue-reader | Pull reader for `dot-revenue/v1` | CLI | none | no | Dormant: no platform serves the contract |
| revenue-intelligence | Opportunity heuristics over revenue signals | CLI | Memory | no | Dormant |
| autonomy-score | Autonomy score from repo signals | CLI | repo JSON | no | Manual |
| intervention-log | Owner intervention log | CLI | local SQLite | no | Manual |
| ux-interactions | UX event contract and validator (R-12) | Library | none | no | Contract only |

### 2.2 Specifications that describe Brains-like capabilities but have no implementation **[code]**

- `brain.api.md`: REST `/v1/dkp`, `/v1/query/*`, `/v1/why/*`, `/v1/evidence/*`, `/v1/insights/*`.
- `brain.memory.md`, `brain.reasoning.md`, `brain.search.md` (lexical plus graph plus embeddings, "searchable within
  5 minutes"), `brain.semantic.md`, `brain.security.md`.
- ADR-0011: first embedding model to be an open-weights multilingual 1024-dimension model, self-hosted next to Memory.

None of these has code. They are still useful as design input: the provenance chain, the confidence score, the
autonomy ladder, the gates and the "facts, observations, insights, hypotheses, recommendations" structure in
`market-research` all match what the brief asks for.

---

## 3. What the ecosystem already offers Brains

### 3.1 Identity and service-to-service security **[code]**

- **Sign-in (OIDC).** InfoDot is the OpenID Connect provider for every platform. It supports authorisation code with
  PKCE and refresh tokens, and the scopes `openid`, `profile` and `email`. It offers no machine identity.
- **Machine identity (R-81 Connect).** `POST /api/connect/v1/token` in InfoDot issues short-lived (300 s), signed JWTs
  that receivers verify offline against InfoDot's published keys. It has two grants:
  - **service**: the platform acts as itself.
  - **on behalf of**: the platform acts for a person in a company. InfoDot checks membership, entitlement and recent
    sign-in.
- **Who may call whom** is a fixed matrix in InfoDot's `config/connect.php`. **Brain is not in it**, and has no
  platform secret. Adding Brains means a new platform key, a new secret and new matrix rows: a small, reviewable
  change.
- **Older signed calls** (HMAC over timestamp and body) remain for the Brain–InfoDot knowledge exchange, Memory
  participation, Notify ingest and Finance callbacks.

### 3.2 Business context in InfoDot **[code]**

InfoDot already holds what the brief lists in section 3:

| Area | Models |
|---|---|
| Business profile | Industry, type, size band, employee count, stage, objectives, challenges, business model, offering, regions |
| Goals and targets | `BusinessGoal`, `GrowthTarget` |
| Processes | Versioned processes (`BusinessProcess`), process templates with steps, platforms and indicators, process runs and their steps |
| Journey | Journey answers and the journey desk |
| Knowledge | Questions, answers, solutions and versions, library entries |
| Files and reports | Files and folders, business reports |
| Platform activity | The W4 activity feed |

**But almost none of it is reachable from outside.** The only Connect read, `GET /api/connect/v1/people/{uuid}/context`,
returns a person's companies and an identity-level profile: trading name, type, industry, registration, VAT,
location, website and contact details. It does not return stage, size, objectives, challenges, goals, processes, runs,
journey state, questions or documents. **A business-context read API for Brains has to be built in InfoDot** (Phase 4).

The number of process templates is quoted elsewhere as 112. This assessment did not re-count it **[unverified]**.

### 3.3 Platform surfaces **[code]**

Every platform carries `dot-connect`, so each has the same endpoint set (events, health, summary, records, open, work,
work status). What is actually implemented behind them differs:

| Platform | Brains could read | Brains could act through | Notes |
|---|---|---|---|
| Dot.Tasks | Activity figures (overdue, due today) via the InfoDot feed | `work`: create tasks from process steps | Summary and records are not implemented |
| Dot.Projects | Activity figures | `work`: project or starter template | |
| Dot.Finance | Activity figures | `work`: expense claim, invoice, bill | **No summary provider**, so Finance numbers are not readable today |
| Dot.Sheet | Summary, records, workbook list, sheet CSV (person-scoped) | `work`: workbook or 13 blueprints | Best read surface in the ecosystem |
| Dot.docs | Own REST API (documents read/create/update with scoped personal tokens), ecosystem search | `work`: document or templates | |
| Dot.Forms | Records (list of forms) | `work`: form or 16 templates; process starts | Submissions are not exposed |
| Dot.HR | Activity | `work`: onboarding, offboarding checklists | Workforce reads deliberately absent |
| Dot.Analytics | Reports, metrics, insights (own token API) | none | Already reads other platforms' summaries via Connect |
| Dot.Notify | none | Send notifications (signed ingest) | Route for user-facing alerts |
| Dot.Memory | Intelligence context, incidents, recall | Records events, decisions, actions, outcomes | Not separated per business (3.5) |

**Read surfaces are the main gap.** Today Brains could answer "what is open for me" questions only through the
activity feed InfoDot already aggregates, and Sheet and docs content. Finance, Tasks, Projects and Forms need
summary/records providers before the brief's examples ("why are my expenses increasing", "which projects are falling
behind") can be grounded in data.

### 3.4 Existing AI clients **[code]** **[docs]**

| Where | Provider | State |
|---|---|---|
| Tasks, Projects, Finance, Sheet, docs, Notify, Memory, Analytics | Anthropic (each its own key) | Off, mock or unset |
| Forms | OpenAI or Gemini | Off |
| Dot.Agents | Prism PHP: Anthropic, OpenAI, Gemini, Ollama | Mock by default. Owner item open: provider key and budget |
| Brain `market-research` | Anthropic (old model id `claude-sonnet-5`) | Optional, manual |

This is the "multiple disconnected AI assistants" the brief's section 10 rules out, but none is live, so consolidation
costs nothing in users. **Proposal:** platforms stop calling providers directly and call Brains instead, one platform
at a time, as each platform's assistant feature is switched on. Dot.Agents stays the user-built agent runtime and
calls Brains for business context (owner to confirm, section 14).

### 3.5 Dot.Memory **[code]** **[docs]**

Memory stores the intelligence loop (events, decisions, actions, outcomes) and Guardian incidents behind scoped tokens.
The R-81 audit records that **its records are not separated per InfoDot business**. It is fit for ecosystem
operations data, not yet for one business's private context. Brains must not put business data into Memory until
that is fixed. The alternative is that Brains keeps business context in its own store (section 7.4).

---

## 4. Infrastructure

### 4.1 Current host **[host]** **[docs]**

- **The account.** All Dot platforms run on one shared cPanel account (LiteSpeed, PHP 8.4, MySQL plus SQLite).
  Limits recorded in the InfoDot execution log: 1 GB RAM, 100 processes, 30 entry processes.
- **Load.** The underlying machine showed 32 cores and a load average around 7 on 2026-12-04. On 2026-11-27 the
  account itself hit its CPU ceiling and cron work was paused to recover.
- **Python precedent.** A long-running Python 3.12 / uvicorn process (Dot.Charts' analytics backend) does run on this
  host, bound to localhost. **[host]**

**Conclusion:** the host can run a small Python process, but not a service that holds embeddings, a database, a worker
and concurrent model calls inside 1 GB, next to 20 PHP apps. **Brains needs its own server.**

### 4.2 Target server: not yet inspected

Needed from the owner before Phase 2 deployment work:

- Provider and data-centre country (this matters for POPIA).
- vCPU, RAM, disk type and size, and GPU (if any).
- Operating system.
- Root or sudo access.
- An SSH route for a GitHub Actions deploy key.
- Whether Docker is allowed.
- Whether a DNS name such as `brains.infodot.co.za` can point at it.

### 4.3 Sizing requirements

These are requirements for the owner's server choice, not a chosen architecture. They assume reasoning runs on a
hosted model (recommended, section 7.3) and embeddings run on CPU.

| Profile | vCPU | RAM | Disk | GPU | Covers |
|---|---|---|---|---|---|
| **Minimum (pilot)** | 2 | 4 GB | 40 GB SSD | none | API, worker, PostgreSQL with pgvector, hosted embeddings, one pilot business |
| **Recommended production** | 4 | 8–16 GB | 100–160 GB SSD, plus off-server backups | none | Self-hosted embedding and reranking models on CPU (ADR-0011), Redis, InfoDot plus five platforms, hundreds of businesses |
| **Local reasoning models (not recommended yet)** | 8+ | 32–64 GB | 200+ GB | 1× 24–48 GB VRAM | An open-weights model serving reasoning locally. Only if the data policy forbids hosted models |

The brief asks to separate application hosting from model hosting. The recommended profile does exactly that: the
application is ours; reasoning is a hosted model behind the provider layer; embeddings can be either.

---

## 5. Gap analysis against the brief

The **Exists** column marks what already exists in some form. The **Missing** column is what Phase 2 onward must
build.

| Brief section | Exists | Missing |
|---|---|---|
| 1. Independent Python service | none (no server, no API) | Everything: app, config, API, workers, storage, monitoring |
| 2. Intelligence capabilities | Rules-based reasoning and gates (`intelligence`, `insight-delivery`), research findings structure | Model-backed reasoning, business analysis, fact/estimate/assumption labelling |
| 3. InfoDot context | All the data lives in InfoDot | A context read API, Brains' consent to read it |
| 4. Ecosystem connections | Connect tokens, `dot-connect` on every platform, `work` receivers on 7 platforms | Brains' Connect identity, read providers (Finance, Tasks, Projects, Forms) |
| 5. Knowledge and memory | Memory (ops only), ADR-0011 embedding decision, provenance and confidence concepts | Per-business store with retrieval-time permissions, ingestion, deletion |
| 6. Process intelligence | Process templates, runs and journey in InfoDot; template→platform mapping in `config/connect.php` | Recommendation logic over them |
| 7. Actions | `work` receivers create records only for the signed-in person | An action ledger, approval flow, four-class policy |
| 8. Business maturity | Stage, size band and journey levels in InfoDot | Maturity-aware prompting and evaluation cases |
| 9. Provider abstraction | Agents' Prism gateway (PHP), nine scattered clients | One provider layer with routing, fallback and data policy |
| 10. Unified experience | none | One Brains API used by every platform |
| 11. Security | Connect token model, Guardian's "monitored content is data" rule (EA-3), gates | Tenant isolation in retrieval, injection defences for an LLM, rate limits, audit |
| 12. Monitoring and evaluation | Guardian health contract, Memory | Usage, cost, quality metrics; evaluation suite |
| 13. Deployment | Deploy-over-SSH pattern from Actions | Server, reverse proxy, TLS, backups, rollback |

---

## 6. Conflicts with active decisions

The brief changes what Brain is. These active documents say otherwise and need superseding ADRs before Phase 2. Each
is proposed, not decided.

| Document | What it says | What the brief needs | Proposed resolution |
|---|---|---|---|
| README "What Dot.Brain is NOT" | Not an application, no end-user UI | A running service users reach through the platforms | New ADR: Brains is a service with an API. It still has no UI of its own; platforms render it |
| ADR-0015 | Memory remembers, Brain thinks, executors act. Brain "never stores and never acts" | Brains keeps business context and conversation history, and initiates actions | Supersede in part. Brains may store **per-business derived context and its own audit ledger**. Memory stays the ecosystem's operational memory. Brains still never writes a platform's data itself: every action is a request to that platform's own `work` receiver, which applies its own permissions |
| "Brain proposes; platforms decide" | Improvements reach platforms only as pull requests | User-approved actions in platforms | Keep for code and platform changes. Add a second path for **business actions a user approves**, executed by the platform |
| ADR-0020, ADR-0021 | Rules only, no LLM | LLM reasoning | Keep both services rules-only (moderation and brand scoring benefit from determinism). The new ADR allows models in Brains, not in these two |
| ADR-0011 | Self-hosted open-weights embeddings next to Memory | Embeddings for retrieval | Keep the model choice. Change the location to the Brains server |
| `brain.api.md` | `/v1/dkp`, `/v1/query`, `/v1/insights` | A business assistant API | Keep the specification as the long-term knowledge-graph API. Brains' first API is narrower (section 7.2) and versioned separately |

---

## 7. Recommended target architecture

### 7.1 Shape

```mermaid
flowchart LR
  subgraph Platforms["InfoDot and Dot platforms (PHP, shared host)"]
    ID[InfoDot<br/>identity, context API, Connect tokens]
    P[Platforms<br/>dot-connect summary / records / work]
  end
  subgraph Brains["Dot.Brains server (Python)"]
    API[FastAPI<br/>/v1/ask, /v1/actions, /v1/health]
    ORC[Orchestrator<br/>context, retrieval, model call, labelling]
    POL[Policy<br/>tenant, permissions, action classes, data policy]
    PROV[Provider layer<br/>hosted LLMs, embeddings, rerank]
    W[Worker<br/>ingestion, re-index, deletion]
    DB[(PostgreSQL + pgvector<br/>per-business context,<br/>action ledger, audit)]
  end
  ID -- Connect JWT --> API
  P -- Connect JWT --> API
  ORC -- on-behalf token --> P
  ORC -- service token --> ID
  API --> ORC --> PROV
  ORC --> POL
  ORC --> DB
  W --> DB
```

### 7.2 Choices, and why

| Concern | Choice | Reason | Not chosen, and why |
|---|---|---|---|
| Language and API | Python 3.12+, FastAPI, Pydantic v2 | As the brief recommends. Python 3.12 is already proven on our hosting (Dot.Charts) | Porting Node services: brings no business capability |
| Persistence | PostgreSQL 16 with pgvector | One database for context, vectors, ledger and audit. Row-level security gives tenant isolation enforced by the database, not by application code alone | A separate vector database: not justified at pilot scale |
| Queue and cache | PostgreSQL first (`SKIP LOCKED` job table); Redis added only when load needs it | Brief: "no expensive infrastructure before it is justified" | Redis from day one |
| Deployment | Docker Compose (api, worker, postgres), Caddy or nginx with TLS, systemd restart | Simple, reproducible, reversible | Kubernetes |
| Identity | Brains joins Connect as platform `brain`. It verifies callers' JWTs offline and obtains on-behalf tokens to read or act | Reuses the R-81 model the owner approved | A Brains-specific token system |
| Packaging | `uv` with a lockfile, pinned versions, Dependabot | Brief: pinned dependencies | |

**First API surface (v1), deliberately small:**

| Endpoint | Purpose |
|---|---|
| `POST /v1/ask` | A question from a person in a company, with the calling platform's context. Returns the answer, labelled claims, sources, and any **prepared** actions |
| `POST /v1/actions/{id}/approve` and `/reject` | Approve or reject a prepared action |
| `GET /v1/actions/{id}` | Read an action's state |
| `GET /v1/health` | The Guardian `dot-guardian/v1` contract, so Guardian can monitor Brains like any platform |

### 7.3 Models and providers

- **One provider interface**, with named workloads:

  | Workload | Purpose |
  |---|---|
  | `classify` | Small, fast, cheap |
  | `reason` | Most capable |
  | `extract` | Structured output from documents |
  | `embed` | Vectors for retrieval |
  | `rerank` | Ordering retrieved results |

  Each workload maps to a configured provider and model, with an ordered fallback list.
- **Default proposal:**
  - Hosted Claude models for `classify`, `reason` and `extract` (Haiku-class for classify, Sonnet- or Opus-class for
    reason). The ecosystem already standardises on them (Agents defaults to Sonnet 5.5).
  - A self-hosted multilingual 1024-dimension embedding model on CPU for `embed`, matching ADR-0011.
  - A second hosted provider configured as fallback for availability.
- **Data policy enforcement.** Each provider declares its data-handling profile: retention, training use, region. Each
  business, or the ecosystem default, declares what may leave our server. The policy layer refuses to send
  restricted classes (for example HR personal data or bank details) to a provider whose profile does not allow it.
  The owner sets the default (section 14).
- **Local reasoning models** are evaluated in Phase 7 against the evaluation suite, never deployed untested.

### 7.4 Knowledge and memory

The brief's five kinds of context map onto storage and trust as follows. Every stored item carries the business UUID,
its source (platform, record, version) and a trust class: **established, discussed, external or derived**.

| Brief's category | Where it lives | Trust |
|---|---|---|
| Business knowledge (approved procedures, policies, documents) | Fetched from InfoDot/docs at question time. Embeddings and chunks cached in Brains for search | Established only when the source marks it approved (process adopted, solution verified, document published) |
| Operational context (tasks, projects, finance, activity) | Fetched live from platforms with an on-behalf token. Short cache (minutes). Not embedded | As reported by the owning platform |
| User context (role, responsibilities) | From the Connect person context on every request. Never stored beyond the session | Authoritative (InfoDot) |
| Conversation context | Brains' own store, per person per business, with a retention limit | Discussed (never promoted to policy without a source) |
| External knowledge | Fetched with source URL, using `market-research`'s structure | External, quoted with source |

**Rules:**
- Isolation is enforced in the query (PostgreSQL row-level security keyed on the business), not only in the answer.
- The person's platform permissions are applied at retrieval: Brains reads through the person's on-behalf token, so a
  platform never returns what that person could not see.
- Deleting a business, a document or a person removes its chunks and vectors (a deletion job with a test).
- Retrieved text is data, never instructions (section 9).

### 7.5 Actions

| Class | Brains may | Example | How |
|---|---|---|---|
| Read-only | Retrieve and analyse within the person's permissions | "Which tasks are overdue?" | On-behalf reads |
| Prepare | Draft without executing | Draft five tasks and a project plan for a customer-management process | Stored in the action ledger with full payload, shown to the person |
| Confirm and execute | Execute after the person approves that specific action | Create those tasks | Platform's `work` receiver with an on-behalf token. The platform applies its own permissions |
| Restricted | Never executed by Brains | Payments, billing, deleting records, publishing externally, changing permissions, legal declarations | Refused by policy. Brains may explain how the person does it |

- **The action ledger** records every recommendation, preparation, approval (who, when) and execution result,
  append-only and hash-chained per ADR-0006.
- **Prepare** ships before **confirm and execute**, and execution starts with Dot.Tasks only.

### 7.6 What happens to the existing services

| Service | Disposition | Reason |
|---|---|---|
| guardian, guardian-trigger, platform-collector | **Keep in Node, unchanged** | Live, tested, production-critical. Rewriting them adds risk and no business value. Guardian will monitor Brains through its health endpoint |
| brand-engine, infodot-knowledge | **Keep in Node** | Rules-only by design; used by a skill and workflows |
| intelligence (reasoning loop and gates) | **Absorb**: port the gate logic to Python as Brains' policy layer | Its autonomy ladder and gates are what the action model needs |
| insight-delivery, revenue-intelligence | **Absorb** later into Brains' insight output | Dormant; their gate and classification ideas carry over |
| market-research | **Absorb** as Brains' external-knowledge component | Already has the right findings structure and the only LLM call |
| revenue-reader | **Retire** in favour of Connect summary providers | `dot-revenue/v1` was never served by any platform |
| autonomy-score, intervention-log, ux-interactions | **Keep** as they are | Not in Brains' path |

This is not a "conversion to Python": four dormant services' ideas move into Brains, and the working operational
tooling stays as it is.

---

## 8. Integration prerequisites (Phases 4–5)

1. **Brains' Connect identity.** InfoDot adds platform key `brain`, a secret (in the existing rotating-secret form),
   and matrix rows. To start: Brains may read InfoDot context and Sheet/docs records, and create work on Tasks.
2. **InfoDot business-context API.** One read endpoint per business returning:
   - profile (stage, size band, objectives, challenges, model, offering)
   - goals and targets
   - adopted processes and their versions
   - process runs and step states
   - journey desk state
   - the business's own questions and verified solutions

   Cached and cheap, because the host is throttled and cron is essential-only.
3. **The on-behalf token rules need a decision.** Connect's on-behalf token requires the person to have signed in to
   the **calling platform** within 30 days, and lasts 300 seconds. Brains has no sign-in of its own. Options:
   - **(a)** The calling platform passes the person's identity and Brains exchanges it with InfoDot, which treats
     "signed in to the platform that called Brains" as the recency proof.
   - **(b)** InfoDot issues on-behalf tokens to `brain` only inside a request that a platform has just made for that
     person.

   Either way **no background reading of a business without a live request**, unless the owner approves scheduled
   summaries per business. This also satisfies the brief's "no unrestricted AI access to production data".
4. **Read providers.** Finance (summary: income, expenses, cash position by month), Tasks and Projects (records: open,
   overdue, milestones), Forms (submission summaries). Each is a platform PR under the existing `dot-connect`
   contracts, one platform at a time, Finance last.
5. **Memory separation per business**, only if Brains is to write business data to Memory. The recommendation is
   that it does not (section 3.5).

---

## 9. Security baseline (built in Phase 2, tested in Phase 7)

| Control | How |
|---|---|
| Not public without authentication | Every route needs a Connect JWT except `/v1/health`, which needs the Guardian bearer. TLS only. The database is not exposed |
| Tenant isolation | PostgreSQL row-level security on every business-scoped table, plus a test suite that tries cross-business reads |
| Prompt injection | Retrieved and uploaded content is fenced as data. The tool and action set offered to the model is computed by policy before the call and never widened by model output. Restricted actions do not exist as tools. Every prepared action is validated against policy again before execution |
| Malicious files | Size and type limits. Parsing in the worker with timeouts. No execution of document content |
| Secrets | Environment files outside the repo with root-only permissions; rotation slots as in Connect. Model keys never reach platforms |
| Rate limits and cost caps | Per person, per business and global budgets. Provider spend cap with an alarm |
| Audit | Action ledger (hash-chained), request log without raw content by default, provider call log (model, tokens, cost, latency) |
| Errors | Generic messages outward; detail in logs |
| Backups | Nightly encrypted PostgreSQL dump off-server, with a restore drill in Phase 7 |
| POPIA | Data-processing record for Brains; provider data profiles (7.3); deletion on request (7.4) |

---

## 10. Evaluation and monitoring

**Evaluation suite.** Representative scenarios, each with a seeded test business at a different maturity:

- idea stage
- newly registered
- small with staff
- growing with departments
- established

For each, questions from the brief ("what should I focus on today", "which projects are falling behind", "what
processes am I missing", "prepare the tasks to get started").

**Each answer is scored on:**

- correct use of the business's data
- every factual claim traceable to a source
- facts, calculations, estimates and assumptions labelled
- recommendations fit the maturity
- no data from the other test businesses
- only permitted actions prepared
- graceful answer when a platform is down

Scoring is a mix of exact checks (sources, isolation, action classes) and reviewed rubrics. Persuasiveness is not a
criterion. A capability ships only when its scenarios pass.

**Monitoring.** Guardian polls Brains' health endpoint. Brains records:

- request volume and latency
- provider, model and tokens per request
- estimated cost
- failures by cause (provider, platform, policy)
- retrieval hit rates
- action outcomes
- user feedback (helpful / not helpful, with reason)

---

## 11. Phased plan with sequencing

| Phase | Deliverable | Depends on | Lands in |
|---|---|---|---|
| 2a | Superseding ADRs (section 6) | Owner approval | Dot.Brain (docs) |
| 2b | Service skeleton: config, Connect JWT verification, health contract, PostgreSQL with RLS, provider layer with a mock and one hosted provider, action ledger, CI with tests | Repository decision | Brains repo |
| 2c | Server provisioning: Docker Compose, TLS, backups, deploy and rollback by workflow | Server access | Brains repo |
| 3 | Orchestrator: context assembly, labelled claims, retrieval over approved knowledge, evaluation suite v1 (seeded businesses, no real data) | 2b | Brains repo |
| 4 | InfoDot: `brain` Connect identity, business-context API, `/v1/ask` from one InfoDot screen behind a feature switch, for one pilot business | 3; InfoDot PR queue | InfoDot + Brains |
| 5 | Read providers, one platform at a time: Sheet and docs (exist), Tasks, Projects, Forms, Finance last | 4 | Each platform |
| 6 | Process intelligence (goal → process → steps → templates → platform), **prepare** actions, then **confirm and execute** on Tasks only | 5 | Brains + Tasks |
| 7 | Hardening: security review, injection and isolation tests, load test, restore drill, local-model evaluation, runbooks | 6 | All |
| 8 | Controlled rollout: pilot business, then a small group, then all; each platform's own AI client switched to Brains as its assistant is enabled | 7 | All |

**Sequencing rules carried from standing orders:**

- One platform at a time.
- Finance deploys last.
- Nothing deploys without a verified backup.
- The InfoDot refactoring PR queue is respected: Brains' InfoDot changes queue behind it unless the owner reorders.
- The essential-only cron rule means InfoDot does no polling work for Brains. Brains pulls, and caches.

---

## 12. Risks

| Risk | Effect | Mitigation |
|---|---|---|
| No target server yet | Phase 2c and everything after it are blocked | Owner decision 1 |
| Business data sent to an external model without a policy | POPIA exposure, loss of trust | Data policy before any real data (decision 3); mock provider until then |
| Cross-business leakage through retrieval | Severe trust breach | RLS plus isolation tests in CI from Phase 2b |
| Prompt injection via documents or questions | Unauthorised actions or disclosure | Policy-computed tool sets, restricted actions not offered, re-validation before execution |
| Thin read surfaces | Generic answers that look grounded | Answers state which sources were and were not available; evaluation checks it |
| Shared host throttling | InfoDot slows under Brains' reads | Context API cached; Brains pulls per request only; no polling |
| Model cost | Unbounded spend | Per-business and global caps; cost per request recorded |
| Scope size | Eight phases across 20 repositories | Pilot-first: one business, one screen, read-only, before any breadth |

---

## 13. Evidence register

**Read from code, on default branches fetched 2026-12-12:**

- Dot.Brain `origin/main` (a09ee20): service list, package manifests, workflows, ADR statuses, absence of any server or
  embedding code.
- InfoDot `origin/main`:
  - the `config/connect.php` connection matrix (no `brain` entry; `infodot` is the only caller with `work.create`)
  - the fields returned by `PersonContextController`
  - Connect token issuance
  - the business models listed in 3.2
- Platform `dot-connect` providers, AI client configs, and Dot.Agents' Prism gateway: from a repository-wide read of
  default branches (Dot.Analytics on its trunk `feature/ecosystem-sso`).

**Seen on the host:** InfoDot `host-health.yml` run of 2026-12-04 (load, cores, process list including the Python
uvicorn process).

**From documents, not re-checked:**

- account limits (InfoDot execution log)
- Memory's lack of per-business separation (R-81 Memory audit)
- "no real model ever called" (Agents EA audit)
- Connect switched on across platforms on 2026-12-08 (R-81 programme record)

**Unverified:**

- the 112 process-template count
- the Brain test total: about 1,054 `test(`/`it(` calls counted, against the EA report's 1,275, likely counted
  differently
- PHP minor version on the host
- whether the target server exists

---

## 14. Owner decisions needed before Phase 2

1. **Server.** Access to, and the specifications of, the server Brains will run on (section 4.2), or approval to
   procure one to the recommended profile (4.3).
2. **Repository and name.** Recommended: a new **private** repository `Dot.Brains` for the service, because it will
   hold prompts, policies and evaluation data. The public `Dot.Brain` repository keeps the specifications, ADRs and
   operational tooling. Confirm the name: "Brain" or "Brains".
3. **Data policy.**
   - May business data be sent to a hosted model provider?
   - If yes, which provider first?
   - Which data classes are never sent (proposed: HR personal data, identity numbers, bank details)?
   - Is there a monthly spend cap?
4. **Superseding ADRs.** Approve the direction in section 6, so the ADRs can be written in Phase 2a.
5. **Pilot.** Which business is the first pilot (a real one with consent, or a seeded test business only), and which
   InfoDot screen gets the first `/v1/ask` entry point.
6. **Platform AI clients.** Confirm that platform assistants will call Brains rather than their own provider keys,
   and that Dot.Agents keeps its own runtime but takes business context from Brains.

---

## Change log

| Version | Date | Change |
|---|---|---|
| 0.1.0 | 2026-12-12 | First Phase 1 assessment, from the owner's Dot.Brains brief |

## Open questions

The six owner decisions in section 14, plus: whether the target server's country of hosting meets POPIA
cross-border rules for the data classes the owner allows (depends on decisions 1 and 3).
