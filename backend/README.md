# Python 后端

独立 FastAPI 模块，为后续 Agent 化改造提供基础；当前只负责解析 OpenAPI JSON/YAML 和规则式冒烟用例生成，不调用大模型。

## 启动

```powershell
cd backend
python -m venv .venv
.venv\Scripts\Activate.ps1
pip install -r requirements.txt
uvicorn app.main:app --reload
```

服务地址为 `http://127.0.0.1:8000`，交互文档为 `/docs`。

> `/docs` 的 Swagger UI 资源已随项目附带在 `app/static/swagger/`，不再从 `cdn.jsdelivr.net` 拉取。
> 原因是内网或受限网络下该 CDN 不可达时，`/docs` 会返回 200 但整页白屏。
> 若删掉该目录，`/docs` 会自动退回 FastAPI 默认的 CDN 行为。

## 接口

- `GET /health`：健康检查。
- `POST /api/specs/parse`：以 multipart 字段 `file` 上传 `.json` 或 YAML 文件，返回标题、版本及接口路径、方法、参数和请求体。
- `POST /api/test-cases/generate`：传入解析接口返回的 `endpoints`，生成规则式冒烟用例。

```powershell
Invoke-RestMethod -Uri http://127.0.0.1:8000/api/specs/parse -Method Post -Form @{ file = Get-Item .\sample.yaml }
```

```json
{"endpoints":[{"path":"/items/{id}","method":"GET","parameters":[],"request_body":null}]}
```

测试：`python -m pytest`（在 `backend/` 目录执行）。
