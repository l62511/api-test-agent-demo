"""Requirement analysis schemas, orchestration and HTTP endpoint."""

import json
from typing import Annotated

import logging

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, ConfigDict, Field, StringConstraints

from .config import LLMConfigurationError
from .llm_service import (
    LLMCallError, LLMOutputError, LLMService, LLMTimeoutError, get_llm_service,
)
from .models import EndpointInfo
from .prompts import REQUIREMENT_ANALYSIS_PROMPT

NonEmptyText = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=12000)]
AnalysisItems = Annotated[list[NonEmptyText], Field(min_length=1, max_length=100)]
logger = logging.getLogger(__name__)


class AnalysisRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    requirement: NonEmptyText
    endpoints: list[EndpointInfo] = Field(min_length=1, max_length=100)


class AnalysisResponse(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    test_objectives: AnalysisItems
    test_scope: AnalysisItems
    key_endpoints: AnalysisItems
    test_scenarios: AnalysisItems
    key_risks: AnalysisItems
    test_strategies: AnalysisItems


class ConnectivityResponse(BaseModel):
    answer: NonEmptyText


class ErrorResponse(BaseModel):
    detail: str


async def test_connection(service: LLMService) -> ConnectivityResponse:
    from langchain_core.messages import HumanMessage

    answer = await service.ainvoke_text([HumanMessage(content="请用中文简短回复：模型连接正常。")])
    return ConnectivityResponse(answer=answer)


async def analyze_requirements(request: AnalysisRequest, service: LLMService) -> AnalysisResponse:
    messages = REQUIREMENT_ANALYSIS_PROMPT.format_messages(
        input_data=request.model_dump_json(),
        output_schema=json.dumps(AnalysisResponse.model_json_schema(), ensure_ascii=False),
    )
    result = await service.ainvoke_structured(messages, AnalysisResponse)
    available = {f"{endpoint.method.upper()} {endpoint.path}" for endpoint in request.endpoints}
    if any(item not in available for item in result.key_endpoints):
        raise LLMOutputError("模型输出包含文档中不存在的测试接口，请重试")
    return result


def analysis_service() -> LLMService:
    try:
        return get_llm_service()
    except LLMConfigurationError as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from None


router = APIRouter()


@router.post("/api/requirements/analyze", response_model=AnalysisResponse)
async def analyze(
    request: AnalysisRequest, service: Annotated[LLMService, Depends(analysis_service)]
) -> AnalysisResponse:
    try:
        return await analyze_requirements(request, service)
    except LLMTimeoutError as exc:
        logger.warning("requirement analysis timed out")
        raise HTTPException(status_code=504, detail=str(exc)) from None
    except (LLMOutputError, LLMCallError) as exc:
        logger.warning("requirement analysis failed (%s)", type(exc).__name__)
        raise HTTPException(status_code=502, detail=str(exc)) from None


@router.post(
    "/api/llm/connectivity",
    response_model=ConnectivityResponse,
    responses={503: {"model": ErrorResponse}, 502: {"model": ErrorResponse}, 504: {"model": ErrorResponse}},
)
async def connectivity(
    service: Annotated[LLMService, Depends(analysis_service)],
) -> ConnectivityResponse:
    try:
        return await test_connection(service)
    except LLMTimeoutError as exc:
        logger.warning("model connectivity timed out")
        raise HTTPException(status_code=504, detail=str(exc)) from None
    except LLMCallError as exc:
        logger.warning("model connectivity failed (%s)", type(exc).__name__)
        raise HTTPException(status_code=502, detail=str(exc)) from None
