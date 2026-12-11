"""Extend the existing smoke generator for V1-02 without changing its public API."""

from copy import deepcopy

from .case_schema import UnsupportedSchema, pointer, sample_value, validator
from .case_validator import check_data, data_contract, validate_cases
from .generator import generate_cases
from .models import EndpointInfo
from .test_case_generation import CaseCandidate, CaseData


def _fields(value, schema, parts=()):
    yield parts, schema, value
    if isinstance(value, dict):
        for name, child in value.items():
            yield from _fields(child, schema.get("properties", {}).get(name, {}), (*parts, name))


def _replace(data, location, parts, value=None, remove=False):
    result = data.model_copy(deep=True)
    if not parts:
        setattr(result, location, value)
        return result
    target = getattr(result, location)
    for name in parts[:-1]:
        target = target[name]
    if remove:
        target.pop(parts[-1], None)
    else:
        target[parts[-1]] = value
    return result


def _variants(schema):
    kind = schema.get("type")
    if kind in ("integer", "number"):
        step = 1 if kind == "integer" else 0.1
        for bound in ("minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum"):
            if bound in schema and not isinstance(schema[bound], bool):
                number = schema[bound]
                yield "边界值测试", bound, number
                yield "边界值测试", bound + "外侧", number - step if "Minimum" in bound or bound == "minimum" else number + step
    if kind in ("string", "array"):
        low_key, high_key = ("minLength", "maxLength") if kind == "string" else ("minItems", "maxItems")
        for key in (low_key, high_key):
            if key not in schema:
                continue
            bound = schema[key]
            for count in (bound, bound - 1 if key == low_key else bound + 1):
                if not 0 <= count <= 1000:
                    continue
                item = "a" if kind == "string" else sample_value(schema.get("items", {}))
                yield "边界值测试", f"{key}={count}", item * count if kind == "string" else [deepcopy(item) for _ in range(count)]
    if kind in ("string", "integer", "number", "boolean", "array", "object"):
        wrong = "invalid-type" if kind != "string" else 42
        yield "等价类测试", "类型错误", wrong
    if schema.get("enum"):
        yield "等价类测试", "枚举外值", "__outside_enum__"


def generate_rule_review_cases(endpoints: list[EndpointInfo]):
    rows, warnings = [], []
    for endpoint in endpoints:
        label = f"{endpoint.method.upper()} {endpoint.path}"
        if len(rows) >= 500:
            warnings.append("规则用例达到 500 条上限，后续接口未展开")
            break
        try:
            contracts = data_contract(endpoint)
            base = CaseData()
            for location, schema in contracts.items():
                setattr(base, location, sample_value(schema))
            if endpoint.request_body:
                # Sampling first rejects unsupported constructs before legacy recursion.
                base.body = sample_value(endpoint.request_body.get("schema") or {})
            smoke = generate_cases([endpoint])[0]
            # Preserve legacy baseline values wherever they satisfy the stronger
            # V1-02 contract. Repair only invalid samples and fill optional fields
            # needed for boundary expansion; the legacy API itself is untouched.
            for location, contract in contracts.items():
                for name, value in smoke.test_data.get(location, {}).items():
                    child = contract["properties"].get(name)
                    if child is not None and validator(child).is_valid(value):
                        getattr(base, location)[name] = deepcopy(value)
            if endpoint.request_body and validator(endpoint.request_body.get("schema") or {}).is_valid(smoke.test_data.get("body")):
                legacy_body = deepcopy(smoke.test_data["body"])
                base.body = {**base.body, **legacy_body} if isinstance(base.body, dict) and isinstance(legacy_body, dict) else legacy_body
            violations, errors = check_data(base, endpoint)
            if violations or errors:
                raise UnsupportedSchema("规则基准数据未通过 Schema 校验")
            success_codes = sorted(int(code) for code in endpoint.responses if str(code).isdigit() and 200 <= int(code) < 300)
            start = len(rows)

            def append(data, case_type, scenario):
                if len(rows) >= 500 or len(rows) - start >= 30:
                    return
                actual, structural_errors = check_data(data, endpoint)
                if structural_errors:
                    return
                invalid = bool(actual)
                codes = [] if invalid or case_type == "鉴权测试" else success_codes
                expectation = "请求应被拒绝；错误状态码与响应业务语义待确认" if invalid else "请求的业务结果待确认"
                if codes:
                    expectation = "响应状态码应在文档声明的成功码中: " + ", ".join(map(str, codes))
                if case_type == "鉴权测试":
                    expectation = "不提供鉴权凭证时应拒绝访问；具体鉴权行为待确认"
                candidate = CaseCandidate(
                    name=f"{label} {scenario}", method=endpoint.method.upper(), path=endpoint.path,
                    test_type=case_type, scenario=scenario, test_data=data,
                    expected_result=expectation, expected_status_codes=codes, priority="P1" if case_type == "冒烟测试" else "P2",
                    design_basis="OpenAPI Schema + 现有规则生成器: " + scenario,
                    intent="invalid" if invalid else "valid", expected_violations=actual,
                )
                rows.append(candidate.model_dump(mode="json"))

            append(base, "冒烟测试", smoke.name)
            if endpoint.security_required and not (base.headers or base.cookies or base.query):
                append(base, "鉴权测试", "不提供文档要求的鉴权凭证（需人工确认未由代理注入）")
            elif endpoint.security_required:
                warnings.append(label + " 的鉴权场景需人工确认凭证位置，未自动删除业务参数")
            all_contracts = {**contracts}
            if endpoint.request_body:
                all_contracts["body"] = endpoint.request_body.get("schema") or {}
            for location, schema in all_contracts.items():
                for parts, child_schema, _ in _fields(getattr(base, location), schema):
                    if location != "body" and not parts:
                        continue
                    if len(rows) - start >= 30 or len(rows) >= 500:
                        break
                    if parts:
                        missing = _replace(base, location, parts, remove=True)
                        missing_violations, _ = check_data(missing, endpoint)
                        if missing_violations:
                            append(missing, "等价类测试", f"缺失必填 {location}{pointer(parts)}")
                    for case_type, description, value in _variants(child_schema):
                        if len(rows) - start >= 30 or len(rows) >= 500:
                            break
                        append(_replace(base, location, parts, value), case_type, f"{location}{pointer(parts)} {description}")
            if endpoint.request_body and endpoint.request_body.get("required"):
                append(_replace(base, "body", (), None), "等价类测试", "缺失必填请求体")
            if len(rows) - start >= 30:
                warnings.append(label + " 的规则展开已达到 30 条上限")
        except (UnsupportedSchema, TypeError, ValueError, KeyError, RecursionError):
            warnings.append(label + " 部分或全部规则未展开；Schema 不受支持或无法可靠采样，需人工检查")
    report = validate_cases(rows, endpoints, source="rule")
    return report, warnings
