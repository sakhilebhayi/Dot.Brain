"""The InfoDot context client against the response shape InfoDot's BrainContext builds (InfoDot branch feat/brains-connect)."""

from __future__ import annotations

import httpx
import pytest
import respx

from brains.config import Settings
from brains.context.base import BusinessNotFound
from brains.context.connect import ConnectClient, ConnectError
from brains.context.infodot import InfoDotContext
from brains.schemas import Maturity, Person

HUB = "https://infodot.test"
CO = "6f0c2a8e-1111-4c1d-9e2f-000000000001"
PERSON = Person(uuid="9a1b2c3d-0000-4000-8000-000000000001", company_uuid=CO, role="owner", caller="infodot", token="inbound-ask-token")

BODY = {
    "contract": 1, "as_of": "2026-12-12T10:00:00Z",
    "company": {"uuid": CO, "name": "Kasi Fresh Grocers"},
    "maturity": "small",
    "profile": {"trading_name": "Kasi Fresh", "industry": "retail", "business_type": None, "size_band": "6 to 20 people", "employee_count": 6,
                "stage": "I am running it", "registration_number": "registered", "offering": "Fresh produce", "description": None,
                "regions": ["Tembisa"], "objectives": ["Keep the books, invoices and tax in order"], "challenges": []},
    "goals": [{"title": "Cut stock-outs", "target": "2 per month (from 8)", "progress": None, "due": "2027-03-12"}],
    "processes": [{"name": "Cash flow tracking", "status": "running", "level": "Running the business", "steps_done": 1, "steps_total": 3}],
    "journey": {"level": "Running the business"},
    "templates": [{"name": "Customer complaints", "level": "Running the business", "fits": True,
                   "steps": [{"step": "Log the complaint", "platform": "forms", "kind": None}]}],
    "solutions": [{"id": 77, "title": "Weekend ordering", "summary": "Order on Thursday.", "verified": False}],
    "platforms": ["tasks", "finance"],
}


def client(**kw) -> InfoDotContext:
    s = Settings(connect_hub_url=HUB, connect_secret="brain-secret", platform_urls={"tasks": "https://tasks.test", "finance": "https://finance.test"}, **kw)
    return InfoDotContext(ConnectClient(s, httpx.AsyncClient()))


@respx.mock
async def test_context_is_read_with_a_person_bound_token_and_mapped():
    token = respx.post(f"{HUB}/api/connect/v1/token").mock(return_value=httpx.Response(200, json={"access_token": "ctx-token", "expires_in": 300}))
    respx.get(f"{HUB}/api/connect/v1/companies/{CO}/brain-context").mock(return_value=httpx.Response(200, json=BODY))
    respx.get("https://tasks.test/api/connect/v1/summary").mock(return_value=httpx.Response(200, json={"company_uuid": CO, "summary": {"open": 12, "overdue": 4, "due_this_week": 3}}))
    respx.get("https://finance.test/api/connect/v1/summary").mock(return_value=httpx.Response(501, json={"error": "not_implemented"}))

    loaded = await client().load(PERSON)

    sent = dict(httpx.QueryParams(token.calls[0].request.content.decode()))
    assert sent["subject_token"] == "inbound-ask-token" and sent["subject"] == PERSON.uuid and sent["company"] == CO
    assert token.calls[0].request.headers["X-Dot-Platform"] == "brain"
    assert loaded.business.maturity is Maturity.SMALL and loaded.business.name == "Kasi Fresh Grocers"
    ids = {s.id for s in loaded.sources}
    assert {"infodot:profile", "infodot:goals", "infodot:processes", "infodot:catalogue", "infodot:solution:77", "tasks:summary"} <= ids
    catalogue = next(s for s in loaded.sources if s.id == "infodot:catalogue")
    assert "Log the complaint -> platform forms" in catalogue.content and "kind None" not in catalogue.content
    assert loaded.unavailable == ["finance"]
    assert "- overdue: 4" in next(s for s in loaded.sources if s.id == "tasks:summary").content
    assert next(s for s in loaded.sources if s.id == "infodot:solution:77").trust.value == "discussed"


@respx.mock
async def test_a_context_for_another_company_is_never_used():
    respx.post(f"{HUB}/api/connect/v1/token").mock(return_value=httpx.Response(200, json={"access_token": "t", "expires_in": 300}))
    respx.get(f"{HUB}/api/connect/v1/companies/{CO}/brain-context").mock(return_value=httpx.Response(200, json={**BODY, "company": {"uuid": "someone-else"}}))
    with pytest.raises(BusinessNotFound):
        await client().load(PERSON)


async def test_no_person_token_means_no_exchange():
    with pytest.raises(ConnectError):
        await client().load(PERSON.model_copy(update={"token": None}))


@respx.mock
async def test_an_approved_action_reaches_tasks_in_the_shape_dot_connect_accepts():
    import re
    import uuid

    from brains.actions.service import ConnectWorkExecutor
    from brains.schemas import ActionClass, ActionStatus, PreparedAction

    respx.post(f"{HUB}/api/connect/v1/token").mock(return_value=httpx.Response(200, json={"access_token": "work-token", "expires_in": 300}))
    work = respx.post("https://tasks.test/api/connect/v1/work").mock(return_value=httpx.Response(201, json={"source": "x", "status": "open"}))
    action = PreparedAction(id=str(uuid.uuid4()), platform="tasks", kind="tasks", title="Call back the three customers", description="",
                            items=["Mrs Dlamini"], action_class=ActionClass.CONFIRM_AND_EXECUTE, status=ActionStatus.APPROVED, reason="ok")
    s = Settings(connect_hub_url=HUB, connect_secret="brain-secret", platform_urls={"tasks": "https://tasks.test"})
    await ConnectWorkExecutor(ConnectClient(s, httpx.AsyncClient())).execute(PERSON, action)

    import json
    body = json.loads(work.calls[0].request.content)
    # WorkOrder::BRAIN_SOURCE_PATTERN in dot-connect 0.5.0
    assert re.fullmatch(r"brain:action:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}", body["source"])
    assert body["instructions"] is None and body["checklist"] == ["Mrs Dlamini"] and len(body["context"]) <= 255
    assert work.calls[0].request.headers["Authorization"] == "Bearer work-token"
