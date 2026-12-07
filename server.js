'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const yaml = require('js-yaml');

const { normalizeSpec } = require('./lib/specParser');
const { generateCases } = require('./lib/generator');
const { executeCase } = require('./lib/executor');
const { handleMock } = require('./lib/mockApi');

const PORT = Number(process.env.PORT) || 8787;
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
  const trimmed = (text || '').trim();
  if (!trimmed) throw new Error('文档内容为空');

  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      return { data: JSON.parse(trimmed), format: 'JSON' };
    } catch (e) {
      // 回退到 YAML（JSON 是 YAML 的子集）
      try {
        return { data: yaml.load(trimmed), format: 'YAML' };
      } catch {
        throw new Error(`JSON 解析失败：${e.message}`);
      }
    }
  }
  try {
    return { data: yaml.load(trimmed), format: 'YAML' };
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
      });
      return sendJson(res, 200, { ok: true, ...result });
    } catch (e) {
      return sendJson(res, 400, { ok: false, error: e.message });
    }
  }

  if (route === '/api/run' && req.method === 'POST') {
    const raw = await readBody(req);
    let payload;
    try {
      payload = JSON.parse(raw || '{}');
    } catch {
      return sendJson(res, 400, { ok: false, error: '请求体不是合法 JSON' });
    }
    try {
      if (!payload.testCase) throw new Error('缺少 testCase');
      const result = await executeCase({
        baseUrl: payload.baseUrl,
        token: payload.token,
        testCase: payload.testCase,
        timeoutMs: Number(payload.timeoutMs) || 15000,
      });
      return sendJson(res, 200, { ok: true, result });
    } catch (e) {
      return sendJson(res, 400, { ok: false, error: e.message });
    }
  }

  if (route === '/api/export' && req.method === 'POST') {
    const raw = await readBody(req);
    try {
      const payload = JSON.parse(raw || '{}');
      const report = {
        generatedAt: new Date().toISOString(),
        specTitle: payload.specTitle || '',
        baseUrl: payload.baseUrl || '',
        summary: payload.summary || {},
        results: payload.results || [],
      };
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Disposition': 'attachment; filename="test-report.json"',
      });
      return res.end(JSON.stringify(report, null, 2));
    } catch {
      return sendJson(res, 400, { ok: false, error: '导出失败' });
    }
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
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  try {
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

server.listen(PORT, () => {
  console.log('');
  console.log('  API 智能测试平台 Demo 已启动');
  console.log(`  控制台   http://localhost:${PORT}`);
  console.log(`  Mock API http://localhost:${PORT}/mock/v1`);
  console.log('');
});
