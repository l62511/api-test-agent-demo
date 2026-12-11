import asyncio
import json
from unittest.mock import AsyncMock, Mock

import pytest
from langchain_core.messages import AIMessage
from pydantic import ValidationError

from app.llm_service import LLMService
from app.tool_capabilities import probe_tool_calling
from app.tools import (
    LANGCHAIN_TOOLS, deduplicate_test_cases_tool, generate_rule_cases_tool,
    query_openapi_endpoints_tool, validate_test_cases_tool,
)

ENDPOINT = {"method": "GET", "path": "/probe", "parameters": [
    {"name": "limit", "location": "query", "required": True, "schema": {"type": "integer", "minimum": 1, "maximum": 3}},
]}


def test_tools_publish_clear_names_descriptions_and_schemas():
    assert len({tool.name for tool in LANGCHAIN_TOOLS}) == 4
    for tool in LANGCHAIN_TOOLS:
        assert tool.description
        assert tool.args_schema.model_json_schema()["properties"]


@pytest.mark.parametrize("tool,args", [
    (query_openapi_endpoints_tool, {"endpoints": []}),
    (query_openapi_endpoints_tool, {"endpoints": [{"path": "/x"}]}),
    (generate_rule_cases_tool, {"endpoints": "wrong"}),
    (validate_test_cases_tool, {"cases": []}),
    (deduplicate_test_cases_tool, {"cases": "wrong"}),
])
def test_tool_parameter_validation(tool, args):
    with pytest.raises(ValidationError):
        tool.invoke(args)


def test_query_rule_validate_and_deduplicate_direct_calls():
    assert query_openapi_endpoints_tool.invoke({"endpoints": [ENDPOINT], "method": "get"})["endpoints"][0]["path"] == "/probe"
    assert not query_openapi_endpoints_tool.invoke({"endpoints": [ENDPOINT], "path": "/unknown"})["endpoints"]
    generated = generate_rule_cases_tool.invoke({"endpoints": [ENDPOINT]})
    assert generated["accepted"] and not generated["rejected"]
    smoke = generated["accepted"][0]
    candidate = {key: value for key, value in smoke.items() if key not in ("case_id", "source", "sources", "merged_from", "needs_confirmation")}
    candidate["expected_result"] = "返回行为待确认"
    checked = validate_test_cases_tool.invoke({"cases": [candidate, {"name": "invalid row"}], "endpoints": [ENDPOINT]})
    assert len(checked["accepted"]) == 1 and len(checked["rejected"]) == 1
    duplicate = {**smoke, "case_id": "another-id", "source": "llm", "sources": ["llm"]}
    deduped = deduplicate_test_cases_tool.invoke({"cases": [smoke, duplicate]})
    assert deduped["duplicates_merged"] == 1
    assert deduped["cases"][0]["sources"] == ["rule", "llm"]


def test_tool_binding_not_implemented_keeps_direct_tools_usable():
    model = Mock()
    model.bind_tools.side_effect = NotImplementedError()
    result = asyncio.run(probe_tool_calling(LLMService(model)))
    assert result.status == "unsupported"
    assert result.execution_mode == "backend_controlled"
    assert generate_rule_cases_tool.invoke({"endpoints": [ENDPOINT]})["accepted"]


def test_plain_chat_response_is_not_native_tool_call_success():
    model = Mock()
    model.bind_tools.return_value.ainvoke = AsyncMock(return_value=AIMessage(content='{"tool": "query_openapi_endpoints"}'))
    result = asyncio.run(probe_tool_calling(LLMService(model)))
    assert result.status == "not_observed"


def test_native_tool_call_must_have_valid_parameters():
    model = Mock()
    call = {"name": "query_openapi_endpoints", "args": {"endpoints": [{"method": "GET", "path": "/probe"}]}, "id": "call-1", "type": "tool_call"}
    model.bind_tools.return_value.ainvoke = AsyncMock(return_value=AIMessage(content="", tool_calls=[call]))
    result = asyncio.run(probe_tool_calling(LLMService(model)))
    assert result.status == "supported"
    call["args"] = {"endpoints": []}
    model.bind_tools.return_value.ainvoke = AsyncMock(return_value=AIMessage(content="", tool_calls=[call]))
    assert asyncio.run(probe_tool_calling(LLMService(model))).status == "invalid_call"


def test_failed_probe_does_not_claim_provider_is_unsupported():
    model = Mock()
    model.bind_tools.return_value.ainvoke = AsyncMock(side_effect=RuntimeError("private provider details"))
    result = asyncio.run(probe_tool_calling(LLMService(model)))
    assert result.status == "failed"
    assert "private" not in result.detail
