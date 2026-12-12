"""Caller authentication: InfoDot Connect tokens, verified offline against InfoDot's published keys.

A Connect token (RS256, typ at+jwt, 300 s) names the calling platform (azp), the receiver (aud = "brain"), the
scopes, and for on-behalf tokens the person (sub), the company and the person's role in it. Brains answers only
on-behalf tokens for /v1/ask and /v1/actions: every answer belongs to one person in one business.
"""

from __future__ import annotations

import logging
import time
from dataclasses import dataclass

import httpx
import jwt
from fastapi import HTTPException, Request, status

from ..config import Settings
from ..schemas import Person

log = logging.getLogger("brains.auth")


@dataclass
class _KeyCache:
    keys: dict[str, object]
    fetched_at: float


class ConnectVerifier:
    def __init__(self, settings: Settings, http: httpx.AsyncClient | None = None) -> None:
        self.settings = settings
        self._http = http or httpx.AsyncClient(timeout=10.0)
        self._cache: _KeyCache | None = None
        self._static_keys: dict[str, object] | None = None

    def use_static_keys(self, keys: dict[str, object]) -> None:
        """Tests and offline development: verify against given public keys instead of fetching JWKS."""
        self._static_keys = keys

    async def _keys(self, refresh: bool = False) -> dict[str, object]:
        if self._static_keys is not None:
            return self._static_keys
        if self._cache and not refresh and time.monotonic() - self._cache.fetched_at < 3600:
            return self._cache.keys
        response = await self._http.get(self.settings.connect_jwks_url)
        response.raise_for_status()
        keys = {}
        for jwk in response.json().get("keys", []):
            if jwk.get("kty") == "RSA" and jwk.get("kid"):
                keys[jwk["kid"]] = jwt.algorithms.RSAAlgorithm.from_jwk(jwk)
        self._cache = _KeyCache(keys, time.monotonic())
        return keys

    async def verify_service(self, token: str, *, need_scope: str) -> str:
        """A platform acting as itself (no person). Returns the platform key."""
        claims = await self._claims(token)
        caller = claims.get("azp")
        allowed = self.settings.connect_callers.get(caller)
        scopes = set(str(claims.get("scope", "")).split())
        if allowed is None or need_scope not in scopes or need_scope not in allowed:
            raise _deny("caller or scope not allowed", code=status.HTTP_403_FORBIDDEN)
        if claims.get("use") != "service" or claims.get("sub") != f"platform:{caller}":
            raise _deny("a service token is required", code=status.HTTP_403_FORBIDDEN)
        return str(caller)

    async def verify(self, token: str, *, need_scope: str) -> Person:
        claims = await self._claims(token)
        caller = claims.get("azp")
        allowed = self.settings.connect_callers.get(caller)
        if allowed is None:
            raise _deny("caller not allowed", code=status.HTTP_403_FORBIDDEN)
        scopes = set(str(claims.get("scope", "")).split())
        if need_scope not in scopes or need_scope not in allowed:
            raise _deny("missing scope", code=status.HTTP_403_FORBIDDEN)
        if claims.get("use") != "on_behalf" or not claims.get("company"):
            raise _deny("a person and company are required", code=status.HTTP_403_FORBIDDEN)
        return Person(
            uuid=str(claims["sub"]),
            company_uuid=str(claims["company"]),
            role=str(claims.get("role") or "member"),
            caller=str(caller),
            token=token,
        )

    async def _claims(self, token: str) -> dict:
        try:
            header = jwt.get_unverified_header(token)
        except jwt.PyJWTError:
            raise _deny("malformed token")
        if header.get("alg") != "RS256":
            raise _deny("unexpected algorithm")
        kid = header.get("kid")
        keys = await self._keys()
        if kid not in keys:
            keys = await self._keys(refresh=True)  # key rotation
        key = keys.get(kid)
        if key is None:
            raise _deny("unknown signing key")
        try:
            claims = jwt.decode(
                token,
                key=key,
                algorithms=["RS256"],
                audience=self.settings.connect_audience,
                issuer=self.settings.connect_issuer,
                options={"require": ["exp", "iat", "sub", "aud", "iss", "azp"]},
                leeway=30,
            )
        except jwt.PyJWTError:
            raise _deny("token rejected")
        return claims


def _deny(reason: str, code: int = status.HTTP_401_UNAUTHORIZED) -> HTTPException:
    # The reason is logged; the response stays generic so callers learn nothing about which check failed.
    log.warning("request refused", extra={"reason": reason, "status": code})
    return HTTPException(status_code=code, detail="not authorised")


def bearer(request: Request) -> str:
    value = request.headers.get("authorization", "")
    if not value.lower().startswith("bearer ") or len(value) < 20:
        raise _deny("no bearer token")
    return value[7:].strip()
