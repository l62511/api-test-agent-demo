'use strict';

const { joinUrl, buildQuery } = require('./url');
const { validateValue } = require('./schema');
const DEFAULT_TOKEN = 'sk-demo-key';

function interpolate(value, vars) {
  if (typeof value === 'string') {
    const exact = value.match(/^\{\{([^}]+)\}\}$/);
    const get = (name) => {
      const key = name.trim();
      if (!Object.hasOwn(vars, key) || vars[key] === undefined || vars[key] === null) throw new Error(`流程变量 ${key} 尚未提取`);
      return vars[key];
    };
    if (exact) return get(exact[1]);
    return value.replace(/\{\{([^}]+)\}\}/g, (_, key) => String(get(key)));
  }
  if (Array.isArray(value)) return value.map((v) => interpolate(v, vars));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, interpolate(v, vars)]));
  return value;
}
function pickByPath(obj, dotted) {
  const parts = String(dotted).replace(/\[(\d+)\]/g, '.$1').split('.').filter(Boolean);
  return parts.reduce((v, k) => v != null && Object.hasOwn(v, k) ? v[k] : undefined, obj);
}
function expectLabel(expect) {
  if (Array.isArray(expect.statuses) && expect.statuses.length) return expect.statuses.join('/');
  if (expect.statusRange) return expect.statusRange;
  return '2xx';
}

/**
 * 期望状态码判定。
 * - statuses：精确状态码集合（成功码、鉴权码、删除后 404 等）
 * - statusRange '4xx'：只要落在 4xx 且不在排除列表内即视为「参数被正确拒绝」，
 *   因为非法参数到底返回 400 / 404 / 422 属于服务端设计选择。
 */
function statusMatches(expect, status) {
  if (Array.isArray(expect.statuses) && expect.statuses.length) return expect.statuses.includes(status);
  if (expect.statusRange === '4xx') return status >= 400 && status < 500 && !(expect.exclude || []).includes(status);
  return status >= 200 && status < 300;
}

/**
 * 失败归因：把「红了」翻译成「大概是什么问题」，避免用户逐条读断言。
 */
function failureHint(expect, status, assertions, error) {
  if (error) return /超时/.test(error) ? '请求超时，服务可能不可用或该接口较慢' : `请求未能完成：${error}`;
  const fieldAssertion = assertions.find((a) => a.name.startsWith('字段 ') && !a.ok);
  if (fieldAssertion) return '响应缺少文档声明的必填字段，文档与实现不一致';
  const structure = assertions.find((a) => a.name === '响应结构');
  if (structure && !structure.ok) return '响应体不满足文档 Schema，文档与实现不一致';
  const statusAssertion = assertions.find((a) => a.name === '状态码');
  if (!statusAssertion || statusAssertion.ok) return '';
  const expect4xx = expect.statusRange === '4xx' || (expect.statuses || []).some((s) => s >= 400);
  if (status >= 500) return `服务端错误 ${status}，可能是接口异常而非参数问题`;
  if (expect4xx && status >= 200 && status < 300) return '服务端接受了非法请求，说明缺少对应的参数校验';
  if (expect4xx && (expect.exclude || []).includes(status)) return `返回 ${status}，属于鉴权/路由/限流错误，无法证明参数校验生效`;
  if (!expect4xx && status >= 400) return `本应成功的请求被拒绝（${status}），检查实现、凭证或自动生成的参数`;
  return `状态码 ${status} 不在期望范围内`;
}

function checkPass(step, status, json, parsedJson = true) {
  const expect = step.expect || {};
  const label = expectLabel(expect);
  const statusOk = statusMatches(expect, status);
  let statusDetail = `期望 ${label}，实际 ${status}`;
  // 命中 4xx 但与文档声明的错误码不同：不算失败，但值得记下来。
  if (statusOk && expect.documented?.length && !expect.documented.includes(status)) {
    statusDetail += `（文档声明 ${expect.documented.join('/')}，实现与之不一致）`;
  }
  const assertions = [{ name: '状态码', ok: statusOk, detail: statusDetail }];
  const schema = expect.responseSchema ?? expect.responseSchemas?.[status] ?? expect.responseSchemas?.[`${Math.floor(status / 100)}XX`] ?? expect.responseSchemas?.default;
  if (statusOk && schema !== undefined && status !== 204 && step.request.method !== 'HEAD') {
    const checked = parsedJson ? validateValue(schema, json, 'response') : { valid: false, errors: ['响应不是合法 JSON'] };
    assertions.push({ name: '响应结构', ok: checked.valid, detail: checked.valid ? '响应满足文档 Schema' : checked.errors.join('；') });
  }
  for (const field of expect.fields || []) {
    const actual = pickByPath(json, field.path);
    const matches = field.exists === true ? actual !== undefined : JSON.stringify(actual) === JSON.stringify(field.equals);
    assertions.push({ name: `字段 ${field.path}`, ok: matches, detail: matches ? '符合预期' : `实际 ${JSON.stringify(actual)}，期望 ${field.exists === true ? '字段存在' : JSON.stringify(field.equals)}` });
  }
  const ok = assertions.every((a) => a.ok);
  return { ok, detail: assertions.map((a) => a.detail).join('；'), assertions, hint: ok ? '' : failureHint(expect, status, assertions, '') };
}

function serializeQuery(query, styles = {}) {
  const sp = new URLSearchParams();
  for (const [key, value] of Object.entries(query || {})) {
    if (value === undefined) continue;
    const style = styles[`query:${key}`] || {};
    if (Array.isArray(value)) {
      if (style.collectionFormat === 'multi' || (style.explode !== false && (!style.style || style.style === 'form') && !style.collectionFormat)) value.forEach((v) => sp.append(key, String(v)));
      else sp.append(key, value.join(style.style === 'spaceDelimited' || style.collectionFormat === 'ssv' ? ' ' : style.style === 'pipeDelimited' || style.collectionFormat === 'pipes' ? '|' : ','));
    } else if (value && typeof value === 'object') {
      if (style.style === 'deepObject') for (const [k, v] of Object.entries(value)) sp.append(`${key}[${k}]`, String(v));
      else if (style.explode !== false) for (const [k, v] of Object.entries(value)) sp.append(k, String(v));
      else sp.append(key, Object.entries(value).flat().join(','));
    } else sp.append(key, value === null ? '' : String(value));
  }
  return sp.toString();
}

async function sendOnce({ baseUrl, token, credentials = {}, step, timeoutMs, signal }) {
  const started = Date.now();
  const req = step.request;
  let url = '';
  let status = 0;
  let statusText = '';
  let json = null;
  let raw = '';
  let error = '';
  let parsedJson = false;
  const controller = new AbortController();
  const abort = () => controller.abort();
  const timer = setTimeout(abort, timeoutMs);
  if (signal?.aborted) controller.abort();
  else signal?.addEventListener('abort', abort, { once: true });
  try {
    if (!req || !/^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)$/.test(req.method)) throw new Error('请求方法无效');
    const request = interpolate(req, step.vars || {});
    const path = String(request.path || '/').replace(/\{([^}]+)\}/g, (_, name) => {
      const v = request.pathParams?.[name];
      if (v === undefined || v === null || v === '') throw new Error(`路径参数 ${name} 未提供`);
      return encodeURIComponent(Array.isArray(v) ? v.join(',') : typeof v === 'object' ? Object.entries(v).flat().join(',') : String(v));
    });
    const query = { ...(request.query || {}) };
    const cookies = { ...(request.cookies || {}) };
    const headers = new Headers({ Accept: 'application/json', ...(request.headers || {}) });
    const mode = request.auth || 'none';
    const schemes = request.authSchemes || (mode !== 'none' ? [{ id: 'bearerAuth', type: 'http', scheme: 'bearer' }] : []);
    for (const scheme of schemes) {
      if (scheme.type === 'apiKey') {
        if (scheme.in === 'header') headers.delete(scheme.name);
        if (scheme.in === 'query') delete query[scheme.name];
        if (scheme.in === 'cookie') delete cookies[scheme.name];
      } else headers.delete('Authorization');
      if (mode === 'none') continue;
      let secret = mode === 'invalid' ? 'sk-invalid' : credentials[scheme.id] || token;
      const target = new URL(baseUrl);
      if (!secret && ['localhost', '127.0.0.1', '[::1]'].includes(target.hostname) && target.pathname.startsWith('/mock')) secret = DEFAULT_TOKEN;
      if (!secret) throw new Error(`缺少鉴权凭证：${scheme.id}`);
      if (scheme.type === 'apiKey') {
        if (scheme.in === 'header') headers.set(scheme.name, secret);
        else if (scheme.in === 'query') query[scheme.name] = secret;
        else if (scheme.in === 'cookie') cookies[scheme.name] = secret;
        else throw new Error(`不支持的 API Key 位置 ${scheme.in}`);
      } else if (scheme.type === 'basic' || (scheme.type === 'http' && /^basic$/i.test(scheme.scheme))) headers.set('Authorization', `Basic ${Buffer.from(secret).toString('base64')}`);
      else if (['oauth2', 'openIdConnect'].includes(scheme.type) || (scheme.type === 'http' && /^bearer$/i.test(scheme.scheme))) headers.set('Authorization', `Bearer ${secret}`);
      else throw new Error(`尚不支持鉴权方式 ${scheme.type}`);
    }
    if (Object.keys(cookies).length) headers.set('Cookie', Object.entries(cookies).map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('; '));
    const queryString = serializeQuery(query, request.paramStyles);
    url = joinUrl(baseUrl, path) + (queryString ? `?${queryString}` : '');
    const targetUrl = new URL(url);
    if (!['http:', 'https:'].includes(targetUrl.protocol)) throw new Error('只支持 HTTP / HTTPS 执行目标');
    const init = { method: request.method, headers, signal: controller.signal, redirect: 'manual' };
    if (request.body !== undefined && !['GET', 'HEAD'].includes(request.method)) { headers.set('Content-Type', 'application/json'); init.body = JSON.stringify(request.body); }
    const response = await fetch(url, init);
    status = response.status;
    statusText = response.statusText;
    if (response.body && typeof response.body.getReader === 'function') {
      const reader = response.body.getReader();
      const chunks = [];
      let bytes = 0;
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          bytes += value.byteLength;
          if (bytes > 2 * 1024 * 1024) { await reader.cancel(); throw new Error('响应超过 2MB，已终止读取'); }
          chunks.push(Buffer.from(value));
        }
      } finally { reader.releaseLock(); }
      raw = Buffer.concat(chunks).toString('utf8');
    } else raw = await response.text();
    try { json = JSON.parse(raw); parsedJson = true; } catch { /* 交给响应断言处理 */ }
  } catch (e) {
    error = controller.signal.aborted ? (signal?.aborted ? '用户停止执行' : `请求超时（>${timeoutMs}ms）`) : e.message;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
  }
  const pass = error
    ? { ok: false, detail: error, assertions: [{ name: '请求执行', ok: false, detail: error }], hint: failureHint({}, 0, [], error) }
    : checkPass(step, status, json, parsedJson);
  // URL 中的鉴权 query 需要脱敏，避免进入导出的报告。
  try { const safe = new URL(url); for (const scheme of req.authSchemes || []) if (scheme.type === 'apiKey' && scheme.in === 'query' && safe.searchParams.has(scheme.name)) safe.searchParams.set(scheme.name, '***'); url = safe.toString(); } catch { /* 请求尚未构造 */ }
  return { name: step.name || '', method: req?.method || '', url, status, statusText, latency: Date.now() - started, error, ok: pass.ok, detail: pass.detail, hint: pass.hint || '', assertions: pass.assertions, expect: step.expect || {}, responsePreview: raw.length > 1600 ? raw.slice(0, 1600) + '…' : raw, responseJson: json };
}

async function executeCase({ baseUrl, token, credentials, testCase, timeoutMs = 15000, signal }) {
  if (!testCase || typeof testCase !== 'object') throw new Error('缺少合法 testCase');
  const target = new URL(baseUrl);
  if (!['http:', 'https:'].includes(target.protocol) || target.username || target.password) throw new Error('Base URL 必须是 HTTP / HTTPS 地址，且不能包含账号密码');
  const steps = testCase.steps?.length ? testCase.steps : [{ request: testCase.request, expect: testCase.expect }];
  if (steps.length > 50) throw new Error('单条用例最多 50 个步骤');
  const vars = Object.create(null);
  const results = [];
  let blocked = '';
  for (const step of steps) {
    if (blocked || signal?.aborted) {
      results.push({ name: step.name || '', method: step.request?.method || '', url: '', status: 0, latency: 0, ok: false, skipped: true, detail: blocked || '用户停止执行', assertions: [], expect: step.expect || {} });
      continue;
    }
    const result = await sendOnce({ baseUrl, token, credentials, step: { ...step, vars }, timeoutMs: Math.max(100, Math.min(Number(timeoutMs) || 15000, 120000)), signal });
    results.push(result);
    if (result.ok && step.capture) {
      for (const [key, source] of Object.entries(step.capture)) {
        const value = pickByPath(result.responseJson, source);
        if (value === undefined || value === null) {
          result.ok = false;
          result.detail += `；提取失败：${source}`;
          result.assertions.push({ name: `提取 ${key}`, ok: false, detail: `响应缺少 ${source}` });
        } else vars[key] = value;
      }
    }
    if (!result.ok) blocked = `前置步骤「${step.name || '请求'}」失败，已跳过依赖步骤`;
  }
  const failedStep = results.find((r) => !r.ok);
  return { caseId: testCase.id, title: testCase.title, category: testCase.category, endpointKey: testCase.endpointKey, pass: results.length > 0 && results.every((r) => r.ok), steps: results, hint: failedStep ? failedStep.hint || '' : '', totalLatency: results.reduce((n, r) => n + r.latency, 0), status: results[0]?.status || 0, cancelled: signal?.aborted || false };
}
module.exports = { executeCase, DEFAULT_TOKEN, interpolate, checkPass, statusMatches, expectLabel, failureHint, serializeQuery };
