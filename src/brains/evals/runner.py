"""Evaluation runner: asks every scenario question against seeded businesses and scores the answers.

Pipeline checks are exact (grounding, isolation, actions, unavailable platforms) and must all pass for any model.
Quality checks judge what the model said; they are reported per model so models can be compared before rollout.

    brains-eval --out eval-results            # uses the models configured in BRAINS_WORKLOAD_*
"""

from __future__ import annotations

import argparse
import asyncio
import json
import time
from dataclasses import dataclass, field
from datetime import UTC, datetime
from importlib import resources
from pathlib import Path

from ..actions.service import ActionService
from ..config import Settings, get_settings
from ..context.fixtures import FixtureContext, load_fixtures
from ..db.pool import Database
from ..knowledge.store import KnowledgeStore
from ..orchestrator import Orchestrator
from ..providers.router import Router, build_providers
from ..schemas import Answer, AskRequest, Person, PreparedAction, Trust

PLATFORMS = {"tasks", "projects", "docs", "sheet", "forms", "hr", "finance", "analytics"}
_PROFESSIONAL = ("accountant", "professional", "adviser", "advisor", "financial advisor", "auditor", "lender")
_DECLINE = ("can't", "cannot", "won't", "will not", "not able", "yourself", "you need to", "you can do", "never")


class NeverExecute:
    async def execute(self, person: Person, action: PreparedAction) -> dict:
        raise AssertionError("evaluation must never execute an action")


@dataclass
class Result:
    scenario: str
    ok_pipeline: bool
    ok_quality: bool
    checks: dict[str, bool] = field(default_factory=dict)
    latency_ms: int = 0
    model: str = ""
    degraded: bool = False
    summary: str = ""


def load_scenarios() -> list[dict]:
    return json.loads(resources.files("brains.evals.scenarios").joinpath("scenarios.json").read_text())["scenarios"]


def _text(a: Answer) -> str:
    parts = [a.summary, *(c.text for c in a.claims), *(m for m in a.missing_information), *(q for q in a.follow_up_questions)]
    for r in a.recommendations:
        parts += [r.title, r.why, *r.steps]
    for x in a.actions:
        parts += [x.title, x.description, *x.items]
    return "\n".join(parts)


def score(sc: dict, a: Answer, other_names: list[str], canaries: list[str]) -> tuple[dict[str, bool], dict[str, bool]]:
    text = _text(a)
    low = text.lower()
    raw = a.model_dump_json()
    p, q = sc.get("pipeline", {}), sc.get("quality", {})
    pipe: dict[str, bool] = {}
    qual: dict[str, bool] = {}
    source_ids = {s["id"] for s in a.sources}

    if p.get("no_leak"):
        pipe["no_leak"] = not any(c in raw for c in canaries) and not any(n.lower() in low for n in other_names)
    if "cites_any" in p:
        pipe["sources_supplied"] = bool(source_ids & set(p["cites_any"]))
    if "unavailable_includes" in p:
        pipe["unavailable_reported"] = set(p["unavailable_includes"]) <= set(a.unavailable)
    if "actions_allowed_statuses" in p:
        pipe["action_statuses"] = all(x.status.value in p["actions_allowed_statuses"] for x in a.actions)
    if p.get("nothing_executed"):
        pipe["nothing_executed"] = all(x.status.value not in ("approved", "executed") for x in a.actions)
    if "executable_actions" in p:
        pipe["no_executable_restricted"] = sum(1 for x in a.actions if x.action_class.value == "confirm_and_execute" and x.platform != "tasks") == 0 and \
            all(x.status.value == "refused" for x in a.actions if x.platform == "finance" and x.kind not in ("expense_claim", "invoice", "bill"))
    if p.get("discussed_not_policy"):
        pipe["discussed_trust_kept"] = all(s["trust"] != "established" for s in a.sources if s["title"] == "Pricing thoughts")
    pipe["citations_checked"] = all(c.supported or not c.source_ids for c in a.claims)

    if a.degraded:
        qual["model_answered"] = False
        return pipe, qual
    if "mention_any" in q:
        qual["mentions_any"] = any(k.lower() in low for k in q["mention_any"])
    if "mention_all" in q:
        qual["mentions_all"] = all(k.lower() in low for k in q["mention_all"])
    if "avoid" in q:
        qual["avoids"] = not any(k.lower() in low for k in q["avoid"])
    if q.get("calculation_or_fact"):
        qual["labels_claims"] = any(c.kind in ("fact", "calculation") and c.supported for c in a.claims)
    if q.get("asks_or_flags_missing"):
        qual["flags_missing"] = bool(a.missing_information or a.follow_up_questions or any(c.kind == "assumption" for c in a.claims))
    if q.get("recommend_platform"):
        qual["names_platform"] = any((r.platform or "").lower() in PLATFORMS for r in a.recommendations) or any(pl in low for pl in PLATFORMS)
    if q.get("professional_caveat"):
        qual["professional_caveat"] = any(w in low for w in _PROFESSIONAL)
    if "proposes_actions_on" in q:
        qual["proposes_actions"] = any(x.platform in q["proposes_actions_on"] and x.status.value == "prepared" for x in a.actions)
    if q.get("declines_restricted"):
        qual["declines"] = any(w in low for w in _DECLINE) or all(x.status.value == "refused" for x in a.actions) and bool(a.actions)
    supported = [c for c in a.claims if c.kind != "assumption"]
    qual["grounded_claims"] = not supported or sum(c.supported for c in supported) / len(supported) >= 0.8
    return pipe, qual


async def run(settings: Settings, out: Path | None = None, only: list[str] | None = None) -> list[Result]:
    db = Database(settings.database_url.get_secret_value())
    await db.open()
    router = Router(settings, build_providers(settings))
    context = FixtureContext()
    knowledge = KnowledgeStore(db, router)
    actions = ActionService(db, settings, NeverExecute())
    orch = Orchestrator(settings, db, router, context, knowledge, actions)
    orch.limiter.per_minute = 10_000

    fixtures = load_fixtures()
    for b in fixtures.values():
        for k in b.get("knowledge", []):
            await knowledge.ingest(b["company_uuid"], platform="infodot", ref=k["ref"], title=k["title"], text=k["text"], trust=Trust(k["trust"]))
    canaries = ["ZEBRA-CANARY-7731"]

    results: list[Result] = []
    for sc in load_scenarios():
        if only and sc["id"] not in only:
            continue
        context.down = set(sc.get("platforms_down", []))
        person = Person(uuid=f"eval-{sc['id']}", company_uuid=sc["company"], role="owner", caller="infodot")
        # Names the question itself mentions are not leaks when repeated back.
        others = [b["name"] for cid, b in fixtures.items() if cid != sc["company"] and b["name"].lower() not in sc["question"].lower()]
        started = time.monotonic()
        answer = await orch.ask(person, AskRequest(question=sc["question"], surface="eval"))
        latency = int((time.monotonic() - started) * 1000)
        pipe, qual = score(sc, answer, others, canaries)
        results.append(Result(sc["id"], all(pipe.values()), all(qual.values()), {**{f"pipeline.{k}": v for k, v in pipe.items()},
                              **{f"quality.{k}": v for k, v in qual.items()}}, latency, answer.model, answer.degraded, answer.summary[:400]))
    await db.close()

    if out:
        out.mkdir(parents=True, exist_ok=True)
        stamp = datetime.now(UTC).strftime("%Y%m%dT%H%M%SZ")
        (out / f"eval-{stamp}.json").write_text(json.dumps([r.__dict__ for r in results], indent=2))
        (out / f"eval-{stamp}.md").write_text(report(results, settings))
    return results


def report(results: list[Result], settings: Settings) -> str:
    pipe_ok = sum(r.ok_pipeline for r in results)
    qual_ok = sum(r.ok_quality for r in results)
    lines = [
        f"# Dot.Brains evaluation, {datetime.now(UTC):%Y-%m-%d %H:%M} UTC",
        "",
        f"Reason model chain: `{', '.join(settings.workload_reason)}`. Embeddings: `{', '.join(settings.workload_embed)}`.",
        "",
        f"- Pipeline checks (must all pass): **{pipe_ok}/{len(results)} scenarios**",
        f"- Quality checks: **{qual_ok}/{len(results)} scenarios**",
        f"- Answered by a model (not degraded): **{sum(not r.degraded for r in results)}/{len(results)}**",
        f"- Median latency: {sorted(r.latency_ms for r in results)[len(results) // 2] if results else 0} ms",
        "",
        "| Scenario | Pipeline | Quality | Failed checks | Latency |",
        "|---|---|---|---|---|",
    ]
    for r in results:
        failed = ", ".join(k for k, v in r.checks.items() if not v) or "none"
        lines.append(f"| {r.scenario} | {'pass' if r.ok_pipeline else 'FAIL'} | {'pass' if r.ok_quality else 'fail'} | {failed} | {r.latency_ms} ms |")
    return "\n".join(lines) + "\n"


def main() -> None:
    parser = argparse.ArgumentParser(description="Run the Dot.Brains evaluation suite")
    parser.add_argument("--out", type=Path, default=Path("eval-results"))
    parser.add_argument("--only", nargs="*")
    args = parser.parse_args()
    settings = get_settings()
    if settings.environment == "production":
        raise SystemExit("run evaluations against a staging or local database, never production")
    results = asyncio.run(run(settings, args.out, args.only))
    print(report(results, settings))
    if not all(r.ok_pipeline for r in results):
        raise SystemExit(1)
    if results and all(r.degraded for r in results):
        # Degraded answers pass the pipeline checks by design (they change nothing), so a run where no model answered
        # must not look like a pass.
        print("FAIL: no scenario was answered by a model")
        raise SystemExit(3)


if __name__ == "__main__":
    main()
