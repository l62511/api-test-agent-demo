"""Explicit provider capability check; never required for normal generation."""

import asyncio

from langchain_core.messages import HumanMessage
from openai import BadRequestError
from pydantic import BaseModel, ValidationError

from .llm_service import LLMService
from .tools import query_openapi_endpoints_tool


class ToolCapabilityResult(BaseModel):
    status: str
    detail: str
    execution_mode: str = "backend_controlled"


async def probe_tool_calling(service: LLMService) -> ToolCapabilityResult:
    tool = query_openapi_endpoints_tool
    try:
        bound = service.model.bind_tools(
            [tool], tool_choice={"type": "function", "function": {"name": tool.name}},
        )
    except (NotImplementedError, AttributeError):
        return ToolCapabilityResult(status="unsupported", detail="ChatModel 未实现 bind_tools；使用后端显式调用工具")
    try:
        response = await asyncio.wait_for(bound.ainvoke([
            HumanMessage(content='请调用 query_openapi_endpoints 工具，参数为 {"endpoints":[{"method":"GET","path":"/probe"}],"method":"GET","path":"/probe"}。不要输出普通文本。'),
        ]), timeout=service.timeout_seconds)
    except BadRequestError:
        return ToolCapabilityResult(status="rejected", detail="供应商拒绝工具调用请求；不能据此将普通对话算作工具调用成功")
    except Exception:
        return ToolCapabilityResult(status="failed", detail="能力探测调用失败；无法确定服务是否支持工具调用")
    calls = getattr(response, "tool_calls", [])
    if not calls:
        return ToolCapabilityResult(status="not_observed", detail="服务未返回原生 tool_calls；继续使用后端显式工具流程")
    try:
        if len(calls) != 1 or calls[0].get("name") != tool.name:
            raise ValueError("unexpected tool call")
        validated = tool.args_schema.model_validate(calls[0]["args"])
        if [(ep.method, ep.path) for ep in validated.endpoints] != [("GET", "/probe")]:
            raise ValueError("unexpected tool arguments")
        result = tool.invoke(validated.model_dump(mode="json"))
        if not result["endpoints"]:
            raise ValueError("unexpected tool result")
    except (ValidationError, ValueError, KeyError, TypeError):
        return ToolCapabilityResult(status="invalid_call", detail="收到 tool_calls，但工具名称、参数或执行结果不符合探测要求")
    return ToolCapabilityResult(status="supported", detail="收到原生 tool_calls，参数通过 Pydantic 校验，查询工具直接调用成功；未启用 Agent 循环")
