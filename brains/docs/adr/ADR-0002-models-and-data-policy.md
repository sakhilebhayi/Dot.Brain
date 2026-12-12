# ADR-0002: Free local models by default; hosted models only under the data policy

Status: proposed. Date: 2026-12-12.

## Context
The owner wants Brains to work with free models such as Ollama. Business data is sensitive (POPIA), and the
brief asks for a clear, configurable policy on sending data to external providers.

## Decision
- **One provider interface, four workloads.** The workloads are `classify`, `reason`, `extract` and `embed`. Each
  workload is an ordered chain of `provider:model` entries, tried in order.
- **The default chain is all Ollama, on the same server:**
  - `qwen3:8b` for reasoning and extraction
  - `qwen3:4b` for classification
  - `bge-m3` for embeddings (multilingual, 1024 dimensions, which matches Dot.Brain ADR-0011)
- **The output is constrained.** The model must return JSON matching a schema. Anything else is rejected, and
  Brains gives a degraded answer that changes nothing.
- **`external` providers are optional.** Anthropic is supported, and Claude Opus 5.5 is the recommended hosted
  reasoning model. An external provider is used only when `BRAINS_ALLOW_EXTERNAL_PROVIDERS=true`. Even then, a
  request carrying identity numbers, bank or card numbers, or HR data never goes to one.
- **The mock provider** exists for tests and refuses to start in production.

## Consequences
- **By default, no business data leaves our server.** The cost is hardware, not tokens.
- **Local models are weaker than the best hosted ones.** The evaluation suite measures each model before it is
  switched on. Model choice is configuration, not code.
- **CPU-only servers answer slowly** (tens of seconds). A GPU server makes answers interactive. See OPERATIONS.md.
