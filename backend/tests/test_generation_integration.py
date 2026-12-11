"""API-level tests with real tools and offline model responses, across all stages."""

import asyncio
import json
from copy import deepcopy
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest
from fastapi.testclient import TestClient
from langchain_core.language_models.chat_models import BaseChatModel
from langchain_core.language_models.fake_chat_models import FakeListChatModel

from app import test_case_service as workflow
from app.analysis import analysis_service
from app.llm_service import LLMService
from app.main import app
from app.tool_capabilities import probe_tool_calling


SPEC = {
    "openapi": "3.0.3", "info": {"title": "Orders", "version": "1"},
    "paths": {"/orders": {"post": {
        "requestBody": {"required": True, "content": {"application/json": {"schema": {
            "type": "object", "required": ["quantity"],
            "properties": {"quantity": {"type": "integer", "minimum": 1, "maximum": 5}},
        }}}}, "responses": {"201": {"description": "Created"}},
    }}},
}
ANALYSIS = {
    "test_objectives": ["验证订单创建和重复提交"], "test_scope": ["POST /orders"],
    "key_endpoints": ["POST /orders"], "test_scenarios": ["重复提交"],
    "key_risks": ["幂等行为待确认"], "test_strategies": ["边界值与业务流程"],
}
CANDIDATE = {
    "name": "重复订单请求", "method": "POST", "path": "/orders", "test_type": "业务流程测试",
    "scenario": "两次提交相同订单请求", "test_data": {"body": {"quantity": 2}},
    "expected_result": "重复请求的幂等行为待确认", "priority": "P1", "design_basis": "原始需求提出重复提交风险",
}


@pytest.fixture(autouse=True)
def isolate_model(monkeypatch):
    monkeypatch.setenv("LANGSMITH_TRACING", "false")
    monkeypatch.setenv("LANGCHAIN_TRACING_V2", "false")
    yield
    app.dependency_overrides.pop(analysis_service, None)


@pytest.fixture
def recorded_tools(monkeypatch):
    records = []
    for attribute in ("query_openapi_endpoints_tool", "generate_rule_cases_tool", "validate_test_cases_tool", "deduplicate_test_cases_tool"):
        tool = getattr(workflow, attribute)

        def invoke(arguments, real_tool=tool):
            result = real_tool.invoke(arguments)
            records.append({"tool": real_tool.name, "input": deepcopy(arguments), "output": deepcopy(result)})
            return result

        monkeypatch.setattr(workflow, attribute, SimpleNamespace(invoke=invoke))
    return records


def configure_model(responses):
    fake = FakeListChatModel(responses=[json.dumps(row, ensure_ascii=False) if not isinstance(row, str) else row for row in responses])
    model = Mock(spec=BaseChatModel)
    model.ainvoke = AsyncMock(wraps=fake.ainvoke)
    model.bind_tools.side_effect = NotImplementedError()
    service = LLMService(model)
    app.dependency_overrides[analysis_service] = lambda: service
    return model, service


def upload(client):
    response = client.post("/api/specs/parse", files={"file": ("orders.json", json.dumps(SPEC), "application/json")})
    assert response.status_code == 200
    return response.json()["endpoints"]


def prompt_payload(model, index):
    messages = model.ainvoke.call_args_list[index].args[0]
    return json.loads(messages[1].content.split("\n", 1)[1])


def test_upload_to_analysis_to_review_passes_real_tool_outputs(recorded_tools):
    rows = [CANDIDATE, {**CANDIDATE, "name": "同请求的另一标题"}, {**CANDIDATE, "path": "/not-in-spec"}]
    model, service = configure_model([ANALYSIS, {"cases": rows}])
    # A model without native tool calling must still complete the same business flow.
    assert asyncio.run(probe_tool_calling(service)).status == "unsupported"
    with TestClient(app) as client:
        endpoints = upload(client)
        response = client.post("/api/test-cases/ai-generate", json={"requirement": "验证订单参数并测试重复提交", "endpoints": endpoints})
    assert response.status_code == 200, response.text
    result = response.json()
    assert result["analysis_source"] == "generated"
    assert result["analysis_result"] == ANALYSIS
    assert model.ainvoke.call_count == 2
    assert [item["tool"] for item in recorded_tools] == ["query_openapi_endpoints", "generate_rule_cases", "validate_test_cases", "deduplicate_test_cases"]
    query, rule, validation, deduplication = recorded_tools
    assert rule["input"] == query["output"]
    assert prompt_payload(model, 0)["endpoints"] == query["output"]["endpoints"]
    generation_input = prompt_payload(model, 1)
    assert generation_input["analysis_result"] == ANALYSIS
    assert generation_input["endpoints"] == query["output"]["endpoints"]
    assert generation_input["rule_cases"] == rule["output"]["accepted"]
    assert validation["input"]["cases"] == rows
    assert validation["input"]["endpoints"] == query["output"]["endpoints"]
    assert deduplication["input"]["cases"] == [*rule["output"]["accepted"], *validation["output"]["accepted"]]
    assert result["merged_cases"] == deduplication["output"]["cases"]
    assert result["validation_summary"]["ai_rejected"] == 1
    assert result["validation_summary"]["ai_accepted"] == 2
    assert result["validation_summary"]["duplicates_merged"] >= 1
    assert all(case["path"] != "/not-in-spec" for case in result["merged_cases"])
    assert len([case for case in result["merged_cases"] if case["source"] == "llm"]) == 1


def test_separate_analysis_api_result_can_be_reused_without_reanalysis(recorded_tools):
    model, _ = configure_model([ANALYSIS, {"cases": [CANDIDATE]}])
    with TestClient(app) as client:
        endpoints = upload(client)
        request = {"requirement": "订单重复提交测试", "endpoints": endpoints}
        analysis = client.post("/api/requirements/analyze", json=request)
        assert analysis.status_code == 200
        result = client.post("/api/test-cases/ai-generate", json={**request, "analysis_result": analysis.json()})
    assert result.status_code == 200
    assert result.json()["analysis_source"] == "provided"
    assert result.json()["analysis_result"] == analysis.json()
    assert model.ainvoke.call_count == 2
    assert result.json()["merged_cases"]


@pytest.mark.parametrize("response,status", [("not json", 502), ({**ANALYSIS, "key_endpoints": ["DELETE /invented"]}, 502)])
def test_failed_analysis_stops_before_generation_and_review(recorded_tools, response, status):
    model, _ = configure_model([response])
    with TestClient(app) as client:
        endpoints = upload(client)
        result = client.post("/api/test-cases/ai-generate", json={"requirement": "订单测试", "endpoints": endpoints})
    assert result.status_code == status
    assert model.ainvoke.call_count == 1
    assert [item["tool"] for item in recorded_tools] == ["query_openapi_endpoints"]


def test_invalid_candidates_json_after_analysis_does_not_enter_review(recorded_tools):
    model, _ = configure_model([ANALYSIS, "{truncated"])
    with TestClient(app) as client:
        endpoints = upload(client)
        result = client.post("/api/test-cases/ai-generate", json={"requirement": "订单测试", "endpoints": endpoints})
    assert result.status_code == 502
    assert model.ainvoke.call_count == 2
    assert [item["tool"] for item in recorded_tools] == ["query_openapi_endpoints", "generate_rule_cases"]


def test_provided_analysis_with_unknown_endpoint_is_rejected_before_tools(recorded_tools):
    model, _ = configure_model([])
    with TestClient(app) as client:
        endpoints = upload(client)
        result = client.post("/api/test-cases/ai-generate", json={"requirement": "订单测试", "endpoints": endpoints,
                            "analysis_result": {**ANALYSIS, "key_endpoints": ["GET /not-in-spec"]}})
    assert result.status_code == 422
    model.ainvoke.assert_not_called()
    assert not recorded_tools
