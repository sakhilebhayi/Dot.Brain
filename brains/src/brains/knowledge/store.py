"""Per-business knowledge: chunks of approved and reported material with embeddings, isolated by row-level security.

Ingestion replaces every chunk of a record, so updates never leave stale text behind; removal deletes them.
"""

from __future__ import annotations

import re
from datetime import datetime

from ..db.pool import Database
from ..providers.router import Router
from ..schemas import Source, Trust

_PARA = re.compile(r"\n\s*\n")


def chunk(text: str, size: int = 1200) -> list[str]:
    chunks: list[str] = []
    current = ""
    for para in (p.strip() for p in _PARA.split(text)):
        if not para:
            continue
        if len(para) > size and current:  # keep order: flush what came before a paragraph that must be split
            chunks.append(current)
            current = ""
        while len(para) > size:  # very long paragraphs are split on the nearest sentence end
            cut = para.rfind(". ", 0, size)
            cut = size if cut < size // 2 else cut + 1
            chunks.append(para[:cut].strip())
            para = para[cut:].strip()
        if len(current) + len(para) + 2 > size and current:
            chunks.append(current)
            current = para
        else:
            current = f"{current}\n\n{para}" if current else para
    if current:
        chunks.append(current)
    return chunks


def _vec(v: list[float]) -> str:
    return "[" + ",".join(f"{x:.6f}" for x in v) + "]"


class KnowledgeStore:
    def __init__(self, db: Database, router: Router) -> None:
        self.db = db
        self.router = router

    async def ingest(
        self,
        company_uuid: str,
        *,
        platform: str,
        ref: str,
        title: str,
        text: str,
        trust: Trust,
        version: str | None = None,
        expires_at: datetime | None = None,
    ) -> int:
        pieces = chunk(text)
        vectors, model = await self.router.embed(pieces) if pieces else ([], "")
        async with self.db.tenant(company_uuid) as conn:
            await conn.execute(
                "DELETE FROM knowledge_chunks WHERE company_uuid = %s AND source_platform = %s AND source_ref = %s",
                (company_uuid, platform, ref),
            )
            for i, (piece, vec) in enumerate(zip(pieces, vectors, strict=True)):
                await conn.execute(
                    """INSERT INTO knowledge_chunks (company_uuid, source_platform, source_ref, source_version, title, trust,
                       chunk_index, content, embedding, embed_model, expires_at)
                       VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s::vector,%s,%s)""",
                    (company_uuid, platform, ref, version, title, trust.value, i, piece, _vec(vec), model, expires_at),
                )
        return len(pieces)

    async def remove(self, company_uuid: str, *, platform: str, ref: str) -> int:
        async with self.db.tenant(company_uuid) as conn:
            cur = await conn.execute(
                "DELETE FROM knowledge_chunks WHERE company_uuid = %s AND source_platform = %s AND source_ref = %s",
                (company_uuid, platform, ref),
            )
            return cur.rowcount

    async def remove_business(self, company_uuid: str) -> int:
        async with self.db.tenant(company_uuid) as conn:
            cur = await conn.execute("DELETE FROM knowledge_chunks WHERE company_uuid = %s", (company_uuid,))
            return cur.rowcount

    async def search(self, company_uuid: str, query: str, *, k: int = 6, min_similarity: float = 0.2) -> list[Source]:
        (vector,), _ = await self.router.embed([query])
        async with self.db.tenant(company_uuid) as conn:
            # The WHERE on company_uuid is belt and braces: RLS already limits rows to this business.
            cur = await conn.execute(
                """SELECT id, source_platform, source_ref, title, trust, content, created_at,
                          1 - (embedding <=> %s::vector) AS similarity
                   FROM knowledge_chunks
                   WHERE company_uuid = %s AND (expires_at IS NULL OR expires_at > now())
                   ORDER BY embedding <=> %s::vector
                   LIMIT %s""",
                (_vec(vector), company_uuid, _vec(vector), k),
            )
            rows = await cur.fetchall()
        return [
            Source(
                id=f"kb:{str(r['id'])[:8]}",
                title=r["title"],
                platform=r["source_platform"],
                trust=Trust(r["trust"]),
                as_of=r["created_at"],
                content=r["content"],
            )
            for r in rows
            if r["similarity"] >= min_similarity
        ]
