"""Append-only, hash-chained audit ledger per business."""

from __future__ import annotations

import hashlib
import json
from typing import Any

from psycopg import AsyncConnection

GENESIS = "0" * 64


def _digest(prev: str, company: str, event: str, subject: str, actor: str, payload: dict[str, Any]) -> str:
    body = json.dumps([prev, company, event, subject, actor, payload], sort_keys=True, separators=(",", ":"), default=str)
    return hashlib.sha256(body.encode()).hexdigest()


async def append(conn: AsyncConnection, company: str, event: str, subject: str, actor: str, payload: dict[str, Any]) -> str:
    await conn.execute("SELECT pg_advisory_xact_lock(hashtext(%s))", (f"ledger:{company}",))
    cur = await conn.execute("SELECT hash FROM ledger WHERE company_uuid = %s ORDER BY seq DESC LIMIT 1", (company,))
    row = await cur.fetchone()
    prev = row["hash"] if row else GENESIS
    digest = _digest(prev, company, event, subject, actor, payload)
    await conn.execute(
        "INSERT INTO ledger (company_uuid, event, subject_id, actor, payload, prev_hash, hash) VALUES (%s,%s,%s,%s,%s,%s,%s)",
        (company, event, subject, actor, json.dumps(payload, default=str), prev, digest),
    )
    return digest


async def verify(conn: AsyncConnection, company: str) -> tuple[bool, int]:
    """Recompute the chain. Returns (intact, entries checked)."""
    cur = await conn.execute(
        "SELECT company_uuid, event, subject_id, actor, payload, prev_hash, hash FROM ledger WHERE company_uuid = %s ORDER BY seq",
        (company,),
    )
    prev = GENESIS
    count = 0
    async for r in cur:
        if r["prev_hash"] != prev or _digest(prev, r["company_uuid"], r["event"], r["subject_id"], r["actor"], r["payload"]) != r["hash"]:
            return False, count
        prev = r["hash"]
        count += 1
    return True, count
