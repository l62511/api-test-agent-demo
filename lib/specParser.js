'use strict';

const HTTP_METHODS = ['get', 'post', 'put', 'patch', 'delete', 'head', 'options'];
const SCHEMA_KEYS = ['type', 'format', 'enum', 'default', 'example', 'items', 'minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum', 'multipleOf', 'minLength', 'maxLength', 'pattern', 'minItems', 'maxItems', 'uniqueItems', 'nullable'];

function resolvePointer(root, ref) {
  if (typeof ref !== 'string' || !ref.startsWith('#/')) return undefined;
  let cur = root;
  for (const p of ref.slice(2).split('/').map((s) => s.replace(/~1/g, '/').replace(/~0/g, '~'))) {
    if (!cur || !Object.hasOwn(cur, p)) return undefined;
    cur = cur[p];
  }
  return cur;
}

function deref(node, root, depth = 0, stack = new Set(), ancestors = new Set()) {
  if (node === null || typeof node !== 'object') return node;
  if (depth > 48) return { 'x-unresolved': '超过引用解析深度限制' };
  if (ancestors.has(node)) return { 'x-circular': true };
  const nextAncestors = new Set(ancestors).add(node);
  if (Array.isArray(node)) return node.map((n) => deref(n, root, depth + 1, stack, nextAncestors));
  if (typeof node.$ref === 'string') {
    const ref = node.$ref;
    if (stack.has(ref)) return { 'x-circular': true, description: `递归引用 ${ref}` };
    const target = resolvePointer(root, ref);
    if (target === undefined) return { 'x-unresolved': ref };
    const resolved = deref(target, root, depth + 1, new Set(stack).add(ref), nextAncestors);
    const siblings = Object.fromEntries(Object.entries(node).filter(([k]) => k !== '$ref').map(([k, v]) => [k, deref(v, root, depth + 1, stack, nextAncestors)]));
    return Object.keys(siblings).length ? { ...resolved, ...siblings } : resolved;
  }
  return Object.fromEntries(Object.entries(node).map(([k, v]) => [k, deref(v, root, depth + 1, stack, nextAncestors)]));
}

function pickContent(content) {
  const mediaType = Object.keys(content || {}).find((k) => k.includes('json')) || Object.keys(content || {})[0] || '';
  return { mediaType, schema: content && content[mediaType] ? content[mediaType].schema ?? null : null };
}

function normalizeParam(p) {
  if (!p || typeof p !== 'object' || !p.name || !p.in) return null;
  return {
    name: p.name, in: p.in, required: p.required === true || p.in === 'path', description: p.description || '',
    schema: p.schema || Object.fromEntries(SCHEMA_KEYS.filter((k) => p[k] !== undefined).map((k) => [k, p[k]])),
    style: p.style, explode: p.explode, collectionFormat: p.collectionFormat,
  };
}

function serverValue(server) {
  return (server && server.url || '').replace(/\{([^}]+)\}/g, (m, key) => server.variables && server.variables[key] ? String(server.variables[key].default ?? m) : m);
}

function normalizeSpec(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('文档必须是 OpenAPI 对象');
  if (!(raw.swagger === '2.0' || /^3\.[01]\./.test(raw.openapi || ''))) throw new Error('目前支持 Swagger 2.0、OpenAPI 3.0.x / 3.1.x');
  if (!raw.paths || typeof raw.paths !== 'object' || Array.isArray(raw.paths)) throw new Error('文档缺少合法的 paths 对象');
  const spec = deref(raw, raw);
  const isSwagger2 = spec.swagger === '2.0';
  const warnings = [];
  const globalSecurity = spec.security || [];
  const securitySchemes = spec.components?.securitySchemes || spec.securityDefinitions || {};
  const serverUrl = isSwagger2 ? (spec.host ? `${(spec.schemes || ['https'])[0]}://${spec.host}${spec.basePath || ''}` : spec.basePath || '') : serverValue(spec.servers?.[0]);
  let basePath = spec.basePath || '';
  try { basePath = new URL(serverUrl).pathname.replace(/\/$/, ''); } catch { /* 相对服务器地址由用户填写 */ }
  const endpoints = [];
  for (const [rawPath, pathItem] of Object.entries(spec.paths)) {
    if (!rawPath.startsWith('/') || !pathItem || typeof pathItem !== 'object') continue;
    for (const method of HTTP_METHODS) {
      const op = pathItem[method];
      if (!op || typeof op !== 'object') continue;
      const key = `${method.toUpperCase()} ${rawPath}`;
      const paramMap = new Map();
      for (const p of [...(pathItem.parameters || []), ...(op.parameters || [])]) {
        const np = normalizeParam(p);
        if (np) paramMap.set(`${np.in}:${np.name}`, np);
      }
      const merged = [...paramMap.values()];
      const bodyParam = merged.find((p) => p.in === 'body');
      const content = op.requestBody ? pickContent(op.requestBody.content) : { schema: bodyParam?.schema || null, mediaType: (op.consumes || spec.consumes || ['application/json'])[0] };
      const security = op.security === undefined ? globalSecurity : op.security;
      const alternatives = (security || []).map((group) => Object.keys(group).map((id) => ({ id, ...(securitySchemes[id] || { type: 'unsupported' }) })));
      const requiresAuth = alternatives.length > 0 && !alternatives.some((g) => !g.length);
      const authSchemes = requiresAuth ? alternatives[0] : [];
      for (const scheme of authSchemes) {
        if (!(scheme.type === 'apiKey' || scheme.type === 'basic' || scheme.type === 'oauth2' || scheme.type === 'openIdConnect' || (scheme.type === 'http' && /^(bearer|basic)$/i.test(scheme.scheme)))) warnings.push(`${key} 的鉴权 ${scheme.id} 暂不支持，需要编辑请求后执行`);
      }
      const responses = op.responses || {};
      const successStatuses = Object.keys(responses).filter((c) => /^2\d\d$/.test(c)).map(Number);
      const successStatus = successStatuses[0] || 200;
      const responseSchemas = Object.fromEntries(Object.entries(responses).map(([code, response]) => [code, response.schema || pickContent(response.content).schema]).filter(([, schema]) => schema !== null && schema !== undefined));
      if (content.mediaType && !/json/.test(content.mediaType)) warnings.push(`${key} 的请求类型 ${content.mediaType} 暂不支持自动执行`);
      if (merged.some((p) => p.in === 'formData')) warnings.push(`${key} 含 formData 参数，暂不支持自动执行`);
      const epServer = serverValue(op.servers?.[0] || pathItem.servers?.[0]) || serverUrl;
      if (epServer !== serverUrl) warnings.push(`${key} 声明独立服务器 ${epServer}，执行前请核对 Base URL`);
      endpoints.push({ key, method: method.toUpperCase(), path: rawPath, summary: op.summary || op.description || '', description: op.description || '', operationId: op.operationId || '', tags: op.tags || [], params: merged.filter((p) => !['body', 'formData'].includes(p.in)), bodySchema: content.schema, bodyRequired: op.requestBody ? op.requestBody.required === true : bodyParam?.required === true, mediaType: content.mediaType || 'application/json', unsupportedBody: merged.some((p) => p.in === 'formData') || Boolean(content.schema && !/json/.test(content.mediaType)), responses, responseSchemas, successStatus, successStatuses: successStatuses.length ? successStatuses : [200], validationStatuses: [400, 422].filter((c) => Object.hasOwn(responses, c)), authSchemes, requiresAuth, deprecated: op.deprecated === true });
    }
  }
  if (!endpoints.length) warnings.push('文档中未解析到任何接口');
  if (!serverUrl) warnings.push('文档未声明服务器，请填写执行目标');
  const scan = (node, location = '#') => {
    if (!node || typeof node !== 'object') return;
    if (node['x-circular']) warnings.push(`${location} 存在递归引用，自动采样可能需要手动示例`);
    if (node['x-unresolved']) warnings.push(`${location} 引用未解析：${node['x-unresolved']}`);
    for (const [k, v] of Object.entries(node)) if (v && typeof v === 'object') scan(v, `${location}/${k}`);
  };
  scan(spec);
  return { title: spec.info?.title || '未命名接口文档', version: spec.info?.version || '', description: spec.info?.description || '', openapiVersion: spec.openapi || `swagger ${spec.swagger}`, format: isSwagger2 ? 'Swagger 2.0' : `OpenAPI ${spec.openapi}`, serverUrl, basePath, requiresAuth: endpoints.some((e) => e.requiresAuth), securitySchemes, tags: (spec.tags || []).map((t) => t.name), endpoints, warnings: [...new Set(warnings)], stats: { endpointCount: endpoints.length, pathCount: Object.keys(spec.paths).length, bodyCount: endpoints.filter((e) => e.bodySchema).length, authCount: endpoints.filter((e) => e.requiresAuth).length } };
}

module.exports = { normalizeSpec, deref, HTTP_METHODS };
