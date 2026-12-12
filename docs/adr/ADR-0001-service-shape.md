# ADR-0001: Dot.Brains is a separate Python service beside the Dot.Brain tooling

Status: proposed (owner approval pending). Date: 2026-12-12.

## Context
Dot.Brain (the public repository) is specifications plus 13 Node tools. Guardian, its trigger and the hourly
collector are live. The rest are dormant or manual. None of them answers business questions, holds per-business
context or runs as a server. The owner's brief asks for a standalone Python business intelligence service on our
own server. The full inventory is in Dot.Brain `docs/programme/brains/PHASE1_ASSESSMENT.md`.

## Decision
- **A new private repository, Dot.Brains.** It is a Python 3.12 FastAPI service with PostgreSQL and pgvector,
  deployed with Docker Compose.
- **The Node tooling in Dot.Brain stays as it is.** The live operational tools keep running. Guardian monitors
  Brains through the same `dot-guardian/v1` health contract as every platform.
- **ADR-0015 in Dot.Brain is superseded in part.** That ADR says Brain "never stores and never acts". Brains now:
  - stores per-business derived context: knowledge chunks pushed by the owning platform, conversation summaries,
    prepared actions and an audit ledger
  - initiates actions only as requests to the owning platform's work receiver, after a person approves them

  Platforms remain the owners and the executors.
- **Rules-only services stay rules-only.** The brand engine and InfoDot knowledge candidates (Dot.Brain ADR-0020,
  ADR-0021) do not change. Models are used in Brains, not in those services.

## Consequences
- One place for business AI, instead of the nine separate, unused AI clients in the platforms. Each platform's
  assistant moves to calling Brains as it is switched on.
- A second runtime to operate (Python, Docker) next to the PHP platforms. It is kept on its own server, so it
  cannot load the shared host.

## Alternatives considered
- **Port the Node services to Python.** This adds no business capability and puts the live tooling at risk.
- **Put AI inside InfoDot (PHP).** The shared host is CPU-throttled with 1 GB RAM, and every platform would need
  to call InfoDot for AI.
