'use strict';

const { joinUrl, buildQuery } = require('./url');

/* ------------------------------------------------------------------ */
/* 基础工具                                                             */
/* ------------------------------------------------------------------ */

const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);

function getPath(obj, dotted) {
  return dotted.split('.').reduce((acc, k) => (acc === undefined || acc === null ? undefined : acc[k]), obj);
}

function setPath(obj, dotted, value) {
  const parts = dotted.split('.');
  let cur = obj;
  for (let i = 0; i < parts.length - 1; i += 1) {
    if (cur[parts[i]] === null || typeof cur[parts[i]] !== 'object') cur[parts[i]] = {};
    cur = cur[parts[i]];
  }
  cur[parts[parts.length - 1]] = value;
}

function deletePath(obj, dotted) {
  const parts = dotted.split('.');
  let cur = obj;
  for (let i = 0; i < parts.length - 1; i += 1) {
    if (!cur || typeof cur !== 'object') return;
    cur = cur[parts[i]];
  }
  if (cur && typeof cur === 'object') delete cur[parts[parts.length - 1]];
}

/* ------------------------------------------------------------------ */
/* 取值：合法样本                                                       */
/* ------------------------------------------------------------------ */

function sampleString(name, schema) {
  if (Array.isArray(schema.enum) && schema.enum.length) return schema.enum[0];
  if (schema.example !== undefined) return String(schema.example);
  if (name && /model/i.test(name)) return 'gpt-4o';
  if (name && /file.*id|file_id/i.test(name)) return 'file-demo';
  if (name && /^id$/i.test(name)) return 'item-demo';
  return 'demo-value';
}

function validValue(schema, name) {
  const s = schema || { type: 'string' };
  if (s['x-circular'] || s['x-unresolved']) return {};
  if (Array.isArray(s.enum) && s.enum.length) return s.enum[0];
  if (s.example !== undefined) return clone(s.example);
  if (s.default !== undefined) return clone(s.default);
  if (Array.isArray(s.oneOf) && s.oneOf.length) return validValue(s.oneOf[0], name);
  if (Array.isArray(s.anyOf) && s.anyOf.length) return validValue(s.anyOf[0], name);

  switch (s.type) {
    case 'integer': {
      const min = num(s.minimum);
      const v = min !== undefined ? min : 1;
      return s.exclusiveMinimum ? v + 1 : v;
    }
    case 'number': {
      const min = num(s.minimum);
      const v = min !== undefined ? min : 1;
      return s.exclusiveMinimum ? Number((v + 0.1).toFixed(2)) : v;
    }
    case 'boolean':
      return true;
    case 'array': {
      const item = validValue(s.items || { type: 'string' }, name);
      const len = Math.max(num(s.minItems) || 1, 1);
      return Array.from({ length: len }, () => clone(item));
    }
    case 'object':
      return buildObject(s);
    default:
      return sampleString(name, s);
  }
}

function buildObject(schema, depth = 0) {
  const out = {};
  if (!schema || typeof schema !== 'object' || depth > 3) return out;
  const props = schema.properties || {};
  const required = Array.isArray(schema.required) ? schema.required : [];
  for (const [key, prop] of Object.entries(props)) {
    if (required.includes(key) || (prop && prop.default !== undefined)) {
      out[key] = validValue(prop, key);
    }
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* 目标枚举（可选参数 / 请求体字段）                                    */
/* ------------------------------------------------------------------ */

function collectTargets(ep) {
  const targets = [];

  for (const p of ep.params) {
    if (p.in === 'header' && /authorization|api-key/i.test(p.name)) continue;
    targets.push({
      name: p.name,
      label: p.name,
      holder: p.in === 'path' ? 'pathParams' : p.in === 'query' ? 'query' : 'headers',
      key: p.name,
      schema: p.schema || { type: 'string' },
      required: p.required === true || p.in === 'path',
      location: p.in,
    });
  }

  const walk = (schema, prefix, depth) => {
    const props = (schema && schema.properties) || {};
    const required = (schema && Array.isArray(schema.required) && schema.required) || [];
    for (const [key, prop] of Object.entries(props)) {
      const full = prefix ? `${prefix}.${key}` : key;
      targets.push({
        name: full,
        label: full,
        holder: 'body',
        key: full,
        schema: prop || { type: 'string' },
        required: required.includes(key),
        location: 'body',
      });
      if (depth < 1 && prop && (prop.type === 'object' || prop.properties)) {
        walk(prop, full, depth + 1);
      }
    }
  };
  if (ep.bodySchema) walk(ep.bodySchema, '', 0);

  return targets;
}

/* ------------------------------------------------------------------ */
/* 请求构造                                                             */
/* ------------------------------------------------------------------ */

function baseRequest(ep) {
  const req = {
    method: ep.method,
    path: ep.path,
    pathParams: {},
    query: {},
    body: undefined,
    auth: 'valid',
  };

  for (const t of collectTargets(ep)) {
    if (t.location === 'path') req.pathParams[t.key] = validValue(t.schema, t.name);
    if (t.location === 'query' && t.required) req.query[t.key] = validValue(t.schema, t.name);
  }

  if (ep.bodySchema) {
    if (ep.bodySchema.type === 'array') {
      req.body = validValue(ep.bodySchema);
    } else if (ep.bodySchema.properties) {
      req.body = buildObject(ep.bodySchema);
    } else if (ep.bodySchema.oneOf || ep.bodySchema.anyOf) {
      req.body = validValue(ep.bodySchema);
    } else {
      req.body = validValue(ep.bodySchema);
    }
  }
  return req;
}

function mutate(req, mutations) {
  for (const m of mutations || []) {
    const dotted = `${m.holder}.${m.key}`;
    if (m.op === 'delete') deletePath(req, dotted);
    else setPath(req, dotted, m.value);
  }
  return req;
}

function expectedFor(ep, valid) {
  if (valid) return { status: ep.successStatus, note: `期望 ${ep.successStatus} 成功` };
  return { statusRange: '4xx', note: '期望 4xx（参数校验拦截）' };
}

/* ------------------------------------------------------------------ */
/* ① 边界值分析                                                         */
/* ------------------------------------------------------------------ */

function boundaryValues(t) {
  const s = t.schema || {};
  const out = [];
  const type = s.type || (s.properties ? 'object' : 'string');

  if (type === 'integer' || type === 'number') {
    const min = num(s.minimum);
    const max = num(s.maximum);
    if (min !== undefined) {
      out.push({ value: min - 1, label: `最小值-1（${min - 1}）`, valid: false });
      out.push({ value: min, label: `最小值（${min}）`, valid: true });
      if (max === undefined) out.push({ value: min + 1, label: `最小值+1（${min + 1}）`, valid: true });
    }
    if (max !== undefined) {
      out.push({ value: max + 1, label: `最大值+1（${max + 1}）`, valid: false });
      out.push({ value: max, label: `最大值（${max}）`, valid: true });
    }
  } else if (type === 'string') {
    const minL = num(s.minLength);
    const maxL = num(s.maxLength);
    if (minL !== undefined && minL > 0) {
      out.push({ value: 'a'.repeat(Math.max(0, minL - 1)), label: `长度 ${minL - 1}（< minLength）`, valid: false });
      out.push({ value: 'a'.repeat(minL), label: `长度 ${minL}（= minLength）`, valid: true });
    }
    if (maxL !== undefined) {
      out.push({ value: 'a'.repeat(maxL + 1), label: `长度 ${maxL + 1}（> maxLength）`, valid: false });
      out.push({ value: 'a'.repeat(maxL), label: `长度 ${maxL}（= maxLength）`, valid: true });
    }
    if (Array.isArray(s.enum) && s.enum.length) {
      out.push({ value: s.enum[0], label: `枚举合法值「${s.enum[0]}」`, valid: true });
      out.push({ value: '__not_in_enum__', label: '枚举非法值「__not_in_enum__」', valid: false });
    }
  } else if (type === 'array') {
    const minI = num(s.minItems);
    const maxI = num(s.maxItems);
    const item = validValue(s.items || { type: 'string' }, t.name);
    if (minI !== undefined) {
      out.push({
        value: Array.from({ length: Math.max(0, minI - 1) }, () => clone(item)),
        label: `元素个数 ${Math.max(0, minI - 1)}（< minItems）`,
        valid: minI === 0,
      });
      out.push({ value: Array.from({ length: minI }, () => clone(item)), label: `元素个数 ${minI}（= minItems）`, valid: true });
    }
    if (maxI !== undefined) {
      out.push({
        value: Array.from({ length: maxI + 1 }, () => clone(item)),
        label: `元素个数 ${maxI + 1}（> maxItems）`,
        valid: false,
      });
    }
  }

  // 去重 + 限制数量
  const seen = new Set();
  const uniq = [];
  for (const v of out) {
    const k = JSON.stringify(v.value);
    if (seen.has(k)) continue;
    seen.add(k);
    uniq.push(v);
    if (uniq.length >= 4) break;
  }
  return uniq;
}

const DESIGN = {
  boundary: '选取边界值及其两侧的越界值，验证参数校验在临界点的行为是否符合预期。',
  partition: '按有效 / 无效等价类划分输入域，每个等价类至少取一个代表值。',
  decision: '把多个输入条件组合成判定规则，覆盖单独违规与同时违规的组合场景。',
  flow: '按接口的调用顺序与状态流转组织测试步骤，验证资源状态迁移是否正确。',
  security: '验证鉴权缺失与凭证无效时的拦截行为。',
  smoke: '只填必填参数，确认接口在最小合法输入下可正常返回。',
};

/* ------------------------------------------------------------------ */
/* 主生成逻辑                                                           */
/* ------------------------------------------------------------------ */

function generateCases(spec, options = {}) {
  const selected = new Set(options.endpointKeys || spec.endpoints.map((e) => e.key));
  const methods = {
    smoke: true,
    boundary: true,
    partition: true,
    decision: true,
    flow: true,
    security: true,
    ...(options.methods || {}),
  };
  const serverUrl = options.baseUrl || spec.serverUrl || '';

  const endpoints = spec.endpoints.filter((e) => selected.has(e.key));
  const groups = {
    smoke: { id: 'smoke', title: '冒烟测试', subtitle: DESIGN.smoke, cases: [] },
    boundary: { id: 'boundary', title: '边界值分析（BVA）', subtitle: DESIGN.boundary, cases: [] },
    partition: { id: 'partition', title: '等价类划分', subtitle: DESIGN.partition, cases: [] },
    decision: { id: 'decision', title: '判定表驱动', subtitle: DESIGN.decision, cases: [] },
    flow: { id: 'flow', title: '业务流程 / 状态迁移', subtitle: DESIGN.flow, cases: [] },
    security: { id: 'security', title: '安全与鉴权', subtitle: DESIGN.security, cases: [] },
  };

  let seq = 0;
  const nextId = () => `TC-${String((seq += 1)).padStart(3, '0')}`;

  const makeCase = (ep, payload) => {
    const req = payload.request;
    const previewUrl = joinUrl(serverUrl, resolvePath(req.path, req.pathParams)) + buildQuery(req.query);
    return {
      id: nextId(),
      endpointKey: ep.key,
      method: ep.method,
      path: ep.path,
      category: payload.category,
      title: payload.title,
      design: payload.design || DESIGN[payload.category],
      request: req,
      expect: payload.expect,
      expectNote: payload.expect.note,
      steps: payload.steps,
      rule: payload.rule,
      enabled: true,
      previewUrl,
    };
  };

  const push = (ep, c) => {
    if (!c) return;
    const g = groups[c.category];
    if (g.cases.length >= 60) return;
    g.cases.push(makeCase(ep, c));
  };

  for (const ep of endpoints) {
    const targets = collectTargets(ep);

    /* ① 冒烟：最小合法请求 */
    if (methods.smoke) {
      const requiredLabels = targets.filter((t) => t.required).map((t) => t.label);
      push(ep, {
        category: 'smoke',
        title: `${ep.summary || ep.path} · 最小合法入参`,
        request: baseRequest(ep),
        expect: expectedFor(ep, true),
        design: `仅填写必填项${requiredLabels.length ? `（${requiredLabels.join('、')}）` : ''}，验证接口在最小可用输入下返回 ${ep.successStatus}。`,
      });
    }

    /* ② 边界值 */
    if (methods.boundary) {
      let perEp = 0;
      for (const t of targets) {
        if (perEp >= 18) break;
        const values = boundaryValues(t);
        for (const v of values) {
          if (perEp >= 18) break;
          const mutations = [{ holder: t.holder, key: t.key, op: 'set', value: v.value }];
          push(ep, {
            category: 'boundary',
            title: `${t.label} · ${v.label}`,
            request: mutate(baseRequest(ep), mutations),
            expect: expectedFor(ep, v.valid),
            design: `边界值分析：${t.label} 取${v.label}，${v.valid ? '属于有效边界，接口应正常处理' : '已越过合法区间，应被参数校验拦截'}。`,
          });
          perEp += 1;
        }
      }
    }

    /* ③ 等价类 */
    if (methods.partition) {
      let perEp = 0;
      for (const t of targets) {
        if (perEp >= 10) break;
        const type = t.schema.type || 'string';

        if (t.required) {
          push(ep, {
            category: 'partition',
            title: `缺少必填参数 ${t.label}`,
            request: mutate(baseRequest(ep), [{ holder: t.holder, key: t.key, op: 'delete' }]),
            expect: expectedFor(ep, false),
            design: `无效等价类：${t.label} 为必填项，缺失时应返回参数校验错误。`,
          });
          perEp += 1;
        }

        if (perEp >= 10) break;
        if (type === 'integer' || type === 'number') {
          push(ep, {
            category: 'partition',
            title: `${t.label} 传入字符串（类型非法）`,
            request: mutate(baseRequest(ep), [{ holder: t.holder, key: t.key, op: 'set', value: 'not-a-number' }]),
            expect: expectedFor(ep, false),
            design: `无效等价类：${t.label} 声明为 ${type}，传入非数字字符串应被类型校验拦截。`,
          });
          perEp += 1;
        } else if (type === 'array' || type === 'object') {
          push(ep, {
            category: 'partition',
            title: `${t.label} 传入字符串（类型非法）`,
            request: mutate(baseRequest(ep), [{ holder: t.holder, key: t.key, op: 'set', value: 'not-a-json-structure' }]),
            expect: expectedFor(ep, false),
            design: `无效等价类：${t.label} 声明为 ${type}，传入字符串属于类型错误。`,
          });
          perEp += 1;
        } else if (t.required) {
          push(ep, {
            category: 'partition',
            title: `${t.label} 传入 null`,
            request: mutate(baseRequest(ep), [{ holder: t.holder, key: t.key, op: 'set', value: null }]),
            expect: expectedFor(ep, false),
            design: `无效等价类：必填参数 ${t.label} 传 null，应被判定为缺失或非法。`,
          });
          perEp += 1;
        }

        if (perEp >= 10) break;
        if (t.schema.enum && t.schema.enum.length) {
          push(ep, {
            category: 'partition',
            title: `${t.label} 取枚举外的值`,
            request: mutate(baseRequest(ep), [{ holder: t.holder, key: t.key, op: 'set', value: 'unsupported-value' }]),
            expect: expectedFor(ep, false),
            design: `无效等价类：${t.label} 限定取值 ${t.schema.enum.join(' / ')}，枚举外的值应被拒绝。`,
          });
          perEp += 1;
        }
      }
    }

    /* ④ 判定表 */
    if (methods.decision) {
      const conditions = targets
        .filter((t) => {
          const type = t.schema.type;
          const constrained = t.schema.enum || num(t.schema.minimum) !== undefined || num(t.schema.maximum) !== undefined;
          return (t.required || constrained) && type !== 'object';
        })
        .slice(0, 3)
        .map((t) => {
          const type = t.schema.type;
          let violation;
          let label;
          if (type === 'integer' || type === 'number') {
            const min = num(t.schema.minimum);
            const max = num(t.schema.maximum);
            const v = min !== undefined ? min - 1 : (max !== undefined ? max + 1 : -999);
            violation = { holder: t.holder, key: t.key, op: 'set', value: v };
            label = `${t.label} 在合法区间`;
          } else if (t.schema.enum && t.schema.enum.length) {
            violation = { holder: t.holder, key: t.key, op: 'set', value: '__not_in_enum__' };
            label = `${t.label} 取值合法`;
          } else if (type === 'array') {
            violation = { holder: t.holder, key: t.key, op: 'set', value: [] };
            label = `${t.label} 非空`;
          } else if (t.required) {
            violation = { holder: t.holder, key: t.key, op: 'delete' };
            label = `${t.label} 已提供`;
          } else {
            violation = { holder: t.holder, key: t.key, op: 'set', value: null };
            label = `${t.label} 已提供且合法`;
          }
          return { target: t, violation, label };
        });

      if (conditions.length >= 2) {
        const rules = [];
        rules.push({ id: 'R1', values: conditions.map(() => 'T'), valid: true, desc: '全部条件满足' });
        conditions.forEach((c, i) => {
          rules.push({
            id: `R${rules.length + 1}`,
            values: conditions.map((_, j) => (j === i ? 'F' : 'T')),
            valid: false,
            desc: `仅「${c.label}」不满足`,
          });
        });
        if (conditions.length >= 2) {
          rules.push({
            id: `R${rules.length + 1}`,
            values: conditions.map(() => 'F'),
            valid: false,
            desc: '全部条件均不满足',
          });
        }

        groups.decision.table = groups.decision.table || [];
        groups.decision.tables = groups.decision.tables || [];
        const table = {
          endpointKey: ep.key,
          title: `${ep.method} ${ep.path} 判定表`,
          conditions: conditions.map((c) => c.label),
          rules: rules.map((r) => ({
            id: r.id,
            values: r.values,
            expect: r.valid ? `${ep.successStatus} 成功` : '4xx 校验失败',
            desc: r.desc,
          })),
        };
        groups.decision.tables.push(table);
        groups.decision.table = groups.decision.tables[0];

        for (const r of rules) {
          const mutations = [];
          conditions.forEach((c, i) => {
            if (r.values[i] === 'F') mutations.push(c.violation);
          });
          push(ep, {
            category: 'decision',
            title: `${r.id} · ${r.desc}`,
            request: mutate(baseRequest(ep), mutations),
            expect: expectedFor(ep, r.valid),
            rule: { id: r.id, table: table.title },
            design: `判定表规则 ${r.id}：${conditions
              .map((c, i) => `${c.label}=${r.values[i]}`)
              .join('，')} → 预期${r.valid ? '成功' : '校验失败'}。`,
          });
        }
      }
    }

    /* ⑥ 安全 / 鉴权 */
    if (methods.security && ep.requiresAuth) {
      push(ep, {
        category: 'security',
        title: `未携带凭证访问 ${ep.path}`,
        request: { ...baseRequest(ep), auth: 'none' },
        expect: { status: 401, note: '期望 401 未认证' },
        design: '鉴权测试：不携带 Authorization 头，网关应返回 401 拒绝访问。',
      });
      push(ep, {
        category: 'security',
        title: `使用无效凭证访问 ${ep.path}`,
        request: { ...baseRequest(ep), auth: 'invalid' },
        expect: { status: 401, note: '期望 401 凭证无效' },
        design: '鉴权测试：携带伪造的 API Key，服务端应校验失败并返回 401。',
      });
    }
  }

  /* ⑤ 流程 / 状态迁移 */
  if (methods.flow) {
    groups.flow.cases = buildFlowCases(endpoints, serverUrl, nextId);
  }

  const ordered = ['smoke', 'boundary', 'partition', 'decision', 'flow', 'security']
    .map((k) => groups[k])
    .filter((g) => g && g.cases.length);

  // 按展示顺序重排编号，保证界面上的用例编号连续
  let displaySeq = 0;
  for (const g of ordered) {
    for (const c of g.cases) c.id = `TC-${String((displaySeq += 1)).padStart(3, '0')}`;
  }

  const stats = {
    total: ordered.reduce((n, g) => n + g.cases.length, 0),
    byCategory: ordered.reduce((acc, g) => {
      acc[g.id] = g.cases.length;
      return acc;
    }, {}),
    endpointCount: endpoints.length,
  };

  return { groups: ordered, stats, serverUrl };
}

/* ------------------------------------------------------------------ */
/* 流程用例                                                             */
/* ------------------------------------------------------------------ */

function resolvePath(path, pathParams) {
  return path.replace(/\{([^}]+)\}/g, (_, name) => {
    const v = pathParams && pathParams[name];
    if (v === undefined || v === null || v === '') return `{${name}}`;
    return encodeURIComponent(String(v));
  });
}

function findResourcePairs(endpoints) {
  const posts = endpoints.filter((e) => e.method === 'POST' && !e.path.includes('{'));
  const pairs = [];
  for (const post of posts) {
    const collection = post.path.replace(/\/+$/, '');
    const itemEps = endpoints.filter((e) => {
      const last = e.path.split('/').pop() || '';
      if (!/^\{[^}]+\}$/.test(last)) return false;
      return e.path.replace(/\/\{[^}]+\}$/, '') === collection;
    });
    if (!itemEps.length) continue;
    const get = itemEps.find((e) => e.method === 'GET');
    const del = itemEps.find((e) => e.method === 'DELETE');
    if (!get && !del) continue;
    const idName = (get || del).path.split('/').pop().replace(/[{}]/g, '');
    pairs.push({ post, get, del, idName, collection });
  }
  return pairs;
}

function buildFlowCases(endpoints, serverUrl, nextId) {
  const cases = [];
  const pairs = findResourcePairs(endpoints);

  for (const pair of pairs) {
    const steps = [];
    const createReq = baseRequest(pair.post);
    steps.push({
      name: '创建资源',
      request: createReq,
      expect: { status: pair.post.successStatus, note: `期望 ${pair.post.successStatus}` },
      capture: { [pair.idName]: 'id' },
    });

    if (pair.get) {
      const getReq = baseRequest(pair.get);
      getReq.pathParams[pair.idName] = `{{${pair.idName}}}`;
      steps.push({
        name: '查询刚创建的资源',
        request: getReq,
        expect: { status: pair.get.successStatus, note: `期望 ${pair.get.successStatus}` },
      });
    }

    if (pair.del) {
      const delReq = baseRequest(pair.del);
      delReq.pathParams[pair.idName] = `{{${pair.idName}}}`;
      steps.push({
        name: '删除资源',
        request: delReq,
        expect: { status: pair.del.successStatus, note: `期望 ${pair.del.successStatus}` },
      });
    }

    if (pair.get && pair.del) {
      const getAgain = baseRequest(pair.get);
      getAgain.pathParams[pair.idName] = `{{${pair.idName}}}`;
      steps.push({
        name: '再次查询（应为 404）',
        request: getAgain,
        expect: { status: 404, note: '期望 404 资源已删除' },
      });
    }

    cases.push({
      id: nextId(),
      endpointKey: pair.post.key,
      method: 'FLOW',
      path: pair.collection,
      category: 'flow',
      title: `资源生命周期：创建 → 查询${pair.del ? ' → 删除 → 复查 404' : ''}`,
      design: '状态迁移测试：按流程依次调用接口，上一步的返回值作为下一步的输入，验证资源状态流转与幂等性。',
      steps,
      request: createReq,
      expect: { status: pair.post.successStatus, note: '全流程所有步骤均通过' },
      expectNote: '全流程所有步骤均通过',
      enabled: true,
      previewUrl: joinUrl(serverUrl, resolvePath(pair.post.path, createReq.pathParams)),
    });
  }

  // 多轮对话流程
  const chat = endpoints.find((e) => e.method === 'POST' && /chat\/completions$/.test(e.path));
  if (chat) {
    const turn1 = baseRequest(chat);
    turn1.body = { ...(turn1.body || {}), messages: [{ role: 'user', content: '用一句话介绍你自己' }] };
    const turn2 = clone(turn1);
    turn2.body = {
      ...(turn2.body || {}),
      messages: [
        { role: 'user', content: '用一句话介绍你自己' },
        { role: 'assistant', content: '我是运行在 Mock 服务上的对话模型。' },
        { role: 'user', content: '再补充一个使用场景' },
      ],
    };
    cases.push({
      id: nextId(),
      endpointKey: chat.key,
      method: 'FLOW',
      path: chat.path,
      category: 'flow',
      title: '多轮对话：上下文累积',
      design: '流程测试：第二轮请求需携带第一轮的历史消息，验证上下文拼接与多轮推理链路。',
      steps: [
        { name: '第一轮提问', request: turn1, expect: { status: chat.successStatus, note: '期望 200' } },
        { name: '第二轮追加历史上下文', request: turn2, expect: { status: chat.successStatus, note: '期望 200' } },
      ],
      request: turn1,
      expect: { status: chat.successStatus, note: '两轮对话均成功' },
      expectNote: '两轮对话均成功',
      enabled: true,
      previewUrl: joinUrl(serverUrl, chat.path),
    });
  }

  return cases;
}

module.exports = { generateCases, collectTargets, baseRequest, DESIGN };
