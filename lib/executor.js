'use strict';

const { joinUrl, buildQuery } = require('./url');

const DEFAULT_TOKEN = 'sk-demo-key';

function interpolate(value, vars) {
  if (typeof value === 'string') {
    return value.replace(/\{\{([^}]+)\}\}/g, (m, key) => {
      const v = vars[key.trim()];
      return v === undefined || v === null ? m : String(v);
    });
  }
  if (Array.isArray(value)) return value.map((v) => interpolate(v, vars));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = interpolate(v, vars);
    return out;
  }
  return value;
}

function pickByPath(obj, dotted) {
  if (!dotted) return undefined;
  // 支持 "data.id" 与 "data[0].id"
  const parts = dotted.replace(/\[(\d+)\]/g, '.$1').split('.').filter(Boolean);
  let cur = obj;
  for (const p of parts) {
    if (cur === null || cur === undefined) return undefined;
    cur = cur[p];
  }
  return cur;
}

function checkPass(step, status) {
  const expect = step.expect || {};
  if (typeof expect.status === 'number') {
    return { ok: status === expect.status, detail: `期望 ${expect.status}，实际 ${status}` };
  }
  if (expect.statusRange === '4xx') {
    const ok = status >= 400 && status < 500;
    return { ok, detail: `期望 4xx，实际 ${status}` };
  }
  if (expect.statusRange === '2xx') {
    const ok = status >= 200 && status < 300;
    return { ok, detail: `期望 2xx，实际 ${status}` };
  }
  const ok = status >= 200 && status < 300;
  return { ok, detail: `期望成功，实际 ${status}` };
}

async function sendOnce({ baseUrl, token, step, timeoutMs }) {
  const req = step.request;
  const vars = step.vars || {};

  const pathResolved = String(req.path || '/').replace(/\{([^}]+)\}/g, (m, name) => {
    const raw = req.pathParams ? req.pathParams[name] : undefined;
    const v = interpolate(raw, vars);
    if (v === undefined || v === null || v === '') return m;
    return encodeURIComponent(String(v));
  });

  const query = interpolate(req.query || {}, vars);
  const url = joinUrl(baseUrl, pathResolved) + buildQuery(query);

  const headers = { Accept: 'application/json' };
  const authMode = req.auth || 'valid';
  if (authMode === 'valid') headers.Authorization = `Bearer ${token || DEFAULT_TOKEN}`;
  if (authMode === 'invalid') headers.Authorization = 'Bearer sk-invalid';
  for (const [k, v] of Object.entries(req.headers || {})) {
    if (v !== undefined && v !== null && v !== '') headers[k] = String(interpolate(v, vars));
  }

  const init = { method: req.method || 'GET', headers };
  if (req.body !== undefined && req.method !== 'GET' && req.method !== 'HEAD') {
    headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(interpolate(req.body, vars));
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs || 15000);
  const started = Date.now();
  let status = 0;
  let statusText = '';
  let raw = '';
  let json = null;
  let error = '';

  try {
    const res = await fetch(url, { ...init, signal: controller.signal });
    status = res.status;
    statusText = res.statusText;
    raw = await res.text();
    try {
      json = raw ? JSON.parse(raw) : null;
    } catch {
      json = null;
    }
  } catch (e) {
    error = e.name === 'AbortError' ? `请求超时（>${timeoutMs || 15000}ms）` : e.message || String(e);
  } finally {
    clearTimeout(timer);
  }

  const latency = Date.now() - started;
  const pass = error ? { ok: false, detail: `请求失败：${error}` } : checkPass(step, status);

  return {
    name: step.name || '',
    method: req.method || 'GET',
    url,
    status,
    statusText,
    latency,
    error,
    ok: pass.ok,
    detail: pass.detail,
    expect: step.expect || {},
    responsePreview: raw.length > 1600 ? raw.slice(0, 1600) + '…' : raw,
    responseJson: json,
  };
}

/**
 * 执行一条测试用例（支持多步骤流程）
 */
async function executeCase({ baseUrl, token, testCase, timeoutMs }) {
  const steps = Array.isArray(testCase.steps) && testCase.steps.length
    ? testCase.steps
    : [{ name: '', request: testCase.request, expect: testCase.expect }];

  const vars = {};
  const results = [];

  for (const step of steps) {
    const res = await sendOnce({ baseUrl, token, step: { ...step, vars }, timeoutMs });
    results.push(res);
    if (step.capture && res.responseJson) {
      for (const [varName, source] of Object.entries(step.capture)) {
        const val = pickByPath(res.responseJson, source);
        if (val !== undefined && val !== null) vars[varName] = val;
      }
    }
  }

  const pass = results.every((r) => r.ok);
  return {
    caseId: testCase.id,
    title: testCase.title,
    category: testCase.category,
    endpointKey: testCase.endpointKey,
    pass,
    steps: results,
    totalLatency: results.reduce((n, r) => n + r.latency, 0),
    status: results[0] ? results[0].status : 0,
  };
}

module.exports = { executeCase, DEFAULT_TOKEN };
