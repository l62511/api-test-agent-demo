'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const YAML = require('yaml');

const { normalizeSpec } = require('./lib/specParser');
const { generateCases } = require('./lib/generator');
const { JobManager } = require('./lib/jobManager');
const { handleMock } = require('./lib/mockApi');

const PORT = Number(process.env.PORT) || 8787;
const jobManager = new JobManager(process.env.TEST_DATA_DIR || path.join(__dirname, 'data'));
const PUBLIC_DIR = path.join(__dirname, 'public');
const MAX_BODY = 12 * 1024 * 1024;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.yaml': 'text/yaml; charset=utf-8',
  '.yml': 'text/yaml; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(new Error('请求体过大'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

/** 自动识别 JSON / YAML 并解析 */
function parseDocument(text) {
  if (typeof text !== 'string') throw new Error('文档内容必须是文本');
  const trimmed = text.trim();
  if (!trimmed) throw new Error('文档内容为空');

  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      return { data: JSON.parse(trimmed), format: 'JSON' };
    } catch (e) {
      // 回退到 YAML（JSON 是 YAML 的子集）
      try {
        return { data: YAML.parse(trimmed, { maxAliasCount: 50, schema: 'core' }), format: 'YAML' };
      } catch {
        throw new Error(`JSON 解析失败：${e.message}`);
      }
    }
  }
  try {
    return { data: YAML.parse(trimmed, { maxAliasCount: 50, schema: 'core' }), format: 'YAML' };
  } catch (e) {
    throw new Error(`YAML 解析失败：${e.message}`);
  }
}

async function handleApi(req, res, url) {
  const route = url.pathname;

  if (route === '/api/parse' && req.method === 'POST') {
    const raw = await readBody(req);
    let payload;
    try {
      payload = JSON.parse(raw || '{}');
    } catch {
      return sendJson(res, 400, { ok: false, error: '请求体不是合法 JSON' });
    }
    try {
      const { data, format } = parseDocument(payload.text);
      if (!data || typeof data !== 'object') throw new Error('文档结构无法识别');
      if (!data.paths && !data.openapi && !data.swagger) {
        throw new Error('未找到 paths / openapi / swagger 字段，这可能不是 OpenAPI 或 Swagger 文档');
      }
      const spec = normalizeSpec(data);
      spec.fileFormat = format;
      spec.fileName = payload.fileName || '';
      return sendJson(res, 200, { ok: true, spec });
    } catch (e) {
      return sendJson(res, 400, { ok: false, error: e.message });
    }
  }

  if (route === '/api/generate' && req.method === 'POST') {
    const raw = await readBody(req);
    let payload;
    try {
      payload = JSON.parse(raw || '{}');
    } catch {
      return sendJson(res, 400, { ok: false, error: '请求体不是合法 JSON' });
    }
    try {
      if (!payload.spec || !Array.isArray(payload.spec.endpoints)) {
        throw new Error('缺少已解析的 spec 数据，请先解析文档');
      }
      const result = generateCases(payload.spec, {
        endpointKeys: payload.endpointKeys,
        methods: payload.methods,
        baseUrl: payload.baseUrl,
        maxCasesPerGroup: payload.maxCasesPerGroup,
      });
      return sendJson(res, 200, { ok: true, ...result });
    } catch (e) {
      return sendJson(res, 400, { ok: false, error: e.message });
    }
  }

  if (route === '/api/plans' && req.method === 'POST') {
    try { return sendJson(res, 201, { ok: true, plan: jobManager.approve(JSON.parse(await readBody(req))) }); }
    catch (e) { return sendJson(res, 400, { ok: false, error: e.message }); }
  }
  if (route === '/api/jobs' && req.method === 'GET') return sendJson(res, 200, { ok: true, jobs: jobManager.list() });
  // 回读已确认快照：审计时需要证明「执行的就是当时确认的那批用例」。
  const planRoute = route.match(/^\/api\/plans\/([a-f0-9-]+)$/);
  if (planRoute && req.method === 'GET') {
    const plan = jobManager.getPlan(planRoute[1]);
    return sendJson(res, plan ? 200 : 404, plan ? { ok: true, plan } : { ok: false, error: '快照不存在或已过期' });
  }
  if (route === '/api/jobs' && req.method === 'POST') {
    try {
      const payload = JSON.parse(await readBody(req));
      return sendJson(res, 202, { ok: true, job: jobManager.start(payload.planId, payload) });
    } catch (e) { return sendJson(res, 400, { ok: false, error: e.message }); }
  }
  const jobRoute = route.match(/^\/api\/jobs\/([a-f0-9-]+)(?:\/(stop|report))?$/);
  if (jobRoute) {
    const [, id, action] = jobRoute;
    if (action === 'stop' && req.method === 'POST') {
      const job = jobManager.stop(id);
      return sendJson(res, job ? 200 : 404, job ? { ok: true, job } : { ok: false, error: '任务不存在' });
    }
    if (req.method === 'GET') {
      if (action === 'report') {
        const report = jobManager.report(id);
        if (!report) return sendJson(res, 404, { ok: false, error: '任务不存在' });
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Disposition': `attachment; filename="test-report-${id}.json"`, 'Cache-Control': 'no-store' });
        return res.end(JSON.stringify(report, null, 2));
      }
      // 轮询时可用 ?from=N 只取新增结果，避免每次传回整份执行记录。
      const job = jobManager.get(id, Math.max(0, Number(url.searchParams.get('from')) || 0));
      return sendJson(res, job ? 200 : 404, job ? { ok: true, job } : { ok: false, error: '任务不存在' });
    }
  }
  if (route === '/api/run') {
    return sendJson(res, 410, { ok: false, error: '该接口已下线：请先 POST /api/plans 确认用例快照，再 POST /api/jobs 创建执行任务' });
  }

  return sendJson(res, 404, { ok: false, error: `未知接口 ${req.method} ${route}` });
}

function serveStatic(req, res, url) {
  let pathname = decodeURIComponent(url.pathname);
  if (pathname === '/') pathname = '/index.html';

  const filePath = path.join(PUBLIC_DIR, path.normalize(pathname).replace(/^(\.\.[/\\])+/, ''));
  if (!filePath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    return res.end('Forbidden');
  }

  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('404 Not Found');
    }
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Cache-Control': ext === '.html' ? 'no-store' : 'public, max-age=60',
    });
    res.end(data);
  });
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    if (url.pathname.startsWith('/api/')) {
      await handleApi(req, res, url);
      return;
    }
    if (url.pathname.startsWith('/mock/')) {
      await handleMock(req, res, url);
      return;
    }
    serveStatic(req, res, url);
  } catch (e) {
    if (!res.headersSent) sendJson(res, 500, { ok: false, error: e.message || '服务端异常' });
    else res.end();
  }
});

if (require.main === module) server.listen(PORT, '127.0.0.1', () => {
  console.log('');
  console.log('  API 智能测试平台 Demo 已启动');
  console.log(`  控制台   http://localhost:${PORT}`);
  console.log(`  Mock API http://localhost:${PORT}/mock/v1`);
  console.log('');
});

module.exports = { server, parseDocument, jobManager };
