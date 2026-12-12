# ADR-0003: Business isolation is enforced by the database

Status: proposed. Date: 2026-12-12.

## Decision
- **Every business-scoped table has a `company_uuid` column**, with `FORCE ROW LEVEL SECURITY` and a policy
  comparing it to `current_setting('brains.company')`. The setting is made per transaction from the verified
  token's `company` claim.
- **The application connects as `brains_app`,** which owns no table and cannot bypass RLS. It may only insert into
  the ledger.
- **Queries also filter on `company_uuid`.** That is the second check.
- **Platform data is read with the asking person's on-behalf token,** so each platform applies its own permissions
  at retrieval, not only when the answer is displayed.

## Tests
`tests/test_api.py` covers:
- cross-business reads return nothing
- a cross-business insert is refused by the database
- a connection with no business set sees nothing
- another business's action is a 404
- a canary business's secret never reaches another business's prompt or answer
