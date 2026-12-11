"""Bounded schema handling for deterministic sampling and local validation.

Unsupported constructs are refused rather than generating or approving guesses.
No reference is fetched over the network.
"""

from copy import deepcopy
from typing import Any

from jsonschema import Draft202012Validator, FormatChecker


class UnsupportedSchema(ValueError):
    pass


def normalized_schema(schema: dict[str, Any], depth: int = 0) -> dict[str, Any]:
    if depth > 12 or not isinstance(schema, dict):
        raise UnsupportedSchema("Schema 深度超限或结构无效")
    if any(key in schema for key in ("$ref", "allOf", "anyOf", "oneOf", "not", "if", "then", "else", "$dynamicRef", "dependentSchemas", "prefixItems", "contains", "patternProperties")):
        raise UnsupportedSchema("Schema 包含尚未支持的引用或组合约束，需人工处理")
    result = deepcopy(schema)
    for bound in ("Minimum", "Maximum"):
        key, base = "exclusive" + bound, bound.lower()
        if isinstance(result.get(key), bool):
            enabled = result.pop(key)
            if enabled and base in result:
                result[key] = result.pop(base)
    if result.pop("nullable", False):
        kind = result.get("type")
        if isinstance(kind, str):
            result["type"] = [kind, "null"]
    for key in ("properties", "$defs"):
        if key in result:
            result[key] = {name: normalized_schema(child, depth + 1) for name, child in result[key].items()}
    if isinstance(result.get("items"), dict):
        result["items"] = normalized_schema(result["items"], depth + 1)
    if isinstance(result.get("additionalProperties"), dict):
        result["additionalProperties"] = normalized_schema(result["additionalProperties"], depth + 1)
    # OpenAPI readOnly properties should not be required in a request.
    if "required" in result:
        result["required"] = [name for name in result["required"] if not result.get("properties", {}).get(name, {}).get("readOnly")]
    try:
        Draft202012Validator.check_schema(result)
    except Exception:
        raise UnsupportedSchema("接口包含无效的 JSON Schema") from None
    return result


def validator(schema: dict[str, Any]) -> Draft202012Validator:
    return Draft202012Validator(normalized_schema(schema), format_checker=FormatChecker())


def sample_value(schema: dict[str, Any], depth: int = 0) -> Any:
    if depth > 12:
        raise UnsupportedSchema("采样深度超限")
    check = validator(schema)
    schema = check.schema
    for key in ("example", "default", "const"):
        if key in schema and check.is_valid(schema[key]):
            return deepcopy(schema[key])
    for value in schema.get("enum", []):
        if check.is_valid(value):
            return deepcopy(value)
    kind = schema.get("type", "object" if "properties" in schema else "string")
    if isinstance(kind, list):
        kind = next((t for t in kind if t != "null"), "null")
    if kind == "object":
        result = {name: sample_value(child, depth + 1) for name, child in schema.get("properties", {}).items() if name in schema.get("required", []) and not child.get("readOnly")}
        for name, child in schema.get("properties", {}).items():
            if name not in result and not child.get("readOnly"):
                try:
                    result[name] = sample_value(child, depth + 1)
                except UnsupportedSchema:
                    pass
    elif kind == "array":
        count = schema.get("minItems", 0)
        if count > 20:
            raise UnsupportedSchema("数组采样大小超限")
        result = [sample_value(schema.get("items", {}), depth + 1) for _ in range(count)]
    elif kind in ("integer", "number"):
        low = schema.get("minimum", schema.get("exclusiveMinimum", 0))
        high = schema.get("maximum", schema.get("exclusiveMaximum", low + 100))
        candidates = [low, high, low + 1, high - 1, 0, 1]
        if "multipleOf" in schema:
            import math
            multiple = schema["multipleOf"]
            candidates += [math.ceil(low / multiple) * multiple, (math.ceil(low / multiple) + 1) * multiple]
        if kind == "integer":
            candidates = [int(v) for v in candidates if int(v) == v]
        result = next((v for v in candidates if check.is_valid(v)), None)
    elif kind == "boolean":
        result = True
    elif kind == "null":
        result = None
    else:
        minimum = schema.get("minLength", 1)
        if minimum > 2000:
            raise UnsupportedSchema("字符串采样长度超限")
        length = min(max(minimum, 1), schema.get("maxLength", max(minimum, 1)))
        candidates = ["a" * length, "sample", "test@example.com", "2026-01-01", "2026-01-01T00:00:00Z", "00000000-0000-4000-8000-000000000001", "https://example.com", "127.0.0.1"]
        result = next((value for value in candidates if check.is_valid(value)), None)
    if not check.is_valid(result):
        raise UnsupportedSchema("当前采样器无法构造满足 Schema 的确定性数据")
    return result


def pointer(parts) -> str:
    return "".join("/" + str(part).replace("~", "~0").replace("/", "~1") for part in parts)
