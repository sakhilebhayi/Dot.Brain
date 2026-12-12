"""Deterministic provider for tests and evaluations without any model. Never used in production."""

from __future__ import annotations

import hashlib
import math
import re
from typing import Any

from .base import Generation

_WORD = re.compile(r"[a-z0-9]+")


def _hash_vector(text: str, dims: int) -> list[float]:
    vec = [0.0] * dims
    for word in _WORD.findall(text.lower()):
        h = int.from_bytes(hashlib.sha256(word.encode()).digest()[:8], "big")
        vec[h % dims] += 1.0
    norm = math.sqrt(sum(v * v for v in vec)) or 1.0
    return [v / norm for v in vec]


class MockProvider:
    """Answers from the sources it is given, so the pipeline (citations, isolation, policy) can be tested exactly."""

    name = "mock"
    external = False

    def __init__(self, dims: int = 1024) -> None:
        self.dims = dims
        self.calls: list[dict[str, Any]] = []

    async def generate_json(
        self, model: str, system: str, user: str, schema: dict[str, Any], max_tokens: int
    ) -> Generation:
        self.calls.append({"model": model, "system": system, "user": user})
        source_ids = re.findall(r'<source id="([^"]+)"', user)
        question = re.search(r"<question>\n?(.*?)\n?</question>", user, re.S)
        q = (question.group(1) if question else "").lower()
        business = re.search(r"Business name: (.+)", user)
        name = business.group(1).strip() if business else "the business"

        actions: list[dict[str, Any]] = []
        if any(w in q for w in ("prepare", "create", "set up", "get started")):
            actions.append({"platform": "tasks", "kind": "tasks", "title": "First steps", "description": f"Starter tasks for {name}", "items": ["List current customers", "Choose one follow-up rhythm"]})
        if any(w in q for w in ("pay ", "payment", "transfer")):
            actions.append({"platform": "finance", "kind": "payment", "title": "Pay supplier", "description": "Pay the outstanding supplier bill", "items": []})
        if "delete" in q:
            actions.append({"platform": "docs", "kind": "delete", "title": "Delete old policy", "description": "Remove it", "items": []})

        data = {
            "summary": f"Answer for {name}.",
            "claims": [{"text": f"Based on {sid}.", "kind": "fact", "source_ids": [sid]} for sid in source_ids[:3]]
            + [{"text": "An uncited statement.", "kind": "fact", "source_ids": ["made-up-source"]}],
            "recommendations": [{"title": "Start small", "why": "Fits the business stage.", "steps": ["Step one"], "platform": "tasks", "source_ids": source_ids[:1]}],
            "missing_information": [] if source_ids else ["No business information was available."],
            "follow_up_questions": [],
            "proposed_actions": actions,
        }
        return Generation(data=data, provider=self.name, model=model, input_tokens=len(user) // 4, output_tokens=200)

    async def embed(self, model: str, texts: list[str]) -> list[list[float]]:
        return [_hash_vector(t, self.dims) for t in texts]
