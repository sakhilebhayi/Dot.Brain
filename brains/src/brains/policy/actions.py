"""The four action classes. Brains never executes anything itself: an approved action is a request to the owning
platform's own work receiver, which applies its own permissions. Restricted actions are refused outright."""

from __future__ import annotations

import re

from ..config import Settings
from ..schemas import ActionClass, ActionStatus, ModelProposedAction

# What each platform's Connect work receiver can create (InfoDot config/connect.php work_kinds, plus Tasks).
WORK_KINDS: dict[str, set[str]] = {
    "tasks": {"tasks", "task"},
    "projects": {"project", "marketing-campaign", "product-launch", "client-engagement", "lean-improvement", "works-package"},
    "docs": {"document", "meeting-notes", "board-memorandum", "safety-incident-report", "project-proposal"},
    "sheet": {"workbook", "cash-flow", "expense-tracker", "sales-tracker", "invoice-register", "financial-summary", "project-budget"},
    "forms": {"form", "customer-enquiry", "quotation-request", "client-satisfaction", "event-registration", "supplier-onboarding"},
    "hr": {"onboarding", "offboarding"},
    "finance": {"expense_claim", "invoice", "bill"},
}

# Never performed by Brains, whatever the platform offers. Matched on kind and title.
_RESTRICTED = re.compile(
    r"\b(pay|payment|payout|transfer|refund|approve|approval|subscription|billing|plan change|delete|remove|erase|"
    r"publish|post publicly|send (an? )?(email|newsletter|campaign)|permission|role|access rights|declaration|"
    r"tax return|submit .*return|vat return|sign contract)\b",
    re.I,
)
# Records that touch money or people: Brains may draft them, a person must create them in the platform.
_PREPARE_ONLY_PLATFORMS = {"finance", "hr"}


def classify(action: ModelProposedAction, settings: Settings) -> tuple[ActionClass, ActionStatus, str | None]:
    platform = action.platform.lower().strip()
    kind = action.kind.lower().strip()
    if _RESTRICTED.search(kind) or _RESTRICTED.search(action.title):
        return ActionClass.RESTRICTED, ActionStatus.REFUSED, "Brains never does this. You can do it yourself in the platform."
    if platform not in WORK_KINDS or kind not in WORK_KINDS[platform]:
        return ActionClass.RESTRICTED, ActionStatus.REFUSED, f"{platform} cannot receive '{kind}' from Brains."
    if platform in _PREPARE_ONLY_PLATFORMS:
        return ActionClass.PREPARE, ActionStatus.PREPARED, "Drafted only. Money and people records are created by a person."
    if platform in settings.executable_platforms:
        return ActionClass.CONFIRM_AND_EXECUTE, ActionStatus.PREPARED, "Ready. Nothing happens until you approve it."
    return ActionClass.PREPARE, ActionStatus.PREPARED, f"Drafted only. Sending work to {platform} is not switched on yet."
