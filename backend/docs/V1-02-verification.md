# V1-02 验证记录

验证日期：2026-12-11。使用本地已配置的 OpenAI 兼容服务；凭证不写入报告。

## 模型能力

服务 `/v1/models` 返回的模型列表中包含 `deepseek-v4.1-flash-1017`。本地默认配置仍为 `Agents-A1`，下面对 DeepSeek 的验证通过临时覆盖模型名完成，没有修改 `.env`。

| 模型 | 普通对话 | LangChain Tool Calling |
| --- | --- | --- |
| `deepseek-v4.1-flash-1017` | 成功 | 成功：返回原生 `tool_calls`，工具名及参数通过校验，接口查询工具直接执行成功 |
| `Agents-A1` | 本次 30 秒内未完成，触发超时 | 本次探测调用失败；未证明支持，也不能据此判定供应商不支持 |

工具探测使用 `ChatModel.bind_tools` 和强制 `tool_choice`，验证了 `query_openapi_endpoints` 单次工具调用。没有把普通文本中的 JSON 当作工具调用，也没有启动 Agent 循环。该结果仅说明本次指定模型/端点的能力，不保证其他模型、并行工具或长链路调用。

复现（会消耗真实调用额度）：

```powershell
cd backend
.venv\Scripts\python.exe scripts/check_model_capabilities.py --model deepseek-v4.1-flash-1017
```

## AI 生成链路

使用 `examples/ai_generate_request.json`，通过 FastAPI TestClient 调用真实路由，同时使用真实 DeepSeek 服务生成候选：

- HTTP 状态：200。
- 规则用例：9 条。
- AI 候选：5 条；通过 5 条，拒绝 0 条。
- 重复合并：1 条。
- 最终待审核用例：13 条。
- AI 输出包括等价类、业务流程、异常场景和边界值类型；业务预期经过“待确认”检查。

这是一次真实生成结果，不是确定性的测试断言。后续调用的候选数量和质量可能不同。返回用例仍需人工审核，没有执行任何被测 HTTP 接口。

## 回归范围

自动化测试使用 Mock/Fake ChatModel、HTTP MockTransport 和直接 Tool.invoke，不依赖真实密钥。覆盖生成、无效 JSON、逐条拒绝及保留原因、未知接口/参数、错位数据、负向意图、重复与来源合并、业务预期待确认、工具参数、原生工具调用结果及不支持时的后端受控路径。

首次 V1-02 验证在 backend 目录使用 `.venv/Scripts/python.exe -m pytest -q` 运行，结果为 **85 passed**，包含原有 36 项回归检查；唯一警告来自原有 ParameterInfo.schema 字段名。`pip check` 返回 No broken requirements found，Python compileall 检查通过。

旧解析器的 `$ref` 未展开行为继续保留。V1-02 对无法可靠校验的引用/组合 Schema 会明确跳过规则采样或拒绝 AI 候选，不生成貌似已通过的结果。

## V1-02 收尾复验（2026-12-11）

本次将需求分析并入业务服务：请求省略 `analysis_result` 时先分析再生成，返回 `analysis_source: generated`；传入结果时复用，返回 `provided`。四个 LangChain 工具由后端受控调用，工具的实际返回值传入后续步骤。新增 6 项 API 集成测试使用真实上传、分析、生成路由和真实工具，仅 Mock 模型。全量结果为 **91 passed**。

真实服务使用本地凭证，临时指定 `deepseek-v4.1-flash-1017`，没有修改 `.env`：

| 验证 | 本次实测结果 |
| --- | --- |
| 原生 Tool Calling | 首次探测 `supported`：收到原生 `tool_calls`，工具参数经 Pydantic 校验，查询工具执行成功 |
| 不提供分析结果的完整生成 API | 两次请求均返回 HTTP 502，错误为脱敏的“模型服务调用失败，请检查服务状态和模型配置” |
| 失败定位 | 单独定位到首个需求分析调用，供应商返回 HTTP 429（OpenAIRateLimitError）；未继续生成或返回审核用例 |
| 后续工具探测 | 一次返回 `failed`，无法据此推翻首次成功结果；供应商当前可用性不稳定 |

本次没有取得真实“自动分析 → 候选生成”全流程成功结果；此前传入已有分析的 HTTP 200 记录仍保留在上方，不能当成本次自动分析链路成功。供应商限流解除后，按 README 中删除 `analysis_result` 的示例复验。程序不会为了绕过失败而伪造 AI 用例，也不会在真实生成失败时将规则用例包装为完整成功响应。

离线完整流程验证了：上传文档 → 查询工具 → 自动分析 → 规则工具 → LLM 候选 → 校验工具 → 去重工具 → 合并响应，以及传入分析时避免重复调用；覆盖未知接口隔离、重复合并、非法 JSON 的阶段中断、原生工具不支持时的受控降级。未执行任何被测 API。

## 用户要求重试后的真实验证（2026-12-11）

沿用本地同一 API 地址和密钥，不修改 `.env`，不输出凭证。本轮普通对话通过 LangChain ChatModel 实际请求；完整业务通过 FastAPI ASGI 路由实际请求供应商，没有 Mock 模型。

| 验证 | 本轮结果 |
| --- | --- |
| 默认模型 `Agents-A1` 普通中文对话 | 成功，回答“连接正常。” |
| `deepseek-v4.1-flash-1017` 普通中文对话 | 成功，回答“连接正常。” |
| DeepSeek 原生 Tool Calling | 首次失败，后续实际请求成功返回 `query_openapi_endpoints` 原生工具调用；此前已验证工具参数及执行 |
| DeepSeek 自动分析与生成 | 本轮一次请求仍返回脱敏 HTTP 502；本轮未取得 DeepSeek 自动分析全流程成功 |
| 默认 `Agents-A1` 自动分析与生成 | **HTTP 200**，需求分析与候选生成两次真实模型请求均成功；`analysis_source=generated`，`execution_mode=backend_controlled` |

默认模型完整生成结果：规则 9 条，AI 候选 1 条，通过 1 条、拒绝 0 条，重复合并 1 条，最终审核列表 9 条。候选与规则重复被合并，因此最终数量没有增加；这是实际校验结果，没有编造额外 AI 用例。未执行被测 HTTP 接口。

本轮确认原地址和密钥能够使用，默认模型也已完成真实完整链路。之前的 HTTP 429 只能证明那一次请求被服务端拒绝，不能单凭状态码推断账户余额不足。仍观察到间歇失败，单次成功不能保证供应商后续每次请求都稳定。
