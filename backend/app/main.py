import json
from pathlib import Path

import yaml
from fastapi import FastAPI, File, HTTPException, UploadFile
from fastapi.openapi.docs import get_swagger_ui_html
from fastapi.staticfiles import StaticFiles

from .generator import generate_cases
from .analysis import router as analysis_router
from .case_routes import router as case_router
from .models import GenerateRequest, GenerateResponse, ParseResponse
from .spec_parser import parse_spec

app = FastAPI(title="API 智能测试平台后端", version="0.1.0", docs_url=None)
app.include_router(analysis_router)
app.include_router(case_router)

# /docs 默认从 cdn.jsdelivr.net 拉 Swagger UI 资源，内网或受限网络下整页会白屏。
# 这里改为挂载随项目附带的静态资源（app/static/swagger），彻底不依赖外网。
_SWAGGER_DIR = Path(__file__).parent / "static" / "swagger"
_HAS_LOCAL_SWAGGER = (_SWAGGER_DIR / "swagger-ui-bundle.js").is_file()
if _HAS_LOCAL_SWAGGER:
    app.mount("/static/swagger", StaticFiles(directory=str(_SWAGGER_DIR)), name="swagger-static")


@app.get("/docs", include_in_schema=False)
def swagger_docs():
    if _HAS_LOCAL_SWAGGER:
        return get_swagger_ui_html(
            openapi_url=app.openapi_url,
            title=f"{app.title} - Swagger UI",
            swagger_js_url="/static/swagger/swagger-ui-bundle.js",
            swagger_css_url="/static/swagger/swagger-ui.css",
            swagger_favicon_url="data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg'/>",
        )
    return get_swagger_ui_html(openapi_url=app.openapi_url, title=f"{app.title} - Swagger UI")



@app.get("/health")
def health() -> dict[str, str]:
    return {"status": "ok"}


@app.post("/api/specs/parse", response_model=ParseResponse)
async def upload_spec(file: UploadFile = File(...)) -> ParseResponse:
    try:
        raw = await file.read()
        text = raw.decode("utf-8-sig")
        document = json.loads(text) if file.filename and file.filename.lower().endswith(".json") else yaml.safe_load(text)
        return parse_spec(document)
    except (UnicodeDecodeError, json.JSONDecodeError, yaml.YAMLError, ValueError) as exc:
        raise HTTPException(status_code=400, detail=f"OpenAPI 文档无效：{exc}") from exc


@app.post("/api/test-cases/generate", response_model=GenerateResponse)
def create_test_cases(request: GenerateRequest) -> GenerateResponse:
    return GenerateResponse(cases=generate_cases(request.endpoints))
