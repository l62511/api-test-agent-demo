'use strict';

const { createHash } = require('crypto');
const { joinUrl, buildQuery } = require('./url');
const { sampleValue, validateValue, effectiveSchema, schemaType, numericBounds, requiredPaths, clone, MAX_SAMPLE_SIZE } = require('./schema');

const DESIGN = {
  smoke: '按文档约束生成一条基础合法请求，验证接口正常调用链路。',
  boundary: '在文档声明的取值边界上取邻近值，期望由 Schema 校验推导：区间内应成功，越界应被拒绝。',
  partition: '覆盖必填缺失、类型错误、空值与枚举外取值，期望服务端返回参数校验类 4xx。',
  decision: '把字段约束抽象为条件，按规则组合推导期望动作；等价规则已合并，— 表示该条件不影响结果。',
  flow: '按资源状态组织调用，提取真实响应；前置步骤失败后跳过依赖步骤。',
  security: '按接口声明的鉴权方式检查凭证缺失与无效。',
};

const TITLES = {
  smoke: '冒烟测试',
  boundary: '边界值分析',
  partition: '等价类划分',
  decision: '判定表驱动',
  flow: '业务流程 / 状态迁移',
  security: '安全与鉴权',
};

const CATEGORY_PREFIX = { smoke: 'SMK', boundary: 'BVA', partition: 'EQC', decision: 'DT', flow: 'FLW', security: 'SEC' };

// 参数校验失败时，鉴权、路由、限流类状态码不能用来说明「参数被正确拒绝」。
const VALIDATION_EXCLUDE = [401, 403, 405, 429];

/* ----------------------------- 用例编号 ------------------------------ */

function stableId(category, endpointKey, title) {
  const digest = createHash('sha1').update(`${endpointKey}|${category}|${title}`).digest('hex');
  return `${CATEGORY_PREFIX[category] || 'TC'}-${digest.slice(0, 5)}`;
}

/** 编号由「接口 + 设计方法 + 标题」哈希得出，重新生成后保持稳定，便于跨批次比对。 */
function assignIds(cases) {
  const seen = new Map();
  for (const c of cases) {
    let id = stableId(c.category, c.endpointKey, c.title);
    const count = seen.get(id) || 0;
    seen.set(id, count + 1);
    if (count) id = `${id}-${count + 1}`;
    c.id = id;
  }
}

/* ----------------------------- 字段目标 ------------------------------ */

function collectTargets(ep) {
  const targets = [];
  const authParams = (ep.authSchemes || []).filter((s) => s.type === 'apiKey').map((s) => `${s.in}:${s.name}`);
  for (const p of ep.params || []) {
    if (authParams.includes(`${p.in}:${p.name}`) || (p.in === 'header' && /^authorization$/i.test(p.name))) continue;
    targets.push({
      name: p.name,
      label: p.name,
      holder: ({ path: 'pathParams', query: 'query', header: 'headers', cookie: 'cookies' })[p.in],
      key: p.name,
      parts: [p.name],
      schema: p.schema || {},
      required: p.required,
      location: p.in,
      ancestors: [],
    });
  }
  const walk = (schema, parts, ancestors, depth) => {
    if (depth > 4 || targets.length >= 300) return;
    const s = effectiveSchema(schema);
    for (const [key, prop] of Object.entries(s.properties || {})) {
      if (prop.readOnly) continue;
      const next = [...parts, key];
      const label = next.map((p) => (typeof p === 'number' ? `[${p}]` : p)).join('.').replace(/\.\[/g, '[');
      targets.push({ name: label, label, holder: 'body', key: label, parts: next, schema: prop, required: (s.required || []).includes(key), location: 'body', ancestors });
      if (schemaType(prop) === 'object') walk(prop, next, [...ancestors, { parts: next, schema: prop }], depth + 1);
      if (schemaType(prop) === 'array' && effectiveSchema(prop).items) {
        const item = effectiveSchema(prop).items;
        if (schemaType(item) === 'object') walk(item, [...next, 0], [...ancestors, { parts: next, schema: prop }, { parts: [...next, 0], schema: item }], depth + 1);
      }
    }
  };
  if (ep.bodySchema) {
    if (schemaType(ep.bodySchema) === 'object') walk(ep.bodySchema, [], [], 0);
    else targets.push({ name: '请求体', label: '请求体', holder: 'body', key: '', parts: [], schema: ep.bodySchema, required: ep.bodyRequired, location: 'body', ancestors: [] });
  }
  return targets.filter((t) => t.holder);
}

function baseRequest(ep) {
  if (ep.unsupportedBody) throw new Error(`暂不支持 ${ep.mediaType} / formData 请求，请手动配置`);
  const req = {
    method: ep.method,
    path: ep.path,
    pathParams: {},
    query: {},
    headers: {},
    cookies: {},
    paramStyles: {},
    auth: ep.requiresAuth ? 'valid' : 'none',
    authSchemes: ep.authSchemes || [],
  };
  for (const p of ep.params || []) req.paramStyles[`${p.in}:${p.name}`] = { style: p.style, explode: p.explode, collectionFormat: p.collectionFormat };
  for (const t of collectTargets(ep).filter((t) => t.location !== 'body' && t.required)) req[t.holder][t.key] = sampleValue(t.schema, t.name);
  if (ep.bodySchema !== null && ep.bodySchema !== undefined) req.body = sampleValue(ep.bodySchema);
  return req;
}

function readAt(obj, parts) {
  return parts.reduce((v, p) => (v == null ? undefined : v[p]), obj);
}

function writeAt(obj, parts, value, remove = false) {
  let cur = obj;
  for (const part of parts.slice(0, -1)) {
    if (!Object.hasOwn(cur, part) || cur[part] === null || typeof cur[part] !== 'object') {
      Object.defineProperty(cur, part, { value: {}, enumerable: true, configurable: true, writable: true });
    }
    cur = cur[part];
  }
  const key = parts.at(-1);
  if (remove) delete cur[key];
  else Object.defineProperty(cur, key, { value: clone(value), enumerable: true, configurable: true, writable: true });
}

function mutate(req, t, value, remove = false) {
  for (const parent of t.ancestors) {
    if (readAt(req[t.holder], parent.parts) === undefined) writeAt(req[t.holder], parent.parts, sampleValue(parent.schema));
  }
  if (!t.parts.length) {
    if (remove) delete req[t.holder];
    else req[t.holder] = clone(value);
  } else writeAt(req[t.holder], t.parts, value, remove);
  return req;
}

/* ----------------------------- 期望构造 ------------------------------ */

function successExpect(ep, fields = []) {
  const statuses = ep.successStatuses || [ep.successStatus];
  return {
    kind: 'success',
    statuses,
    responseSchemas: ep.responseSchemas || {},
    fields,
    note: `期望 ${statuses.join('/')}${fields.length ? `，且响应包含 ${fields.length} 个必填字段` : ''}`,
  };
}

/**
 * 负向期望不再写死 400/422：参数非法时返回 400、404 还是 422 属于服务端设计选择，
 * 真正要卡住的是「必须被拒绝」以及「不能落进鉴权/路由/限流错误」。
 */
function negativeExpect(ep, reason) {
  const documented = (ep.validationStatuses || []).slice();
  return {
    kind: 'validation',
    statusRange: '4xx',
    exclude: VALIDATION_EXCLUDE,
    documented,
    reason: reason || '',
    responseSchemas: ep.responseSchemas || {},
    note: `期望 4xx 参数校验失败${documented.length ? `（文档声明 ${documented.join('/')}）` : ''}`,
  };
}

function authExpect(ep) {
  const statuses = [401, 403].filter((s) => Object.hasOwn(ep.responses || {}, s));
  const final = statuses.length ? statuses : [401];
  return { kind: 'auth', statuses: final, note: `期望 ${final.join('/')}，未通过鉴权` };
}

function expectFor(ep, valid, reason) {
  return valid ? successExpect(ep) : negativeExpect(ep, reason);
}

/* ----------------------------- 约束描述 ------------------------------ */

function constraintText(schema) {
  const s = effectiveSchema(schema);
  const type = schemaType(s);
  const parts = [];
  if (Array.isArray(s.enum) && s.enum.length) parts.push(`枚举 {${s.enum.slice(0, 5).join(', ')}${s.enum.length > 5 ? '…' : ''}}`);
  const { lower, upper } = numericBounds(s);
  if (Number.isFinite(lower)) parts.push(`${s.exclusiveMinimum === lower ? '>' : '≥'} ${lower}`);
  if (Number.isFinite(upper)) parts.push(`${s.exclusiveMaximum === upper ? '<' : '≤'} ${upper}`);
  if (s.minLength !== undefined) parts.push(`长度 ≥ ${s.minLength}`);
  if (s.maxLength !== undefined) parts.push(`长度 ≤ ${s.maxLength}`);
  if (s.minItems !== undefined) parts.push(`元素 ≥ ${s.minItems}`);
  if (s.maxItems !== undefined) parts.push(`元素 ≤ ${s.maxItems}`);
  if (s.multipleOf) parts.push(`倍数 ${s.multipleOf}`);
  if (s.pattern) parts.push(`正则 ${s.pattern}`);
  return parts.length ? `${type}（${parts.join('，')}）` : type;
}

/* ----------------------------- 边界值 ------------------------------- */

function boundaryValues(t) {
  const s = effectiveSchema(t.schema);
  const type = schemaType(s);
  const candidates = [];
  if (type === 'integer' || type === 'number') {
    const { lower, upper } = numericBounds(s);
    const interval = upper - lower;
    const delta = type === 'integer' ? 1 : (s.multipleOf || (Number.isFinite(interval) && interval > 0 ? Math.min(0.1, interval / 10) : 0.1));
    for (const bound of [lower, upper].filter(Number.isFinite)) {
      for (const offset of [-delta, 0, delta]) {
        const value = Number((bound + offset).toPrecision(14));
        const origin = offset === 0 ? `取边界值 ${bound}` : `边界 ${bound} ${offset < 0 ? '减' : '加'} ${Math.abs(offset)}`;
        candidates.push({ value, label: `边界邻近值 ${value}`, origin });
      }
    }
  } else if (type === 'string') {
    for (const bound of [s.minLength, s.maxLength].filter(Number.isInteger)) {
      for (const len of [bound - 1, bound, bound + 1]) {
        if (len < 0 || len > MAX_SAMPLE_SIZE) continue;
        let baseline;
        try { baseline = String(sampleValue(s, t.name)); } catch { baseline = 'a'; }
        candidates.push({ value: baseline.slice(0, len).padEnd(len, 'a'), label: `字符串长度 ${len}`, origin: `长度边界 ${bound}` });
      }
    }
  } else if (type === 'array') {
    for (const bound of [s.minItems, s.maxItems].filter(Number.isInteger)) {
      for (const len of [bound - 1, bound, bound + 1]) {
        if (len < 0 || len > MAX_SAMPLE_SIZE) continue;
        try {
          const item = sampleValue(s.items || {});
          candidates.push({ value: Array.from({ length: len }, () => clone(item)), label: `数组元素个数 ${len}`, origin: `数量边界 ${bound}` });
        } catch { /* 具体采样问题由基础请求验证报告 */ }
      }
    }
  }
  const seen = new Set();
  return candidates
    .filter((v) => {
      const key = JSON.stringify(v.value);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .map((v) => {
      let valid = false;
      try { valid = validateValue(t.schema, v.value, 'request').valid; } catch { valid = false; }
      return { ...v, valid };
    });
}

/**
 * 找一个违反文档约束的取值。
 * 优先选「类型错误」而不是「越界」，避免和边界值用例产生完全相同的请求。
 */
function invalidValue(t, exclude = []) {
  const s = effectiveSchema(t.schema);
  const { lower, upper } = numericBounds(s);
  const candidates = ['not-a-number', [], {}, false, null, '__not_in_enum__', -999];
  if (Number.isFinite(lower)) candidates.push(lower - 1);
  if (Number.isFinite(upper)) candidates.push(upper + 1);
  const blocked = new Set(exclude.map((v) => JSON.stringify(v)));
  return candidates.find((v) => {
    if (blocked.has(JSON.stringify(v))) return false;
    try { return !validateValue(t.schema, v, 'request').valid; } catch { return false; }
  });
}

/* ----------------------------- 判定表 ------------------------------- */

function isAncestor(a, b) {
  return a.parts.length < b.parts.length && a.parts.every((p, i) => p === b.parts[i]);
}

/**
 * 把一个字段的文档约束抽象成一条「条件」。
 * 条件不成立时给出具体非法取值，成立时沿用合法采样值。
 */
function conditionOf(t) {
  const s = effectiveSchema(t.schema);
  const type = schemaType(s);
  const { lower, upper } = numericBounds(s);

  if (Array.isArray(s.enum) && s.enum.length) {
    // 故意与等价类用例取不同的非法值，避免两个方法生成完全相同的请求。
    const bad = [false, -999, '__not_in_enum__'].find((v) => {
      try { return !validateValue(t.schema, v, 'request').valid; } catch { return false; }
    });
    if (bad !== undefined) {
      return { target: t, label: `${t.label} ∈ 枚举`, detail: constraintText(t.schema), violate: (req) => mutate(req, t, bad) };
    }
  }

  if ((type === 'integer' || type === 'number') && (Number.isFinite(lower) || Number.isFinite(upper))) {
    const delta = type === 'integer' ? 1 : (s.multipleOf || 0.1);
    const bad = Number.isFinite(upper) ? Number((upper + delta).toPrecision(14)) : Number((lower - delta).toPrecision(14));
    return {
      target: t,
      label: `${t.label} 落在 ${Number.isFinite(lower) ? lower : '-∞'} ~ ${Number.isFinite(upper) ? upper : '+∞'}`,
      detail: constraintText(t.schema),
      violate: (req) => mutate(req, t, bad),
    };
  }

  if (type === 'string' && (s.minLength !== undefined || s.maxLength !== undefined)) {
    const bad = s.maxLength !== undefined ? 'y'.repeat(Math.min(s.maxLength + 1, MAX_SAMPLE_SIZE)) : '';
    return { target: t, label: `${t.label} 长度合规`, detail: constraintText(t.schema), violate: (req) => mutate(req, t, bad) };
  }

  if (type === 'array' && (s.minItems !== undefined || s.maxItems !== undefined)) {
    let bad;
    if (s.maxItems !== undefined) {
      let item;
      try { item = sampleValue(s.items || {}); } catch { return null; }
      bad = Array.from({ length: Math.min(s.maxItems + 1, MAX_SAMPLE_SIZE) }, () => clone(item));
    } else bad = [];
    return { target: t, label: `${t.label} 数量合规`, detail: constraintText(t.schema), violate: (req) => mutate(req, t, bad) };
  }

  // 必填与否属于「存在性」，等价类已经覆盖；判定表只描述取值约束，避免两张表重复。
  return null;
}

/**
 * 化简判定表。
 * 逐条规则尝试把条件替换成 —（无关项），只要「所有符合该模式的组合动作一致」就接受，
 * 得到素数蕴涵项；再按动作与条件位置排序。这样同一动作的规则会被合并成最小规则集。
 */
function mergeRules(rules) {
  const width = rules[0]?.values.length || 0;
  const covers = (pattern, values) => pattern.every((p, i) => p === '-' || p === values[i]);
  const consistent = (pattern, action) => rules.filter((r) => covers(pattern, r.values)).every((r) => r.action === action);

  const primes = new Map();
  for (const rule of rules) {
    const pattern = [...rule.values];
    for (let k = 0; k < width; k += 1) {
      if (pattern[k] === '-') continue;
      const trial = [...pattern];
      trial[k] = '-';
      if (consistent(trial, rule.action)) pattern[k] = '-';
    }
    primes.set(`${pattern.join('')}|${rule.action}`, { values: pattern, action: rule.action });
  }

  return [...primes.values()].sort((a, b) => {
    const pa = a.action === 'pass' ? 0 : 1;
    const pb = b.action === 'pass' ? 0 : 1;
    if (pa !== pb) return pa - pb;
    const fa = a.values.findIndex((v) => v !== 'T');
    const fb = b.values.findIndex((v) => v !== 'T');
    return (fa === -1 ? 99 : fa) - (fb === -1 ? 99 : fb);
  });
}

function buildDecisionTable(ep, targets, baseline) {
  const conditions = [];
  for (const t of targets) {
    if (t.location === 'path') continue;
    if (t.location === 'header' && /^(authorization|content-type)$/i.test(t.name)) continue;
    // 父子字段的条件互相冲突（父字段为空时子字段无从设置），同一分支只取最外层一个。
    if (conditions.some((c) => isAncestor(c.target, t) || isAncestor(t, c.target))) continue;
    let condition;
    try { condition = conditionOf(t); } catch { condition = null; }
    if (!condition) continue;
    conditions.push(condition);
    if (conditions.length === 4) break;
  }
  if (conditions.length < 2) return null;

  const raw = [];
  for (let mask = 0; mask < 1 << conditions.length; mask += 1) {
    const values = conditions.map((_, i) => (mask & (1 << i) ? 'F' : 'T'));
    raw.push({ values, action: values.includes('F') ? 'fail' : 'pass' });
  }
  const rules = mergeRules(raw).map((r, i) => ({ ...r, id: `R${i + 1}` }));

  return {
    endpointKey: ep.key,
    title: `${ep.key} 字段约束判定表`,
    conditions: conditions.map((c) => ({ label: c.label, detail: c.detail })),
    rules,
    rawCount: raw.length,
    build: (rule) => {
      let req = clone(baseline);
      conditions.forEach((c, i) => {
        if (rule.values[i] === 'F') {
          req = c.violate(req);
          return;
        }
        try { req = mutate(req, c.target, sampleValue(c.target.schema, c.target.name)); } catch { /* 保留基线取值 */ }
      });
      return req;
    },
  };
}

/**
 * 同一分组内「请求完全相同 + 期望完全相同」的用例没有新增信息量
 * （典型来源：边界值恰好等于基线采样值），保留第一条即可。
 * 跨分组的重复请求保留下来：同一个请求被不同设计方法覆盖，属于可追溯的多方法覆盖。
 */
function dedupeCases(groups) {
  let removed = 0;
  for (const group of groups) {
    const seen = new Set();
    group.cases = group.cases.filter((c) => {
      const expectation = Array.isArray(c.expect?.statuses) && c.expect.statuses.length ? c.expect.statuses.join(',') : c.expect?.statusRange || '';
      const key = `${c.endpointKey}|${JSON.stringify(c.request)}|${expectation}`;
      if (seen.has(key)) { removed += 1; return false; }
      seen.add(key);
      return true;
    });
  }
  return removed;
}

/* ----------------------------- 主流程 ------------------------------- */

function generateCases(spec, options = {}) {
  const selected = new Set(options.endpointKeys || spec.endpoints.map((e) => e.key));
  const methods = { smoke: true, boundary: true, partition: true, decision: true, flow: true, security: true, ...(options.methods || {}) };
  const serverUrl = options.baseUrl || spec.serverUrl || '';
  const warnings = [];
  const failedEndpoints = [];
  const endpoints = spec.endpoints.filter((e) => selected.has(e.key));
  const groups = Object.fromEntries(Object.keys(DESIGN).map((id) => [id, { id, title: TITLES[id], subtitle: DESIGN[id], cases: [] }]));
  const eligible = [];

  const push = (ep, category, title, request, expect, extra = {}) => {
    const c = {
      endpointKey: ep.key,
      method: ep.method,
      path: ep.path,
      category,
      title,
      design: DESIGN[category],
      request,
      expect,
      expectNote: expect.note,
      enabled: true,
      basis: '',
      previewUrl: joinUrl(serverUrl, ep.path) + buildQuery(request.query),
      ...extra,
    };
    groups[category].cases.push(c);
    return c;
  };

  for (const ep of endpoints) {
    let baseline;
    try {
      baseline = baseRequest(ep);
    } catch (e) {
      warnings.push(`${ep.key} 未生成用例：${e.message}`);
      failedEndpoints.push({ key: ep.key, stage: '基础请求', error: e.message });
      continue;
    }
    eligible.push(ep);

    const targets = collectTargets(ep);
    if (targets.length >= 300) warnings.push(`${ep.key} 字段较多，仅分析前 300 个字段`);

    // 单个设计方法内部出错只影响该方法，不再拖垮整个接口或整批生成。
    const safe = (label, fn) => {
      try { fn(); }
      catch (e) {
        warnings.push(`${ep.key} 的${label}用例生成失败：${e.message}`);
        failedEndpoints.push({ key: ep.key, stage: label, error: e.message });
      }
    };

    const responseFields = requiredPaths(ep.responseSchemas?.[ep.successStatus]).map((path) => ({ path, exists: true }));

    if (methods.smoke) {
      safe('冒烟', () => {
        push(ep, 'smoke', `${ep.summary || ep.path} · 基础合法请求`, clone(baseline), successExpect(ep, responseFields), {
          basis: `仅填充文档声明的必填项；响应按 ${ep.successStatus} 的 Schema 校验结构${
            responseFields.length ? `，并校验 ${responseFields.length} 个必填字段（${responseFields.slice(0, 4).join('、')}${responseFields.length > 4 ? '…' : ''}）` : '，该响应未声明必填字段'
          }`,
        });
      });
    }

    if (methods.boundary) {
      safe('边界值', () => {
        for (const t of targets) {
          for (const value of boundaryValues(t)) {
            push(
              ep,
              'boundary',
              `${t.label} · ${value.label} · ${value.valid ? '合法' : '非法'}`,
              mutate(clone(baseline), t, value.value),
              expectFor(ep, value.valid, `${t.label} 取值 ${JSON.stringify(value.value)} 不符合 ${constraintText(t.schema)}`),
              { basis: `文档约束 ${t.label}：${constraintText(t.schema)}；本次取值 ${JSON.stringify(value.value)}（${value.origin}），Schema 判定为${value.valid ? '合法' : '非法'}` },
            );
          }
        }
      });
    }

    if (methods.partition) {
      safe('等价类', () => {
        if (ep.bodyRequired) {
          const req = clone(baseline);
          delete req.body;
          push(ep, 'partition', '缺少必填请求体', req, negativeExpect(ep, 'requestBody.required = true'), {
            basis: '文档声明 requestBody 必填，此处整体省略请求体',
          });
        }
        for (const t of targets) {
          const schema = effectiveSchema(t.schema);
          const enumValues = Array.isArray(schema.enum) && schema.enum.length ? schema.enum : null;
          const used = [];

          // 缺失 path 参数会变成另一个路由，无法用来证明该接口的参数校验。
          if (t.required && t.location !== 'path') {
            push(ep, 'partition', `缺少必填参数 ${t.label}`, mutate(clone(baseline), t, undefined, true), negativeExpect(ep, `${t.label} 为必填`), {
              basis: `文档把 ${t.label} 标为 required，此处省略该字段`,
            });
          }

          let nullable = false;
          try { nullable = validateValue(t.schema, null, 'request').valid; } catch { nullable = false; }
          if (t.location === 'body' && !nullable) {
            push(ep, 'partition', `${t.label} 传入 null`, mutate(clone(baseline), t, null), negativeExpect(ep, `${t.label} 不允许 null`), {
              basis: `文档未声明 ${t.label} 可为 null（nullable 未开启），此处传 null`,
            });
            used.push(null);
          }

          if (enumValues) {
            // 枚举字段的非法取值只有一类，不再额外生成「类型错误」用例避免重复。
            const value = ['__not_in_enum__', -999, false].find((v) => {
              if (used.some((u) => JSON.stringify(u) === JSON.stringify(v))) return false;
              try { return !validateValue(t.schema, v, 'request').valid; } catch { return false; }
            });
            if (value !== undefined) {
              push(ep, 'partition', `${t.label} 枚举外取值`, mutate(clone(baseline), t, value), negativeExpect(ep, `${t.label} 不在枚举内`), {
                basis: `文档把 ${t.label} 限定为枚举 {${enumValues.join(', ')}}；本次传入 ${JSON.stringify(value)}`,
              });
            }
            continue;
          }

          if (t.location === 'body' || ['number', 'integer'].includes(schemaType(t.schema))) {
            const value = invalidValue(t, used);
            if (value !== undefined) {
              push(ep, 'partition', `${t.label} 类型或取值非法`, mutate(clone(baseline), t, value), negativeExpect(ep, `${t.label} 类型或取值非法`), {
                basis: `文档约束 ${t.label}：${constraintText(t.schema)}；本次传入 ${JSON.stringify(value)}，类型或取值不匹配`,
              });
            }
          }
        }
      });
    }

    if (methods.decision) {
      safe('判定表', () => {
        const table = buildDecisionTable(ep, targets, baseline);
        if (!table) return;
        for (const rule of table.rules) {
          const valid = rule.action === 'pass';
          const shown = rule.values.map((v) => (v === '-' ? '—' : v)).join(' / ');
          push(ep, 'decision', `${rule.id} · ${shown} → ${valid ? '通过' : '拒绝'}`, table.build(rule), expectFor(ep, valid, '存在不满足的条件'), {
            basis: `判定表「${table.title}」规则 ${rule.id}：${table.conditions.map((c, i) => `${c.label}=${rule.values[i]}`).join('；')}`,
            rule: { id: rule.id, table: ep.key, conditions: table.conditions.map((c) => c.label), values: rule.values },
          });
        }
        groups.decision.tables ||= [];
        groups.decision.tables.push({
          endpointKey: ep.key,
          title: table.title,
          conditions: table.conditions,
          rules: table.rules.map((r) => ({
            id: r.id,
            values: r.values,
            expect: r.action === 'pass' ? (ep.successStatuses || [ep.successStatus]).join('/') : '4xx',
            desc: r.action === 'pass' ? '全部约束满足' : '存在不满足的条件',
          })),
          rawCount: table.rawCount,
        });
      });
    }

    if (methods.security && ep.requiresAuth) {
      safe('鉴权', () => {
        for (const mode of ['none', 'invalid']) {
          push(ep, 'security', `${mode === 'none' ? '缺失' : '无效'}凭证 · ${ep.path}`, { ...clone(baseline), auth: mode }, authExpect(ep), {
            basis: `接口声明鉴权 ${(ep.authSchemes || []).map((s) => (s.scheme ? `${s.type}/${s.scheme}` : s.type)).join('、') || '需要凭证'}；本次${mode === 'none' ? '不携带凭证' : '携带无效凭证'}`,
          });
        }
      });
    }
  }

  if (methods.flow) {
    try {
      buildFlows(eligible, push, warnings, failedEndpoints);
    } catch (e) {
      warnings.push(`流程用例生成失败：${e.message}`);
    }
  }

  const deduped = dedupeCases(Object.values(groups));

  const max = Math.max(1, Math.min(Number(options.maxCasesPerGroup) || 500, 2000));
  const truncated = [];
  for (const group of Object.values(groups)) {
    if (group.cases.length <= max) continue;
    // 按接口轮转分配，避免前面的接口占满整个分组。
    const buckets = new Map();
    for (const c of group.cases) {
      if (!buckets.has(c.endpointKey)) buckets.set(c.endpointKey, []);
      buckets.get(c.endpointKey).push(c);
    }
    const kept = [];
    for (let round = 0; kept.length < max; round += 1) {
      let added = false;
      for (const bucket of buckets.values()) {
        if (bucket[round] && kept.length < max) { kept.push(bucket[round]); added = true; }
      }
      if (!added) break;
    }
    truncated.push({ category: group.id, omitted: group.cases.length - kept.length });
    warnings.push(`${group.title} 达到 ${max} 条上限，省略 ${group.cases.length - kept.length} 条；请缩小接口范围后补测`);
    group.cases = kept;
  }

  const ordered = Object.values(groups).filter((g) => g.cases.length);
  const all = ordered.flatMap((g) => g.cases);
  assignIds(all);

  const covered = new Set(all.map((c) => c.endpointKey));
  const uncoveredEndpoints = endpoints.filter((e) => !covered.has(e.key)).map((e) => e.key);
  if (uncoveredEndpoints.length) warnings.push(`${uncoveredEndpoints.length} 个所选接口未生成用例，请查看覆盖情况`);

  // 跨分组重复：同一请求被多个设计方法覆盖，只做统计，不删除。
  const seenRequest = new Set();
  let overlaps = 0;
  for (const c of all) {
    const expectation = Array.isArray(c.expect?.statuses) && c.expect.statuses.length ? c.expect.statuses.join(',') : c.expect?.statusRange || '';
    const key = `${c.endpointKey}|${JSON.stringify(c.request)}|${expectation}`;
    if (seenRequest.has(key)) overlaps += 1;
    else seenRequest.add(key);
  }

  return {
    groups: ordered,
    warnings: [...new Set(warnings)],
    failedEndpoints,
    serverUrl,
    stats: {
      total: all.length,
      byCategory: Object.fromEntries(ordered.map((g) => [g.id, g.cases.length])),
      endpointCount: endpoints.length,
      coveredEndpointCount: covered.size,
      uncoveredEndpoints,
      failedEndpoints,
      truncated,
      deduped,
      overlaps,
    },
  };
}

function buildFlows(endpoints, push, warnings, failedEndpoints) {
  for (const post of endpoints.filter((e) => e.method === 'POST' && !e.path.includes('{'))) {
    const related = endpoints.filter((e) => e.path.replace(/\/\{[^}]+\}$/, '') === post.path && /\/\{[^}]+\}$/.test(e.path));
    const get = related.find((e) => e.method === 'GET');
    const del = related.find((e) => e.method === 'DELETE');
    if (!get && !del) continue;
    try {
      const idName = (get || del).path.match(/\{([^}]+)\}$/)[1];
      const responseSchema = post.responseSchemas?.[post.successStatus];
      const props = effectiveSchema(responseSchema).properties || {};
      const capturePath = props[idName] ? idName : props.id ? 'id' : effectiveSchema(props.data).properties?.id ? 'data.id' : null;
      if (!capturePath) {
        warnings.push(`${post.key} 无法从响应文档确定资源 ID，未自动生成生命周期流程`);
        continue;
      }
      const steps = [{ name: '创建资源', request: baseRequest(post), expect: successExpect(post), capture: { resourceId: capturePath } }];
      const resourceRequest = (ep) => {
        const req = baseRequest(ep);
        const name = ep.path.match(/\{([^}]+)\}$/)[1];
        req.pathParams[name] = '{{resourceId}}';
        return req;
      };
      if (get) steps.push({ name: '查询新资源', request: resourceRequest(get), expect: successExpect(get) });
      if (del) steps.push({ name: '删除新资源', request: resourceRequest(del), expect: successExpect(del) });
      if (get && del) steps.push({ name: '删除后复查', request: resourceRequest(get), expect: { kind: 'notfound', statuses: [404], note: '期望 404，资源已删除' } });
      push(post, 'flow', '资源生命周期：创建 → 查询 / 删除 / 复查', steps[0].request, { ...successExpect(post), note: '所有步骤断言通过' }, {
        method: 'FLOW',
        steps,
        basis: `按资源状态串联 ${post.method} ${post.path} 与其单项 ${[get, del].filter(Boolean).map((e) => e.method).join('/')}，资源 ID 从响应 ${capturePath} 提取后回填路径参数`,
      });
    } catch (e) {
      warnings.push(`${post.key} 的资源生命周期流程未生成：${e.message}`);
      failedEndpoints.push({ key: post.key, stage: '流程', error: e.message });
    }
  }

  const chat = endpoints.find((e) => e.method === 'POST' && /chat\/completions$/.test(e.path));
  if (chat) {
    try {
      const first = baseRequest(chat);
      first.body.messages = [{ role: 'user', content: '用一句话介绍你自己' }];
      const second = clone(first);
      second.body.messages.push({ role: 'assistant', content: '{{assistantReply}}' }, { role: 'user', content: '再补充一个使用场景' });
      if (!validateValue(chat.bodySchema, first.body, 'request').valid || !validateValue(chat.bodySchema, second.body, 'request').valid) {
        warnings.push(`${chat.key} 的消息结构不适用内置多轮对话模板`);
        return;
      }
      const steps = [
        { name: '第一轮提问', request: first, expect: successExpect(chat), capture: { assistantReply: 'choices[0].message.content' } },
        { name: '携带实际回复继续对话', request: second, expect: successExpect(chat) },
      ];
      push(chat, 'flow', '多轮对话：传递第一轮实际回复', first, { ...successExpect(chat), note: '两轮对话及响应提取均通过' }, {
        method: 'FLOW',
        steps,
        basis: '对话类接口天然有上下文依赖：把第一轮 choices[0].message.content 回填到第二轮 assistant 消息，验证多轮可用性',
      });
    } catch (e) {
      warnings.push(`${chat.key} 的多轮对话流程未生成：${e.message}`);
    }
  }
}

module.exports = { generateCases, collectTargets, baseRequest, mergeRules, constraintText, DESIGN, successExpect, negativeExpect };
