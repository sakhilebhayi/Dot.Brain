"""The small-server profile (Option B, owner decision 2026-12-23): answers from Anthropic, embeddings local.

These tests make no network call. The Anthropic SDK sends through httpx2 (not httpx, so respx cannot see it):
each test hands the provider a client whose transport answers in-process and records the requests.
"""

from __future__ import annotations

import json
from pathlib import Path

import anthropic
import httpx2
import pytest

from brains.config import Settings
from brains.providers.anthropic_provider import AnthropicProvider
from brains.providers.base import ProviderError
from brains.providers.router import NoProviderAvailable, Router, build_providers

DEPLOY = Path(__file__).resolve().parents[1] / "deploy"


def _keys(path: Path) -> set[str]:
    return {
        line.split("=", 1)[0]
        for line in path.read_text().splitlines()
        if line and not line.startswith("#") and "=" in line
    }


def _small_settings() -> Settings:
    return Settings(_env_file=DEPLOY / "brains.env.small.example")


def test_small_env_has_every_setting_of_the_default_env() -> None:
    default, small = _keys(DEPLOY / "brains.env.example"), _keys(DEPLOY / "brains.env.small.example")
    assert default - small == set(), "brains.env.small.example is missing settings the default profile has"
    assert small - default == {"BRAINS_ANTHROPIC_API_KEY"}


def test_small_profile_answers_with_anthropic_and_embeds_locally() -> None:
    s = _small_settings()
    assert s.allow_external_providers is True
    for chain in (s.workload_classify, s.workload_reason, s.workload_extract):
        assert chain == ["anthropic:claude-haiku-5-5"]
    assert s.workload_embed == ["ollama:bge-m3"]
    # The default blocked classes still apply: these never leave the server.
    assert {"identity_number", "bank_account", "card_number", "hr_personal"} <= set(s.external_blocked_classes)
    assert set(build_providers(s)) == {"ollama", "anthropic"}


async def test_small_profile_never_sends_blocked_classes_out() -> None:
    s = _small_settings()
    called = []

    class Recorder:
        name, external = "anthropic", True

        async def generate_json(self, *args, **kwargs):  # pragma: no cover - must not be reached
            called.append(args)

    with pytest.raises(NoProviderAvailable):
        await Router(s, {"anthropic": Recorder()}).generate_json(
            "reason", "s", "ID 8001015009087", {}, data_classes={"identity_number"}
        )
    assert called == []


def test_compose_override_caps_memory_for_a_4gb_server() -> None:
    text = (DEPLOY / "docker-compose.small.yml").read_text()
    for cap in ("mem_limit: 512m", "mem_limit: 1g", "mem_limit: 2g", 'OLLAMA_MAX_LOADED_MODELS: "1"'):
        assert cap in text
    assert "BRAINS_OLLAMA_MODELS: bge-m3" in text
    assert "qwen" not in text


def _message(text: str, stop_reason: str = "end_turn", model: str = "claude-opus-5-5") -> dict:
    return {
        "id": "msg_test",
        "type": "message",
        "role": "assistant",
        "model": model,
        "content": [{"type": "text", "text": text}],
        "stop_reason": stop_reason,
        "stop_sequence": None,
        "usage": {"input_tokens": 120, "output_tokens": 30},
    }


def _provider(*responses: httpx2.Response) -> tuple[AnthropicProvider, list[httpx2.Request]]:
    """An AnthropicProvider whose HTTP calls are answered in order by `responses`, never by the network."""
    sent: list[httpx2.Request] = []
    queue = list(responses)

    def handler(request: httpx2.Request) -> httpx2.Response:
        sent.append(request)
        return queue.pop(0)

    provider = AnthropicProvider("test-key")
    provider._client = anthropic.AsyncAnthropic(
        api_key="test-key", max_retries=0, http_client=httpx2.AsyncClient(transport=httpx2.MockTransport(handler))
    )
    return provider, sent


async def test_anthropic_request_shape_and_parsing() -> None:
    provider, sent = _provider(httpx2.Response(200, json=_message('{"answer": "ok"}')))
    schema = {"type": "object", "properties": {"answer": {"type": "string"}}, "required": ["answer"]}
    g = await provider.generate_json("claude-opus-5-5", "sys", "question", schema, 4000)

    assert g.data == {"answer": "ok"} and g.provider == "anthropic" and g.model == "claude-opus-5-5"
    assert (g.input_tokens, g.output_tokens) == (120, 30)
    (request,) = sent
    assert request.url.host == "api.anthropic.com" and request.url.path == "/v1/messages"
    body = json.loads(request.content)
    assert body["model"] == "claude-opus-5-5"
    assert body["system"] == "sys" and body["messages"] == [{"role": "user", "content": "question"}]
    assert body["output_config"]["format"] == {"type": "json_schema", "schema": schema}
    assert body["output_config"]["effort"] == "medium"
    assert body["fallbacks"] == "default"
    assert "server-side-fallback-2026-07-01" in request.headers["anthropic-beta"]
    # Thinking cannot be disabled on Claude Opus 5.5; the provider must not try.
    assert "thinking" not in body and "temperature" not in body


async def test_anthropic_refusal_and_bad_output_are_provider_errors() -> None:
    provider, _ = _provider(
        httpx2.Response(200, json=_message("", stop_reason="refusal")),
        httpx2.Response(200, json=_message("not json")),
    )
    with pytest.raises(ProviderError) as refused:
        await provider.generate_json("claude-opus-5-5", "s", "u", {}, 100)
    assert refused.value.refusal
    with pytest.raises(ProviderError, match="invalid JSON"):
        await provider.generate_json("claude-opus-5-5", "s", "u", {}, 100)


async def test_anthropic_bad_key_is_a_provider_error() -> None:
    provider, _ = _provider(
        httpx2.Response(401, json={"type": "error", "error": {"type": "authentication_error", "message": "invalid x-api-key"}})
    )
    with pytest.raises(ProviderError, match="credentials rejected"):
        await provider.generate_json("claude-opus-5-5", "s", "u", {}, 100)


async def test_haiku_request_has_no_refusal_fallback() -> None:
    """The small profile's model: Haiku 5.5 has no server-side fallback, so the provider must not ask for one."""
    provider, sent = _provider(httpx2.Response(200, json=_message('{"answer": "ok"}', model="claude-haiku-5-5")))
    g = await provider.generate_json("claude-haiku-5-5", "sys", "question", {"type": "object"}, 4000)

    assert g.model == "claude-haiku-5-5" and g.data == {"answer": "ok"}
    (request,) = sent
    body = json.loads(request.content)
    assert body["model"] == "claude-haiku-5-5"
    assert "fallbacks" not in body
    assert "server-side-fallback" not in request.headers.get("anthropic-beta", "")
    assert body["output_config"]["effort"] == "medium"
