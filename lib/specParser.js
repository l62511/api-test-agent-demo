'use strict';

const HTTP_METHODS = ['get', 'post', 'put', 'patch', 'delete', 'head', 'options'];

/* ------------------------------------------------------------------ */
/* $ref 解析                                                            */
/* ------------------------------------------------------------------ */

function resolvePointer(root, ref) {
  if (typeof ref !== 'string' || !ref.startsWith('#/')) return null;
  const parts = ref.slice(2).split('/').map((s) => s.replace(/~1/g, '/').replace(/~0/g, '~'));
  let cur = root;
  for (const p of parts) {
    if (cur === null || cur === undefined) return null;
    cur = cur[p];
  }
  return cur === undefined ? null : cur;
}

/**
 * 递归展开 $ref。遇到循环引用时保留一个占位对象，避免死循环。
 */
function deref(node, root, depth = 0, stack = new Set()) {
  if (depth > 14 || node === null || typeof node !== 'object') return node;
  if (Array.isArray(node)) return node.map((n) => deref(n, root, depth + 1, stack));

  if (typeof node.$ref === 'string') {
    const ref = node.$ref;
    if (stack.has(ref)) {
      return { type: 'object', description: `递归引用 ${ref}`, 'x-circular': true };
    }
    const target = resolvePointer(root, ref);
    if (!target) {
      return { type: 'object', description: `未解析的引用 ${ref}`, 'x-unresolved': ref };
    }
    const nextStack = new Set(stack);
    nextStack.add(ref);
    const { $ref, ...siblings } = node;
    const resolved = deref(target, root, depth + 1, nextStack);
    if (resolved && typeof resolved === 'object' && !Array.isArray(resolved) && Object.keys(siblings).length) {
      return { ...resolved, ...siblings };
    }
    return resolved;
  }

  const out = {};
  for (const [k, v] of Object.entries(node)) out[k] = deref(v, root, depth + 1, stack);
  return out;
}

/* ------------------------------------------------------------------ */
/* 归一化                                                               */
/* ------------------------------------------------------------------ */

function pickContentSchema(content) {
  if (!content || typeof content !== 'object') return null;
  const keys = Object.keys(content);
  if (!keys.length) return null;
  const preferred = keys.find((k) => k.includes('json')) || keys[0];
  return content[preferred] ? content[preferred].schema || null : null;
}

function normalizeParam(p) {
  if (!p || typeof p !== 'object') return null;
  return {
    name: p.name || 'param',
    in: p.in || 'query',
    required: p.required === true || p.in === 'path',
    description: p.description || '',
    schema: p.schema || (p.type ? { type: p.type, enum: p.enum, minimum: p.minimum, maximum: p.maximum } : { type: 'string' }),
  };
}

function firstSuccessStatus(responses) {
  const codes = Object.keys(responses || {});
  for (const c of ['200', '201', '202', '204']) {
    if (codes.includes(c)) return Number(c);
  }
  const twoXX = codes.find((c) => /^2\d\d$/.test(c));
  return twoXX ? Number(twoXX) : 200;
}

function hasErrorStatus(responses, code) {
  return Object.prototype.hasOwnProperty.call(responses || {}, String(code));
}

/**
 * 把 OpenAPI 3.x / Swagger 2.0 文档归一化为项目内部结构
 */
function normalizeSpec(raw) {
  const spec = deref(raw, raw);
  const isSwagger2 = Boolean(spec.swagger);
  const info = spec.info || {};
  const warnings = [];

  let serverUrl = '';
  let basePath = '';
  if (!isSwagger2 && Array.isArray(spec.servers) && spec.servers.length) {
    serverUrl = spec.servers[0].url || '';
    try {
      basePath = new URL(serverUrl).pathname.replace(/\/$/, '');
    } catch {
      basePath = '';
    }
  } else if (isSwagger2) {
    basePath = spec.basePath || '';
    serverUrl = spec.host ? `https://${spec.host}${basePath}` : basePath;
  }

  const globalSecurity = Array.isArray(spec.security) ? spec.security : [];
  const securitySchemes =
    (spec.components && spec.components.securitySchemes) || spec.securityDefinitions || {};
  const requiresAuth = globalSecurity.length > 0 || Object.keys(securitySchemes).length > 0;

  const paths = spec.paths || {};
  const endpoints = [];

  for (const [rawPath, pathItem] of Object.entries(paths)) {
    if (!pathItem || typeof pathItem !== 'object') continue;
    for (const method of HTTP_METHODS) {
      const op = pathItem[method];
      if (!op || typeof op !== 'object') continue;

      const mergedParams = [];
      const seenParamKey = new Set();
      for (const p of [...(pathItem.parameters || []), ...(op.parameters || [])]) {
        const np = normalizeParam(p);
        if (!np) continue;
        const key = `${np.in}:${np.name}`;
        if (seenParamKey.has(key)) continue;
        seenParamKey.add(key);
        mergedParams.push(np);
      }

      // body
      let bodySchema = null;
      let bodyRequired = false;
      if (op.requestBody) {
        bodySchema = pickContentSchema(op.requestBody.content);
        bodyRequired = op.requestBody.required === true;
      } else {
        const bodyParam = mergedParams.find((p) => p.in === 'body');
        if (bodyParam) {
          bodySchema = bodyParam.schema;
          bodyRequired = bodyParam.required === true;
        }
      }

      const params = mergedParams.filter((p) => p.in !== 'body' && p.in !== 'formData');
      const responses = op.responses || {};
      const successStatus = firstSuccessStatus(responses);
      const expectsValidationError =
        hasErrorStatus(responses, 400) || hasErrorStatus(responses, 422) || hasErrorStatus(responses, 401);

      endpoints.push({
        key: `${method.toUpperCase()} ${rawPath}`,
        method: method.toUpperCase(),
        path: rawPath,
        summary: op.summary || op.description || '',
        description: op.description || '',
        operationId: op.operationId || '',
        tags: Array.isArray(op.tags) ? op.tags : [],
        params,
        bodySchema,
        bodyRequired,
        responses,
        successStatus,
        expectsValidationError,
        requiresAuth: requiresAuth && (op.security === undefined ? true : (op.security || []).length > 0),
        deprecated: op.deprecated === true,
      });
    }
  }

  if (!endpoints.length) warnings.push('文档中未解析到任何接口，请确认 paths 字段是否存在。');
  if (!serverUrl) warnings.push('文档未声明 servers/basePath，执行时需要手动填写 Base URL。');

  const circularCount = countKeys(spec, 'x-circular');
  if (circularCount) warnings.push(`检测到 ${circularCount} 处循环引用，已做截断处理。`);

  return {
    title: info.title || '未命名接口文档',
    version: info.version || '',
    description: info.description || '',
    openapiVersion: spec.openapi || (isSwagger2 ? `swagger ${spec.swagger}` : '未知'),
    format: isSwagger2 ? 'Swagger 2.0' : `OpenAPI ${spec.openapi || ''}`.trim(),
    serverUrl,
    basePath,
    requiresAuth,
    securitySchemes: Object.keys(securitySchemes),
    tags: Array.isArray(spec.tags) ? spec.tags.map((t) => t.name) : [],
    endpoints,
    warnings,
    stats: {
      endpointCount: endpoints.length,
      pathCount: Object.keys(paths).length,
      bodyCount: endpoints.filter((e) => e.bodySchema).length,
      authCount: endpoints.filter((e) => e.requiresAuth).length,
    },
  };
}

function countKeys(node, key, depth = 0) {
  if (depth > 16 || node === null || typeof node !== 'object') return 0;
  let n = 0;
  for (const [k, v] of Object.entries(node)) {
    if (k === key) n += 1;
    else if (v && typeof v === 'object') n += countKeys(v, key, depth + 1);
  }
  return n;
}

module.exports = { normalizeSpec, deref, HTTP_METHODS };
