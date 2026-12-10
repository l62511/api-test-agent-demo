from typing import Any

from .models import EndpointInfo, ParameterInfo, ParseResponse

HTTP_METHODS = {"get", "post", "put", "patch", "delete", "head", "options", "trace"}


def parse_spec(document: Any) -> ParseResponse:
    if not isinstance(document, dict) or not isinstance(document.get("paths"), dict):
        raise ValueError("文档必须包含 paths 对象")

    endpoints = []
    for path, path_item in document["paths"].items():
        if not isinstance(path_item, dict):
            continue
        for method, operation in path_item.items():
            if method.lower() not in HTTP_METHODS or not isinstance(operation, dict):
                continue
            parameters = []
            # Operation-level parameters override path-level parameters by (name, in).
            merged = {(p.get("name"), p.get("in")): p for p in path_item.get("parameters", []) if isinstance(p, dict)}
            merged.update({(p.get("name"), p.get("in")): p for p in operation.get("parameters", []) if isinstance(p, dict)})
            for parameter in merged.values():
                parameters.append(ParameterInfo(
                    name=str(parameter.get("name", "")),
                    location=str(parameter.get("in", "query")),
                    required=bool(parameter.get("required", False)),
                    schema=parameter.get("schema") or {},
                ))
            body = operation.get("requestBody")
            if isinstance(body, dict):
                content = body.get("content") or {}
                media = content.get("application/json") or next(iter(content.values()), {})
                request_body = {"required": bool(body.get("required", False)), "media_type": next(iter(content), ""), "schema": media.get("schema") or {}}
            else:
                request_body = None
            endpoints.append(EndpointInfo(path=path, method=method.upper(), summary=operation.get("summary", ""), parameters=parameters, request_body=request_body))
    if not endpoints:
        raise ValueError("文档中没有可解析的 HTTP 接口")
    info = document.get("info") or {}
    return ParseResponse(title=info.get("title", ""), version=info.get("version", ""), endpoints=endpoints)
