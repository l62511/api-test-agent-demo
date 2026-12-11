# Python 后端

API Intelligence Agent V1.0 的独立 FastAPI 后端。保留 OpenAPI JSON/YAML 解析和规则式冒烟用例生成，新增基于 LangChain ChatModel 的测试需求分析。本阶段不执行测试请求，不引入 Agent 编排、数据库或检索组件。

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

## LLM 配置

建议 Python 3.10+，在项目的 `backend/.venv` 中安装依赖，避免修改全局 Python 环境。
在 `backend/` 下执行：

```powershell
Copy-Item .env.example .env
```

在本地 `.env` 中填写以下变量；`.env` 已由 `backend/.gitignore` 忽略，示例文件不包含密钥：

| 变量 | 说明 |
| --- | --- |
| `LLM_API_KEY` | 必填，模型服务密钥 |
| `LLM_BASE_URL` | 必填，OpenAI 兼容地址；示例预设 `https://discovery-api.intern-ai.org.cn/v1` |
| `LLM_MODEL` | 必填，供应商支持的确切模型 ID，不猜测默认值 |
| `LLM_TIMEOUT_SECONDS` | 默认 60，范围大于 0 且不超过 300 秒 |

也可直接设置操作系统环境变量，优先级高于 `.env`。`.env` 始终从 `backend/` 目录读取，与启动目录无关。配置修改后下一次需求分析请求生效，不在模块导入时初始化模型。未配置模型也可启动服务并使用已有接口。

模型通过 `langchain-openai` 的 `ChatOpenAI` 实现 `BaseChatModel` 接口，使用 Chat Completions API。只需要服务返回文本 JSON，不要求支持工具调用或供应商原生 JSON Schema。当前禁用自动重试，防止一次请求重复调用。返回内容须是完整 JSON，Markdown 围栏、截断 JSON、字段缺失、错误类型、空列表或空文本均拒绝；不会自动修复或把原始模型响应透传给前端。

## 模型连通性

`POST /api/llm/connectivity` 会向已配置模型发送固定的简短中文探测消息，成功时返回模型原文：

```powershell
Invoke-RestMethod -Uri http://127.0.0.1:8000/api/llm/connectivity -Method Post
```

未配置模型返回 503；调用失败返回 502；超时返回 504。接口错误和日志不会包含密钥或供应商原始异常信息。

## 测试需求分析

`POST /api/requirements/analyze` 接收需求及 `/api/specs/parse` 已返回的 `endpoints`。响应包含六个非空字符串列表：`test_objectives`、`test_scope`、`key_endpoints`、`test_scenarios`、`key_risks`、`test_strategies`。服务端会核对 `key_endpoints` 的方法和路径必须来自请求提供的 OpenAPI 接口。

```powershell
$payload = @{
    requirement = '验证创建订单的参数校验与重复提交'
    endpoints = @(@{
        path = '/orders'
        method = 'POST'
        summary = '创建订单'
        parameters = @()
        request_body = $null
    })
} | ConvertTo-Json -Depth 20
Invoke-RestMethod -Uri http://127.0.0.1:8000/api/requirements/analyze `
    -Method Post -ContentType 'application/json; charset=utf-8' `
    -Body ([System.Text.Encoding]::UTF8.GetBytes($payload))
```

示例响应：

```json
{
  "test_objectives": ["验证订单创建的参数校验"],
  "test_scope": ["POST /orders"],
  "key_endpoints": ["POST /orders"],
  "test_scenarios": ["缺少必填字段时拒绝请求，具体状态码待确认"],
  "key_risks": ["重复提交的预期行为需进一步确认"],
  "test_strategies": ["覆盖正常参数、必填字段缺失及重复提交场景"]
}
```

输入需求长度为 1–12000 字符，接口数量为 1–100。此功能会把需求和所提供的接口信息发送给配置的模型供应商，不发送整份原始上传文件。分析结果是建议，不会自动执行接口；现有 `/api/test-cases/generate` 仍只使用独立规则生成。

| HTTP 状态 | 含义 |
| --- | --- |
| 200 | 模型输出通过 Pydantic 校验，重点接口也都能在输入文档中找到 |
| 422 | 请求参数校验失败 |
| 503 | 模型配置缺失、无效或初始化失败 |
| 502 | 供应商调用失败，或模型输出未通过结构化校验 |
| 504 | 调用超时 |

## 模块与调用流程

- `config.py`：读取本地配置和环境变量，使用 `SecretStr` 保存密钥，配置错误不返回敏感输入值。
- `llm_service.py`：创建 `ChatOpenAI`，通过异步 `ainvoke` 调用 ChatModel，控制超时，再用 `model_validate_json` 校验响应；上游错误统一转为不含原始请求与响应的错误。
- `prompts.py`：集中管理带版本标识的需求分析 Prompt，以独立消息传入数据与输出 Schema。
- `analysis.py`：定义分析请求/响应模型，组织 Prompt 和模型调用，注册 FastAPI 路由；通过依赖注入替换测试模型。
- `main.py`：保留原有接口与本地 Swagger UI，挂载新增路由。

调用流程：请求校验 → 读取配置并初始化 ChatModel → 需求和接口信息填入 Prompt → 异步模型调用 → Pydantic 严格校验 → 返回结构化分析。

## 自动化测试

在 `backend/` 目录执行：

```powershell
.venv\Scripts\python.exe -m pytest -q
```

原有 `tests/test_api.py` 验证健康检查、文档解析和规则生成；`tests/test_analysis.py` 使用 LangChain Fake ChatModel、异步 Mock 和 HTTP MockTransport，覆盖连通性、正常分析、非法结构、输入校验、环境配置优先级、初始化失败、服务错误、超时及 OpenAI 兼容协议的请求构造。自动化测试不需要真实 API Key，也不会访问真实模型服务。

当前完成的是 Mock 协议验证；真实供应商的模型可用性和输出质量需在填写 `LLM_MODEL` 后单独联调。Pydantic 校验保证字段结构，不保证模型分析在语义上完全正确。
