"""HTTP API. Every route needs a Connect token except /guardian/health, which needs the Guardian bearer, and
/healthz, which reveals nothing but liveness."""

from __future__ import annotations

import hmac
import logging
import time
from collections import deque
from contextlib import asynccontextmanager
from datetime import UTC, datetime
from typing import Literal

from fastapi.middleware.cors import CORSMiddleware
from fastapi import Depends, FastAPI, HTTPException, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, Field

from ..actions.service import ActionError, ActionService, ConnectWorkExecutor
from ..config import Settings, get_settings
from ..context.connect import ConnectClient
from ..context.fixtures import FixtureContext
from ..context.infodot import InfoDotContext
from ..db.pool import Database
from ..knowledge.store import KnowledgeStore
from ..orchestrator import Orchestrator, Refused
from ..providers.router import NoProviderAvailable, Router, build_providers
from ..schemas import Answer, AskRequest, Person, PreparedAction, Trust
from .auth import ConnectVerifier, bearer

log = logging.getLogger("brains.api")


class Feedback(BaseModel):
    model_config = ConfigDict(extra="forbid")
    request_id: str = Field(pattern=r"^req_[a-f0-9]{20}$")
    helpful: bool
    reason: str | None = Field(default=None, max_length=1000)


class KnowledgeUpsert(BaseModel):
    model_config = ConfigDict(extra="forbid")
    company_uuid: str = Field(pattern=r"^[A-Za-z0-9-]{1,64}$")
    ref: str = Field(pattern=r"^[a-z][a-z0-9_-]{0,30}:[A-Za-z0-9._-]{1,100}$")
    title: str = Field(min_length=1, max_length=255)
    text: str = Field(min_length=1, max_length=200_000)
    trust: Literal["established", "reported", "discussed"]
    version: str | None = Field(default=None, max_length=64)


class KnowledgeRemove(BaseModel):
    model_config = ConfigDict(extra="forbid")
    company_uuid: str = Field(pattern=r"^[A-Za-z0-9-]{1,64}$")
    ref: str = Field(pattern=r"^[a-z][a-z0-9_-]{0,30}:[A-Za-z0-9._-]{1,100}$")


class Services:
    """Everything the routes need, built once at start-up (and replaceable in tests)."""

    def __init__(self, settings: Settings, db: Database, router: Router, orchestrator: Orchestrator,
                 actions: ActionService, verifier: ConnectVerifier, knowledge: KnowledgeStore | None = None) -> None:
        self.settings = settings
        self.knowledge = knowledge or KnowledgeStore(db, router)
        self.db = db
        self.router = router
        self.orchestrator = orchestrator
        self.actions = actions
        self.verifier = verifier
        self.started_at = time.time()
        self.outcomes: deque[tuple[float, bool]] = deque(maxlen=500)


def build_services(settings: Settings) -> Services:
    db = Database(settings.database_url.get_secret_value())
    router = Router(settings, build_providers(settings))
    connect = ConnectClient(settings)
    context = InfoDotContext(connect) if settings.context_source == "infodot" else FixtureContext()
    if settings.environment == "production" and settings.context_source == "fixtures":
        raise RuntimeError("fixture businesses are not allowed in production")
    knowledge = KnowledgeStore(db, router)
    actions = ActionService(db, settings, ConnectWorkExecutor(connect))
    orchestrator = Orchestrator(settings, db, router, context, knowledge, actions)
    return Services(settings, db, router, orchestrator, actions, ConnectVerifier(settings), knowledge)


def create_app(services: Services | None = None) -> FastAPI:
    @asynccontextmanager
    async def lifespan(app: FastAPI):
        svc = app.state.services
        await svc.db.open()
        yield
        await svc.db.close()

    app = FastAPI(title="Dot.Brains", version="0.1.0", lifespan=lifespan, docs_url=None, redoc_url=None, openapi_url=None)
    app.state.services = services or build_services(get_settings())
    origins = app.state.services.settings.cors_origins
    if origins:
        # InfoDot's page calls Brains from the person's browser with a short-lived bearer token; no cookies are involved.
        app.add_middleware(CORSMiddleware, allow_origins=origins, allow_methods=["GET", "POST"],
                           allow_headers=["Authorization", "Content-Type"], allow_credentials=False, max_age=600)

    def svc(request: Request) -> Services:
        return request.app.state.services

    async def person_for(scope: str, request: Request) -> Person:
        return await svc(request).verifier.verify(bearer(request), need_scope=scope)

    async def asker(request: Request) -> Person:
        return await person_for("brain.ask", request)

    async def actor(request: Request) -> Person:
        return await person_for("brain.actions", request)

    @app.exception_handler(Exception)
    async def unexpected(request: Request, exc: Exception) -> JSONResponse:
        log.exception("unhandled error", extra={"path": request.url.path})
        return JSONResponse({"error": "internal_error"}, status_code=500)

    @app.middleware("http")
    async def security_headers(request: Request, call_next):
        response = await call_next(request)
        response.headers["Cache-Control"] = "no-store"
        response.headers["X-Content-Type-Options"] = "nosniff"
        return response

    @app.get("/healthz")
    async def healthz() -> dict:
        return {"ok": True}

    @app.get("/guardian/health")
    async def guardian_health(request: Request) -> dict:
        s = svc(request)
        token = s.settings.guardian_token
        given = request.headers.get("authorization", "")[7:]
        if token is None or not hmac.compare_digest(given.encode(), token.get_secret_value().encode()):
            raise HTTPException(401, "not authorised")
        return await _guardian_report(s)

    @app.post("/v1/ask", response_model=Answer)
    async def ask(body: AskRequest, request: Request, person: Person = Depends(asker)) -> Answer:
        s = svc(request)
        try:
            answer = await s.orchestrator.ask(person, body)
        except Refused as exc:
            raise HTTPException(exc.status, str(exc))
        s.outcomes.append((time.time(), not answer.degraded))
        return answer

    @app.get("/v1/actions/{action_id}", response_model=PreparedAction)
    async def get_action(action_id: str, request: Request, person: Person = Depends(actor)) -> PreparedAction:
        try:
            return await svc(request).actions.get(person, action_id)
        except ActionError as exc:
            raise HTTPException(exc.status, str(exc))

    @app.post("/v1/actions/{action_id}/approve", response_model=PreparedAction)
    async def approve(action_id: str, request: Request, person: Person = Depends(actor)) -> PreparedAction:
        try:
            return await svc(request).actions.decide(person, action_id, approve=True)
        except ActionError as exc:
            raise HTTPException(exc.status, str(exc))

    @app.post("/v1/actions/{action_id}/reject", response_model=PreparedAction)
    async def reject(action_id: str, request: Request, person: Person = Depends(actor)) -> PreparedAction:
        try:
            return await svc(request).actions.decide(person, action_id, approve=False)
        except ActionError as exc:
            raise HTTPException(exc.status, str(exc))

    @app.post("/v1/feedback", status_code=204)
    async def feedback(body: Feedback, request: Request, person: Person = Depends(asker)) -> None:
        async with svc(request).db.tenant(person.company_uuid) as conn:
            await conn.execute(
                "INSERT INTO feedback (company_uuid, person_uuid, request_id, helpful, reason) VALUES (%s,%s,%s,%s,%s)",
                (person.company_uuid, person.uuid, body.request_id, body.helpful, body.reason),
            )

    # ---- knowledge pushed by the platform that owns it (service tokens; the platform is the source of truth) ----

    async def platform(request: Request) -> str:
        return await svc(request).verifier.verify_service(bearer(request), need_scope="brain.knowledge")

    @app.post("/v1/knowledge/upsert")
    async def knowledge_upsert(body: KnowledgeUpsert, request: Request, caller: str = Depends(platform)) -> dict:
        try:
            chunks = await svc(request).knowledge.ingest(body.company_uuid, platform=caller, ref=body.ref, title=body.title,
                                                         text=body.text, trust=Trust(body.trust), version=body.version)
        except NoProviderAvailable:
            raise HTTPException(503, "embedding model unavailable; retry later")
        return {"chunks": chunks}

    @app.post("/v1/knowledge/remove")
    async def knowledge_remove(body: KnowledgeRemove, request: Request, caller: str = Depends(platform)) -> dict:
        return {"removed": await svc(request).knowledge.remove(body.company_uuid, platform=caller, ref=body.ref)}

    @app.post("/v1/businesses/{company_uuid}/erase")
    async def erase(company_uuid: str, request: Request, caller: str = Depends(platform)) -> dict:
        """Delete everything Brains holds about a business except the audit ledger (kept for accountability;
        it stores titles and references, never source text). Only InfoDot, which owns the business, may call it."""
        if caller != "infodot":
            raise HTTPException(403, "not authorised")
        counts = {}
        async with svc(request).db.tenant(company_uuid) as conn:
            for table in ("knowledge_chunks", "conversation_turns", "conversations", "actions", "feedback", "usage_events"):
                cur = await conn.execute(f"DELETE FROM {table} WHERE company_uuid = %s", (company_uuid,))  # noqa: S608 fixed names
                counts[table] = cur.rowcount
        return {"erased": counts}

    return app


async def _guardian_report(s: Services) -> dict:
    checks: dict[str, dict] = {}
    db_ok = await s.db.ping()
    checks["database"] = {"status": "healthy" if db_ok else "critical", "message": "reachable" if db_ok else "unreachable", "metrics": {}}

    ollama = s.router.providers.get("ollama")
    wanted = sorted({m for chain in s.router.chains.values() for p, m in chain if p == "ollama"})
    if ollama is not None and wanted:
        have = set(await ollama.available_models())  # type: ignore[attr-defined]
        missing = [m for m in wanted if m not in have and f"{m}:latest" not in have]
        status = "healthy" if not missing else ("critical" if len(missing) == len(wanted) else "warning")
        checks["models"] = {"status": status, "message": "all configured models present" if not missing else f"missing: {', '.join(missing)}", "metrics": {"configured": len(wanted), "missing": len(missing)}}

    recent = [ok for t, ok in s.outcomes if time.time() - t < 3600]
    failed = recent.count(False)
    rate = failed / len(recent) if recent else 0.0
    checks["error_rate"] = {"status": "critical" if rate > 0.5 else "warning" if rate > 0.1 else "healthy",
                            "message": f"{failed} of {len(recent)} answers in the last hour had no model", "metrics": {"rate": round(rate, 3)}}

    order = {"healthy": 0, "warning": 1, "critical": 2}
    worst = max((c["status"] for c in checks.values()), key=order.__getitem__)
    return {"platform": "dot-brains", "contract": "dot-guardian/v1", "generated_at": datetime.now(UTC).isoformat().replace("+00:00", "Z"),
            "status": worst, "checks": checks}
