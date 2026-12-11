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
- `POST /api/test-cases/ai-generate`：结合需求、接口信息和需求分析结果，生成并校验规则与 AI 用例，详见下文 V1-02。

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

## V1-02：AI 智能测试用例生成

新增 `POST /api/test-cases/ai-generate`，原 `/api/test-cases/generate` 的行为和响应格式保持不变。上传文档获取 `endpoints` 后，提交接口信息和原始需求即可完成自动需求分析与用例生成；也可以复用先前需求分析接口返回的结果。

请求字段：

| 字段 | 含义 |
| --- | --- |
| `requirement` | 原始需求，1–12000 字符 |
| `endpoints` | 已解析的 OpenAPI 接口列表，1–100 个；方法和路径不得重复 |
| `analysis_result` | 可选；省略或传 null 时自动分析。传入完整六项分析时直接复用，重点接口须属于本次 endpoints |

完整请求示例在 [examples/ai_generate_request.json](examples/ai_generate_request.json)，也可以在 `/docs` 中直接调用。PowerShell 示例（服务已启动）：

```powershell
Invoke-RestMethod -Uri http://127.0.0.1:8000/api/test-cases/ai-generate `
    -Method Post -ContentType 'application/json; charset=utf-8' `
    -Body ([System.IO.File]::ReadAllBytes((Resolve-Path examples/ai_generate_request.json)))
```

验证自动分析时，可从上述示例删除 `analysis_result` 后提交；真实模型会依次完成分析和候选生成：

```powershell
$request = Get-Content examples/ai_generate_request.json -Raw -Encoding utf8 | ConvertFrom-Json
$request.PSObject.Properties.Remove('analysis_result')
$body = [System.Text.Encoding]::UTF8.GetBytes(($request | ConvertTo-Json -Depth 100))
Invoke-RestMethod -Uri http://127.0.0.1:8000/api/test-cases/ai-generate `
    -Method Post -ContentType 'application/json; charset=utf-8' -Body $body
```

响应字段：

| 字段 | 含义 |
| --- | --- |
| `rule_cases` | 通过 Schema 校验的规则基准，包括冒烟、缺必填、边界和类型错误；文档要求鉴权时会补充鉴权场景 |
| `ai_cases` | 模型候选中已通过结构及文档检查的用例，仍待人工审核 |
| `merged_cases` | 规则和 AI 用例去重后最终供审核的列表 |
| `validation_summary` | 收到/接受/拒绝/合并数量、被拒用例及逐条原因、规则采样警告 |
| `execution_mode` | 固定 `backend_controlled`，由后端依次显式调用工具，不启动 Agent 循环 |
| `analysis_result` | 本次生成实际采用的六项需求分析结果 |
| `analysis_source` | `generated` 表示自动分析，`provided` 表示复用请求中的分析 |

每条用例具有 `case_id`、`name`、`method`、`path`、`test_type`、`scenario`、`test_data`、`expected_result`、`priority`、`design_basis`、`source`。类型支持“冒烟测试、边界值测试、等价类测试、异常场景测试、业务流程测试、鉴权测试”；优先级为 P0–P3；来源为 rule 或 llm，由服务端赋值，模型不能自称 rule。

数据按 `path/query/headers/cookies/body` 分位置保存；规则 ID 由内容稳定生成。`sources` 和 `merged_from` 保留被合并的来源及用例 ID。只有请求数据、意图、流程步骤和预期一致才合并；预期不同的用例分别保留。

### 负向测试与人工审核

故意非法的测试数据通过 `intent: invalid` 和 `expected_violations` 描述，程序实际计算 Schema 违规项并与声明逐项对比。例如 quantity 最小值为 1 时：

```json
{
  "intent": "invalid",
  "expected_violations": [
    {"location": "body", "field": "/quantity", "constraint": "minimum"}
  ]
}
```

`field` 是相对该位置的 JSON Pointer。正向用例 `intent: valid` 不得带违规项。无意的数据类型错误、未知参数、位置错误、额外违规或虚假的负向声明会被拒绝；不会因为类型为“异常场景测试”就绕过校验。流程 `steps` 为有序请求数组，逐步校验方法、路径和数据；本阶段仅支持静态有效步骤，不支持执行后提取变量。

所有 LLM 业务预期须含“待确认”，其 `needs_confirmation` 始终为 true。`expected_status_codes` 可引用文档声明的 responses 状态码，但状态码本身不足以证明业务语义。未知接口、未知字段或未声明的确定性状态码不会进入审核列表。拒绝项保留在 `validation_summary.rejected_cases` 中，不会混进 `merged_cases`。

整个模型输出不是完整 JSON 时返回 502；JSON 外壳正确而个别用例不合格时，返回 200，逐条隔离并记录原因，其余合格用例继续进入审核。配置缺失、调用失败和超时继续采用现有 503/502/504 和 `detail` 错误格式。

### LangChain Tools

`app/tools.py` 的四个 `@tool` 均有 Pydantic args_schema 和 JSON 可序列化返回值，可直接 `tool.invoke(arguments)`：

| 名称 | 参数 | 返回 |
| --- | --- | --- |
| `query_openapi_endpoints` | endpoints，method/path 可选过滤 | endpoints |
| `generate_rule_cases` | endpoints | accepted、rejected、warnings |
| `validate_test_cases` | cases 候选列表、endpoints | accepted、rejected（含逐条原因） |
| `deduplicate_test_cases` | cases（已校验 ReviewCase 列表） | cases、duplicates_merged |

业务服务显式调用查询工具 → 需求分析（未提供时）→ 规则生成工具 → 模型候选生成 → 校验工具 → 去重工具。查询结果传入需求分析和后续工具，规则输出作为模型基准，校验通过的 AI 用例与规则用例一并传入去重工具，最终工具输出用于响应。未提供分析结果时调用模型两次，复用分析结果时调用一次；分析失败会停止后续步骤。模型是否支持原生工具选择不影响这条受控流程。

`tests/test_generation_integration.py` 通过真实 FastAPI 上传、分析和生成路由及四个真实工具验证完整流程，仅替换模型响应；检查各步骤实际输入输出传递、复用分析、无效模型输出、错误接口、重复合并，以及原生 Tool Calling 不支持时的受控执行。

使用 `scripts/check_model_capabilities.py --model <模型ID>` 可单独验证真实模型，脚本只在手动运行时访问服务。DeepSeek 原生 tool_calls 及完整生成链路验证记录见 [docs/V1-02-verification.md](docs/V1-02-verification.md)。2026-12-11 重试后，本地默认模型 `Agents-A1` 普通对话及自动需求分析、候选生成完整链路均成功（HTTP 200）；DeepSeek 普通对话及原生工具调用也取得成功，但仍有间歇失败记录。验证使用原本地配置，没有修改密钥或默认模型。

### 新模块和限制

- `test_case_generation.py`：共享的用例、请求、响应、失败原因及工具参数模型。
- `case_schema.py`：Schema 规范化、确定性采样与 JSON Schema 校验。新增 jsonschema 是为了校验嵌套字段、类型、范围、长度、数组、格式等实际约束。
- `rule_case_generation.py`：复用旧 generate_cases 的基准，在独立适配层扩充边界、缺必填、类型和鉴权用例；旧规则接口无需改写。
- `case_validator.py`：校验接口、参数位置、嵌套字段、Schema 与负向意图；分离失败项并合并重复来源。
- `test_case_service.py`：组织受控工具与模型调用，不直接执行被测 HTTP 请求。
- `case_routes.py`：新增路由及脱敏错误处理，main.py 只挂载路由。
- `tool_capabilities.py`：独立检测 bind_tools/native tool_calls，不将普通对话伪装为工具调用。

当前仅支持 JSON 请求体。引用和组合 Schema（如 `$ref`、oneOf、allOf）、无法采样的 pattern 或过大数据会报告跳过/拒绝，不能将其当成已覆盖；解析器继续保留原有 `$ref` 行为。规则展开最多每接口 30 条、总计 500 条；超出会返回警告。响应信息和 security_required 是解析结果的新增可选元数据，旧请求不包含它们也继续有效。

请求体中的 null 目前按缺失请求体处理；鉴权用例不注入任何真实凭证，须人工确认环境中未由其他层补充鉴权。自然语言场景是否合理、用户业务规则是否真实仍需人工判断。结构化校验及来源标识不等于正式批准，也没有真实接口执行功能。

下一阶段 MCP 建议：把现有四个工具的 Pydantic 输入输出作为边界，用薄适配器映射到 MCP tool schema，复用纯函数并补充 MCP 协议集成测试；在此之前继续使用当前受控调用，无需先引入多 Agent 或新的存储依赖。
