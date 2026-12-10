'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const SAMPLE = fs.readFileSync(path.join(__dirname, '..', 'public', 'samples', 'openai-compatible.yaml'), 'utf8');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'api-test-platform-'));
process.env.TEST_DATA_DIR = TMP;

const { server } = require('../server');

let base;
let extra;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function post(pathname, body) {
  const res = await fetch(base + pathname, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const data = await res.json();
  if (!res.ok || data.ok === false) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

async function get(pathname) {
  const res = await fetch(base + pathname);
  const data = await res.json();
  if (!res.ok || data.ok === false) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

async function waitJob(id, timeout = 90000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const { job } = await get(`/api/jobs/${id}`);
    if (job.status !== 'running' && job.status !== 'stopping') return job;
    await sleep(250);
  }
  throw new Error('任务执行超时');
}

/** 把 spec 走完「解析 → 生成 → 确认 → 执行」，返回最终任务 */
async function runAll(spec, { endpointKeys, baseUrl } = {}) {
  const target = baseUrl || `${base}/mock`;
  const { spec: parsed } = await post('/api/parse', { text: spec });
  const generated = await post('/api/generate', { spec: parsed, endpointKeys, baseUrl: target });
  const cases = generated.groups.flatMap((g) => g.cases);
  const { plan } = await post('/api/plans', {
    confirmed: true,
    baseUrl: target,
    specTitle: parsed.title,
    specVersion: parsed.version,
    cases,
    coverage: generated.stats,
    warnings: generated.warnings,
  });
  const { job } = await post('/api/jobs', { planId: plan.id, token: 'sk-demo-key' });
  return { job: await waitJob(job.id), plan, generated };
}

test.before(async () => {
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  if (extra) extra.close();
  await new Promise((r) => server.close(r));
  fs.rmSync(TMP, { recursive: true, force: true });
});

test('内置 Mock 上跑通「解析 → 生成 → 确认 → 执行」全链路', async () => {
  const { job, generated } = await runAll(SAMPLE);
  assert.equal(job.status, 'completed');
  assert.equal(job.summary.total, job.planned);
  assert.ok(job.planned > 100, `用例数量偏少：${job.planned}`);
  assert.equal(job.summary.fail, 0, `存在失败用例：${JSON.stringify(job.results.filter((r) => !r.pass).map((r) => [r.caseId, r.detail]))}`);
  assert.equal(job.summary.passRate, 100);
  assert.ok(generated.stats.coveredEndpointCount >= 8);
});

test('确认的快照带摘要，报告可通过接口归档下载', async () => {
  const { job, plan } = await runAll(SAMPLE, { endpointKeys: ['GET /v1/models'] });
  assert.match(plan.digest, /^[a-f0-9]{64}$/);

  const res = await fetch(`${base}/api/jobs/${job.id}/report`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-disposition') || '', /attachment/);
  const report = await res.json();
  assert.equal(report.confirmation.digest, plan.digest);
  assert.ok(Array.isArray(report.cases) && report.cases.length > 0);
  assert.equal(report.cases.length, job.planned);

  // 快照可单独回读，且与报告里的摘要一致
  const planRes = await fetch(`${base}/api/plans/${job.planId}`);
  assert.equal(planRes.status, 200);
  const { plan: readBack } = await planRes.json();
  assert.equal(readBack.digest, plan.digest);
  assert.equal(readBack.cases.length, job.planned);
  assert.equal(readBack.baseUrl, plan.baseUrl);

  const missing = await fetch(`${base}/api/plans/00000000-0000-0000-0000-000000000000`);
  assert.equal(missing.status, 404);
});

test('轮询使用 from 参数只返回增量结果', async () => {
  const { job } = await runAll(SAMPLE, { endpointKeys: ['GET /v1/models'] });
  const first = await get(`/api/jobs/${job.id}?from=0`);
  assert.equal(first.job.results.length, job.planned);
  assert.equal(first.job.resultCount, job.planned);

  const tail = await get(`/api/jobs/${job.id}?from=${job.planned}`);
  assert.equal(tail.job.results.length, 0);
  assert.equal(tail.job.resultCount, job.planned);
  assert.equal(tail.job.summary.pass, job.summary.pass);
});

test('未确认的用例不能创建执行任务', async () => {
  const res = await fetch(`${base}/api/plans`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ confirmed: false, baseUrl: `${base}/mock`, cases: [] }) });
  assert.equal(res.status, 400);
  const body = await res.json();
  assert.match(body.error, /确认/);
});

test('旧的一次性执行接口已下线，避免绕过快照', async () => {
  const res = await fetch(`${base}/api/run`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  assert.equal(res.status, 410);
});

test('面对不校验参数的实现，平台必须报出失败并给出归因', async () => {
  // 故意实现有缺陷的服务：忽略 temperature / top_p 的上下限
  extra = http.createServer((req, res) => {
    const send = (status, payload) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(payload));
    };
    if (!req.headers.authorization) return send(401, { error: 'missing key' });
    if (!req.url.startsWith('/v1/chat/completions')) return send(404, { error: 'not found' });
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      let parsed = {};
      try { parsed = JSON.parse(body || '{}'); } catch { return send(400, { error: 'bad json' }); }
      if (!parsed.model) return send(400, { error: 'model required' });
      if (!Array.isArray(parsed.messages) || !parsed.messages.length) return send(400, { error: 'messages required' });
      send(200, { id: 'x', object: 'chat.completion', model: parsed.model, choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }] });
    });
  });
  await new Promise((r) => extra.listen(0, '127.0.0.1', r));
  const buggy = `http://127.0.0.1:${extra.address().port}`;

  const { job } = await runAll(SAMPLE, { endpointKeys: ['POST /v1/chat/completions'], baseUrl: buggy });
  assert.equal(job.status, 'completed');
  assert.ok(job.summary.fail > 0, '实现缺少校验时必须报出失败');

  const failures = job.results.filter((r) => !r.pass);
  const temperature = failures.find((f) => /temperature/.test(f.title));
  assert.ok(temperature, '未捕获 temperature 越界未被拒绝的问题');
  assert.match(temperature.hint, /缺少对应的参数校验/);

  // 每条失败都应带可读归因，而不是只留一句状态码
  for (const f of failures) assert.ok(f.hint && f.hint.length > 0, `${f.caseId} 缺少失败归因`);
});
