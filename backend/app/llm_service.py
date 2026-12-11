"""Small ChatModel adapter; no provider response is trusted without validation."""

import asyncio
from typing import TypeVar

from langchain_core.language_models.chat_models import BaseChatModel
from langchain_core.messages import BaseMessage
from langchain_openai import ChatOpenAI
from openai import APITimeoutError
from pydantic import BaseModel, ValidationError

from .config import LLMConfigurationError, LLMSettings, load_llm_settings

OutputModel = TypeVar("OutputModel", bound=BaseModel)


class LLMCallError(Exception):
    pass


class LLMTimeoutError(LLMCallError):
    pass


class LLMOutputError(LLMCallError):
    pass


def create_chat_model(settings: LLMSettings) -> BaseChatModel:
    try:
        return ChatOpenAI(
            api_key=settings.api_key,
            base_url=str(settings.base_url),
            model=settings.model,
            timeout=settings.timeout_seconds,
            max_retries=0,
        )
    except Exception:
        raise LLMConfigurationError("模型初始化失败，请检查 LLM 配置") from None


class LLMService:
    def __init__(self, model: BaseChatModel, timeout_seconds: float = 60):
        self.model = model
        self.timeout_seconds = timeout_seconds

    async def ainvoke_text(self, messages: list[BaseMessage]) -> str:
        response = await self._invoke(messages)
        if not isinstance(response.content, str) or not response.content.strip():
            raise LLMOutputError("模型未返回有效文本")
        return response.content.strip()

    async def ainvoke_structured(
        self, messages: list[BaseMessage], output_model: type[OutputModel]
    ) -> OutputModel:
        response = await self._invoke(messages)
        try:
            # Strict JSON only: do not repair truncated JSON or silently fill fields.
            if not isinstance(response.content, str):
                raise ValueError("Expected a JSON string")
            return output_model.model_validate_json(response.content, strict=True)
        except (ValidationError, ValueError, TypeError):
            raise LLMOutputError("模型输出未通过结构化校验，请重试") from None

    async def _invoke(self, messages: list[BaseMessage]):
        try:
            return await asyncio.wait_for(
                self.model.ainvoke(messages), timeout=self.timeout_seconds
            )
        except (TimeoutError, asyncio.TimeoutError, APITimeoutError):
            raise LLMTimeoutError("模型调用超时，请稍后重试") from None
        except Exception:
            raise LLMCallError("模型服务调用失败，请检查服务状态和模型配置") from None


def get_llm_service() -> LLMService:
    settings = load_llm_settings()
    return LLMService(create_chat_model(settings), settings.timeout_seconds)
