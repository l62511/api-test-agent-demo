"""Backend-controlled orchestration, independent of model-native tool calling."""

import json
import logging

from .analysis import AnalysisRequest, analyze_requirements
from .llm_service import LLMService
from .models import EndpointInfo
from .prompts import AI_CASE_GENERATION_PROMPT
from .test_case_generation import AICaseOutput, AIGenerateRequest, AIGenerateResponse, CaseCandidate, ValidationSummary
from .tools import deduplicate_test_cases_tool, generate_rule_cases_tool, query_openapi_endpoints_tool, validate_test_cases_tool

logger = logging.getLogger(__name__)


async def generate_ai_cases(request: AIGenerateRequest, service: LLMService) -> AIGenerateResponse:
    data = request.model_dump(mode="json")
    queried = query_openapi_endpoints_tool.invoke({"endpoints": data["endpoints"]})
    # Each stage consumes the previous stage's actual tool output.
    data["endpoints"] = queried["endpoints"]
    analysis = request.analysis_result
    if analysis is None:
        analysis = await analyze_requirements(AnalysisRequest(
            requirement=request.requirement,
            endpoints=[EndpointInfo.model_validate(ep) for ep in queried["endpoints"]],
        ), service)
    data["analysis_result"] = analysis.model_dump(mode="json")
    rules = generate_rule_cases_tool.invoke(queried)
    data["rule_cases"] = rules["accepted"]
    candidate_schema = CaseCandidate.model_json_schema()
    definitions = candidate_schema.pop("$defs", {})
    messages = AI_CASE_GENERATION_PROMPT.format_messages(
        input_data=json.dumps(data, ensure_ascii=False),
        output_schema=json.dumps({"type": "object", "required": ["cases"], "properties": {
            "cases": {"type": "array", "maxItems": 100, "items": candidate_schema},
        }, "$defs": definitions, "additionalProperties": False}, ensure_ascii=False),
    )
    generated = await service.ainvoke_structured(messages, AICaseOutput)
    checked = validate_test_cases_tool.invoke({"cases": generated.cases, "endpoints": data["endpoints"]})
    merged = deduplicate_test_cases_tool.invoke({"cases": [*rules["accepted"], *checked["accepted"]]})
    logger.info("AI case review prepared: rules=%d accepted=%d rejected=%d duplicates=%d", len(rules["accepted"]), len(checked["accepted"]), len(checked["rejected"]), merged["duplicates_merged"])
    return AIGenerateResponse(
        rule_cases=rules["accepted"], ai_cases=checked["accepted"], merged_cases=merged["cases"],
        analysis_result=analysis,
        analysis_source="generated" if request.analysis_result is None else "provided",
        validation_summary=ValidationSummary(
            rule_count=len(rules["accepted"]), ai_received=len(generated.cases),
            ai_accepted=len(checked["accepted"]), ai_rejected=len(checked["rejected"]),
            rule_rejected=len(rules["rejected"]),
            duplicates_merged=merged["duplicates_merged"],
            rejected_cases=[*rules["rejected"], *checked["rejected"]], warnings=rules["warnings"],
        ),
    )
