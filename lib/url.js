'use strict';

/**
 * 拼接 Base URL 与接口路径，避免 /v1 被重复拼接。
 * 例：base=https://api.openai.com/v1 + path=/v1/chat/completions → https://api.openai.com/v1/chat/completions
 */
function joinUrl(baseUrl, apiPath) {
  const rawBase = (baseUrl || '').trim();
  let p = apiPath || '/';
  if (!p.startsWith('/')) p = '/' + p;

  if (!rawBase) return p;

  try {
    const u = new URL(rawBase);
    const basePath = u.pathname.replace(/\/+$/, '');
    if (basePath && (p === basePath || p.startsWith(basePath + '/'))) {
      return u.origin + p;
    }
    return u.origin + basePath + p;
  } catch {
    const base = rawBase.replace(/\/+$/, '');
    if (base && p.startsWith(base + '/')) return base + p.slice(base.length);
    return base + p;
  }
}

function buildQuery(query) {
  const entries = Object.entries(query || {}).filter(([, v]) => v !== undefined && v !== null && v !== '');
  if (!entries.length) return '';
  const sp = new URLSearchParams();
  for (const [k, v] of entries) {
    sp.append(k, typeof v === 'object' ? JSON.stringify(v) : String(v));
  }
  const s = sp.toString();
  return s ? '?' + s : '';
}

module.exports = { joinUrl, buildQuery };
