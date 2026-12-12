"""Routes each workload to a chain of provider:model entries, applying the data policy before any call.

Workloads: classify (small, fast), reason (most capable), extract (structured output from documents), embed.
"""

from __future__ import annotations

import logging
from typing import Any, Literal

from ..config import Settings
from .base import Generation, Provider, ProviderError

log = logging.getLogger("brains.providers")

Workload = Literal["classify", "reason", "extract", "embed"]


class NoProviderAvailable(Exception):
    def __init__(self, workload: str, attempts: list[str]) -> None:
        super().__init__(f"no provider could serve {workload}: {'; '.join(attempts) or 'none configured'}")
        self.attempts = attempts


def parse_chain(entries: list[str]) -> list[tuple[str, str]]:
    chain = []
    for entry in entries:
        provider, _, model = entry.partition(":")
        if not model:
            raise ValueError(f"workload entry must be provider:model, got {entry!r}")
        chain.append((provider, model))
    return chain


class Router:
    def __init__(self, settings: Settings, providers: dict[str, Provider]) -> None:
        self.settings = settings
        self.providers = providers
        self.chains: dict[str, list[tuple[str, str]]] = {
            "classify": parse_chain(settings.workload_classify),
            "reason": parse_chain(settings.workload_reason),
            "extract": parse_chain(settings.workload_extract),
            "embed": parse_chain(settings.workload_embed),
        }

    def _allowed(self, provider: Provider, data_classes: set[str]) -> str | None:
        """Return a reason when the data policy forbids sending this request to the provider."""
        if not provider.external:
            return None
        if not self.settings.allow_external_providers:
            return "external providers are not allowed by the data policy"
        blocked = data_classes & set(self.settings.external_blocked_classes)
        if blocked:
            return f"request contains {', '.join(sorted(blocked))}, never sent to external providers"
        return None

    async def generate_json(
        self,
        workload: Workload,
        system: str,
        user: str,
        schema: dict[str, Any],
        *,
        data_classes: set[str] | None = None,
        max_tokens: int = 8000,
    ) -> Generation:
        attempts: list[str] = []
        for provider_name, model in self.chains[workload]:
            provider = self.providers.get(provider_name)
            if provider is None:
                attempts.append(f"{provider_name}: not configured")
                continue
            refused = self._allowed(provider, data_classes or set())
            if refused:
                attempts.append(f"{provider_name}: {refused}")
                continue
            try:
                result = await provider.generate_json(model, system, user, schema, max_tokens)
            except ProviderError as exc:
                log.warning("provider failed", extra={"provider": provider_name, "model": model, "error": str(exc)})
                attempts.append(f"{provider_name}:{model}: {exc}")
                if not exc.retryable:
                    break
                continue
            result.attempts = attempts
            return result
        raise NoProviderAvailable(workload, attempts)

    async def embed(self, texts: list[str], *, data_classes: set[str] | None = None) -> tuple[list[list[float]], str]:
        attempts: list[str] = []
        for provider_name, model in self.chains["embed"]:
            provider = self.providers.get(provider_name)
            if provider is None:
                attempts.append(f"{provider_name}: not configured")
                continue
            refused = self._allowed(provider, data_classes or set())
            if refused:
                attempts.append(f"{provider_name}: {refused}")
                continue
            try:
                vectors = await provider.embed(model, texts)
            except ProviderError as exc:
                attempts.append(f"{provider_name}:{model}: {exc}")
                continue
            if any(len(v) != self.settings.embedding_dimensions for v in vectors):
                attempts.append(f"{provider_name}:{model}: wrong vector size")
                continue
            return vectors, f"{provider_name}:{model}"
        raise NoProviderAvailable("embed", attempts)


def build_providers(settings: Settings) -> dict[str, Provider]:
    from .mock import MockProvider
    from .ollama import OllamaProvider

    providers: dict[str, Provider] = {"ollama": OllamaProvider(settings.ollama_url, settings.ollama_timeout_seconds, num_ctx=settings.ollama_num_ctx)}
    used = {p for chain in (settings.workload_classify, settings.workload_reason, settings.workload_extract, settings.workload_embed) for p in (e.partition(":")[0] for e in chain)}
    if "anthropic" in used:
        from .anthropic_provider import AnthropicProvider

        key = settings.anthropic_api_key.get_secret_value() if settings.anthropic_api_key else None
        providers["anthropic"] = AnthropicProvider(key)
    if "mock" in used:
        if settings.environment == "production":
            raise RuntimeError("the mock provider is not allowed in production")
        providers["mock"] = MockProvider(settings.embedding_dimensions)
    return providers
