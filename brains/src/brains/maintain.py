"""Daily maintenance, run as the database owner (row-level security does not apply to the owner):
retention of conversations, expired knowledge, and a ledger integrity check for every business.

    BRAINS_MIGRATE_DATABASE_URL=... brains-maintain
"""

from __future__ import annotations

import argparse
import asyncio
import json
import os

import psycopg
from psycopg.rows import dict_row

from .actions import ledger
from .config import get_settings


async def maintain(owner_dsn: str, retention_days: int) -> dict:
    report: dict = {}
    async with await psycopg.AsyncConnection.connect(owner_dsn, row_factory=dict_row) as conn:
        async with conn.transaction():
            cur = await conn.execute("DELETE FROM conversations WHERE created_at < now() - make_interval(days => %s)", (retention_days,))
            report["conversations_deleted"] = cur.rowcount
            cur = await conn.execute("DELETE FROM knowledge_chunks WHERE expires_at IS NOT NULL AND expires_at < now()")
            report["expired_knowledge_deleted"] = cur.rowcount
            cur = await conn.execute("DELETE FROM usage_events WHERE created_at < now() - interval '400 days'")
            report["old_usage_deleted"] = cur.rowcount
        cur = await conn.execute("SELECT DISTINCT company_uuid FROM ledger")
        broken = []
        for row in await cur.fetchall():
            intact, _ = await ledger.verify(conn, row["company_uuid"])
            if not intact:
                broken.append(row["company_uuid"])
        report["ledger_broken"] = broken
    return report


def main() -> None:
    parser = argparse.ArgumentParser(description="Dot.Brains daily maintenance")
    parser.add_argument("--dsn", default=os.environ.get("BRAINS_MIGRATE_DATABASE_URL"))
    args = parser.parse_args()
    if not args.dsn:
        raise SystemExit("set BRAINS_MIGRATE_DATABASE_URL")
    report = asyncio.run(maintain(args.dsn, get_settings().conversation_retention_days))
    print(json.dumps(report))
    if report["ledger_broken"]:
        raise SystemExit(2)


if __name__ == "__main__":
    main()
