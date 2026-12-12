"""Answering a business question: context, knowledge, model, checks, prepared actions, audit.

The model never decides what it may see or do. Brains picks the sources (only this business's, read with this
person's permissions), checks every citation against what it actually supplied, and passes every proposed action
through the action policy before anyone sees it.
"""

from __future__ import annotations

import logging
import time
import uuid
from collections import defaultdict, deque

from pydantic import ValidationError

from .actions import ledger
from .actions.service import ActionService
from .config import Settings
from .context.base import BusinessNotFound, ContextProvider, LoadedContext
from .db.pool import Database
from .knowledge.store import KnowledgeStore
from .policy import data as data_policy
from .policy.prompt import SYSTEM_PROMPT, render_user
from .providers.base import Generation, inline_schema
from .providers.router import NoProviderAvailable, Router
from .schemas import Answer, AnsweredClaim, AskRequest, ModelAnswer, Person, Source, Trust

log = logging.getLogger("brains.orchestrator")
ANSWER_SCHEMA = inline_schema(ModelAnswer.model_json_schema())


class Refused(Exception):
    def __init__(self, message: str, status: int) -> None:
        super().__init__(message)
        self.status = status


class RateLimiter:
    """Per-person sliding window. One process per server, so in-memory is enough for now."""

    def __init__(self, per_minute: int) -> None:
        self.per_minute = per_minute
        self.hits: dict[str, deque[float]] = defaultdict(deque)

    def check(self, key: str) -> bool:
        now = time.monotonic()
        q = self.hits[key]
        while q and now - q[0] > 60:
            q.popleft()
        if len(q) >= self.per_minute:
            return False
        q.append(now)
        return True


class Orchestrator:
    def __init__(self, settings: Settings, db: Database, router: Router, context: ContextProvider,
                 knowledge: KnowledgeStore, actions: ActionService) -> None:
        self.settings = settings
        self.db = db
        self.router = router
        self.context = context
        self.knowledge = knowledge
        self.actions = actions
        self.limiter = RateLimiter(settings.requests_per_person_per_minute)

    async def ask(self, person: Person, req: AskRequest) -> Answer:
        request_id = f"req_{uuid.uuid4().hex[:20]}"
        question = req.question.strip()
        if len(question) > self.settings.max_question_chars:
            raise Refused("question too long", 413)
        if not self.limiter.check(f"{person.company_uuid}:{person.uuid}"):
            raise Refused("too many questions; try again in a minute", 429)
        if await self._tokens_today(person.company_uuid) >= self.settings.daily_token_budget_per_business:
            raise Refused("this business has reached today's limit; it resets at midnight UTC", 429)

        try:
            loaded = await self.context.load(person)
        except BusinessNotFound:
            raise Refused("business not found", 404)

        sources = list(loaded.sources)
        unavailable = list(loaded.unavailable)
        try:
            sources += await self.knowledge.search(person.company_uuid, question)
        except NoProviderAvailable:
            unavailable.append("knowledge library")
        history = await self._history(person, req.conversation_id)
        if history:
            sources.append(history)
        sources = _dedupe_ids(sources)

        user_prompt = render_user(loaded.business, sources, question, unavailable)
        classes = data_policy.classify(question)
        for s in sources:
            classes |= data_policy.classify(s.content, platform=s.platform)

        try:
            generation = await self.router.generate_json("reason", SYSTEM_PROMPT, user_prompt, ANSWER_SCHEMA, data_classes=classes)
            parsed = ModelAnswer.model_validate(generation.data)
        except NoProviderAvailable as exc:
            await self._usage(person, request_id, None, ok=False, error="; ".join(exc.attempts)[:500])
            return self._degraded(request_id, loaded, sources, unavailable)
        except ValidationError:
            await self._usage(person, request_id, generation, ok=False, error="answer did not match the schema")
            return self._degraded(request_id, loaded, sources, unavailable)

        known = {s.id for s in sources}
        claims = [
            AnsweredClaim(text=c.text, kind=c.kind, source_ids=[i for i in c.source_ids if i in known],
                          supported=c.kind == "assumption" or any(i in known for i in c.source_ids))
            for c in parsed.claims
        ]
        recs = [r.model_copy(update={"source_ids": [i for i in r.source_ids if i in known]}) for r in parsed.recommendations]
        prepared = await self.actions.prepare(person, request_id, parsed.proposed_actions)

        answer = Answer(
            request_id=request_id,
            summary=parsed.summary,
            claims=claims,
            recommendations=recs,
            missing_information=parsed.missing_information,
            follow_up_questions=parsed.follow_up_questions[:3],
            actions=prepared,
            sources=[_public(s) for s in sources],
            unavailable=unavailable,
            model=f"{generation.provider}:{generation.model}",
        )
        await self._record(person, req, request_id, answer, generation)
        return answer

    # ---- helpers ----

    def _degraded(self, request_id: str, loaded: LoadedContext, sources: list[Source], unavailable: list[str]) -> Answer:
        return Answer(
            request_id=request_id,
            summary="I can't reach the AI model right now, so I can't give advice. Nothing was changed. Please try again shortly.",
            claims=[], recommendations=[], missing_information=[], follow_up_questions=[], actions=[],
            sources=[_public(s) for s in sources], unavailable=unavailable + ["AI model"], model="none", degraded=True,
        )

    async def _history(self, person: Person, conversation_id: str | None) -> Source | None:
        if not conversation_id:
            return None
        try:
            uuid.UUID(conversation_id)
        except ValueError:
            return None
        async with self.db.tenant(person.company_uuid) as conn:
            cur = await conn.execute(
                """SELECT t.question, t.summary FROM conversation_turns t JOIN conversations c ON c.id = t.conversation_id
                   WHERE c.id = %s AND c.person_uuid = %s ORDER BY t.id DESC LIMIT 3""",
                (conversation_id, person.uuid),
            )
            rows = list(reversed(await cur.fetchall()))
        if not rows:
            return None
        text = "\n".join(f"Q: {r['question']}\nA: {r['summary']}" for r in rows)
        return Source(id="conversation", title="Earlier in this conversation", platform="brains", trust=Trust.DISCUSSED, content=text)

    async def _tokens_today(self, company: str) -> int:
        async with self.db.tenant(company) as conn:
            cur = await conn.execute(
                "SELECT coalesce(sum(input_tokens + output_tokens), 0) AS n FROM usage_events WHERE company_uuid = %s AND created_at >= date_trunc('day', now())",
                (company,),
            )
            return int((await cur.fetchone())["n"])

    async def _usage(self, person: Person, request_id: str, g: Generation | None, *, ok: bool, error: str | None = None) -> None:
        async with self.db.tenant(person.company_uuid) as conn:
            await conn.execute(
                """INSERT INTO usage_events (company_uuid, request_id, workload, provider, model, input_tokens, output_tokens, latency_ms, ok, error)
                   VALUES (%s,%s,'reason',%s,%s,%s,%s,%s,%s,%s)""",
                (person.company_uuid, request_id, g.provider if g else None, g.model if g else None,
                 g.input_tokens if g else 0, g.output_tokens if g else 0, g.latency_ms if g else 0, ok, error),
            )

    async def _record(self, person: Person, req: AskRequest, request_id: str, answer: Answer, g: Generation) -> None:
        await self._usage(person, request_id, g, ok=True)
        async with self.db.tenant(person.company_uuid) as conn:
            conv_id = None
            if req.conversation_id and _is_uuid(req.conversation_id):
                cur = await conn.execute("SELECT id FROM conversations WHERE id = %s AND person_uuid = %s",
                                         (req.conversation_id, person.uuid))
                row = await cur.fetchone()
                conv_id = row["id"] if row else None
            if conv_id is None:
                cur = await conn.execute("INSERT INTO conversations (company_uuid, person_uuid) VALUES (%s,%s) RETURNING id",
                                         (person.company_uuid, person.uuid))
                conv_id = (await cur.fetchone())["id"]
            await conn.execute(
                "INSERT INTO conversation_turns (conversation_id, company_uuid, request_id, question, summary) VALUES (%s,%s,%s,%s,%s)",
                (conv_id, person.company_uuid, request_id, req.question[:4000], answer.summary[:4000]),
            )
            await ledger.append(conn, person.company_uuid, "answer.given", request_id, f"brains:for:{person.uuid}", {
                "caller": person.caller, "surface": req.surface, "model": answer.model,
                "sources": [s["id"] for s in answer.sources], "unavailable": answer.unavailable,
                "recommendations": [r.title for r in answer.recommendations],
                "unsupported_claims": sum(1 for c in answer.claims if not c.supported),
            })
        answer.conversation_id = str(conv_id)


def _public(s: Source) -> dict:
    return {"id": s.id, "title": s.title, "platform": s.platform, "trust": s.trust.value, "as_of": s.as_of.isoformat() if s.as_of else None}


def _dedupe_ids(sources: list[Source]) -> list[Source]:
    seen: set[str] = set()
    out = []
    for s in sources:
        if s.id in seen:
            continue
        seen.add(s.id)
        out.append(s)
    return out


def _is_uuid(value: str) -> bool:
    try:
        uuid.UUID(value)
        return True
    except ValueError:
        return False

