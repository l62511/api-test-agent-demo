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
                media_type = "application/json" if "application/json" in content else next(iter(content), "")
                media = content.get(media_type) or {}
                request_body = {"required": bool(body.get("required", False)), "media_type": media_type, "schema": media.get("schema") or {}}
            else:
                request_body = None
            security = operation.get("security", document.get("security")) or []
            endpoints.append(EndpointInfo(path=path, method=method.upper(), summary=operation.get("summary", ""), parameters=parameters, request_body=request_body, responses={str(code): response for code, response in (operation.get("responses") or {}).items()}, security_required=bool(security) and all(bool(group) for group in security)))
    if not endpoints:
        raise ValueError("文档中没有可解析的 HTTP 接口")
    info = document.get("info") or {}
    return ParseResponse(title=info.get("title", ""), version=info.get("version", ""), endpoints=endpoints)
