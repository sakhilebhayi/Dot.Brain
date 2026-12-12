"""Apply SQL migrations in order, once each. Run as the database owner, never as brains_app."""

from __future__ import annotations

import argparse
import os
from importlib import resources

import psycopg


def migrate(dsn: str) -> list[str]:
    applied: list[str] = []
    with psycopg.connect(dsn, autocommit=False) as conn:
        conn.execute("CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz DEFAULT now())")
        conn.execute("SELECT pg_advisory_xact_lock(784512)")
        done = {r[0] for r in conn.execute("SELECT name FROM schema_migrations")}
        files = sorted(f for f in resources.files("brains.db.migrations").iterdir() if f.name.endswith(".sql"))
        for f in files:
            if f.name in done:
                continue
            conn.execute(f.read_text())
            conn.execute("INSERT INTO schema_migrations (name) VALUES (%s)", (f.name,))
            applied.append(f.name)
        conn.commit()
    return applied


def main() -> None:
    parser = argparse.ArgumentParser(description="Apply Dot.Brains database migrations")
    parser.add_argument("--dsn", default=os.environ.get("BRAINS_MIGRATE_DATABASE_URL"), help="owner connection string")
    args = parser.parse_args()
    if not args.dsn:
        raise SystemExit("set BRAINS_MIGRATE_DATABASE_URL or pass --dsn")
    for name in migrate(args.dsn):
        print(f"applied {name}")


if __name__ == "__main__":
    main()
