# ADR-0004: Four action classes; Brains never executes anything itself

Status: proposed. Date: 2026-12-12.

## Decision
The model may propose actions. Policy code, not the model, classifies each one:

| Class | Rule |
|---|---|
| restricted | Payments, transfers, approvals, billing or subscription changes, deletion, publishing, permission or role changes, tax or legal submissions, and anything a platform cannot receive. Refused, and stored as refused. |
| prepare | Finance and HR records, and platforms not yet switched on for execution. Drafted only. |
| confirm_and_execute | Platforms in `BRAINS_EXECUTABLE_PLATFORMS` (Dot.Tasks first). Executed only when the person who asked, or a company owner or admin, approves that specific action. |
| read_only | Every answer. |

**Execution** is a POST to the platform's Connect `work` receiver, made with the approver's on-behalf token. The
platform decides whether to accept it.

**Every state change** is appended to a hash-chained ledger per business. The application role cannot update or
delete the ledger, and daily maintenance verifies the chain.

## Consequences
The platform's own permission checks are the final gate. The dot-connect work receiver must accept caller
`brain` (contract §5).
