from typing import Any

from .models import EndpointInfo, TestCase


def _sample(schema: dict[str, Any]) -> Any:
    if "example" in schema:
        return schema["example"]
    if "default" in schema:
        return schema["default"]
    if schema.get("enum"):
        return schema["enum"][0]
    kind = schema.get("type")
    if kind == "integer":
        return schema.get("minimum", 1)
    if kind == "number":
        return schema.get("minimum", 1.0)
    if kind == "boolean":
        return True
    if kind == "array":
        return [_sample(schema.get("items") or {})]
    if kind == "object" or "properties" in schema:
        props = schema.get("properties") or {}
        required = schema.get("required") or list(props)
        return {key: _sample(props[key]) for key in required if key in props}
    return "sample"


def generate_cases(endpoints: list[EndpointInfo]) -> list[TestCase]:
    cases = []
    for endpoint in endpoints:
        path_params, query, headers = {}, {}, {}
        for parameter in endpoint.parameters:
            if not parameter.required:
                continue
            value = _sample(parameter.schema)
            {"path": path_params, "query": query, "header": headers, "cookie": headers}.get(parameter.location, query)[parameter.name] = value
        body = _sample(endpoint.request_body["schema"]) if endpoint.request_body else None
        cases.append(TestCase(
            name=f"{endpoint.method} {endpoint.path} 冒烟测试", method=endpoint.method, path=endpoint.path,
            test_data={"path": path_params, "query": query, "headers": headers, "body": body},
            expected_result="返回成功状态码（2xx）", priority="P1",
        ))
    return cases
