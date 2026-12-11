"""AI generation API, leaving legacy rule routes untouched."""

import logging
from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException

from .analysis import ErrorResponse, analysis_service
from .llm_service import LLMCallError, LLMService, LLMTimeoutError
from .test_case_generation import AIGenerateRequest, AIGenerateResponse
from .test_case_service import generate_ai_cases

logger = logging.getLogger(__name__)
router = APIRouter()


@router.post("/api/test-cases/ai-generate", response_model=AIGenerateResponse,
             responses={code: {"model": ErrorResponse} for code in (502, 503, 504)})
async def ai_generate(request: AIGenerateRequest, service: Annotated[LLMService, Depends(analysis_service)]) -> AIGenerateResponse:
    try:
        return await generate_ai_cases(request, service)
    except LLMTimeoutError as exc:
        logger.warning("AI case generation timed out")
        raise HTTPException(status_code=504, detail=str(exc)) from None
    except LLMCallError as exc:
        logger.warning("AI case generation failed (%s)", type(exc).__name__)
        raise HTTPException(status_code=502, detail=str(exc)) from None
