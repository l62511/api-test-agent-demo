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

在 backend 目录使用 `.venv/Scripts/python.exe -m pytest -q` 运行，结果为 **85 passed**，包含原有 36 项回归检查；唯一警告来自原有 ParameterInfo.schema 字段名。`pip check` 返回 No broken requirements found，Python compileall 检查通过。

旧解析器的 `$ref` 未展开行为继续保留。V1-02 对无法可靠校验的引用/组合 Schema 会明确跳过规则采样或拒绝 AI 候选，不生成貌似已通过的结果。
