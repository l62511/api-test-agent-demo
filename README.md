# API 智能测试平台 Demo

上传 OpenAPI / Swagger 文档 → 自动解析接口信息 → 按测试设计方法生成用例 → 人工确认 → 执行真实 HTTP 请求并展示结果。

![上传文档](docs/step1-upload.png)

## 快速开始

```bash
npm install      # 只有一个运行时依赖 js-yaml
npm start        # 默认 http://localhost:8787
```

Windows 下可直接双击 `start.bat`。

打开页面后点右上角 **「加载示例 Spec」**，即可用内置的 OpenAI 兼容接口跑通全流程，**不需要真实 API Key**。
点 **「连接内置 Mock」** 可把执行目标切到本地 Mock 服务（`/mock/v1`）。

## 四步流程

| 步骤 | 做什么 | 关键实现 |
| --- | --- | --- |
| 1 上传文档 | 拖拽 / 选择 / 粘贴 JSON 或 YAML | 服务端自动识别格式，`js-yaml` 解析，递归展开 `$ref`（含循环引用截断） |
| 2 解析接口 | 展示接口列表、参数与鉴权信息，勾选待测接口 | 兼容 OpenAPI 3.x 与 Swagger 2.0（`basePath`、`in: body` 参数均做归一化） |
| 3 确认用例 | 按方法分组查看用例，逐条勾选、查看请求体 | 边界值 / 等价类 / 判定表 / 流程 / 鉴权五类方法，判定表以表格形式展开 |
| 4 执行结果 | 实时进度、通过率、耗时、失败原因 | 服务端代发请求（规避浏览器 CORS），流程用例支持变量传递 |

![接口解析](docs/step2-endpoints.png)

## 用例生成方法

| 方法 | 生成逻辑 | 预期判定 |
| --- | --- | --- |
| 冒烟 | 只填必填参数 | 2xx |
| 边界值（BVA） | 数值取 `min-1 / min / min+1 / max-1 / max / max+1`；字符串取 `minLength-1 / minLength / maxLength / maxLength+1`；数组取 `minItems-1 / minItems`；枚举取合法值与非法值 | 区间内 2xx，越界 4xx |
| 等价类 | 缺失必填、类型错误（数字传字符串）、`null`、空数组、枚举外的值 | 4xx |
| 判定表 | 从必填项与带约束字段中提取条件（最多 3 个），生成「全满足 / 单条不满足 / 全部不满足」规则集 | 全满足 2xx，其余 4xx |
| 流程 / 状态迁移 | 自动识别 `POST 集合` + `GET/DELETE 单项` 的资源对，串联「创建 → 查询 → 删除 → 复查 404」；对话接口额外生成多轮上下文用例 | 每步分别断言，上一步返回值写回下一步 |
| 鉴权 | 不携带凭证、携带无效凭证 | 401 |

判定表：

![判定表](docs/step3-decision-table.png)

执行结果：

![执行结果](docs/step4-results.png)

## 内置 Mock 服务

`/mock/v1` 实现了与示例 Spec 完全对应的 OpenAI 风格接口（chat/completions、embeddings、models、files），并按真实语义校验参数，因此边界值与等价类用例才会「真的」通过或失败：

- 缺 `Authorization` → 401；`Bearer sk-invalid` → 401
- `model` 不在枚举内 → 404 `model_not_found`
- `temperature` 超出 `[0,2]`、`max_tokens` 超出 `[1,4096]`、`messages` 为空 → 400
- 文件资源支持创建 / 查询 / 删除，删除后再查询返回 404（`file-demo` 属演示固定数据，删除后会自动恢复，方便反复演示）

## 目录结构

```
server.js              HTTP 服务：静态资源 + /api/* + /mock/v1
lib/specParser.js      OpenAPI / Swagger 归一化，$ref 解析
lib/generator.js       用例生成（边界值 / 等价类 / 判定表 / 流程 / 鉴权）
lib/executor.js        请求执行器：鉴权注入、变量插值、断言、耗时统计
lib/mockApi.js         OpenAI 兼容 Mock 服务
lib/url.js             Base URL 拼接（避免 /v1 重复拼接）
public/                单页前端（原生 JS，无构建步骤）
public/samples/        示例 Spec
scripts/ui-check.js    可选的端到端自检脚本（CDP 驱动 Edge 无头，产出截图）
```

## 接到真实服务

在步骤 2 把 Base URL 换成真实地址、填上真实 Token，即可对真实接口执行；用例生成完全基于文档，不依赖 Mock。
如果目标服务没有实现文档里声明的校验（例如 `maxLength` 不生效），执行结果会如实标红——这正是接口测试要发现的问题。

## 已知边界

- 断言目前基于状态码（精确值或 4xx 区间），未做响应体字段级校验
- `oneOf/anyOf` 取第一个分支采样，组合场景未穷举
- 未实现 `multipart/form-data` 上传与 SSE 流式响应
- 接口很多的大文档会按分组截断（每组最多 60 条），避免一次生成上千条
