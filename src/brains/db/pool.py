"""Connection pool and the tenant transaction. Every business query runs inside `tenant(company_uuid)`."""

from __future__ import annotations

from contextlib import asynccontextmanager
from typing import AsyncIterator

from psycopg import AsyncConnection
from psycopg.rows import dict_row
from psycopg_pool import AsyncConnectionPool


class Database:
    def __init__(self, dsn: str, min_size: int = 1, max_size: int = 10) -> None:
        self.pool = AsyncConnectionPool(dsn, min_size=min_size, max_size=max_size, open=False, kwargs={"row_factory": dict_row})

    async def open(self) -> None:
        await self.pool.open(wait=True, timeout=15)

    async def close(self) -> None:
        await self.pool.close()

    @asynccontextmanager
    async def tenant(self, company_uuid: str) -> AsyncIterator[AsyncConnection]:
        """A transaction in which row-level security sees only this business's rows."""
        if not company_uuid:
            raise ValueError("company_uuid is required")
        async with self.pool.connection() as conn:
            async with conn.transaction():
                await conn.execute("SELECT set_config('brains.company', %s, true)", (company_uuid,))
                yield conn

    async def ping(self) -> bool:
        try:
            async with self.pool.connection(timeout=3) as conn:
                await conn.execute("SELECT 1")
            return True
        except Exception:
            return False
