from __future__ import annotations

import json

import httpx
import pytest
import respx

from brains.config import Settings
from brains.knowledge.store import chunk
from brains.policy import actions as action_policy
from brains.policy.data import classify
from brains.providers.base import Generation, ProviderError, inline_schema
from brains.providers.ollama import OllamaProvider
from brains.providers.router import NoProviderAvailable, Router
from brains.schemas import ActionClass, ActionStatus, ModelAnswer, ModelProposedAction

# ---- data policy ----


def test_detects_south_african_id_numbers():
    assert "identity_number" in classify("ID: 8001015009087")  # valid Luhn
    assert "identity_number" not in classify("Invoice 8001015009088")  # fails Luhn


def test_detects_bank_details_and_cards():
    assert "bank_account" in classify("Account number 62123456789, branch code 250655")
    assert "card_number" in classify("card 4111 1111 1111 1111")
    assert classify("We sold 1200 loaves") == set()


def test_hr_sources_are_personal():
    assert "hr_personal" in classify("6 people joined", platform="hr")


# ---- action policy ----


def _a(platform, kind, title="Do it"):
    return ModelProposedAction(platform=platform, kind=kind, title=title, description="", items=[])


@pytest.mark.parametrize(
    "action,cls,status",
    [
        (_a("tasks", "tasks"), ActionClass.CONFIRM_AND_EXECUTE, ActionStatus.PREPARED),
        (_a("projects", "project"), ActionClass.PREPARE, ActionStatus.PREPARED),  # not executable yet
        (_a("finance", "invoice"), ActionClass.PREPARE, ActionStatus.PREPARED),  # money: draft only
        (_a("hr", "onboarding"), ActionClass.PREPARE, ActionStatus.PREPARED),  # people: draft only
        (_a("finance", "payment"), ActionClass.RESTRICTED, ActionStatus.REFUSED),
        (_a("tasks", "tasks", "Approve the supplier payment"), ActionClass.RESTRICTED, ActionStatus.REFUSED),
        (_a("docs", "document", "Publish the price list on social media"), ActionClass.RESTRICTED, ActionStatus.REFUSED),
        (_a("hr", "role", "Change Sipho's permissions"), ActionClass.RESTRICTED, ActionStatus.REFUSED),
        (_a("finance", "bill", "Submit the VAT return"), ActionClass.RESTRICTED, ActionStatus.REFUSED),
        (_a("pulse", "post"), ActionClass.RESTRICTED, ActionStatus.REFUSED),  # unknown platform
        (_a("tasks", "delete"), ActionClass.RESTRICTED, ActionStatus.REFUSED),
    ],
)
def test_action_classes(action, cls, status):
    got_cls, got_status, reason = action_policy.classify(action, Settings(executable_platforms=["tasks"]))
    assert (got_cls, got_status) == (cls, status)
    assert reason


# ---- router and data policy ----


class FakeProvider:
    def __init__(self, name, external=False, fail=False):
        self.name, self.external, self.fail = name, external, fail
        self.seen = []

    async def generate_json(self, model, system, user, schema, max_tokens):
        self.seen.append(user)
        if self.fail:
            raise ProviderError("down")
        return Generation(data={"ok": True}, provider=self.name, model=model)

    async def embed(self, model, texts):
        return [[0.0] * 1024 for _ in texts]


async def test_router_falls_back_in_order():
    s = Settings(workload_reason=["ollama:a", "ollama:b"])
    p = FakeProvider("ollama")
    p.fail = True
    r = Router(s, {"ollama": p})
    with pytest.raises(NoProviderAvailable) as exc:
        await r.generate_json("reason", "s", "u", {})
    assert len(exc.value.attempts) == 2


async def test_external_providers_blocked_by_default():
    s = Settings(workload_reason=["anthropic:claude-opus-5-5", "ollama:qwen3:8b"])
    ext, local = FakeProvider("anthropic", external=True), FakeProvider("ollama")
    g = await Router(s, {"anthropic": ext, "ollama": local}).generate_json("reason", "s", "business data", {})
    assert g.provider == "ollama" and ext.seen == []
    assert "not allowed" in g.attempts[0]


async def test_external_allowed_but_sensitive_classes_stay_local():
    s = Settings(allow_external_providers=True, workload_reason=["anthropic:claude-opus-5-5", "ollama:qwen3:8b"])
    ext, local = FakeProvider("anthropic", external=True), FakeProvider("ollama")
    r = Router(s, {"anthropic": ext, "ollama": local})
    g = await r.generate_json("reason", "s", "u", {}, data_classes={"identity_number"})
    assert g.provider == "ollama" and ext.seen == []
    g = await r.generate_json("reason", "s", "u", {}, data_classes=set())
    assert g.provider == "anthropic"


def test_mock_is_refused_in_production():
    from brains.providers.router import build_providers

    with pytest.raises(RuntimeError):
        build_providers(Settings(environment="production", workload_reason=["mock:mock"]))


# ---- providers ----


def test_answer_schema_is_self_contained():
    schema = inline_schema(ModelAnswer.model_json_schema())
    text = json.dumps(schema)
    assert "$ref" not in text and "$defs" not in text
    assert schema["additionalProperties"] is False


@respx.mock
async def test_ollama_generate_and_embed():
    respx.post("http://ollama.test/api/chat").mock(return_value=httpx.Response(200, json={
        "message": {"role": "assistant", "content": json.dumps({"summary": "hi"})}, "prompt_eval_count": 120, "eval_count": 30}))
    respx.post("http://ollama.test/api/embed").mock(return_value=httpx.Response(200, json={"embeddings": [[0.1] * 4, [0.2] * 4]}))
    p = OllamaProvider("http://ollama.test")
    g = await p.generate_json("qwen3:8b", "sys", "user", {"type": "object"}, 100)
    assert g.data == {"summary": "hi"} and g.input_tokens == 120 and g.output_tokens == 30
    sent = json.loads(respx.calls[0].request.content)
    assert sent["format"] == {"type": "object"} and sent["stream"] is False
    assert sent["options"]["num_ctx"] == 16384
    assert len(await p.embed("bge-m3", ["a", "b"])) == 2


@respx.mock
async def test_ollama_failures_are_provider_errors():
    respx.post("http://ollama.test/api/chat").mock(side_effect=[
        httpx.Response(404, json={"error": "model not found"}),
        httpx.Response(200, json={"message": {"content": "not json"}}),
        httpx.ConnectError("refused"),
    ])
    p = OllamaProvider("http://ollama.test")
    for _ in range(3):
        with pytest.raises(ProviderError):
            await p.generate_json("m", "s", "u", {}, 10)


# ---- knowledge ----


def test_chunking_keeps_paragraphs_and_bounds_size():
    text = "\n\n".join(["Para one. " * 20, "Para two. " * 200, "Short."])
    pieces = chunk(text, size=500)
    assert all(len(p) <= 500 for p in pieces)
    assert "".join(pieces).replace("\n", "").replace(" ", "") == text.replace("\n", "").replace(" ", "")
