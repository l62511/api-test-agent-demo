import asyncio
import json
from unittest.mock import AsyncMock

import httpx
import pytest
from fastapi.testclient import TestClient
from langchain_core.language_models.chat_models import BaseChatModel
from langchain_core.language_models.fake_chat_models import FakeListChatModel
from langchain_core.messages import AIMessage
from langchain_openai import ChatOpenAI
from openai import APITimeoutError

from app import config, llm_service
from app.analysis import analysis_service
from app.config import LLMConfigurationError, load_llm_settings
from app.llm_service import LLMService
from app.main import app

PAYLOAD = {
    "requirement": "验证创建订单的参数校验与重复提交",
    "endpoints": [{"path": "/orders", "method": "POST", "summary": "创建订单"}],
}
OUTPUT = {
    "test_objectives": ["验证创建订单时的参数校验"],
    "test_scope": ["POST /orders"],
    "key_endpoints": ["POST /orders"],
    "test_scenarios": ["缺少必填字段时应拒绝请求，具体状态码待确认"],
    "key_risks": ["重复提交处理规则待确认"],
    "test_strategies": ["覆盖合法参数、缺失必填字段和重复提交"],
}


@pytest.fixture(autouse=True)
def isolate_configuration(monkeypatch, tmp_path):
    monkeypatch.setattr(config, "ENV_FILE", tmp_path / ".env")
    for name in ("LLM_API_KEY", "LLM_BASE_URL", "LLM_MODEL", "LLM_TIMEOUT_SECONDS"):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setenv("LANGSMITH_TRACING", "false")
    monkeypatch.setenv("LANGCHAIN_TRACING_V2", "false")
    yield
    app.dependency_overrides.pop(analysis_service, None)


def use_fake(content):
    service = LLMService(FakeListChatModel(responses=[content]))
    app.dependency_overrides[analysis_service] = lambda: service


def configured_settings(monkeypatch):
    monkeypatch.setenv("LLM_API_KEY", "test-only-key")
    monkeypatch.setenv("LLM_BASE_URL", "https://provider.example/v1")
    monkeypatch.setenv("LLM_MODEL", "test-model")
    return load_llm_settings()


def test_analysis_success_and_prompt_content():
    model = AsyncMock(spec=BaseChatModel)
    model.ainvoke.return_value = AIMessage(content=json.dumps(OUTPUT))
    service = LLMService(model)
    app.dependency_overrides[analysis_service] = lambda: service
    with TestClient(app) as client:
        response = client.post("/api/requirements/analyze", json=PAYLOAD)
    assert response.status_code == 200
    assert response.json() == OUTPUT
    messages = model.ainvoke.call_args.args[0]
    assert "test_objectives" in messages[0].content
    assert PAYLOAD["requirement"] in messages[1].content
    assert "/orders" in messages[1].content


def test_connectivity_returns_mock_model_answer():
    model = AsyncMock(spec=BaseChatModel)
    model.ainvoke.return_value = AIMessage(content="模型连接正常。")
    app.dependency_overrides[analysis_service] = lambda: LLMService(model)
    with TestClient(app) as client:
        response = client.post("/api/llm/connectivity")
    assert response.status_code == 200
    assert response.json() == {"answer": "模型连接正常。"}
    assert "请用中文" in model.ainvoke.call_args.args[0][0].content


def test_connectivity_missing_configuration_and_provider_failure():
    with TestClient(app) as client:
        missing = client.post("/api/llm/connectivity")
        assert missing.status_code == 503
        assert client.post("/api/llm/connectivity").json() == missing.json()
    model = AsyncMock(spec=BaseChatModel)
    model.ainvoke.side_effect = RuntimeError("do not leak provider details")
    app.dependency_overrides[analysis_service] = lambda: LLMService(model)
    with TestClient(app) as client:
        failed = client.post("/api/llm/connectivity")
    assert failed.status_code == 502
    assert "do not leak" not in failed.text


@pytest.mark.parametrize("content", [
    "not json", '{"test_objectives": ["truncated"]',
    "{}", json.dumps({**OUTPUT, "key_risks": "wrong type"}),
    json.dumps({**OUTPUT, "test_scope": []}),
    json.dumps({**OUTPUT, "test_strategies": ["  "]}),
    json.dumps({**OUTPUT, "key_risks": [123]}),
    json.dumps({**OUTPUT, "extra": "untrusted"}),
    "```json\n" + json.dumps(OUTPUT) + "\n```",
])
def test_invalid_model_output_is_rejected(content):
    use_fake(content)
    with TestClient(app) as client:
        response = client.post("/api/requirements/analyze", json=PAYLOAD)
    assert response.status_code == 502
    assert "结构化校验" in response.json()["detail"]
    assert content not in response.json()["detail"]


def test_analysis_rejects_endpoint_not_present_in_openapi():
    invalid = {**OUTPUT, "key_endpoints": ["DELETE /admin"]}
    use_fake(json.dumps(invalid))
    with TestClient(app) as client:
        response = client.post("/api/requirements/analyze", json=PAYLOAD)
    assert response.status_code == 502
    assert "文档中不存在" in response.json()["detail"]


@pytest.mark.parametrize("payload", [
    {**PAYLOAD, "requirement": "  "},
    {**PAYLOAD, "endpoints": []},
    {**PAYLOAD, "requirement": "x" * 12001},
    {**PAYLOAD, "endpoints": [{"method": "POST"}]},
])
def test_invalid_input_does_not_call_model(payload):
    model = AsyncMock(spec=BaseChatModel)
    app.dependency_overrides[analysis_service] = lambda: LLMService(model)
    with TestClient(app) as client:
        assert client.post("/api/requirements/analyze", json=payload).status_code == 422
    model.ainvoke.assert_not_called()


def test_missing_configuration_does_not_break_existing_capabilities():
    with TestClient(app) as client:
        assert client.get("/health").json() == {"status": "ok"}
        assert client.get("/docs").status_code == 200
        assert client.post("/api/test-cases/generate", json={"endpoints": PAYLOAD["endpoints"]}).status_code == 200
        response = client.post("/api/requirements/analyze", json=PAYLOAD)
    assert response.status_code == 503
    assert "LLM_MODEL" in response.json()["detail"]


@pytest.mark.parametrize("error,status", [
    (RuntimeError("provider failure with private request data"), 502),
    (asyncio.TimeoutError(), 504),
    (APITimeoutError(request=httpx.Request("POST", "https://provider.example")), 504),
])
def test_model_failures_return_sanitized_errors(error, status):
    model = AsyncMock(spec=BaseChatModel)
    model.ainvoke.side_effect = error
    app.dependency_overrides[analysis_service] = lambda: LLMService(model)
    with TestClient(app) as client:
        response = client.post("/api/requirements/analyze", json=PAYLOAD)
    assert response.status_code == status
    assert "private request data" not in response.text


def test_total_timeout():
    async def slow(*args, **kwargs):
        await asyncio.sleep(1)

    model = AsyncMock(spec=BaseChatModel)
    model.ainvoke.side_effect = slow
    app.dependency_overrides[analysis_service] = lambda: LLMService(model, 0.01)
    with TestClient(app) as client:
        assert client.post("/api/requirements/analyze", json=PAYLOAD).status_code == 504


def test_dotenv_loading_and_environment_precedence(monkeypatch):
    config.ENV_FILE.write_text(
        "LLM_API_KEY=file-test-key\nLLM_BASE_URL=https://provider.example/v1\n"
        "LLM_MODEL=file-model\nLLM_TIMEOUT_SECONDS=15\n", encoding="utf-8"
    )
    monkeypatch.setenv("LLM_MODEL", "env-model")
    settings = load_llm_settings()
    assert settings.model == "env-model"
    assert settings.timeout_seconds == 15
    assert settings.api_key.get_secret_value() == "file-test-key"
    assert "file-test-key" not in repr(settings)


@pytest.mark.parametrize("name,value", [
    ("LLM_API_KEY", " "), ("LLM_MODEL", " "),
    ("LLM_BASE_URL", "ftp://example.com"),
    ("LLM_BASE_URL", "https://user:private@example.com/v1"),
    ("LLM_TIMEOUT_SECONDS", "0"), ("LLM_TIMEOUT_SECONDS", "NaN"),
])
def test_invalid_configuration_is_sanitized(monkeypatch, name, value):
    configured_settings(monkeypatch)
    monkeypatch.setenv(name, value)
    with pytest.raises(LLMConfigurationError) as exc:
        load_llm_settings()
    assert "test-only-key" not in str(exc.value)
    assert "private" not in str(exc.value)


def test_chat_model_initialization(monkeypatch):
    settings = configured_settings(monkeypatch)
    model = llm_service.create_chat_model(settings)
    assert isinstance(model, BaseChatModel)
    assert model.model_name == "test-model"
    assert model.openai_api_base == "https://provider.example/v1"
    assert model.max_retries == 0


def test_initialization_failure_is_sanitized(monkeypatch):
    settings = configured_settings(monkeypatch)
    def fail(**kwargs):
        raise RuntimeError("private credential")
    monkeypatch.setattr(llm_service, "ChatOpenAI", fail)
    with pytest.raises(LLMConfigurationError) as exc:
        llm_service.create_chat_model(settings)
    assert "private" not in str(exc.value)


def test_openai_compatible_chat_transport_without_network():
    async def run():
        def respond(request):
            assert request.url.path == "/v1/chat/completions"
            body = json.loads(request.content)
            assert body["model"] == "test-model"
            assert "messages" in body
            return httpx.Response(200, json={
                "id": "mock-chat", "object": "chat.completion", "created": 1,
                "model": "test-model",
                "choices": [{"index": 0, "message": {
                    "role": "assistant", "content": json.dumps(OUTPUT),
                }, "finish_reason": "stop"}],
            })
        async with httpx.AsyncClient(transport=httpx.MockTransport(respond)) as http_client:
            model = ChatOpenAI(
                api_key="test-only-key", base_url="https://provider.example/v1",
                model="test-model", http_async_client=http_client, max_retries=0,
            )
            from app.analysis import AnalysisRequest, analyze_requirements
            result = await analyze_requirements(AnalysisRequest(**PAYLOAD), LLMService(model))
            assert result.model_dump() == OUTPUT
    asyncio.run(run())
