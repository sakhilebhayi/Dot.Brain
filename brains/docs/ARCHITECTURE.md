# Architecture

```mermaid
flowchart LR
  subgraph Callers["InfoDot and Dot platforms"]
    ID[InfoDot]
    P[Dot platforms]
  end
  subgraph Server["Dot.Brains server"]
    C[Caddy, HTTPS]
    API[FastAPI: /v1/ask, /v1/actions, /v1/knowledge, /guardian/health]
    ORC[Orchestrator]
    POL[Policy: data classes, action classes, prompt fencing]
    R[Model router]
    O[(Ollama: qwen3, bge-m3)]
    DB[(PostgreSQL + pgvector, row-level security)]
  end
  H[Hosted models, optional]
  ID -- Connect token --> C --> API --> ORC
  ORC --> POL
  ORC --> R --> O
  R -. only if the data policy allows .-> H
  ORC --> DB
  ORC -- on-behalf token --> ID
  ORC -- on-behalf token --> P
```

*Callers reach Brains with InfoDot Connect tokens. Brains reads context and sends approved work with tokens issued
for the same person, so every platform applies that person's own permissions.*

## A question, step by step

1. **Who is asking.** The caller sends a Connect on-behalf token (RS256, 300 s). Brains verifies it offline against
   InfoDot's keys and requires the issuer, the audience `brain`, an allowed caller, the scope, a person and a
   company. Failures return a generic 401/403; the reason goes to the log only.
2. **Limits.** Question length, a per-person rate, and a daily token budget per business.
3. **Context.** From InfoDot: profile, goals, processes, the process templates that fit the business's maturity,
   and verified solutions. From each connected platform: its summary. A platform that does not answer is listed
   as unavailable, and the model is told not to draw conclusions about it.
4. **Knowledge.** Vector search over this business's own approved documents (pgvector). Row-level security
   limits every query to the business in the token. The SQL also filters by business, as a second check.
5. **Conversation.** The last three turns of this person's conversation, marked as *discussed*, never as policy.
6. **Data policy.** Every source and the question are scanned for sensitive classes (identity numbers, bank and
   card numbers, HR data). The router skips any external provider unless external providers are allowed, and
   never sends sensitive classes to one.
7. **Model.** The reasoning chain (default: `ollama:qwen3:8b`) must return JSON matching `ModelAnswer`. If no
   model answers, or the JSON is wrong, Brains returns a safe "can't answer right now" answer and changes nothing.
8. **Checks.** Citations are matched to the sources actually supplied. Invented ids are dropped, and the claim is
   marked unsupported. Proposed actions go through the action policy (below).
9. **Record.** Usage (provider, model, tokens, latency), the conversation turn, and a ledger entry are written.

## Actions

| Class | Meaning | Examples |
|---|---|---|
| read_only | analysis inside the person's permissions | every answer |
| prepare | drafted, shown, never executed by Brains | finance and HR records, platforms not switched on |
| confirm_and_execute | executed only after the person (or an owner/admin) approves that action | Dot.Tasks work |
| restricted | refused outright | payments, approvals, billing, deletion, publishing, permissions, tax or legal submissions |

An approved action is a request to the platform's own Connect work receiver, sent with the approving person's
token. Brains never writes to a platform's database. Every step (prepared, refused, approved, executed, failed) is
appended to a hash-chained ledger that the application role cannot update or delete.

## Storage

PostgreSQL with pgvector. Every business-scoped table has `FORCE ROW LEVEL SECURITY` with a policy on
`company_uuid = current_setting('brains.company')`. The application connects as `brains_app`, which owns
nothing and cannot bypass RLS. Migrations and maintenance run as the owner role.

| Table | Holds |
|---|---|
| knowledge_chunks | text pushed by the owning platform, with embedding, trust class, source reference |
| conversations, conversation_turns | question and answer summary, deleted after the retention period (default 180 days) |
| actions | prepared actions and their state |
| ledger | append-only audit chain per business |
| usage_events | provider, model, tokens and latency per request, for cost and quality monitoring |
| feedback | helpful / not helpful, with reason |

## What Brains is not

It does not read platform databases, act in the background without a person's request, or keep its own copy of
platform records beyond knowledge a platform chose to push. Platforms stay the owners of their data.
