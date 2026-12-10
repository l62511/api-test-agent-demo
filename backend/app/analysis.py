"""Requirement analysis schemas, orchestration and HTTP endpoint."""

import json
from typing import Annotated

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


class AnalysisRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    requirement: NonEmptyText
    endpoints: list[EndpointInfo] = Field(min_length=1, max_length=100)


class AnalysisResponse(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    test_objectives: AnalysisItems
    test_scope: AnalysisItems
    key_risks: AnalysisItems
    test_strategies: AnalysisItems


async def analyze_requirements(request: AnalysisRequest, service: LLMService) -> AnalysisResponse:
    messages = REQUIREMENT_ANALYSIS_PROMPT.format_messages(
        input_data=request.model_dump_json(),
        output_schema=json.dumps(AnalysisResponse.model_json_schema(), ensure_ascii=False),
    )
    return await service.ainvoke_structured(messages, AnalysisResponse)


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
        raise HTTPException(status_code=504, detail=str(exc)) from None
    except (LLMOutputError, LLMCallError) as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from None
