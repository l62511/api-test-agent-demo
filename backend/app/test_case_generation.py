"""Contracts shared by generation, validation, routes and LangChain tools."""

from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field, JsonValue, StringConstraints, model_validator

from .analysis import AnalysisResponse
from .models import EndpointInfo

Text = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=4000)]
CaseType = Literal["冒烟测试", "边界值测试", "等价类测试", "异常场景测试", "业务流程测试", "鉴权测试"]
Source = Literal["rule", "llm"]


class StrictModel(BaseModel):
    model_config = ConfigDict(extra="forbid")


class CaseData(StrictModel):
    path: dict[str, JsonValue] = Field(default_factory=dict)
    query: dict[str, JsonValue] = Field(default_factory=dict)
    headers: dict[str, JsonValue] = Field(default_factory=dict)
    cookies: dict[str, JsonValue] = Field(default_factory=dict)
    body: JsonValue = None


class ConstraintViolation(StrictModel):
    location: Literal["path", "query", "headers", "cookies", "body"]
    field: str  # JSON Pointer relative to this location, e.g. /items/0/quantity
    constraint: Literal["required", "type", "enum", "minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum", "minLength", "maxLength", "minItems", "maxItems", "pattern", "format", "multipleOf", "uniqueItems"]


class CaseStep(StrictModel):
    method: Annotated[str, Field(pattern=r"^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS|TRACE)$")]
    path: Annotated[str, Field(pattern=r"^/", max_length=2000)]
    test_data: CaseData


class CaseCandidate(CaseStep):
    name: Text
    test_type: CaseType
    scenario: Text
    expected_result: Text
    priority: Literal["P0", "P1", "P2", "P3"]
    design_basis: Text
    expected_status_codes: list[Annotated[int, Field(ge=100, le=599)]] = Field(default_factory=list, max_length=10)
    intent: Literal["valid", "invalid"] = "valid"
    expected_violations: list[ConstraintViolation] = Field(default_factory=list, max_length=20)
    steps: list[CaseStep] = Field(default_factory=list, max_length=10)

    @model_validator(mode="after")
    def check_intent(self):
        if self.intent == "valid" and self.expected_violations:
            raise ValueError("valid cases cannot declare intentional violations")
        if self.intent == "invalid" and not self.expected_violations:
            raise ValueError("invalid cases must declare expected violations")
        return self


class AICaseOutput(StrictModel):
    # Validate candidate rows separately so one bad row does not discard good ones.
    cases: list[dict[str, JsonValue]] = Field(max_length=100)


class ReviewCase(CaseCandidate):
    case_id: str
    source: Source
    sources: list[Source] = Field(default_factory=list)
    merged_from: list[str] = Field(default_factory=list)
    needs_confirmation: bool = True


class AIGenerateRequest(StrictModel):
    requirement: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=12000)]
    endpoints: list[EndpointInfo] = Field(min_length=1, max_length=100)
    analysis_result: AnalysisResponse | None = None

    @model_validator(mode="after")
    def check_analysis_scope(self):
        known = {f"{ep.method.upper()} {ep.path}" for ep in self.endpoints}
        if self.analysis_result is not None and any(key not in known for key in self.analysis_result.key_endpoints):
            raise ValueError("analysis_result.key_endpoints must belong to endpoints")
        if len(known) != len(self.endpoints):
            raise ValueError("duplicate endpoint definitions")
        return self


class RejectedCase(StrictModel):
    index: int
    case: dict[str, JsonValue]
    reasons: list[str]
    source: Source = "llm"


class CaseValidationReport(StrictModel):
    accepted: list[ReviewCase]
    rejected: list[RejectedCase]


class ValidationSummary(StrictModel):
    rule_count: int
    ai_received: int
    ai_accepted: int
    ai_rejected: int
    rule_rejected: int = 0
    duplicates_merged: int
    rejected_cases: list[RejectedCase]
    warnings: list[str] = Field(default_factory=list)


class AIGenerateResponse(StrictModel):
    rule_cases: list[ReviewCase]
    ai_cases: list[ReviewCase]
    merged_cases: list[ReviewCase]
    validation_summary: ValidationSummary
    analysis_result: AnalysisResponse
    analysis_source: Literal["generated", "provided"]
    execution_mode: Literal["backend_controlled"] = "backend_controlled"


class EndpointQuery(StrictModel):
    endpoints: list[EndpointInfo] = Field(min_length=1, max_length=100)
    method: str | None = None
    path: str | None = None


class RuleToolRequest(StrictModel):
    endpoints: list[EndpointInfo] = Field(min_length=1, max_length=100)


class CaseBatch(StrictModel):
    cases: list[dict[str, JsonValue]] = Field(max_length=1000)


class CaseValidationRequest(CaseBatch):
    endpoints: list[EndpointInfo] = Field(min_length=1, max_length=100)
