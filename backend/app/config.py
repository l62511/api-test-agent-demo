"""Read LLM configuration only when the analysis capability is requested."""

import os
from pathlib import Path

from dotenv import dotenv_values
from pydantic import AnyHttpUrl, BaseModel, Field, SecretStr, ValidationError, field_validator

ENV_FILE = Path(__file__).resolve().parents[1] / ".env"


class LLMConfigurationError(Exception):
    """Missing or invalid local model configuration."""


class LLMSettings(BaseModel):
    api_key: SecretStr
    base_url: AnyHttpUrl
    model: str = Field(min_length=1)
    timeout_seconds: float = Field(default=60, gt=0, le=300, allow_inf_nan=False)

    @field_validator("api_key")
    @classmethod
    def require_key(cls, value: SecretStr) -> SecretStr:
        if not value.get_secret_value().strip():
            raise ValueError("API key is required")
        return value

    @field_validator("model", mode="before")
    @classmethod
    def strip_model(cls, value: str) -> str:
        return value.strip()

    @field_validator("base_url")
    @classmethod
    def require_plain_url(cls, value: AnyHttpUrl) -> AnyHttpUrl:
        if value.username or value.password or value.query or value.fragment:
            raise ValueError("Base URL must not contain credentials, query or fragment")
        return value


def load_llm_settings() -> LLMSettings:
    # Environment wins over backend/.env, independent of the launch directory.
    values = {**dotenv_values(ENV_FILE), **os.environ}
    try:
        return LLMSettings(
            api_key=values.get("LLM_API_KEY") or "",
            base_url=values.get("LLM_BASE_URL") or "",
            model=values.get("LLM_MODEL") or "",
            timeout_seconds=values.get("LLM_TIMEOUT_SECONDS", "60"),
        )
    except ValidationError:
        # Never include Pydantic's input values (which may contain credentials).
        raise LLMConfigurationError(
            "请配置有效的 LLM_API_KEY、LLM_BASE_URL、LLM_MODEL 和 LLM_TIMEOUT_SECONDS"
        ) from None
