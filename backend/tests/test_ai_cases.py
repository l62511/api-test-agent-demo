import json
from copy import deepcopy
from unittest.mock import AsyncMock

import pytest
from fastapi.testclient import TestClient
from langchain_core.language_models.fake_chat_models import FakeListChatModel
from langchain_core.messages import AIMessage

from app.analysis import analysis_service
from app.case_validator import deduplicate_cases, validate_cases
from app.llm_service import LLMService
from app.main import app
from app.models import EndpointInfo
from app.rule_case_generation import generate_rule_review_cases
from app.spec_parser import parse_spec


@pytest.fixture
def endpoints():
    return parse_spec({
        "openapi": "3.0.3", "info": {"title": "Orders", "version": "1"},
        "security": [{"bearerAuth": []}],
        "paths": {"/orders": {"post": {
            "requestBody": {"required": True, "content": {"application/json": {"schema": {
                "type": "object", "required": ["quantity", "sku"],
                "properties": {"quantity": {"type": "integer", "minimum": 1, "maximum": 5},
                               "sku": {"type": "string", "minLength": 2, "maxLength": 4}},
            }}}}, "responses": {"201": {"description": "Created"}, "400": {"description": "Bad request"}},
        }}, "/orders/{id}": {"parameters": [{"name": "id", "in": "path", "required": True, "schema": {"type": "integer", "minimum": 1}}],
                                  "get": {"responses": {"200": {"description": "OK"}}}}},
    }).endpoints


@pytest.fixture
def candidate():
    return {
        "name": "重复提交", "method": "POST", "path": "/orders", "test_type": "业务流程测试",
        "scenario": "连续提交相同订单请求", "test_data": {"body": {"quantity": 1, "sku": "AB"}},
        "expected_result": "重复提交处理行为待确认", "priority": "P1", "design_basis": "用户要求重复提交分析",
    }


@pytest.fixture
def payload(endpoints):
    return {"requirement": "测试订单参数校验并补充重复提交场景", "endpoints": [ep.model_dump(mode="json") for ep in endpoints],
            "analysis_result": {"test_objectives": ["参数校验"], "test_scope": ["订单"], "key_endpoints": ["POST /orders"],
                                "test_scenarios": ["重复提交"], "key_risks": ["幂等规则待确认"], "test_strategies": ["边界与业务流程"]}}


@pytest.fixture(autouse=True)
def prevent_live_model(monkeypatch):
    monkeypatch.setenv("LANGCHAIN_TRACING_V2", "false")
    monkeypatch.setenv("LANGSMITH_TRACING", "false")
    app.dependency_overrides[analysis_service] = lambda: LLMService(FakeListChatModel(responses=['{"cases": []}']))
    yield
    app.dependency_overrides.pop(analysis_service, None)


def mock_output(rows):
    app.dependency_overrides[analysis_service] = lambda: LLMService(FakeListChatModel(responses=[json.dumps({"cases": rows})]))


def test_ai_generation_and_rule_merge(payload, candidate):
    mock_output([candidate])
    with TestClient(app) as client:
        response = client.post("/api/test-cases/ai-generate", json=payload)
    assert response.status_code == 200, response.text
    data = response.json()
    assert data["execution_mode"] == "backend_controlled"
    assert data["ai_cases"][0]["source"] == "llm"
    assert data["ai_cases"][0]["needs_confirmation"] is True
    assert data["rule_cases"]
    assert len(data["merged_cases"]) == len(data["rule_cases"]) + len(data["ai_cases"]) - data["validation_summary"]["duplicates_merged"]
    assert {c["test_type"] for c in data["rule_cases"]} >= {"冒烟测试", "边界值测试", "等价类测试", "鉴权测试"}
    assert data["validation_summary"]["ai_rejected"] == 0


@pytest.mark.parametrize("raw", ['not json', '{"cases":[', '[]', '{"cases":"bad"}', '{"cases": [], "extra": true}'])
def test_invalid_json_rejected(payload, raw):
    app.dependency_overrides[analysis_service] = lambda: LLMService(FakeListChatModel(responses=[raw]))
    with TestClient(app) as client:
        response = client.post("/api/test-cases/ai-generate", json=payload)
    assert response.status_code == 502


@pytest.mark.parametrize("patch,reason", [
    ({"path": "/invented"}, "OpenAPI"),
    ({"method": "DELETE"}, "OpenAPI"),
    ({"test_type": "任意新类型"}, "结构无效"),
    ({"test_data": {"query": {"quantity": 1}, "body": {"quantity": 1, "sku": "AB"}}}, "位置错误"),
    ({"test_data": {"body": {"quantity": 1, "sku": "AB", "invented": 1}}}, "不存在"),
    ({"test_data": {"body": {"quantity": 1}}}, "违规项"),
    ({"test_data": {"body": {"quantity": "one", "sku": "AB"}}}, "违规项"),
    ({"test_data": {"body": {"quantity": 9, "sku": "AB"}}}, "违规项"),
    ({"expected_result": "必须创建第二个订单且返回 201"}, "待确认"),
    ({"expected_status_codes": [409]}, "responses"),
    ({"source": "rule"}, "结构无效"),
])
def test_bad_rows_are_rejected_without_losing_good_rows(payload, candidate, patch, reason):
    bad = {**deepcopy(candidate), **patch}
    mock_output([candidate, bad])
    with TestClient(app) as client:
        response = client.post("/api/test-cases/ai-generate", json=payload)
    assert response.status_code == 200, response.text
    data = response.json()
    assert len(data["ai_cases"]) == 1
    rejected = data["validation_summary"]["rejected_cases"]
    assert any(reason in error for row in rejected for error in row["reasons"])
    assert bad["name"] in [row["case"]["name"] for row in rejected]


def test_deliberate_negative_case_is_validated(candidate, endpoints):
    candidate["intent"] = "invalid"
    candidate["test_type"] = "边界值测试"
    candidate["test_data"]["body"]["quantity"] = 0
    candidate["expected_violations"] = [{"location": "body", "field": "/quantity", "constraint": "minimum"}]
    report = validate_cases([candidate], endpoints)
    assert len(report.accepted) == 1
    candidate["expected_violations"][0]["constraint"] = "type"
    assert len(validate_cases([candidate], endpoints).rejected) == 1


def test_duplicate_cases_preserve_provenance_and_ids(candidate, endpoints):
    approved = validate_cases([candidate], endpoints).accepted[0]
    duplicate = approved.model_copy(update={"case_id": "RULE-reference", "source": "rule", "sources": ["rule"], "name": "不同标题"})
    merged, count = deduplicate_cases([approved, duplicate])
    assert count == 1 and len(merged) == 1
    assert merged[0].sources == ["llm", "rule"]
    assert "RULE-reference" in merged[0].merged_from
    changed = approved.model_copy(update={"expected_result": "另一种预期待确认"})
    assert len(deduplicate_cases([approved, changed])[0]) == 2


def test_duplicate_llm_rows_are_merged(payload, candidate):
    mock_output([candidate, {**candidate, "name": "同请求不同标题"}])
    with TestClient(app) as client:
        data = client.post("/api/test-cases/ai-generate", json=payload).json()
    assert data["validation_summary"]["duplicates_merged"] >= 1
    assert len([case for case in data["merged_cases"] if case["source"] == "llm"]) == 1


def test_workflow_steps_are_checked(candidate, endpoints):
    candidate["steps"] = [{"method": "GET", "path": "/orders/{id}", "test_data": {"path": {"id": 1}}}]
    assert validate_cases([candidate], endpoints).accepted
    candidate["steps"][0]["path"] = "/not-in-spec"
    assert validate_cases([candidate], endpoints).rejected


def test_rule_cases_reproducible_and_all_schema_validated(endpoints):
    one, warnings = generate_rule_review_cases(endpoints)
    two, _ = generate_rule_review_cases(endpoints)
    assert one.accepted and not one.rejected
    assert [c.case_id for c in one.accepted] == [c.case_id for c in two.accepted]
    assert any(c.intent == "invalid" and c.expected_violations for c in one.accepted)


@pytest.mark.parametrize("body", [
    {"quantity": True, "sku": "AB"},
    {"quantity": 1, "sku": "A"},
    {"quantity": 1, "sku": "ABCDE"},
])
def test_schema_type_and_string_constraints(candidate, endpoints, body):
    candidate["test_data"]["body"] = body
    assert validate_cases([candidate], endpoints).rejected


def test_nested_array_unknown_fields_and_required_check(candidate):
    ep = EndpointInfo(path="/orders", method="POST", request_body={"required": True, "schema": {
        "type": "object", "required": ["items"], "properties": {"items": {
            "type": "array", "minItems": 1, "items": {"type": "object", "required": ["sku"], "properties": {"sku": {"type": "string"}}},
        }},
    }})
    candidate["test_data"]["body"] = {"items": [{"sku": "A", "invented": 1}]}
    assert validate_cases([candidate], [ep]).rejected
    candidate["test_data"]["body"] = {"items": [{"sku": "A"}]}
    assert validate_cases([candidate], [ep]).accepted


def test_cookie_and_header_locations_and_case_insensitive_header(candidate):
    ep = EndpointInfo(path="/orders", method="POST", parameters=[
        {"name": "X-Trace", "location": "header", "required": True, "schema": {"type": "string"}},
        {"name": "session", "location": "cookie", "required": True, "schema": {"type": "string"}},
    ])
    candidate["test_data"] = {"headers": {"x-trace": "example"}, "cookies": {"session": "example"}}
    assert validate_cases([candidate], [ep]).accepted
    candidate["test_data"]["headers"]["session"] = "wrong-location"
    assert validate_cases([candidate], [ep]).rejected


def test_optional_parameters_and_request_body_media_metadata():
    parsed = parse_spec({"openapi": "3.0.3", "paths": {"/x": {"post": {
        "parameters": [{"name": "limit", "in": "query", "schema": {"type": "integer", "minimum": 1, "maximum": 2}}],
        "requestBody": {"content": {"application/json": {"schema": {"type": "object", "properties": {"name": {"type": "string"}}}}}},
        "responses": {"202": {"description": "Accepted"}},
    }}}})
    assert parsed.endpoints[0].responses == {"202": {"description": "Accepted"}}
    report, _ = generate_rule_review_cases(parsed.endpoints)
    assert any(case.test_type == "边界值测试" and "limit" in case.scenario for case in report.accepted)
    assert not report.rejected


def test_no_security_or_anonymous_alternative_means_no_auth_rule(endpoints):
    ep = endpoints[0].model_copy(update={"security_required": False})
    report, _ = generate_rule_review_cases([ep])
    assert not any(case.test_type == "鉴权测试" for case in report.accepted)


def test_unsupported_reference_is_not_silently_approved(candidate):
    ep = EndpointInfo(path="/orders", method="POST", request_body={"required": True, "schema": {"$ref": "#/components/schemas/Order"}})
    assert validate_cases([candidate], [ep]).rejected
    report, warnings = generate_rule_review_cases([ep])
    assert not report.accepted and warnings


@pytest.mark.parametrize("patch", [{"requirement": " "}, {"endpoints": []}, {"analysis_result": {}}, {"analysis_result": {"key_endpoints": ["GET /unknown"]}}])
def test_generation_input_validation(payload, patch):
    with TestClient(app) as client:
        assert client.post("/api/test-cases/ai-generate", json={**payload, **patch}).status_code == 422


def test_llm_service_failure_is_sanitized(payload):
    model = AsyncMock()
    model.ainvoke.side_effect = RuntimeError("secret provider content")
    app.dependency_overrides[analysis_service] = lambda: LLMService(model)
    with TestClient(app) as client:
        response = client.post("/api/test-cases/ai-generate", json=payload)
    assert response.status_code == 502 and "secret provider" not in response.text


def test_prompt_contains_rules_and_analysis(payload):
    model = AsyncMock()
    model.ainvoke.return_value = AIMessage(content='{"cases": []}')
    app.dependency_overrides[analysis_service] = lambda: LLMService(model)
    with TestClient(app) as client:
        assert client.post("/api/test-cases/ai-generate", json=payload).status_code == 200
    text = model.ainvoke.call_args.args[0][1].content
    assert '"rule_cases"' in text and '"analysis_result"' in text
    assert payload["requirement"] in text


def test_generation_works_when_native_tool_calling_is_unsupported(payload, candidate):
    model = AsyncMock()
    model.bind_tools.side_effect = NotImplementedError()
    model.ainvoke.return_value = AIMessage(content=json.dumps({"cases": [candidate]}))
    app.dependency_overrides[analysis_service] = lambda: LLMService(model)
    with TestClient(app) as client:
        response = client.post("/api/test-cases/ai-generate", json=payload)
    assert response.status_code == 200
    assert response.json()["execution_mode"] == "backend_controlled"
    assert response.json()["merged_cases"]
    model.bind_tools.assert_not_called()


def test_non_finite_numbers_are_rejected(candidate, endpoints):
    candidate["test_data"]["body"]["quantity"] = float("nan")
    report = validate_cases([candidate], endpoints)
    assert report.rejected and not report.accepted
