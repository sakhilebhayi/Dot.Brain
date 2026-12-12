"""Ollama: free, open-weights models served on our own server. The default provider; data never leaves the host."""

from __future__ import annotations

import json
import time
from typing import Any

import httpx

from .base import Generation, ProviderError


class OllamaProvider:
    name = "ollama"
    external = False

    def __init__(self, base_url: str, timeout: float = 300.0, client: httpx.AsyncClient | None = None, num_ctx: int = 16384) -> None:
        self._client = client or httpx.AsyncClient(base_url=base_url, timeout=timeout)
        # Ollama's default context is small; a full business prompt is ~6-10k tokens, so set it explicitly.
        self.num_ctx = num_ctx

    async def generate_json(
        self, model: str, system: str, user: str, schema: dict[str, Any], max_tokens: int
    ) -> Generation:
        body = {
            "model": model,
            "messages": [{"role": "system", "content": system}, {"role": "user", "content": user}],
            "format": schema,  # Ollama constrains the output to this JSON schema
            "stream": False,
            "options": {"temperature": 0.2, "num_predict": max_tokens, "num_ctx": self.num_ctx},
        }
        started = time.monotonic()
        try:
            response = await self._client.post("/api/chat", json=body)
        except httpx.HTTPError as exc:
            raise ProviderError(f"ollama unreachable: {type(exc).__name__}") from exc
        if response.status_code == 404:
            raise ProviderError(f"ollama model not available: {model}")
        if response.status_code >= 400:
            raise ProviderError(f"ollama error {response.status_code}")
        payload = response.json()
        content = (payload.get("message") or {}).get("content") or ""
        try:
            data = json.loads(content)
        except json.JSONDecodeError as exc:
            raise ProviderError("ollama returned invalid JSON") from exc
        if not isinstance(data, dict):
            raise ProviderError("ollama returned a non-object")
        return Generation(
            data=data,
            provider=self.name,
            model=model,
            input_tokens=int(payload.get("prompt_eval_count") or 0),
            output_tokens=int(payload.get("eval_count") or 0),
            latency_ms=int((time.monotonic() - started) * 1000),
        )

    async def embed(self, model: str, texts: list[str]) -> list[list[float]]:
        try:
            response = await self._client.post("/api/embed", json={"model": model, "input": texts})
        except httpx.HTTPError as exc:
            raise ProviderError(f"ollama unreachable: {type(exc).__name__}") from exc
        if response.status_code >= 400:
            raise ProviderError(f"ollama embed error {response.status_code}")
        vectors = response.json().get("embeddings")
        if not isinstance(vectors, list) or len(vectors) != len(texts):
            raise ProviderError("ollama returned the wrong number of embeddings")
        return vectors

    async def available_models(self) -> list[str]:
        try:
            response = await self._client.get("/api/tags", timeout=5.0)
            return [m["name"] for m in response.json().get("models", [])]
        except (httpx.HTTPError, ValueError, KeyError):
            return []
