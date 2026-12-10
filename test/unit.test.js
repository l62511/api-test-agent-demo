'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const YAML = require('yaml');

const { normalizeSpec } = require('../lib/specParser');
const { generateCases, mergeRules } = require('../lib/generator');
const { sampleValue, validateValue, requiredPaths } = require('../lib/schema');
const { statusMatches, failureHint, checkPass } = require('../lib/executor');

const SAMPLE = normalizeSpec(YAML.parse(require('fs').readFileSync(require('path').join(__dirname, '..', 'public', 'samples', 'openai-compatible.yaml'), 'utf8')));
const gen = (options = {}) => generateCases(SAMPLE, { baseUrl: 'http://localhost:8787/mock', ...options });

/* ------------------------------ 解析器 ------------------------------ */

test('Swagger 2.0 归一化：basePath 折进 serverUrl，body 参数转为 bodySchema', () => {
  const spec = normalizeSpec(
    YAML.parse(`
swagger: "2.0"
info: {title: S2, version: 1.0.0}
host: api.test.com
basePath: /api/v1
schemes: [https]
paths:
  /pets:
    post:
      parameters:
        - name: body
          in: body
          required: true
          schema:
            type: object
            required: [name]
            properties:
              name: {type: string, minLength: 2, maxLength: 10}
      responses:
        "201": {description: ok}
        "400": {description: bad}
`),
  );
  assert.equal(spec.format, 'Swagger 2.0');
  assert.equal(spec.serverUrl, 'https://api.test.com/api/v1');
  const ep = spec.endpoints[0];
  assert.equal(ep.method, 'POST');
  assert.equal(ep.bodyRequired, true);
  assert.deepEqual(ep.successStatuses, [201]);
  assert.deepEqual(ep.validationStatuses, [400]);
  assert.ok(ep.bodySchema.properties.name);
});

test('递归 $ref 被截断为 x-circular，不进入死循环', () => {
  const spec = normalizeSpec(
    YAML.parse(`
openapi: 3.0.3
info: {title: R, version: 1.0.0}
servers: [{url: "http://x.test"}]
paths:
  /nodes:
    post:
      requestBody:
        content:
          application/json:
            schema: {$ref: '#/components/schemas/Node'}
      responses:
        "200": {description: ok}
components:
  schemas:
    Node:
      type: object
      required: [name]
      properties:
        name: {type: string}
        children:
          type: array
          items: {$ref: '#/components/schemas/Node'}
`),
  );
  assert.ok(spec.warnings.some((w) => /递归引用/.test(w)));
});

/* ------------------------------ Schema ------------------------------ */

test('采样值必须满足自身 Schema', () => {
  const cases = [
    { type: 'integer', minimum: 5, maximum: 9 },
    { type: 'string', minLength: 3, maxLength: 6 },
    { type: 'string', enum: ['a', 'b'] },
    { type: 'array', minItems: 2, items: { type: 'integer', minimum: 1, maximum: 2 } },
    { type: 'object', required: ['x'], properties: { x: { type: 'boolean' } } },
  ];
  for (const schema of cases) {
    const value = sampleValue(schema);
    assert.equal(validateValue(schema, value, 'request').valid, true, `采样不合法：${JSON.stringify(schema)} -> ${JSON.stringify(value)}`);
  }
});

test('requiredPaths 只取响应声明的必填字段', () => {
  const paths = requiredPaths({ type: 'object', required: ['id', 'data'], properties: { id: { type: 'string' }, data: { type: 'object', required: ['name'], properties: { name: { type: 'string' } } } } });
  assert.deepEqual(paths.sort(), ['data', 'data.name', 'id']);
});

/* ------------------------------ 判定表 ------------------------------ */

test('判定表规则覆盖全部组合，且不会出现互相矛盾的动作', () => {
  const table = gen().groups.find((g) => g.id === 'decision').tables.find((t) => t.endpointKey === 'POST /v1/chat/completions');
  assert.ok(table, '未生成对话接口的判定表');
  const width = table.conditions.length;

  const covers = (pattern, values) => pattern.every((p, i) => p === '-' || p === values[i]);
  for (let mask = 0; mask < 2 ** width; mask += 1) {
    const values = Array.from({ length: width }, (_, i) => (mask & (1 << i) ? 'F' : 'T'));
    const matched = table.rules.filter((r) => covers(r.values, values));
    assert.ok(matched.length >= 1, `组合 ${values.join('')} 没有命中任何规则`);
    const expected = values.includes('F') ? '4xx' : '200';
    for (const rule of matched) {
      assert.equal(rule.expect, expected, `组合 ${values.join('')} 命中的规则 ${rule.id} 动作矛盾`);
    }
  }
});

test('判定表被化简到最小规则集', () => {
  const table = gen().groups.find((g) => g.id === 'decision').tables[0];
  // 任一条件不满足都应被拒绝，因此最小集 = 1 条全满足 + 每个条件各 1 条
  assert.equal(table.rules.length, table.conditions.length + 1);
  assert.ok(table.rules.length < table.rawCount);
});

test('mergeRules 不会因为合并顺序产生冗余规则', () => {
  const raw = [];
  for (let mask = 0; mask < 16; mask += 1) {
    const values = Array.from({ length: 4 }, (_, i) => (mask & (1 << i) ? 'F' : 'T'));
    raw.push({ values, action: values.includes('F') ? 'fail' : 'pass' });
  }
  const rules = mergeRules(raw);
  assert.equal(rules.length, 5);
  assert.ok(rules.every((r) => r.values.filter((v) => v !== '-').length === 4 || r.action === 'fail'));
});

/* ------------------------------ 生成器 ------------------------------ */

test('递归接口不会拖垮整批生成', () => {
  const spec = normalizeSpec(
    YAML.parse(`
openapi: 3.0.3
info: {title: R, version: 1.0.0}
servers: [{url: "http://x.test"}]
paths:
  /nodes:
    post:
      requestBody:
        required: true
        content:
          application/json:
            schema: {$ref: '#/components/schemas/Node'}
      responses:
        "200": {description: ok}
  /plain:
    post:
      requestBody:
        content:
          application/json:
            schema:
              type: object
              required: [name]
              properties:
                name: {type: string, minLength: 2, maxLength: 5}
      responses:
        "200": {description: ok}
components:
  schemas:
    Node:
      type: object
      required: [name]
      properties:
        name: {type: string}
        children:
          type: array
          items: {$ref: '#/components/schemas/Node'}
`),
  );
  const result = generateCases(spec, { baseUrl: 'http://x.test' });
  assert.ok(result.stats.total > 0, '整批用例不应因为一个递归接口而为空');
  assert.ok(result.stats.coveredEndpointCount >= 1);
});

test('单条用例的步骤级异常不会中断其他设计方法', () => {
  const broken = {
    ...SAMPLE,
    endpoints: [
      {
        ...SAMPLE.endpoints[0],
        key: 'GET /broken',
        bodySchema: { type: 'object', required: ['x'], properties: { x: { type: 'string' } } },
      },
    ],
  };
  const result = generateCases(broken, { baseUrl: 'http://x.test' });
  assert.ok(result.groups.some((g) => g.id === 'smoke'), '冒烟用例应仍然生成');
});

test('负向用例使用 4xx 语义而非写死 400/422', () => {
  const negative = gen().groups.flatMap((g) => g.cases).filter((c) => c.expect.kind === 'validation');
  assert.ok(negative.length > 0);
  for (const c of negative) {
    assert.equal(c.expect.statusRange, '4xx');
    assert.deepEqual(c.expect.exclude, [401, 403, 405, 429]);
    assert.equal(c.expect.statuses, undefined);
  }
});

test('用例编号在重新生成后保持稳定', () => {
  const a = gen().groups.flatMap((g) => g.cases).map((c) => c.id);
  const b = gen().groups.flatMap((g) => g.cases).map((c) => c.id);
  assert.deepEqual(a, b);
  assert.equal(new Set(a).size, a.length, '编号不能重复');
});

test('同一分组内不产生请求与期望完全相同的重复用例', () => {
  const key = (c) => {
    const expectation = Array.isArray(c.expect?.statuses) && c.expect.statuses.length ? c.expect.statuses.join(',') : c.expect?.statusRange || '';
    return `${c.endpointKey}|${JSON.stringify(c.request)}|${expectation}`;
  };
  for (const group of gen().groups) {
    const keys = group.cases.map(key);
    assert.equal(new Set(keys).size, keys.length, `${group.title} 存在重复用例`);
  }
});

test('判定表的每条规则都有对应的可执行用例', () => {
  const result = gen();
  const decision = result.groups.find((g) => g.id === 'decision');
  const ruleCount = decision.tables.reduce((n, t) => n + t.rules.length, 0);
  assert.equal(decision.cases.length, ruleCount);
  for (const c of decision.cases) assert.ok(c.rule && c.rule.id, `${c.id} 缺少规则编号`);
});

test('每条用例都带有可追溯的设计依据', () => {
  for (const c of gen().groups.flatMap((g) => g.cases)) {
    assert.ok(typeof c.basis === 'string' && c.basis.length > 0, `${c.id} 缺少 basis`);
  }
});

test('关闭某个设计方法后对应用例不再产生', () => {
  const result = gen({ methods: { decision: false, flow: false, security: false } });
  const ids = result.groups.map((g) => g.id);
  assert.deepEqual(ids, ['smoke', 'boundary', 'partition']);
});

/* ------------------------------ 断言判定 ------------------------------ */

test('4xx 期望排除鉴权与限流状态码', () => {
  const expect = { statusRange: '4xx', exclude: [401, 403, 405, 429] };
  assert.equal(statusMatches(expect, 400), true);
  assert.equal(statusMatches(expect, 404), true, '404 应被视为合法拒绝（如模型不存在）');
  assert.equal(statusMatches(expect, 422), true);
  assert.equal(statusMatches(expect, 401), false);
  assert.equal(statusMatches(expect, 429), false);
  assert.equal(statusMatches(expect, 200), false);
  assert.equal(statusMatches(expect, 500), false);
});

test('精确状态码期望不受区间影响', () => {
  assert.equal(statusMatches({ statuses: [201] }, 201), true);
  assert.equal(statusMatches({ statuses: [201] }, 200), false);
});

test('失败归因能区分「未拒绝非法参数」与「误拒合法请求」', () => {
  const reject = (status) => checkPass({ request: { method: 'POST' }, expect: { statusRange: '4xx', exclude: [401, 403, 405, 429] } }, status, {}, true);
  assert.match(reject(200).hint, /接受了非法请求/);
  assert.match(reject(401).hint, /鉴权/);

  const accept = (status) => checkPass({ request: { method: 'GET' }, expect: { statuses: [200] } }, status, {}, true);
  assert.match(accept(400).hint, /本应成功的请求被拒绝/);
  assert.match(accept(500).hint, /服务端错误/);
  assert.equal(accept(200).hint, '');
});

test('响应体缺字段时给出文档不一致的归因', () => {
  const result = checkPass(
    { request: { method: 'GET' }, expect: { statuses: [200], fields: [{ path: 'id', exists: true }] } },
    200,
    { name: 'x' },
    true,
  );
  assert.equal(result.ok, false);
  assert.match(result.hint, /必填字段/);
});

test('failureHint 对超时给出可读提示', () => {
  assert.match(failureHint({}, 0, [], '请求超时（>15000ms）'), /超时/);
});
