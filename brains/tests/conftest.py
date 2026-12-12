"""Test harness: a fresh PostgreSQL database per run (migrated as owner, used as brains_app so RLS applies),
an in-process RSA key standing in for InfoDot's Connect signing key, and the deterministic mock model."""

from __future__ import annotations

import os
import time
import uuid
from typing import Any

import httpx
import jwt
import psycopg
import pytest
from psycopg.conninfo import make_conninfo
from cryptography.hazmat.primitives.asymmetric import rsa

from brains.actions.service import ActionService
from brains.api.app import Services, create_app
from brains.api.auth import ConnectVerifier
from brains.config import Settings
from brains.context.fixtures import FixtureContext, load_fixtures
from brains.db.migrate import migrate
from brains.db.pool import Database
from brains.knowledge.store import KnowledgeStore
from brains.orchestrator import Orchestrator
from brains.providers.mock import MockProvider
from brains.providers.router import Router
from brains.schemas import Person, PreparedAction, Trust

ADMIN_DSN = os.environ.get("BRAINS_TEST_ADMIN_DSN", "postgresql://postgres@localhost:5432/postgres")
ISSUER = "https://infodot.test"

SMALL = "11111111-0000-4000-8000-000000000003"
REGISTERED = "11111111-0000-4000-8000-000000000002"
CANARY = "11111111-0000-4000-8000-000000000099"


@pytest.fixture(scope="session")
def database() -> str:
    name = f"brains_test_{uuid.uuid4().hex[:8]}"
    with psycopg.connect(ADMIN_DSN, autocommit=True) as conn:
        conn.execute(f'CREATE DATABASE "{name}"')
    owner_dsn = make_conninfo(ADMIN_DSN, dbname=name)
    migrate(owner_dsn)
    app_dsn = make_conninfo(owner_dsn, user="brains_app")
    yield app_dsn
    with psycopg.connect(ADMIN_DSN, autocommit=True) as conn:
        conn.execute(f'DROP DATABASE "{name}" WITH (FORCE)')


@pytest.fixture(scope="session")
def signing_key():
    return rsa.generate_private_key(public_exponent=65537, key_size=2048)


@pytest.fixture
def settings(database: str) -> Settings:
    return Settings(
        environment="test",
        database_url=database,
        connect_issuer=ISSUER,
        connect_callers={"infodot": ["brain.ask", "brain.actions", "brain.knowledge"], "tasks": ["brain.ask"], "docs": ["brain.knowledge"]},
        guardian_token="guardian-test-token-123",
        workload_classify=["mock:mock"],
        workload_reason=["mock:mock"],
        workload_extract=["mock:mock"],
        workload_embed=["mock:mock"],
        context_source="fixtures",
        executable_platforms=["tasks"],
        requests_per_person_per_minute=1000,
    )


class FakeExecutor:
    def __init__(self) -> None:
        self.calls: list[tuple[Person, PreparedAction]] = []
        self.fail = False

    async def execute(self, person: Person, action: PreparedAction) -> dict[str, Any]:
        if self.fail:
            raise httpx.ConnectError("platform down")
        self.calls.append((person, action))
        return {"source": f"brain:action:{action.id}", "reference": "TASK-1"}


@pytest.fixture
async def services(settings: Settings, signing_key):
    db = Database(settings.database_url.get_secret_value())
    await db.open()
    mock = MockProvider(settings.embedding_dimensions)
    router = Router(settings, {"mock": mock})
    context = FixtureContext()
    knowledge = KnowledgeStore(db, router)
    executor = FakeExecutor()
    actions = ActionService(db, settings, executor)
    orch = Orchestrator(settings, db, router, context, knowledge, actions)
    verifier = ConnectVerifier(settings)
    verifier.use_static_keys({"test-key": signing_key.public_key()})
    svc = Services(settings, db, router, orch, actions, verifier, knowledge)
    svc.mock = mock  # type: ignore[attr-defined]
    svc.executor = executor  # type: ignore[attr-defined]
    svc.context = context  # type: ignore[attr-defined]
    # Seed every fixture business's knowledge (each under its own tenant).
    for b in load_fixtures().values():
        for k in b.get("knowledge", []):
            await knowledge.ingest(b["company_uuid"], platform="infodot", ref=k["ref"], title=k["title"], text=k["text"], trust=Trust(k["trust"]))
    yield svc
    await db.close()


@pytest.fixture
async def client(services: Services):
    app = create_app(services)
    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://brains.test") as c:
        yield c


@pytest.fixture
def token(signing_key):
    def make(company: str = SMALL, person: str = "person-1", *, caller: str = "infodot", scope: str = "brain.ask brain.actions",
             use: str = "on_behalf", role: str = "owner", aud: str = "brain", iss: str = ISSUER, exp_in: int = 300, kid: str = "test-key") -> str:
        now = int(time.time())
        if use == "service":
            person = f"platform:{caller}"
        claims = {"iss": iss, "aud": aud, "sub": person, "azp": caller, "use": use, "scope": scope, "iat": now, "nbf": now,
                  "exp": now + exp_in, "jti": uuid.uuid4().hex, "role": role}
        if use == "on_behalf":
            claims["company"] = company
        return jwt.encode(claims, signing_key, algorithm="RS256", headers={"kid": kid, "typ": "at+jwt"})

    return make


def auth(t: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {t}"}
