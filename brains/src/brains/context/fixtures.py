"""Seeded test businesses. Used for development and the evaluation suite; never for real users."""

from __future__ import annotations

import json
from datetime import UTC, datetime
from importlib import resources

from ..schemas import BusinessContext, Goal, Maturity, Person, ProcessState, Source, Trust
from .base import BusinessNotFound, LoadedContext, missing_profile_fields


def _raw() -> dict:
    return json.loads(resources.files("brains.evals.scenarios").joinpath("businesses.json").read_text())


def load_fixtures() -> dict[str, dict]:
    return {b["company_uuid"]: b for b in _raw()["businesses"]}


def load_catalogue() -> list[dict]:
    return _raw()["catalogue"]


def catalogue_source(catalogue: list[dict], maturity: Maturity, as_of: datetime) -> Source | None:
    """The process templates that fit this business's maturity, with the platform that runs each step."""
    # InfoDot sends only the templates that fit the business (`fits`); the fixtures list the maturities each fits.
    fitting = [t for t in catalogue if t.get("fits") or maturity.value in t.get("for", [])]
    if not fitting:
        return None
    lines = []
    for t in fitting:
        lines.append(f"{t['name']} ({t['level']}):")
        lines += [f"  - {st['step']}" + (f" -> platform {st['platform']}" if st.get("platform") else "") + (f", kind {st['kind']}" if st.get("kind") else "")
                  for st in t["steps"]]
    return Source(id="infodot:catalogue", title="Process templates that fit this business", platform="infodot",
                  trust=Trust.ESTABLISHED, as_of=as_of, content="\n".join(lines))


class FixtureContext:
    def __init__(self, businesses: dict[str, dict] | None = None, down: set[str] | None = None) -> None:
        self.businesses = businesses if businesses is not None else load_fixtures()
        self.catalogue = load_catalogue()
        self.down = down or set()  # platforms to simulate as unreachable

    async def load(self, person: Person) -> LoadedContext:
        b = self.businesses.get(person.company_uuid)
        if b is None:
            raise BusinessNotFound(person.company_uuid)
        p = b["profile"]
        ctx = BusinessContext(
            company_uuid=b["company_uuid"],
            name=b["name"],
            industry=p.get("industry"),
            business_type=p.get("business_type"),
            size_band=p.get("size_band"),
            employee_count=p.get("employee_count"),
            stage=p.get("stage"),
            maturity=Maturity(b["maturity"]),
            objectives=p.get("objectives", []),
            challenges=p.get("challenges", []),
            offering=p.get("offering"),
            regions=p.get("regions", []),
            goals=[Goal(**g) for g in b.get("goals", [])],
            processes=[ProcessState(**x) for x in b.get("processes", [])],
            journey_level=b.get("journey_level"),
            platforms_connected=sorted(b.get("signals", {}).keys()),
            missing_fields=missing_profile_fields(p),
        )
        now = datetime.now(UTC)
        sources = [_profile_source(ctx, now)]
        if ctx.goals:
            sources.append(Source(id="infodot:goals", title="Business goals", platform="infodot", trust=Trust.ESTABLISHED, as_of=now,
                                  content="\n".join(f"- {g.title}" + (f" (target {g.target})" if g.target else "") + (f", progress: {g.progress}" if g.progress else "") for g in ctx.goals)))
        if ctx.processes:
            sources.append(Source(id="infodot:processes", title="Business processes", platform="infodot", trust=Trust.ESTABLISHED, as_of=now,
                                  content="\n".join(f"- {x.name}: {x.status}, {x.steps_done}/{x.steps_total} steps done" for x in ctx.processes)))
        catalogue = catalogue_source(self.catalogue, ctx.maturity, now)
        if catalogue:
            sources.append(catalogue)
        unavailable = []
        for platform, text in sorted(b.get("signals", {}).items()):
            if platform in self.down:
                unavailable.append(platform)
                continue
            sources.append(Source(id=f"{platform}:summary", title=f"{platform} summary", platform=platform, trust=Trust.REPORTED, as_of=now, content=text))
        return LoadedContext(ctx, sources, unavailable)


def _profile_source(ctx: BusinessContext, now: datetime) -> Source:
    lines = [f"Name: {ctx.name}"]
    for label, value in (("Industry", ctx.industry), ("Type", ctx.business_type), ("Stage", ctx.stage), ("Size", ctx.size_band),
                         ("Employees", ctx.employee_count), ("Offering", ctx.offering), ("Journey level", ctx.journey_level)):
        if value not in (None, ""):
            lines.append(f"{label}: {value}")
    if ctx.regions:
        lines.append("Regions: " + ", ".join(ctx.regions))
    if ctx.objectives:
        lines.append("Objectives: " + "; ".join(ctx.objectives))
    if ctx.challenges:
        lines.append("Challenges: " + "; ".join(ctx.challenges))
    return Source(id="infodot:profile", title="Business profile", platform="infodot", trust=Trust.ESTABLISHED, as_of=now, content="\n".join(lines))
