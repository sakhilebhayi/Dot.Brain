"""Domain types shared by every layer. Pydantic models; anything a model returns is validated against these."""

from __future__ import annotations

from datetime import datetime
from enum import StrEnum
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field


class Strict(BaseModel):
    model_config = ConfigDict(extra="forbid")


class Trust(StrEnum):
    """How far a piece of information can be relied on. Shown to users next to every claim."""

    ESTABLISHED = "established"  # the business officially adopted it (adopted process, verified solution, published doc)
    REPORTED = "reported"  # live figures reported by the platform that owns them
    DISCUSSED = "discussed"  # said in conversation or a draft; never treated as policy
    EXTERNAL = "external"  # outside source, quoted with its origin
    DERIVED = "derived"  # computed by Brains from other sources


class Maturity(StrEnum):
    IDEA = "idea"
    REGISTERED = "registered"
    SMALL = "small"
    GROWING = "growing"
    ESTABLISHED = "established"
    LARGE = "large"


class Source(Strict):
    id: str  # stable within one answer, e.g. "infodot:profile", "tasks:summary", "kb:3f2a…"
    title: str
    platform: str
    trust: Trust
    as_of: datetime | None = None
    content: str  # the text the model sees, fenced as data


class Goal(Strict):
    title: str
    target: str | None = None
    progress: str | None = None
    due: str | None = None


class ProcessState(Strict):
    name: str
    status: Literal["adopted", "running", "draft", "todo", "not_for_us"]
    level: str | None = None
    steps_done: int = 0
    steps_total: int = 0


class BusinessContext(Strict):
    company_uuid: str
    name: str
    industry: str | None = None
    business_type: str | None = None
    size_band: str | None = None
    employee_count: int | None = None
    stage: str | None = None
    maturity: Maturity
    objectives: list[str] = []
    challenges: list[str] = []
    offering: str | None = None
    regions: list[str] = []
    goals: list[Goal] = []
    processes: list[ProcessState] = []
    journey_level: str | None = None
    platforms_connected: list[str] = []
    missing_fields: list[str] = []


class Person(Strict):
    uuid: str
    company_uuid: str
    role: str  # owner, admin, member … as InfoDot reports it
    caller: str  # platform that sent the request
    token: str | None = Field(default=None, repr=False)  # the caller's on-behalf token, for exchange


# ---- What the reasoning model must return (validated; anything else is rejected) ----

ClaimKind = Literal["fact", "calculation", "estimate", "assumption"]


class ModelClaim(Strict):
    text: str
    kind: ClaimKind
    source_ids: list[str]


class ModelRecommendation(Strict):
    title: str
    why: str
    steps: list[str]
    platform: str | None
    source_ids: list[str]


class ModelProposedAction(Strict):
    platform: str
    kind: str
    title: str
    description: str
    items: list[str]


class ModelAnswer(Strict):
    summary: str
    claims: list[ModelClaim]
    recommendations: list[ModelRecommendation]
    missing_information: list[str]
    follow_up_questions: list[str]
    proposed_actions: list[ModelProposedAction]


# ---- What Brains returns to platforms ----


class ActionClass(StrEnum):
    READ_ONLY = "read_only"
    PREPARE = "prepare"
    CONFIRM_AND_EXECUTE = "confirm_and_execute"
    RESTRICTED = "restricted"


class ActionStatus(StrEnum):
    PREPARED = "prepared"
    APPROVED = "approved"
    REJECTED = "rejected"
    EXECUTED = "executed"
    FAILED = "failed"
    REFUSED = "refused"  # restricted by policy; never executable


class PreparedAction(Strict):
    id: str
    platform: str
    kind: str
    title: str
    description: str
    items: list[str]
    action_class: ActionClass
    status: ActionStatus
    reason: str | None = None  # why it is restricted or only prepared


class AnsweredClaim(Strict):
    text: str
    kind: ClaimKind
    source_ids: list[str]
    supported: bool  # False when the model cited nothing real; shown as unverified


class Answer(Strict):
    request_id: str
    summary: str
    claims: list[AnsweredClaim]
    recommendations: list[ModelRecommendation]
    missing_information: list[str]
    follow_up_questions: list[str]
    actions: list[PreparedAction]
    sources: list[dict]  # id, title, platform, trust, as_of (content is not echoed back)
    unavailable: list[str]  # sources that could not be reached; the answer says so
    model: str
    degraded: bool = False  # True when no model was reachable and the answer is a safe fallback
    conversation_id: str | None = None


class AskRequest(Strict):
    question: str = Field(min_length=1)
    conversation_id: str | None = None
    surface: str | None = None  # where the person asked, e.g. "infodot.desk", "tasks.board"
