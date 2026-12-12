"""Brains as a Connect platform: obtains short-lived tokens from InfoDot to read context and send work.

Brains only ever reads or acts *for the person who asked*, through an on-behalf token for that person and company,
so each platform applies the person's own permissions. InfoDot issues one only when Brains shows the token InfoDot
gave it for that person (`subject_token`), so there is no background access to a business.
"""

from __future__ import annotations

import time

import httpx

from ..config import Settings
from ..schemas import Person

EXCHANGE = "urn:ietf:params:oauth:grant-type:token-exchange"


class ConnectError(Exception):
    pass


class ConnectClient:
    def __init__(self, settings: Settings, http: httpx.AsyncClient | None = None) -> None:
        self.settings = settings
        self.http = http or httpx.AsyncClient(timeout=10.0)
        self._cache: dict[tuple[str, str, str, str], tuple[str, float]] = {}

    async def on_behalf(self, person: Person, *, audience: str, scope: str) -> str:
        if not person.token:
            raise ConnectError("no token from the person to show InfoDot")
        person_uuid, company_uuid = person.uuid, person.company_uuid
        key = (person_uuid, company_uuid, audience, scope)
        cached = self._cache.get(key)
        if cached and cached[1] - time.monotonic() > 30:
            return cached[0]
        if self.settings.connect_secret is None:
            raise ConnectError("BRAINS_CONNECT_SECRET is not set")
        response = await self.http.post(
            f"{self.settings.connect_hub_url.rstrip('/')}/api/connect/v1/token",
            headers={"X-Dot-Platform": "brain", "Authorization": f"Bearer {self.settings.connect_secret.get_secret_value()}"},
            data={"grant_type": EXCHANGE, "audience": audience, "scope": scope, "subject": person_uuid, "company": company_uuid,
                  "subject_token": person.token},
        )
        if response.status_code != 200:
            raise ConnectError(f"token refused for {audience}: {response.status_code}")
        body = response.json()
        token = body["access_token"]
        self._cache[key] = (token, time.monotonic() + int(body.get("expires_in", 300)))
        return token

    def platform_url(self, platform: str) -> str:
        if platform == "infodot":
            return self.settings.connect_hub_url.rstrip("/")
        url = self.settings.platform_urls.get(platform)
        if not url:
            raise ConnectError(f"no address configured for {platform}")
        return url.rstrip("/")
