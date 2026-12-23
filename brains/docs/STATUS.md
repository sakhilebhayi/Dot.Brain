# Status register

As of 2026-12-12. Built without a server, per the owner's instruction ("build the AI now, test everything once we
move to the server"). Every claim below says how it is known.

## Implemented and tested (60 automated tests, local PostgreSQL 18 + pgvector, mock model)

| Capability | Evidence |
|---|---|
| Connect token verification (issuer, audience, expiry, key id, caller, scope, person and company) | `tests/test_api.py::test_bad_tokens_are_refused` and related |
| Business isolation by row-level security (reads, inserts, no-tenant connections) | `test_row_level_security_blocks_cross_business_rows`, `test_without_tenant_nothing_is_visible` |
| Canary secret never reaches another business's prompt or answer | `test_other_business_knowledge_never_appears` |
| Citations checked against the sources supplied; invented ids dropped | `test_answer_is_grounded_and_labelled` |
| Question fenced as data (closing tags neutralised) | `test_prompt_fences_sources_and_question` |
| Unavailable platforms reported, not guessed | `test_unavailable_platform_is_reported` |
| Safe degraded answer when no model answers | `test_no_model_gives_a_safe_degraded_answer` |
| Four action classes; restricted refused; approval by asker or owner/admin; execution only after approval | `test_prepare_approve_execute`, `test_restricted_actions_are_refused`, `test_member_cannot_approve_someone_elses_action`, `tests/test_units.py::test_action_classes` |
| Hash-chained ledger, app role cannot rewrite it, daily integrity check | `test_app_role_cannot_rewrite_the_ledger`, `test_maintenance_keeps_the_ledger_intact` |
| Data policy: external providers off by default; sensitive classes never external | `test_external_providers_blocked_by_default`, `test_external_allowed_but_sensitive_classes_stay_local` |
| Ollama client (chat with JSON schema, embeddings, error mapping) | `test_ollama_generate_and_embed`, `test_ollama_failures_are_provider_errors` (HTTP mocked) |
| Knowledge push, removal and business erasure by the owning platform | `test_platform_pushes_and_removes_knowledge`, `test_knowledge_push_rules`, `test_erase_business` |
| Conversations private to the person | `test_conversation_carries_forward` |
| Evaluation suite: 13 scenarios across five maturity levels, all pipeline checks pass with the mock model | `tests/test_evals.py` |

## Implemented, not yet tested against the real thing

| Capability | What is missing |
|---|---|
| Answers from real Ollama models | First run scheduled on the owner's Mac for 23:00 on 2026-12-12 (`scripts/overnight-real-model-eval.sh` pulls the models, then runs `brains-eval`). |
| Anthropic provider | Code written against SDK 2.20.0; no API call made (no key, and external providers are off by default). |
| InfoDot context client and platform summaries | Tested against InfoDot's real response shapes (`tests/test_infodot_context.py`); InfoDot's side is merged (InfoDot #609), not deployed, and switched off. |
| Executing work in Dot.Tasks | dot-connect 0.5.0 (accepts caller `brain`) merged into Tasks (#113); not deployed. |
| Docker image, Compose stack, Caddy, backups, deploy with rollback | No Docker on this machine and no server. CI (Dot.Brain `.github/workflows/brains-tests.yml`) runs the tests and builds the image on every change to `brains/`. |

## Small-server profile (owner decision 2026-12-23, Option B)

The owner's server is a 4 GB machine, too small for local answering models. Brains runs with Anthropic's Claude Haiku
5.5 answering (owner's choice of model, same day) and only `bge-m3` local (`deploy/docker-compose.small.yml`, `deploy/brains.env.small.example`,
`BRAINS_PROFILE=small ./bootstrap.sh`; docs/OPERATIONS.md, "Small server"). Tested without network: the profile's
settings, the data policy keeping blocked classes local, the memory caps, and the exact request the Anthropic
provider sends (model, JSON schema output, effort, refusal fallback) and how it reads refusals, bad JSON and a bad
key (`tests/test_small_server.py`). Not yet done: a live call with the real key, and `brains-eval` on the server.

## Planned (needs owner decisions or other repositories)

- Server (Phase 1 report §14, decision 1). With Ollama the size goes up: see `docs/OPERATIONS.md`.
- Deploys: InfoDot, Tasks, Projects, Forms, Sheet and HR deploy by hand (Finance last); Dot.docs is already live. Then switch on in
  InfoDot (`BRAINS_ENABLED`, `BRAINS_URL` over https, `BRAINS_PILOT_COMPANIES`, the `brains_ask` feature), set
  `BRAINS_CORS_ORIGINS` here, and run `php artisan brains:sync-knowledge`. The contract (`docs/contracts/INFODOT_BRAIN_CONTEXT.md`)
  lists every PR.
- Real-model evaluation: scheduled on the Mac for 23:00 on 2026-12-12 (`scripts/overnight-real-model-eval.sh`), log in `eval-results/`.
- dot-connect 0.5.0 on the 13 platforms Brains does not read yet (still on 0.3.0).
- Pilot business and screen (decision 5); platform AI clients moving to Brains (decision 6).
- Process intelligence beyond templates: bottleneck detection from Tasks/Projects history, measured outcomes.
- Streaming answers to the screen (CPU models take tens of seconds).
- Rate limiter shared across workers (today in-process; one worker is fine for the pilot).
