"""Prepared actions: stored, shown to the person, executed only after that person (or a company owner or admin)
approves, and only on platforms switched on for execution. Every step is written to the ledger."""

from __future__ import annotations

import json
import logging
import uuid
from typing import Any, Protocol

import httpx

from ..config import Settings
from ..context.connect import ConnectClient, ConnectError
from ..db.pool import Database
from ..policy import actions as action_policy
from ..schemas import ActionClass, ActionStatus, ModelProposedAction, Person, PreparedAction
from . import ledger

log = logging.getLogger("brains.actions")
MAX_ACTIONS_PER_ANSWER = 5
_MANAGERS = {"owner", "admin", "administrator"}


class ActionError(Exception):
    def __init__(self, message: str, status: int = 409) -> None:
        super().__init__(message)
        self.status = status


class Executor(Protocol):
    async def execute(self, person: Person, action: PreparedAction) -> dict[str, Any]: ...


class ConnectWorkExecutor:
    """Sends an approved action to the owning platform's Connect work receiver, as the person who approved it."""

    def __init__(self, connect: ConnectClient) -> None:
        self.connect = connect

    async def execute(self, person: Person, action: PreparedAction) -> dict[str, Any]:
        token = await self.connect.on_behalf(person_uuid=person.uuid, company_uuid=person.company_uuid, audience=action.platform, scope="work.create")
        body = {
            "source": f"brain:action:{action.id}",
            "title": action.title[:255],
            "instructions": action.description[:5000] or None,
            "checklist": [i[:255] for i in action.items[:50]],
            "context": "Prepared by Dot.Brains and approved by you",
        }
        response = await self.connect.http.post(
            f"{self.connect.platform_url(action.platform)}/api/connect/v1/work",
            headers={"Authorization": f"Bearer {token}", "Accept": "application/json"},
            json=body,
        )
        if response.status_code != 201:
            raise ConnectError(f"{action.platform} refused the work: {response.status_code}")
        return response.json()


class ActionService:
    def __init__(self, db: Database, settings: Settings, executor: Executor) -> None:
        self.db = db
        self.settings = settings
        self.executor = executor

    async def prepare(self, person: Person, request_id: str, proposed: list[ModelProposedAction]) -> list[PreparedAction]:
        prepared: list[PreparedAction] = []
        async with self.db.tenant(person.company_uuid) as conn:
            for p in proposed[:MAX_ACTIONS_PER_ANSWER]:
                cls, status, reason = action_policy.classify(p, self.settings)
                action = PreparedAction(
                    id=str(uuid.uuid4()), platform=p.platform.lower().strip(), kind=p.kind.lower().strip(), title=p.title[:255],
                    description=p.description[:5000], items=[i[:255] for i in p.items[:50]], action_class=cls, status=status, reason=reason,
                )
                await conn.execute(
                    """INSERT INTO actions (id, company_uuid, person_uuid, request_id, platform, kind, title, description, items,
                       action_class, status, reason) VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s)""",
                    (action.id, person.company_uuid, person.uuid, request_id, action.platform, action.kind, action.title,
                     action.description, json.dumps(action.items), cls.value, status.value, reason),
                )
                await ledger.append(conn, person.company_uuid, f"action.{status.value}", action.id, f"brains:for:{person.uuid}",
                                    {"request_id": request_id, "platform": action.platform, "kind": action.kind, "class": cls.value, "title": action.title})
                prepared.append(action)
        return prepared

    async def get(self, person: Person, action_id: str) -> PreparedAction:
        async with self.db.tenant(person.company_uuid) as conn:
            return await self._load(conn, action_id)

    async def decide(self, person: Person, action_id: str, *, approve: bool) -> PreparedAction:
        async with self.db.tenant(person.company_uuid) as conn:
            cur = await conn.execute("SELECT person_uuid FROM actions WHERE id = %s FOR UPDATE", (action_id,))
            row = await cur.fetchone()
            if row is None:
                raise ActionError("not found", 404)
            if row["person_uuid"] != person.uuid and person.role.lower() not in _MANAGERS:
                raise ActionError("only the person who asked, or a company owner or administrator, can decide", 403)
            action = await self._load(conn, action_id)
            if action.status is not ActionStatus.PREPARED:
                raise ActionError(f"already {action.status.value}")
            if not approve:
                await self._set(conn, person, action, ActionStatus.REJECTED, None)
                return action.model_copy(update={"status": ActionStatus.REJECTED})
            if action.action_class is not ActionClass.CONFIRM_AND_EXECUTE or action.platform not in self.settings.executable_platforms:
                raise ActionError("this action can only be prepared; create it yourself in the platform", 422)
            await self._set(conn, person, action, ActionStatus.APPROVED, None)

        # Execute outside the transaction: a slow platform must not hold row locks.
        try:
            result = await self.executor.execute(person, action)
            status, payload = ActionStatus.EXECUTED, result
        except (ConnectError, httpx.HTTPError) as exc:
            log.warning("action failed", extra={"action": action_id, "error": str(exc)})
            status, payload = ActionStatus.FAILED, {"error": str(exc)}
        async with self.db.tenant(person.company_uuid) as conn:
            await self._set(conn, person, action, status, payload)
        return action.model_copy(update={"status": status})

    async def _load(self, conn, action_id: str) -> PreparedAction:
        try:
            uuid.UUID(action_id)
        except ValueError:
            raise ActionError("not found", 404)
        cur = await conn.execute("SELECT * FROM actions WHERE id = %s", (action_id,))
        r = await cur.fetchone()
        if r is None:  # also the answer for another business's action: RLS hides it
            raise ActionError("not found", 404)
        return PreparedAction(id=str(r["id"]), platform=r["platform"], kind=r["kind"], title=r["title"], description=r["description"],
                              items=r["items"], action_class=ActionClass(r["action_class"]), status=ActionStatus(r["status"]), reason=r["reason"])

    async def _set(self, conn, person: Person, action: PreparedAction, status: ActionStatus, result: dict | None) -> None:
        await conn.execute("UPDATE actions SET status = %s, result = %s, updated_at = now() WHERE id = %s",
                           (status.value, json.dumps(result) if result is not None else None, action.id))
        await ledger.append(conn, person.company_uuid, f"action.{status.value}", action.id, f"person:{person.uuid}",
                            {"platform": action.platform, "kind": action.kind, "result": result})
