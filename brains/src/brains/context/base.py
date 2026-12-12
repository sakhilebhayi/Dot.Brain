"""Business context: who the business is, what it has established, and what its platforms report right now."""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Protocol

from ..schemas import BusinessContext, Maturity, Person, Source


@dataclass
class LoadedContext:
    business: BusinessContext
    sources: list[Source]
    unavailable: list[str] = field(default_factory=list)


class ContextProvider(Protocol):
    async def load(self, person: Person) -> LoadedContext: ...


class BusinessNotFound(Exception):
    pass


PROFILE_FIELDS = ("industry", "business_type", "size_band", "stage", "offering")


def derive_maturity(stage: str | None, employee_count: int | None, registered: bool) -> Maturity:
    """Map InfoDot's profile onto Brains' six maturity bands. Conservative: when unsure, assume smaller."""
    s = (stage or "").lower()
    if "idea" in s or "pre-" in s or "planning" in s:
        return Maturity.IDEA
    if employee_count is None or employee_count <= 1:
        return Maturity.REGISTERED if registered or "start" in s else Maturity.IDEA
    if employee_count <= 10:
        return Maturity.SMALL
    if employee_count <= 50:
        return Maturity.GROWING
    if employee_count <= 250:
        return Maturity.ESTABLISHED
    return Maturity.LARGE


def missing_profile_fields(data: dict) -> list[str]:
    missing = [f for f in PROFILE_FIELDS if not data.get(f)]
    if not data.get("objectives"):
        missing.append("objectives")
    return missing
