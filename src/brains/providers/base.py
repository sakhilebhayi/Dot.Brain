"""Provider interface. A provider turns (system, user, JSON schema) into validated JSON, or texts into vectors.

Providers never see raw business data unless the router allowed it under the data policy.
"""

from __future__ import annotations

import copy
from dataclasses import dataclass, field
from typing import Any, Protocol


class ProviderError(Exception):
    """A provider could not produce a usable result. `retryable` tells the router to try the next in the chain."""

    def __init__(self, message: str, *, retryable: bool = True, refusal: bool = False) -> None:
        super().__init__(message)
        self.retryable = retryable
        self.refusal = refusal


@dataclass
class Generation:
    data: dict[str, Any]
    provider: str
    model: str
    input_tokens: int = 0
    output_tokens: int = 0
    latency_ms: int = 0
    attempts: list[str] = field(default_factory=list)


class Provider(Protocol):
    name: str
    external: bool  # True when calling it sends data off our server

    async def generate_json(
        self, model: str, system: str, user: str, schema: dict[str, Any], max_tokens: int
    ) -> Generation: ...

    async def embed(self, model: str, texts: list[str]) -> list[list[float]]: ...


def inline_schema(schema: dict[str, Any]) -> dict[str, Any]:
    """Resolve local $refs and drop titles, so every provider gets one self-contained schema."""
    schema = copy.deepcopy(schema)
    defs = schema.pop("$defs", {})

    def walk(node: Any) -> Any:
        if isinstance(node, dict):
            if "$ref" in node:
                name = node["$ref"].split("/")[-1]
                return walk(copy.deepcopy(defs[name]))
            return {k: walk(v) for k, v in node.items() if k not in ("title", "default")}
        if isinstance(node, list):
            return [walk(v) for v in node]
        return node

    return walk(schema)
