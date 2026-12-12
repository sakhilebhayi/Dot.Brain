"""Live business context from InfoDot (contract: docs/contracts/INFODOT_BRAIN_CONTEXT.md) and platform summaries.

InfoDot does not serve this contract yet; it is the Phase 4 prerequisite. Until it does, run with
BRAINS_CONTEXT_SOURCE=fixtures.
"""

from __future__ import annotations

import asyncio
from datetime import UTC, datetime

import httpx

from ..schemas import BusinessContext, Goal, Maturity, Person, ProcessState, Source, Trust
from .base import BusinessNotFound, LoadedContext, derive_maturity, missing_profile_fields
from .connect import ConnectClient, ConnectError
from .fixtures import _profile_source, catalogue_source

SUMMARY_PLATFORMS = ("tasks", "projects", "finance", "sheet", "forms", "docs", "hr", "analytics")


class InfoDotContext:
    def __init__(self, connect: ConnectClient) -> None:
        self.connect = connect

    async def load(self, person: Person) -> LoadedContext:
        token = await self.connect.on_behalf(person, audience="infodot", scope="context.read")
        url = f"{self.connect.platform_url('infodot')}/api/connect/v1/companies/{person.company_uuid}/brain-context"
        response = await self.connect.http.get(url, headers={"Authorization": f"Bearer {token}", "Accept": "application/json"})
        if response.status_code == 404:
            raise BusinessNotFound(person.company_uuid)
        response.raise_for_status()
        data = response.json()
        if data.get("company", {}).get("uuid") != person.company_uuid:
            raise BusinessNotFound("context answered for another business")  # never use mismatched data
        ctx = _to_context(data)
        as_of = _parse_time(data.get("as_of"))
        sources = [_profile_source(ctx, as_of)]
        if ctx.goals:
            sources.append(Source(id="infodot:goals", title="Business goals", platform="infodot", trust=Trust.ESTABLISHED, as_of=as_of,
                                  content="\n".join(f"- {g.title}" + (f" (target {g.target})" if g.target else "") + (f", progress: {g.progress}" if g.progress else "") for g in ctx.goals)))
        if ctx.processes:
            sources.append(Source(id="infodot:processes", title="Business processes", platform="infodot", trust=Trust.ESTABLISHED, as_of=as_of,
                                  content="\n".join(f"- {p.name}: {p.status}, {p.steps_done}/{p.steps_total} steps done" for p in ctx.processes)))
        if data.get("templates"):
            catalogue = catalogue_source(data["templates"], ctx.maturity, as_of or datetime.now(UTC))
            if catalogue:
                sources.append(catalogue)
        for item in data.get("solutions", [])[:10]:
            sources.append(Source(id=f"infodot:solution:{item['id']}", title=item["title"], platform="infodot",
                                  trust=Trust.ESTABLISHED if item.get("verified") else Trust.DISCUSSED, as_of=as_of, content=item.get("summary", "")))

        summaries, unavailable = await self._summaries(person, [p for p in ctx.platforms_connected if p in SUMMARY_PLATFORMS])
        return LoadedContext(ctx, sources + summaries, unavailable)

    async def _summaries(self, person: Person, platforms: list[str]) -> tuple[list[Source], list[str]]:
        async def one(platform: str) -> Source | None:
            try:
                token = await self.connect.on_behalf(person, audience=platform, scope="summary.read")
                r = await self.connect.http.get(f"{self.connect.platform_url(platform)}/api/connect/v1/summary",
                                                headers={"Authorization": f"Bearer {token}"}, timeout=6.0)
                if r.status_code != 200:
                    return None
                body = r.json()
            except (ConnectError, httpx.HTTPError, ValueError):
                return None
            summary = body.get("summary") if isinstance(body, dict) else None
            if not isinstance(summary, dict) or body.get("company_uuid") != person.company_uuid:
                return None
            return Source(id=f"{platform}:summary", title=f"Dot.{platform.capitalize()} totals", platform=platform, trust=Trust.REPORTED,
                          as_of=datetime.now(UTC), content=_render_summary(summary))

        results = await asyncio.gather(*(one(p) for p in platforms))
        sources = [s for s in results if s is not None]
        unavailable = [p for p, s in zip(platforms, results, strict=True) if s is None]
        return sources, unavailable


def _to_context(data: dict) -> BusinessContext:
    c, p = data["company"], data.get("profile", {})
    return BusinessContext(
        company_uuid=c["uuid"],
        name=c.get("name") or p.get("trading_name") or "the business",
        industry=p.get("industry"),
        business_type=p.get("business_type"),
        size_band=p.get("size_band"),
        employee_count=p.get("employee_count"),
        stage=p.get("stage"),
        maturity=Maturity(data["maturity"]) if data.get("maturity") in Maturity._value2member_map_ else derive_maturity(p.get("stage"), p.get("employee_count"), bool(p.get("registration_number"))),
        objectives=p.get("objectives") or [],
        challenges=p.get("challenges") or [],
        offering=p.get("offering"),
        regions=p.get("regions") or [],
        goals=[Goal(**{k: g.get(k) for k in ("title", "target", "progress", "due")}) for g in data.get("goals", [])],
        processes=[ProcessState(**{k: x.get(k) for k in ("name", "status", "level", "steps_done", "steps_total") if x.get(k) is not None}) for x in data.get("processes", [])],
        journey_level=(data.get("journey") or {}).get("level"),
        platforms_connected=sorted(data.get("platforms", [])),
        missing_fields=missing_profile_fields(p),
    )


def _render_summary(summary: dict, prefix: str = "") -> str:
    """dot-connect summaries are totals and counts only (never records), as flat or one-level nested key/value pairs."""
    lines = []
    for key, value in list(summary.items())[:40]:
        label = f"{prefix}{str(key).replace('_', ' ')}"
        if isinstance(value, dict):
            lines.append(_render_summary(value, prefix=f"{label}, "))
        elif isinstance(value, (str, int, float, bool)) or value is None:
            lines.append(f"- {label}: {'not known' if value is None else value}")
    return "\n".join(line for line in lines if line) or "No figures reported."


def _parse_time(value: str | None) -> datetime | None:
    if not value:
        return None
    try:
        return datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        return None
