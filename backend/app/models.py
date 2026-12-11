from typing import Any

from pydantic import BaseModel, Field


class ParameterInfo(BaseModel):
    name: str
    location: str
    required: bool = False
    schema: dict[str, Any] = Field(default_factory=dict)


class EndpointInfo(BaseModel):
    path: str
    method: str
    summary: str = ""
    parameters: list[ParameterInfo] = Field(default_factory=list)
    request_body: dict[str, Any] | None = None
    responses: dict[str, Any] = Field(default_factory=dict)
    security_required: bool = False


class ParseResponse(BaseModel):
    title: str = ""
    version: str = ""
    endpoints: list[EndpointInfo]


class GenerateRequest(BaseModel):
    endpoints: list[EndpointInfo]


class TestCase(BaseModel):
    name: str
    method: str
    path: str
    test_data: dict[str, Any]
    expected_result: str
    priority: str


class GenerateResponse(BaseModel):
    cases: list[TestCase]
