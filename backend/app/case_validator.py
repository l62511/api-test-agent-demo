"""Validate schema facts, declared negative inputs, provenance and duplicates."""

import hashlib
import json
import re
from typing import Any

from pydantic import ValidationError

from .case_schema import UnsupportedSchema, pointer, validator
from .models import EndpointInfo
from .test_case_generation import (
    CaseCandidate, CaseData, CaseValidationReport, ConstraintViolation, RejectedCase, ReviewCase,
)

LOCATIONS = {"path": "path", "query": "query", "header": "headers", "cookie": "cookies"}


def data_contract(endpoint: EndpointInfo) -> dict[str, dict]:
    result = {loc: {"type": "object", "properties": {}, "required": [], "additionalProperties": False} for loc in LOCATIONS.values()}
    for parameter in endpoint.parameters:
        location = LOCATIONS.get(parameter.location)
        if not location:
            raise UnsupportedSchema("存在不支持的参数位置")
        result[location]["properties"][parameter.name] = parameter.schema
        if parameter.required or location == "path":
            result[location]["required"].append(parameter.name)
    placeholders = set(re.findall(r"\{([^{}]+)\}", endpoint.path))
    if placeholders != set(result["path"]["properties"]):
        raise UnsupportedSchema("路径模板与 path 参数定义不一致")
    return result


def _unknown_fields(value: Any, schema: dict, path: tuple = ()) -> list[str]:
    errors = []
    if isinstance(value, dict):
        properties = schema.get("properties", {})
        additional = schema.get("additionalProperties")
        for name, child in value.items():
            if name not in properties and additional is not True and not isinstance(additional, dict):
                errors.append("字段不存在于 Schema: " + pointer((*path, name)))
            else:
                child_schema = properties.get(name, additional if isinstance(additional, dict) else {})
                if child_schema.get("readOnly"):
                    errors.append("请求不能包含 readOnly 字段: " + pointer((*path, name)))
                errors.extend(_unknown_fields(child, child_schema, (*path, name)))
    elif isinstance(value, list):
        for index, item in enumerate(value):
            errors.extend(_unknown_fields(item, schema.get("items", {}), (*path, index)))
    return errors


def check_data(data: CaseData, endpoint: EndpointInfo) -> tuple[list[ConstraintViolation], list[str]]:
    violations = []
    reasons = []
    try:
        contracts = data_contract(endpoint)
        body = endpoint.request_body
        if body:
            if body.get("media_type", "application/json") not in ("application/json",) and not body.get("media_type", "").endswith("+json"):
                raise UnsupportedSchema("当前只支持 JSON 请求体")
            contracts["body"] = body.get("schema") or {}
        elif data.body is not None:
            reasons.append("接口未声明请求体")
        for location, schema in contracts.items():
            check = validator(schema)
            value = getattr(data, location)
            if location == "body" and value is None:
                if body.get("required", False):
                    violations.append(ConstraintViolation(location="body", field="", constraint="required"))
                continue
            if location == "headers":
                names = {name.lower(): name for name in schema["properties"]}
                value = {names.get(name.lower(), name): child for name, child in value.items()}
            reasons.extend(location + ": " + error for error in _unknown_fields(value, check.schema))
            for error in check.iter_errors(value):
                field = pointer(error.absolute_path)
                if error.validator == "additionalProperties":
                    reasons.append(f"{location} 中存在未声明或位置错误的参数")
                elif error.validator == "required":
                    for name in error.validator_value:
                        if isinstance(error.instance, dict) and name not in error.instance:
                            violations.append(ConstraintViolation(location=location, field=field + pointer([name]), constraint="required"))
                elif error.validator in ConstraintViolation.model_fields["constraint"].annotation.__args__:
                    violations.append(ConstraintViolation(location=location, field=field, constraint=error.validator))
                else:
                    reasons.append(f"{location}{field} 未通过 {error.validator} 校验")
    except (UnsupportedSchema, TypeError, ValueError, KeyError, RecursionError):
        reasons.append("Schema 不受支持、无效或超出校验限制，需人工处理")
    return violations, list(dict.fromkeys(reasons))


def _violation_keys(items):
    return {(item.location, item.field, item.constraint) for item in items}


def candidate_id(candidate: CaseCandidate, source: str) -> str:
    raw = json.dumps(candidate.model_dump(mode="json"), ensure_ascii=False, sort_keys=True, allow_nan=False)
    return ("RULE-" if source == "rule" else "AI-") + hashlib.sha256(raw.encode()).hexdigest()[:16]


def validate_cases(rows: list[dict], endpoints: list[EndpointInfo], source: str = "llm") -> CaseValidationReport:
    endpoint_index = {(ep.method.upper(), ep.path): ep for ep in endpoints}
    accepted, rejected = [], []
    for number, row in enumerate(rows, 1):
        reasons = []
        try:
            json.dumps(row, allow_nan=False)
        except (ValueError, TypeError):
            rejected.append(RejectedCase(index=number, case={"invalid_value": "候选包含非 JSON 数值"}, reasons=["不允许 NaN/Infinity 等非 JSON 数值"], source=source))
            continue
        try:
            candidate = CaseCandidate.model_validate(row, strict=True)
        except ValidationError as exc:
            # Keep field locations and validation codes, without echoing values in errors.
            reasons = ["结构无效: " + ".".join(map(str, error["loc"])) + " (" + error["type"] + ")" for error in exc.errors(include_input=False)]
            rejected.append(RejectedCase(index=number, case=row, reasons=reasons, source=source))
            continue
        endpoint = endpoint_index.get((candidate.method, candidate.path))
        if endpoint is None:
            reasons.append("接口方法或路径不存在于输入的 OpenAPI 文档")
        else:
            actual, data_errors = check_data(candidate.test_data, endpoint)
            reasons.extend(data_errors)
            if _violation_keys(actual) != _violation_keys(candidate.expected_violations):
                reasons.append("实际 Schema 违规项与声明的负向测试意图不一致: " + ", ".join(f"{v.location}{v.field}:{v.constraint}" for v in actual))
            if candidate.intent == "invalid" and not actual:
                reasons.append("负向用例没有触发所声明的 Schema 违规")
            for status in candidate.expected_status_codes:
                if str(status) not in endpoint.responses:
                    reasons.append(f"预期状态码 {status} 未在接口 responses 中声明")
        if source == "llm" and "待确认" not in candidate.expected_result:
            reasons.append("LLM 业务预期必须标注待确认，响应码声明不能证明业务规则")
        for step in candidate.steps:
            target = endpoint_index.get((step.method, step.path))
            if target is None:
                reasons.append("流程步骤引用了文档中不存在的接口")
            else:
                step_violations, step_errors = check_data(step.test_data, target)
                reasons.extend(step_errors)
                if step_violations:
                    reasons.append("流程步骤数据违反 Schema；当前步骤仅支持有效请求")
        if reasons:
            rejected.append(RejectedCase(index=number, case=row, reasons=list(dict.fromkeys(reasons)), source=source))
        else:
            accepted.append(ReviewCase(
                **candidate.model_dump(), case_id=candidate_id(candidate, source), source=source,
                sources=[source], needs_confirmation=source == "llm" or "待确认" in candidate.expected_result,
            ))
    return CaseValidationReport(accepted=accepted, rejected=rejected)


def deduplicate_cases(cases: list[ReviewCase]) -> tuple[list[ReviewCase], int]:
    # Titles, priority, source, ID and free-text rationale do not change request semantics.
    unique = {}
    for case in cases:
        key = json.dumps({
            "method": case.method, "path": case.path, "intent": case.intent,
            "data": case.test_data.model_dump(mode="json"),
            "expected": case.expected_result.strip(), "codes": sorted(case.expected_status_codes),
            "steps": [step.model_dump(mode="json") for step in case.steps],
        }, ensure_ascii=False, sort_keys=True, allow_nan=False)
        if key not in unique:
            unique[key] = case.model_copy(deep=True)
            continue
        kept = unique[key]
        kept.sources = list(dict.fromkeys([*(kept.sources or [kept.source]), *(case.sources or [case.source])]))
        kept.merged_from = list(dict.fromkeys([*kept.merged_from, case.case_id, *case.merged_from]))
        kept.priority = min(kept.priority, case.priority)
        kept.needs_confirmation = kept.needs_confirmation or case.needs_confirmation
    return list(unique.values()), len(cases) - len(unique)
