from fastapi.testclient import TestClient

from app.main import app

client = TestClient(app)

SPEC = '''openapi: 3.0.3
info: {title: Demo API, version: "1"}
paths:
  /items/{item_id}:
    get:
      summary: Read item
      parameters:
        - {name: item_id, in: path, required: true, schema: {type: integer, minimum: 1}}
        - {name: verbose, in: query, required: false, schema: {type: boolean}}
    post:
      requestBody:
        required: true
        content:
          application/json:
            schema:
              type: object
              required: [name]
              properties: {name: {type: string, example: Widget}}
      responses: {"201": {description: Created}}
'''


def test_health():
    assert client.get("/health").json() == {"status": "ok"}


def test_upload_yaml_parses_endpoints_parameters_and_body():
    response = client.post("/api/specs/parse", files={"file": ("api.yaml", SPEC, "application/yaml")})
    assert response.status_code == 200
    data = response.json()
    assert data["title"] == "Demo API"
    assert len(data["endpoints"]) == 2
    get = data["endpoints"][0]
    assert get["parameters"][0]["name"] == "item_id"
    post = data["endpoints"][1]
    assert post["request_body"]["schema"]["required"] == ["name"]


def test_generate_smoke_cases():
    parsed = client.post("/api/specs/parse", files={"file": ("api.yaml", SPEC)}).json()
    response = client.post("/api/test-cases/generate", json={"endpoints": parsed["endpoints"]})
    assert response.status_code == 200
    cases = response.json()["cases"]
    assert len(cases) == 2
    assert cases[0]["test_data"]["path"] == {"item_id": 1}
    assert cases[1]["test_data"]["body"] == {"name": "Widget"}
    assert all(case["priority"] == "P1" and case["expected_result"] for case in cases)


def test_invalid_document_returns_400():
    response = client.post("/api/specs/parse", files={"file": ("bad.json", '{"openapi":"3.0.0"}')})
    assert response.status_code == 400
