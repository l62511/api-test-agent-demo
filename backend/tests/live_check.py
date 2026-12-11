"""真实 HTTP 冒烟脚本：对着已启动的 uvicorn 逐个打三个接口，打印可读结果。

用法（服务需先启动在 127.0.0.1:8000）：
    .venv/Scripts/python.exe tests/live_check.py

与 test_api.py 的区别：test_api.py 走 TestClient（不经过网络栈），
这里走真实 socket + multipart 编码，用于确认 /docs 上点按钮时的实际行为。
"""

from __future__ import annotations

import json
import sys
import time

import httpx

BASE = "http://127.0.0.1:8000"

SPEC_YAML = """openapi: 3.0.3
info:
  title: 订单服务 API
  version: 1.2.0
paths:
  /orders:
    post:
      summary: 创建订单
      requestBody:
        required: true
        content:
          application/json:
            schema:
              type: object
              required: [customerId, items]
              properties:
                customerId: {type: integer, minimum: 1}
                note: {type: string}
                items:
                  type: array
                  items:
                    type: object
                    required: [sku, qty]
                    properties:
                      sku: {type: string, example: SKU-001}
                      qty: {type: integer, minimum: 1}
      responses:
        "201": {description: Created}
  /orders/{orderId}:
    parameters:
      - {name: orderId, in: path, required: true, schema: {type: integer, minimum: 1}}
    get:
      summary: 查询订单详情
      parameters:
        - {name: fields, in: query, required: false, schema: {type: array, items: {type: string}}}
        - {name: X-Trace-Id, in: header, required: false, schema: {type: string}}
    delete:
      summary: 取消订单
"""

SPEC_REF = """openapi: 3.0.3
info: {title: 用到了 $ref, version: "1"}
paths:
  /users:
    post:
      summary: 创建用户
      requestBody:
        required: true
        content:
          application/json:
            schema: {$ref: "#/components/schemas/User"}
      responses: {"201": {description: Created}}
components:
  schemas:
    User:
      type: object
      required: [email]
      properties:
        email: {type: string, example: a@b.com}
"""

INVALID = '{"openapi": "3.0.0", "info": {"title": "缺 paths"}}'

results: list[tuple[str, bool, str]] = []


def check(label: str, ok: bool, detail: str) -> None:
    results.append((label, ok, detail))
    print(f"  [{'PASS' if ok else 'FAIL'}] {label} —— {detail}")


def dump(obj) -> str:
    return json.dumps(obj, ensure_ascii=False, indent=2)


def main() -> int:
    client = httpx.Client(base_url=BASE, timeout=10.0)

    print("\n=== 0. /docs 页面（Swagger UI 资源是否本地化） ===")
    t0 = time.perf_counter()
    doc = client.get("/docs")
    ms = (time.perf_counter() - t0) * 1000
    html = doc.text
    check("GET /docs 返回 200", doc.status_code == 200, f"{doc.status_code}, {ms:.0f}ms, {len(html)} bytes")
    local_js = "/static/swagger/swagger-ui-bundle.js" in html
    local_css = "/static/swagger/swagger-ui.css" in html
    check("页面引用本地 JS/CSS（无外网 CDN）", local_js and local_css, f"js={local_js} css={local_css} cdn={'cdn.jsdelivr.net' in html}")
    for asset in ("/static/swagger/swagger-ui-bundle.js", "/static/swagger/swagger-ui.css"):
        r = client.get(asset)
        check(f"静态资源 {asset.rsplit('/', 1)[-1]} 可访问", r.status_code == 200, f"{r.status_code}, {len(r.content):,} bytes")
    spec = client.get("/openapi.json")
    paths = list(spec.json().get("paths", {})) if spec.status_code == 200 else []
    # 新功能会追加路由，保留对原有三个接口的回归检查，不依赖顺序。
    required = {"/health", "/api/specs/parse", "/api/test-cases/generate"}
    check("GET /openapi.json 返回自身接口清单", spec.status_code == 200 and required.issubset(paths), f"{spec.status_code}, paths={paths}")

    print("\n=== 1. GET /health ===")
    t0 = time.perf_counter()
    r = client.get("/health")
    ms = (time.perf_counter() - t0) * 1000
    check("服务正常启动", r.status_code == 200 and r.json() == {"status": "ok"}, f"{r.status_code} {r.text} ({ms:.0f}ms)")

    print("\n=== 2. POST /api/specs/parse（上传 YAML） ===")
    t0 = time.perf_counter()
    r = client.post("/api/specs/parse", files={"file": ("orders.yaml", SPEC_YAML.encode(), "application/yaml")})
    ms = (time.perf_counter() - t0) * 1000
    ok = r.status_code == 200
    check("解析成功", ok, f"{r.status_code}, {ms:.0f}ms")
    if not ok:
        print(dump(r.json()))
        return 1
    parsed = r.json()
    eps = parsed["endpoints"]
    check("识别 title / version", parsed["title"] == "订单服务 API" and parsed["version"] == "1.2.0", f"{parsed['title']} v{parsed['version']}")
    check("接口数量 = 3", len(eps) == 3, f"{len(eps)} 个：{[(e['method'], e['path']) for e in eps]}")
    print(dump(parsed))

    post = next(e for e in eps if e["method"] == "POST")
    get = next(e for e in eps if e["method"] == "GET")
    dele = next(e for e in eps if e["method"] == "DELETE")
    check("requestBody 已提取", (post["request_body"] or {}).get("schema", {}).get("required") == ["customerId", "items"], f"media_type={(post['request_body'] or {}).get('media_type')}")
    check("path/query/header 参数识别正确", [p["location"] for p in get["parameters"]] == ["path", "query", "header"], f"{[(p['name'], p['location'], p['required']) for p in get['parameters']]}")
    check("path 级参数被继承到 GET/DELETE", len(get["parameters"]) == 3 and len(dele["parameters"]) == 1, f"GET={len(get['parameters'])} DELETE={len(dele['parameters'])}")

    print("\n=== 2b. POST /api/specs/parse（上传 JSON） ===")
    r = client.post("/api/specs/parse", files={"file": ("orders.json", json.dumps({"openapi": "3.0.3", "info": {"title": "JSON 版", "version": "2"}, "paths": {"/ping": {"get": {"summary": "ping"}}}}).encode(), "application/json")})
    check("JSON 分支可用", r.status_code == 200 and len(r.json()["endpoints"]) == 1, f"{r.status_code} {r.json().get('title') if r.status_code == 200 else r.text}")

    print("\n=== 2c. POST /api/specs/parse（非法文档应 400） ===")
    r = client.post("/api/specs/parse", files={"file": ("bad.json", INVALID.encode(), "application/json")})
    check("非法文档返回 400 且带中文提示", r.status_code == 400 and "OpenAPI 文档无效" in r.text, f"{r.status_code} {r.text}")

    print("\n=== 3. POST /api/test-cases/generate ===")
    t0 = time.perf_counter()
    r = client.post("/api/test-cases/generate", json={"endpoints": eps})
    ms = (time.perf_counter() - t0) * 1000
    ok = r.status_code == 200
    check("生成成功", ok, f"{r.status_code}, {ms:.0f}ms")
    if not ok:
        print(dump(r.json()))
        return 1
    cases = r.json()["cases"]
    print(dump(cases))
    check("每个接口至少 1 条用例", len(cases) == len(eps), f"{len(cases)} 条用例 / {len(eps)} 个接口")
    created = next(c for c in cases if c["method"] == "POST")
    check("请求体按 required + example 取值", created["test_data"]["body"] == {"customerId": 1, "items": [{"sku": "SKU-001", "qty": 1}]}, dump(created["test_data"]["body"]))
    detail = next(c for c in cases if c["method"] == "GET")
    check("required 参数落入 path/query", detail["test_data"]["path"] == {"orderId": 1} and detail["test_data"]["query"] == {}, dump(detail["test_data"]))
    check("期望结果与优先级齐备", all(c["expected_result"] and c["priority"] == "P1" for c in cases), "全部 P1 / 2xx 期望")

    print("\n=== 3b. 生成入参不合法应 422 ===")
    r = client.post("/api/test-cases/generate", json={"endpoints": [{"method": "GET"}]})
    check("缺字段被 Pydantic 拦截", r.status_code == 422, f"{r.status_code}")

    print("\n=== 4. 已知缺陷复现：$ref 未解析 ===")
    r = client.post("/api/specs/parse", files={"file": ("ref.yaml", SPEC_REF.encode(), "application/yaml")})
    body = r.json()["endpoints"][0]["request_body"]
    unresolved = body["schema"] == {"$ref": "#/components/schemas/User"}
    results.append(("$ref 缺陷复现（预期复现）", unresolved, ""))
    print(f"  [{'CONFIRMED' if unresolved else 'FIXED'}] request_body.schema = {dump(body['schema'])}")

    failed = [r_ for r_ in results if not r_[1] and "预期复现" not in r_[0]]
    print("\n" + "=" * 60)
    print(f"总计 {len(results)} 项检查，通过 {sum(1 for r_ in results if r_[1])}，失败 {len(failed)}")
    for label, _, detail in failed:
        print(f"  FAIL: {label} —— {detail}")
    print("=" * 60)
    return 0 if not failed else 1


if __name__ == "__main__":
    sys.exit(main())
