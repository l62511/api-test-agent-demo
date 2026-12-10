'use strict';

const Ajv = require('ajv/dist/2020');
const addFormats = require('ajv-formats');
const RandExp = require('randexp');
const ajv = new Ajv({ strict: false, allErrors: true, allowUnionTypes: true, multipleOfPrecision: 10, logger: false });
addFormats(ajv);
const cache = new WeakMap();
const clone = (value) => value === undefined ? undefined : JSON.parse(JSON.stringify(value));
const MAX_SAMPLE_SIZE = 4096;

// OpenAPI 3.0 的布尔排他边界转换为 JSON Schema 2020-12；3.1 数值边界直接保留。
function validationSchema(schema, mode = 'neutral') {
  if (typeof schema === 'boolean') return schema;
  if (!schema || typeof schema !== 'object') return {};
  const out = { ...schema };
  delete out.$schema;
  delete out.discriminator;
  if (schema.nullable && schema.type) out.type = [...new Set([].concat(schema.type, 'null'))];
  delete out.nullable;
  for (const [exclusive, bound] of [['exclusiveMinimum', 'minimum'], ['exclusiveMaximum', 'maximum']]) {
    if (typeof out[exclusive] === 'boolean') {
      if (out[exclusive] && typeof out[bound] === 'number') out[exclusive] = out[bound];
      else delete out[exclusive];
    }
  }
  for (const key of ['properties', 'patternProperties', '$defs', 'definitions', 'dependentSchemas']) {
    if (out[key]) out[key] = Object.fromEntries(Object.entries(out[key]).map(([k, s]) => [k, validationSchema(s, mode)]));
  }
  for (const key of ['allOf', 'anyOf', 'oneOf', 'prefixItems']) {
    if (Array.isArray(out[key])) out[key] = out[key].map((s) => validationSchema(s, mode));
  }
  for (const key of ['items', 'additionalProperties', 'unevaluatedProperties', 'contains', 'not', 'if', 'then', 'else', 'propertyNames']) {
    if (out[key] && typeof out[key] === 'object') out[key] = validationSchema(out[key], mode);
  }
  if (Array.isArray(out.required) && schema.properties && mode !== 'neutral') {
    out.required = out.required.filter((k) => !(schema.properties[k] || {})[mode === 'request' ? 'readOnly' : 'writeOnly']);
  }
  return out;
}

function validateValue(schema, value, mode = 'neutral') {
  try {
    let validate;
    if (schema && typeof schema === 'object') {
      let modes = cache.get(schema);
      if (!modes) { modes = {}; cache.set(schema, modes); }
      validate = modes[mode] || (modes[mode] = ajv.compile(validationSchema(schema, mode)));
    } else validate = ajv.compile(schema === false ? false : {});
    const valid = validate(value);
    return { valid, errors: valid ? [] : (validate.errors || []).slice(0, 8).map((e) => `${e.instancePath || '/'} ${e.message}${e.params.missingProperty ? ` (${e.params.missingProperty})` : ''}`) };
  } catch (e) {
    return { valid: false, errors: [`无法校验 Schema：${e.message}`] };
  }
}

function mergeSchemas(left, right) {
  const out = { ...left, ...right };
  if (left.properties || right.properties) {
    out.properties = { ...(left.properties || {}), ...(right.properties || {}) };
    for (const key of Object.keys(left.properties || {})) {
      if (Object.hasOwn(right.properties || {}, key)) out.properties[key] = { allOf: [left.properties[key], right.properties[key]] };
    }
  }
  if (left.required || right.required) out.required = [...new Set([...(left.required || []), ...(right.required || [])])];
  for (const key of ['minimum', 'exclusiveMinimum', 'minLength', 'minItems', 'minProperties']) {
    if (typeof left[key] === 'number' && typeof right[key] === 'number') out[key] = Math.max(left[key], right[key]);
  }
  for (const key of ['maximum', 'exclusiveMaximum', 'maxLength', 'maxItems', 'maxProperties']) {
    if (typeof left[key] === 'number' && typeof right[key] === 'number') out[key] = Math.min(left[key], right[key]);
  }
  if (left.enum && right.enum) out.enum = left.enum.filter((v) => right.enum.some((r) => JSON.stringify(v) === JSON.stringify(r)));
  return out;
}

function effectiveSchema(schema) {
  if (!schema || typeof schema !== 'object') return schema === false ? false : {};
  const { allOf, ...rest } = validationSchema(schema, 'request');
  return (allOf || []).reduce((s, branch) => mergeSchemas(s, effectiveSchema(branch)), rest);
}

function schemaType(schema) {
  const s = effectiveSchema(schema);
  const types = [].concat(s.type || (s.properties ? 'object' : s.items ? 'array' : 'string'));
  return types.find((t) => t !== 'null') || 'null';
}

function numericBounds(schema) {
  const s = effectiveSchema(schema);
  const lower = Math.max(s.minimum ?? -Infinity, s.exclusiveMinimum ?? -Infinity);
  const upper = Math.min(s.maximum ?? Infinity, s.exclusiveMaximum ?? Infinity);
  return { lower, upper, lowerExclusive: s.exclusiveMinimum === lower, upperExclusive: s.exclusiveMaximum === upper };
}

function sampleValue(schema, name = '', depth = 0) {
  if (depth > 16) throw new Error('请求结构嵌套过深，需要手动提供示例');
  if (schema === false || (schema && (schema['x-circular'] || schema['x-unresolved']))) throw new Error('请求包含无法自动采样的引用或 Schema');
  const s = effectiveSchema(schema);
  const candidates = [];
  if (Object.hasOwn(s, 'const')) candidates.push(s.const);
  if (s.enum) candidates.push(...s.enum);
  if (s.example !== undefined) candidates.push(s.example);
  if (s.default !== undefined) candidates.push(s.default);
  if (s.examples) candidates.push(...s.examples);
  for (const v of candidates) if (validateValue(schema, v, 'request').valid) return clone(v);
  const alternatives = s.oneOf || s.anyOf;
  if (alternatives) {
    const { oneOf, anyOf, ...rest } = s;
    for (const branch of alternatives) {
      try {
        const value = sampleValue(mergeSchemas(rest, effectiveSchema(branch)), name, depth + 1);
        if (validateValue(schema, value, 'request').valid) return value;
      } catch { /* 尝试下一个分支 */ }
    }
    throw new Error(`${name || '字段'} 的组合约束无法自动采样`);
  }
  let value;
  switch (schemaType(s)) {
    case 'object': {
      value = {};
      const props = s.properties || {};
      for (const key of new Set([...(s.required || []), ...Object.keys(props).filter((k) => props[k].default !== undefined)])) {
        const prop = props[key] || (typeof s.additionalProperties === 'object' ? s.additionalProperties : {});
        if (prop.readOnly) continue;
        Object.defineProperty(value, key, { enumerable: true, configurable: true, writable: true, value: sampleValue(prop, key, depth + 1) });
      }
      break;
    }
    case 'array': {
      const length = s.minItems ?? (s.maxItems === 0 ? 0 : 1);
      if (length > MAX_SAMPLE_SIZE) throw new Error('数组采样数量超过 4096，需要手动配置');
      value = [];
      for (let i = 0; i < length; i++) {
        const itemSchema = (s.prefixItems || [])[i] || s.items || {};
        let item = sampleValue(itemSchema, name, depth + 1);
        if (s.uniqueItems) {
          const unique = [].concat(itemSchema.enum || [], [item, i, String(i)]).find((v) => validateValue(itemSchema, v, 'request').valid && !value.some((x) => JSON.stringify(x) === JSON.stringify(v)));
          if (unique === undefined) throw new Error('无法自动生成满足 uniqueItems 的数组');
          item = unique;
        }
        value.push(item);
      }
      break;
    }
    case 'integer':
    case 'number': {
      const { lower, upper, lowerExclusive, upperExclusive } = numericBounds(s);
      const integer = schemaType(s) === 'integer';
      const delta = integer ? 1 : (s.multipleOf || (Number.isFinite(lower) && Number.isFinite(upper) ? Math.min(0.1, (upper - lower) / 2) : 0.1));
      const options = [0, 1];
      if (Number.isFinite(lower)) options.unshift(integer ? Math.floor(lower) + (lowerExclusive || !Number.isInteger(lower) ? 1 : 0) : lower + (lowerExclusive ? delta : 0));
      if (Number.isFinite(upper)) options.push(integer ? Math.ceil(upper) - (upperExclusive || !Number.isInteger(upper) ? 1 : 0) : upper - (upperExclusive ? delta : 0));
      if (s.multipleOf) options.unshift(...options.map((v) => Number((Math.ceil(v / s.multipleOf) * s.multipleOf).toPrecision(14))));
      value = options.find((v) => Number.isFinite(v) && validateValue(schema, v, 'request').valid);
      break;
    }
    case 'boolean': value = true; break;
    case 'null': value = null; break;
    default: {
      const formats = { email: 'tester@example.com', uuid: '123e4567-e89b-42d3-a456-426614174000', date: '2026-01-01', 'date-time': '2026-01-01T00:00:00Z', uri: 'https://example.com', url: 'https://example.com', hostname: 'example.com', ipv4: '127.0.0.1', ipv6: '::1', time: '12:00:00Z', duration: 'P1D' };
      value = formats[s.format] || (/file.*id/i.test(name) ? 'file-demo' : /^model$/i.test(name) ? 'gpt-4o' : /^id$/i.test(name) ? 'item-demo' : 'demo-value');
      const min = s.minLength || 0;
      const max = s.maxLength ?? MAX_SAMPLE_SIZE;
      if (min > MAX_SAMPLE_SIZE || min > max) throw new Error('字符串长度约束无法自动采样');
      if (s.pattern) {
        const expression = new RandExp(s.pattern);
        expression.max = Math.min(max, 64);
        for (let attempt = 0; attempt < 12; attempt++) {
          const candidate = expression.gen();
          if (validateValue(schema, candidate, 'request').valid) { value = candidate; break; }
        }
      } else if (!s.format) {
        value = value.slice(0, max).padEnd(min, 'a');
      }
    }
  }
  const checked = validateValue(schema, value, 'request');
  if (!checked.valid) throw new Error(`${name || '字段'} 无法自动生成合法样本：${checked.errors.join('；')}`);
  return clone(value);
}

/**
 * 取出响应 Schema 中声明的必填字段路径，用于执行时做字段级断言。
 * 只取前两层并对数量设上限，避免大 Schema 产生上百条断言。
 */
function requiredPaths(schema, limit = 12) {
  const paths = [];
  const walk = (node, prefix, depth) => {
    if (depth > 2 || paths.length >= limit) return;
    const s = effectiveSchema(node);
    if (schemaType(s) !== 'object') return;
    for (const key of s.required || []) {
      const path = [...prefix, key];
      paths.push(path.join('.'));
      if (paths.length >= limit) return;
      walk((s.properties || {})[key], path, depth + 1);
    }
  };
  walk(schema, [], 0);
  return paths;
}

module.exports = { validateValue, validationSchema, effectiveSchema, schemaType, numericBounds, sampleValue, requiredPaths, clone, MAX_SAMPLE_SIZE };
