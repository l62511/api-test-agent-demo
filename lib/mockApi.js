'use strict';

/**
 * 内置 OpenAI 兼容 Mock 服务
 * 目的：让 demo 在没有真实 API Key 的情况下也能完整跑通「执行接口 → 校验结果」链路。
 * 所有入参校验逻辑按真实接口的语义实现，因此边界值 / 等价类用例能真正体现通过或失败。
 */

const MODELS = [
  { id: 'gpt-4o', object: 'model', created: 1715367049, owned_by: 'openai-mock' },
  { id: 'gpt-4o-mini', object: 'model', created: 1721172741, owned_by: 'openai-mock' },
  { id: 'o4-mini', object: 'model', created: 1744132923, owned_by: 'openai-mock' },
  { id: 'text-embedding-3-small', object: 'model', created: 1705948997, owned_by: 'openai-mock' },
];

const EMBEDDING_MODELS = ['text-embedding-3-small', 'text-embedding-3-large'];
const FILE_PURPOSES = ['assistants', 'batch', 'fine-tune'];

const files = new Map();
let fileSeq = 0;
let reqSeq = 0;

function seedFiles() {
  files.set('file-demo', {
    id: 'file-demo',
    object: 'file',
    bytes: 1280,
    created_at: 1715367049,
    filename: 'demo-dataset.jsonl',
    purpose: 'batch',
    status: 'processed',
  });
}
seedFiles();

/* ---------------------------------- 工具 --------------------------------- */

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': '*',
    'Access-Control-Allow-Methods': 'GET,POST,PUT,PATCH,DELETE,OPTIONS',
  });
  res.end(body);
}

function fail(res, status, message, code, param) {
  sendJson(res, status, {
    error: {
      message,
      type: status === 401 ? 'invalid_request_error' : 'invalid_request_error',
      param: param || null,
      code: code || null,
    },
  });
}

function readJson(req) {
  return new Promise((resolve) => {
    let data = '';
    req.on('data', (c) => {
      data += c;
      if (data.length > 4 * 1024 * 1024) req.destroy();
    });
    req.on('end', () => {
      if (!data) return resolve({});
      try {
        resolve(JSON.parse(data));
      } catch {
        resolve({ __parseError: true });
      }
    });
    req.on('error', () => resolve({ __parseError: true }));
  });
}

function typeName(v) {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'array';
  return typeof v;
}

function checkNumber(body, key, min, max, integer) {
  if (body[key] === undefined) return null;
  const v = body[key];
  // 文档里这些字段是 number / integer，没有 nullable，显式传 null 也属于类型错误。
  if (v === null || typeof v !== 'number' || Number.isNaN(v)) return `Invalid type for '${key}': expected number, got ${typeName(v)}.`;
  if (integer && !Number.isInteger(v)) return `Invalid value for '${key}': expected an integer.`;
  if (min !== undefined && v < min) return `Invalid value for '${key}': must be greater than or equal to ${min}.`;
  if (max !== undefined && v > max) return `Invalid value for '${key}': must be less than or equal to ${max}.`;
  return null;
}

function checkBoolean(body, key) {
  if (body[key] === undefined) return null;
  const v = body[key];
  if (typeof v !== 'boolean') return `Invalid type for '${key}': expected boolean, got ${typeName(v)}.`;
  return null;
}

function hash(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i += 1) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function pseudoVector(text, dims = 8) {
  const h = hash(text);
  return Array.from({ length: dims }, (_, i) => {
    const x = Math.sin((h + i * 9973) / 12345);
    return Number(x.toFixed(6));
  });
}

async function delay(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

/* --------------------------------- 路由 ---------------------------------- */

async function handleMock(req, res, url) {
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Headers': '*',
      'Access-Control-Allow-Methods': 'GET,POST,PUT,PATCH,DELETE,OPTIONS',
    });
    return res.end();
  }

  const path = url.pathname.replace(/^\/mock/, '') || '/';
  await delay(20 + Math.floor(Math.random() * 50));

  // 鉴权
  const auth = req.headers.authorization || '';
  if (!auth || !/^Bearer\s+\S+/.test(auth)) {
    return fail(res, 401, 'You didn\'t provide an API key. You need to provide your API key in an Authorization header using Bearer auth.', 'missing_api_key');
  }
  const token = auth.replace(/^Bearer\s+/, '').trim();
  if (token === 'sk-invalid') {
    return fail(res, 401, 'Incorrect API key provided. You can find your API key at https://platform.openai.com/account/api-keys.', 'invalid_api_key');
  }

  const method = req.method;

  /* ---------------- 模型 ---------------- */
  if (path === '/v1/models' && method === 'GET') {
    const limitRaw = url.searchParams.get('limit');
    let list = MODELS;
    if (limitRaw !== null) {
      const limit = Number(limitRaw);
      if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
        return fail(res, 400, 'Invalid value for \'limit\': must be an integer between 1 and 100.', 'invalid_value', 'limit');
      }
      list = MODELS.slice(0, limit);
    }
    return sendJson(res, 200, { object: 'list', data: list });
  }

  const modelMatch = path.match(/^\/v1\/models\/([^/]+)$/);
  if (modelMatch && method === 'GET') {
    const id = decodeURIComponent(modelMatch[1]);
    const model = MODELS.find((m) => m.id === id);
    if (!model) return fail(res, 404, `The model '${id}' does not exist.`, 'model_not_found', 'model');
    return sendJson(res, 200, model);
  }

  /* ---------------- 对话补全 ---------------- */
  if (path === '/v1/chat/completions' && method === 'POST') {
    const body = await readJson(req);
    if (body.__parseError) return fail(res, 400, 'We could not parse the JSON body of your request.', 'invalid_json');

    if (typeof body.model !== 'string' || !body.model) {
      return fail(res, 400, 'You must provide a model parameter.', 'missing_required_parameter', 'model');
    }
    if (!MODELS.some((m) => m.id === body.model)) {
      return fail(res, 404, `The model '${body.model}' does not exist or you do not have access to it.`, 'model_not_found', 'model');
    }
    if (!Array.isArray(body.messages) || body.messages.length === 0) {
      return fail(res, 400, '\'messages\' is a required property and must be a non-empty array.', 'invalid_value', 'messages');
    }
    for (const [i, msg] of body.messages.entries()) {
      if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
        return fail(res, 400, `Invalid type for 'messages[${i}]': expected object.`, 'invalid_type', 'messages');
      }
      if (typeof msg.role !== 'string' || !['system', 'user', 'assistant', 'tool'].includes(msg.role)) {
        return fail(res, 400, `Invalid value for 'messages[${i}].role': expected one of system, user, assistant, tool.`, 'invalid_value', 'messages');
      }
      if (typeof msg.content !== 'string' || msg.content.length === 0) {
        return fail(res, 400, `Invalid value for 'messages[${i}].content': expected a non-empty string.`, 'invalid_value', 'messages');
      }
    }

    const paramErrors = [
      checkNumber(body, 'temperature', 0, 2, false),
      checkNumber(body, 'top_p', 0, 1, false),
      checkNumber(body, 'max_tokens', 1, 4096, true),
      checkNumber(body, 'n', 1, 4, true),
      checkNumber(body, 'presence_penalty', -2, 2, false),
      checkNumber(body, 'frequency_penalty', -2, 2, false),
      checkBoolean(body, 'stream'),
    ].filter(Boolean);
    if (paramErrors.length) {
      const first = paramErrors[0];
      const m = first.match(/'([^']+)'/);
      return fail(res, 400, first, 'invalid_value', m ? m[1] : null);
    }

    const last = body.messages[body.messages.length - 1];
    const prompt = last.content;
    const n = body.n || 1;
    reqSeq += 1;
    const createdAt = Math.floor(Date.now() / 1000);

    const choices = Array.from({ length: n }, (_, i) => ({
      index: i,
      message: {
        role: 'assistant',
        content: `[mock] 已接收 ${body.messages.length} 条上下文消息。针对「${prompt.slice(0, 60)}」，这是第 ${i + 1} 个候选回复示例。`,
      },
      finish_reason: 'stop',
      logprobs: null,
    }));

    return sendJson(res, 200, {
      id: `chatcmpl-mock-${String(reqSeq).padStart(6, '0')}`,
      object: 'chat.completion',
      created: createdAt,
      model: body.model,
      choices,
      usage: {
        prompt_tokens: Math.max(8, prompt.length + body.messages.length * 6),
        completion_tokens: 48 * n,
        total_tokens: Math.max(8, prompt.length + body.messages.length * 6) + 48 * n,
      },
      system_fingerprint: 'fp_mock_demo',
    });
  }

  /* ---------------- 向量 ---------------- */
  if (path === '/v1/embeddings' && method === 'POST') {
    const body = await readJson(req);
    if (body.__parseError) return fail(res, 400, 'We could not parse the JSON body of your request.', 'invalid_json');

    if (typeof body.model !== 'string' || !body.model) {
      return fail(res, 400, 'You must provide a model parameter.', 'missing_required_parameter', 'model');
    }
    if (!EMBEDDING_MODELS.includes(body.model)) {
      return fail(res, 404, `The model '${body.model}' does not exist.`, 'model_not_found', 'model');
    }
    const inputs = Array.isArray(body.input) ? body.input : typeof body.input === 'string' ? [body.input] : null;
    if (!inputs || !inputs.length) {
      return fail(res, 400, '\'input\' is required and must be a non-empty string or array of strings.', 'invalid_value', 'input');
    }
    if (inputs.some((t) => typeof t !== 'string' || t.length === 0)) {
      return fail(res, 400, 'Each element of \'input\' must be a non-empty string.', 'invalid_value', 'input');
    }
    const numErr = checkNumber(body, 'dimensions', 1, 3072, true);
    if (numErr) return fail(res, 400, numErr, 'invalid_value', 'dimensions');

    return sendJson(res, 200, {
      object: 'list',
      data: inputs.map((text, index) => ({
        object: 'embedding',
        index,
        embedding: pseudoVector(text, Math.min(body.dimensions || 8, 16)),
      })),
      model: body.model,
      usage: { prompt_tokens: inputs.join(' ').length, total_tokens: inputs.join(' ').length },
    });
  }

  /* ---------------- 文件 ---------------- */
  if (path === '/v1/files' && method === 'GET') {
    return sendJson(res, 200, { object: 'list', data: Array.from(files.values()) });
  }

  if (path === '/v1/files' && method === 'POST') {
    const body = await readJson(req);
    if (body.__parseError) return fail(res, 400, 'We could not parse the JSON body of your request.', 'invalid_json');
    if (typeof body.filename !== 'string' || body.filename.trim().length === 0) {
      return fail(res, 400, '\'filename\' is required and must be a non-empty string.', 'invalid_value', 'filename');
    }
    if (body.filename.length > 64) {
      return fail(res, 400, 'Invalid value for \'filename\': must be at most 64 characters.', 'invalid_value', 'filename');
    }
    if (typeof body.purpose !== 'string' || !FILE_PURPOSES.includes(body.purpose)) {
      return fail(res, 400, `Invalid value for 'purpose': expected one of ${FILE_PURPOSES.join(', ')}.`, 'invalid_value', 'purpose');
    }
    fileSeq += 1;
    const id = `file-mock${String(fileSeq).padStart(4, '0')}`;
    const record = {
      id,
      object: 'file',
      bytes: 1024 + fileSeq * 37,
      created_at: Math.floor(Date.now() / 1000),
      filename: body.filename,
      purpose: body.purpose,
      status: 'processed',
    };
    files.set(id, record);
    return sendJson(res, 200, record);
  }

  const fileMatch = path.match(/^\/v1\/files\/([^/]+)$/);
  if (fileMatch) {
    const id = decodeURIComponent(fileMatch[1]);
    const record = files.get(id);
    if (method === 'GET') {
      if (!record) return fail(res, 404, `No such File object: ${id}`, 'file_not_found', 'file_id');
      return sendJson(res, 200, record);
    }
    if (method === 'DELETE') {
      if (!record) return fail(res, 404, `No such File object: ${id}`, 'file_not_found', 'file_id');
      files.delete(id);
      // file-demo* 属于演示固定数据：删除后立即恢复，保证 demo 可以反复执行
      if (id.startsWith('file-demo')) {
        files.set(id, { ...record, created_at: Math.floor(Date.now() / 1000) });
      }
      return sendJson(res, 200, { id, object: 'file', deleted: true });
    }
  }

  return fail(res, 404, `未实现的 Mock 路由：${req.method} ${path}`, 'mock_route_not_found');
}

module.exports = { handleMock };
