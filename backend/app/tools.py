"""Typed LangChain tools; backend explicitly invokes these without an agent loop."""

from langchain_core.tools import tool

from .case_validator import deduplicate_cases, validate_cases
from .models import EndpointInfo
from .rule_case_generation import generate_rule_review_cases
from .test_case_generation import CaseBatch, CaseValidationRequest, EndpointQuery, ReviewCase, RuleToolRequest


@tool("query_openapi_endpoints", args_schema=EndpointQuery)
def query_openapi_endpoints_tool(
    endpoints: list[EndpointInfo], method: str | None = None, path: str | None = None,
) -> dict:
    """Query supplied parsed OpenAPI endpoints by optional method and exact path. Returns {endpoints: [...]} without network access."""
    found = [ep for ep in endpoints if (method is None or ep.method.upper() == method.upper()) and (path is None or ep.path == path)]
    return {"endpoints": [ep.model_dump(mode="json") for ep in found]}


@tool("generate_rule_cases", args_schema=RuleToolRequest)
def generate_rule_cases_tool(endpoints: list[EndpointInfo]) -> dict:
    """Generate schema-validated deterministic smoke, missing-field, boundary and wrong-type cases. Returns accepted, rejected and warnings."""
    report, warnings = generate_rule_review_cases(endpoints)
    return {**report.model_dump(mode="json"), "warnings": warnings}


@tool("validate_test_cases", args_schema=CaseValidationRequest)
def validate_test_cases_tool(cases: list[dict], endpoints: list[EndpointInfo]) -> dict:
    """Validate LLM candidate rows against OpenAPI, returning accepted cases and rejected rows with reasons. No requests are executed."""
    return validate_cases(cases, endpoints).model_dump(mode="json")


@tool("deduplicate_test_cases", args_schema=CaseBatch)
def deduplicate_test_cases_tool(cases: list[dict]) -> dict:
    """Merge cases with identical requests and expectations. Retains sources and merged IDs. Input rows must be validated ReviewCase objects."""
    parsed = [ReviewCase.model_validate(case) for case in cases]
    result, duplicates = deduplicate_cases(parsed)
    return {"cases": [case.model_dump(mode="json") for case in result], "duplicates_merged": duplicates}


LANGCHAIN_TOOLS = [query_openapi_endpoints_tool, generate_rule_cases_tool, validate_test_cases_tool, deduplicate_test_cases_tool]
