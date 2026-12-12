# Dot.Brains

The business intelligence service for InfoDot and the Dot platforms. A person asks a question about their business
in InfoDot (later in any Dot platform). Brains gathers that business's own information, asks a model for an answer,
checks the answer against what it supplied, and returns:

- the answer, with every claim labelled as a fact, calculation, estimate or assumption, and linked to its sources;
- practical recommendations that fit the business's size and stage, naming the Dot platform for each step;
- what information is missing, and up to three focused questions;
- draft actions (for example tasks in Dot.Tasks) that run only after the person approves them.

It runs on its own server and uses **free, open-weights models through Ollama by default**, so business data stays
on our hardware. Hosted models (Anthropic) can be added as a fallback, but only if the data policy allows it.

| Read | For |
|---|---|
| [docs/STATUS.md](docs/STATUS.md) | What is built, tested, incomplete and planned |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | How it fits together |
| [docs/OPERATIONS.md](docs/OPERATIONS.md) | Server sizing, first deploy, deploys, rollback, backup and restore |
| [docs/contracts/INFODOT_BRAIN_CONTEXT.md](docs/contracts/INFODOT_BRAIN_CONTEXT.md) | What InfoDot and the platforms must add |
| [docs/adr/](docs/adr/) | Decisions |

## Run it locally

Needs Python 3.12, PostgreSQL 16+ with pgvector, and (for real answers) Ollama.

```bash
python3.12 -m venv .venv && .venv/bin/pip install -r requirements.lock && .venv/bin/pip install -e ".[dev]"
createdb brains && BRAINS_MIGRATE_DATABASE_URL=postgresql:///brains .venv/bin/brains-migrate
ollama pull qwen3:8b && ollama pull qwen3:4b && ollama pull bge-m3
BRAINS_DATABASE_URL=postgresql://brains_app@/brains .venv/bin/uvicorn brains.main:app --reload
```

Without a running InfoDot contract, `BRAINS_CONTEXT_SOURCE=fixtures` (the default) answers for the seeded test
businesses in `src/brains/evals/scenarios/businesses.json` only.

## Test and evaluate

```bash
BRAINS_TEST_ADMIN_DSN="host=localhost user=postgres dbname=postgres" .venv/bin/pytest -q
```

```bash
BRAINS_DATABASE_URL=postgresql://brains_app@/brains .venv/bin/brains-eval --out eval-results
```

The tests use a deterministic mock model, so they check the machinery exactly: isolation between businesses,
citations, the action policy, the ledger and degraded answers. The evaluation runs real questions from the brief
against the configured models and writes a report to `eval-results/`.
