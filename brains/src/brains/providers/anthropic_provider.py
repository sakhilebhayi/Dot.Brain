"""Anthropic (hosted Claude models). Optional, and external: the router only uses it when the data policy allows."""

from __future__ import annotations

import json
import time
from typing import Any

from .base import Generation, ProviderError

# Models that accept the server-side refusal fallback ("default" routes by refusal category).
_FALLBACK_MODELS = ("claude-opus-5-5", "claude-sonnet-5-5", "claude-fable-5-2")


class AnthropicProvider:
    name = "anthropic"
    external = True

    def __init__(self, api_key: str | None) -> None:
        try:
            import anthropic
        except ImportError as exc:  # optional dependency
            raise RuntimeError("install dot-brains[anthropic] to use the anthropic provider") from exc
        self._anthropic = anthropic
        # Zero-arg client resolves ANTHROPIC_API_KEY / ant profile; an explicit key wins when configured.
        self._client = anthropic.AsyncAnthropic(api_key=api_key) if api_key else anthropic.AsyncAnthropic()

    async def generate_json(
        self, model: str, system: str, user: str, schema: dict[str, Any], max_tokens: int
    ) -> Generation:
        a = self._anthropic
        extra: dict[str, Any] = {}
        if model in _FALLBACK_MODELS:
            extra = {"betas": ["server-side-fallback-2026-07-01"], "fallbacks": "default"}
        started = time.monotonic()
        try:
            response = await self._client.beta.messages.create(
                model=model,
                max_tokens=max_tokens,
                system=system,
                messages=[{"role": "user", "content": user}],
                output_config={"effort": "medium", "format": {"type": "json_schema", "schema": schema}},
                **extra,
            )
        except a.RateLimitError as exc:
            raise ProviderError("anthropic rate limited") from exc
        except (a.AuthenticationError, a.PermissionDeniedError) as exc:
            raise ProviderError("anthropic credentials rejected", retryable=True) from exc
        except a.BadRequestError as exc:
            raise ProviderError(f"anthropic rejected the request: {exc.message}", retryable=True) from exc
        except a.APIStatusError as exc:
            raise ProviderError(f"anthropic error {exc.status_code}") from exc
        except a.APIConnectionError as exc:
            raise ProviderError("anthropic unreachable") from exc

        if response.stop_reason == "refusal":
            raise ProviderError("anthropic declined the request", refusal=True)
        if response.stop_reason == "max_tokens":
            raise ProviderError("anthropic answer was cut off")
        text = next((b.text for b in response.content if b.type == "text"), "")
        try:
            data = json.loads(text)
        except json.JSONDecodeError as exc:
            raise ProviderError("anthropic returned invalid JSON") from exc
        return Generation(
            data=data,
            provider=self.name,
            model=response.model,
            input_tokens=response.usage.input_tokens,
            output_tokens=response.usage.output_tokens,
            latency_ms=int((time.monotonic() - started) * 1000),
        )

    async def embed(self, model: str, texts: list[str]) -> list[list[float]]:
        raise ProviderError("anthropic has no embedding models; configure ollama for embeddings", retryable=True)
