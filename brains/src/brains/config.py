"""Environment-based configuration. Every setting is read from BRAINS_* variables (or a .env file).

Nothing secret has a default. A missing secret fails at start-up, not at first use.
"""

from __future__ import annotations

from functools import lru_cache
from typing import Literal

from pydantic import Field, SecretStr
from pydantic_settings import BaseSettings, SettingsConfigDict

ProviderName = Literal["ollama", "anthropic", "mock"]


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_prefix="BRAINS_", env_file=".env", extra="ignore")

    environment: Literal["production", "staging", "local", "test"] = "local"

    # Database (PostgreSQL with pgvector). The app connects as a non-owner role so row-level security applies.
    database_url: SecretStr = SecretStr("postgresql://brains_app@localhost:5432/brains")

    # Identity: Brains verifies InfoDot Connect tokens (RS256 JWTs) offline against InfoDot's JWKS.
    connect_issuer: str = "https://infodot.co.za"
    connect_jwks_url: str = "https://infodot.co.za/oauth/jwks"
    connect_audience: str = "brain"
    # Platforms that may call Brains, and which scopes each may use.
    connect_callers: dict[str, list[str]] = Field(
        default_factory=lambda: {"infodot": ["brain.ask", "brain.actions", "brain.knowledge"]}
    )
    # Static bearer for the dot-guardian/v1 health endpoint (Guardian polls it like any platform).
    guardian_token: SecretStr | None = None

    # Outbound: Brains obtains its own Connect tokens from InfoDot to read platform data and send work.
    connect_hub_url: str = "https://infodot.co.za"
    connect_secret: SecretStr | None = None
    # Platform base URLs, keyed by Connect platform key.
    platform_urls: dict[str, str] = Field(default_factory=dict)
    # Source of business context: "infodot" (live contract) or "fixtures" (seeded test businesses only).
    context_source: Literal["infodot", "fixtures"] = "fixtures"

    # Models. Each workload names a chain of "provider:model" entries tried in order.
    workload_classify: list[str] = Field(default_factory=lambda: ["ollama:qwen3:4b"])
    workload_reason: list[str] = Field(default_factory=lambda: ["ollama:qwen3:8b"])
    workload_extract: list[str] = Field(default_factory=lambda: ["ollama:qwen3:8b"])
    workload_embed: list[str] = Field(default_factory=lambda: ["ollama:bge-m3"])
    embedding_dimensions: int = 1024

    ollama_url: str = "http://localhost:11434"
    ollama_num_ctx: int = 16384
    ollama_timeout_seconds: float = 300.0
    anthropic_api_key: SecretStr | None = None

    # Data policy: may business data leave our server? Off by default. When off, providers that send data
    # elsewhere (anthropic) are skipped for any request carrying business data.
    allow_external_providers: bool = False
    # Data classes never sent to an external provider even when external providers are allowed.
    external_blocked_classes: list[str] = Field(
        default_factory=lambda: ["identity_number", "bank_account", "card_number", "hr_personal"]
    )

    # Actions: platforms where an approved action may be executed. Everything else stops at "prepared".
    executable_platforms: list[str] = Field(default_factory=lambda: ["tasks"])

    # Limits
    # Browser origins that may call /v1 directly (InfoDot's ask screen). Bearer tokens only, never cookies.
    cors_origins: list[str] = Field(default_factory=list)

    max_question_chars: int = 4000
    requests_per_person_per_minute: int = 20
    daily_token_budget_per_business: int = 400_000
    conversation_retention_days: int = 180


@lru_cache
def get_settings() -> Settings:
    return Settings()
