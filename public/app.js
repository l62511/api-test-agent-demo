'use strict';

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const CATEGORY_LABEL = {
  smoke: '冒烟',
  boundary: '边界值',
  partition: '等价类',
  decision: '判定表',
  flow: '流程',
  security: '鉴权',
};

const state = {
  spec: null,
  baseUrl: '',
  token: 'sk-demo-key',
  selected: new Set(),
  methods: { smoke: true, boundary: true, partition: true, decision: true, flow: true, security: true },
  groups: [],
  cases: [],
  filter: 'all',
  maxStep: 1,
  step: 1,
  lastStats: null,
  lastWarnings: [],
  running: false,
  plan: null,
  job: null,
  jobId: '',
  lastFailed: [],
  failedOnly: false,
};

const esc = (s) =>
  String(s === undefined || s === null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

async function api(path, body, method = 'POST') {
  const init = body === undefined ? { method } : { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
  const res = await fetch(path, init);
  let data;
  try {
    data = await res.json();
  } catch {
    throw new Error(`服务端返回了非 JSON 响应（HTTP ${res.status}）`);
  }
  if (!res.ok || data.ok === false) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

/* ------------------------------- 期望渲染 ------------------------------ */

/**
 * 统一把 expect 转成徽章文案。
 * 生成器可能给出 statuses（精确码）或 statusRange（区间），前端不能只认其中一种。
 */
function expectBadge(expect) {
  if (!expect) return { text: '—', cls: 'ok', note: '' };
  if (Array.isArray(expect.statuses) && expect.statuses.length) {
    const negative = expect.statuses.every((s) => s >= 400);
    return { text: expect.statuses.join('/'), cls: negative ? 'bad' : 'ok', note: expect.note || '' };
  }
  if (expect.statusRange === '4xx') return { text: '4xx', cls: 'bad', note: expect.note || '' };
  if (expect.statusRange === '2xx') return { text: '2xx', cls: 'ok', note: expect.note || '' };
  return { text: '2xx', cls: 'ok', note: expect.note || '' };
}

function expectMode(expect) {
  if (Array.isArray(expect?.statuses) && expect.statuses.length === 1) return { mode: 'exact', code: expect.statuses[0] };
  if (Array.isArray(expect?.statuses) && expect.statuses.length) {
    return { mode: expect.statuses.every((s) => s >= 400) ? 'reject' : 'success', code: expect.statuses[0] };
  }
  return { mode: expect?.statusRange === '4xx' ? 'reject' : 'success', code: 200 };
}

/* ------------------------------- 步骤导航 ------------------------------ */

function goStep(n) {
  state.step = n;
  $$('.panel').forEach((p) => p.classList.toggle('hidden', Number(p.dataset.panel) !== n));
  $$('.step').forEach((s) => {
    const i = Number(s.dataset.step);
    s.classList.toggle('is-active', i === n);
    s.classList.toggle('is-done', i < n);
    s.disabled = i > state.maxStep;
  });
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

function setHint(text, isError) {
  const el = $('#parseHint');
  el.textContent = text || '';
  el.classList.toggle('error', Boolean(isError));
}

async function checkServer() {
  const dot = $('#serverState');
  try {
    const res = await fetch('/mock/v1/models', { headers: { Authorization: 'Bearer sk-demo-key' } });
    dot.classList.toggle('is-down', !res.ok);
    dot.title = res.ok ? '内置 Mock 服务运行中' : 'Mock 服务不可用';
  } catch {
    dot.classList.add('is-down');
  }
}

/* ------------------------------- 解析文档 ------------------------------ */

async function parseDocument(text, fileName) {
  if (!text || !text.trim()) {
    setHint('请先上传文件或粘贴文档内容', true);
    return;
  }
  setHint('正在解析文档…');
  try {
    const data = await api('/api/parse', { text, fileName });
    state.spec = data.spec;
    state.selected = new Set(data.spec.endpoints.map((e) => e.key));
    setHint(`解析成功，共识别 ${data.spec.endpoints.length} 个接口`);
    renderSpecMeta();
    renderEndpoints();
    state.maxStep = Math.max(state.maxStep, 2);
    goStep(2);
  } catch (e) {
    setHint(`解析失败：${e.message}`, true);
  }
}

function renderSpecMeta() {
  const s = state.spec;
  const stats = s.stats || {};
  $('#specMeta').innerHTML = `
    <b>${esc(s.title)}</b>
    ${s.version ? ` · v${esc(s.version)}` : ''}
    · ${esc(s.format)} · ${esc(s.fileFormat || '')}
    · 接口 <b>${stats.endpointCount || 0}</b> 个
    · 带请求体 ${stats.bodyCount || 0} 个
    · 需鉴权 ${stats.authCount || 0} 个
  `;

  const warn = $('#specWarnings');
  warn.innerHTML = '';
  for (const w of s.warnings || []) {
    const div = document.createElement('div');
    div.className = 'warn';
    div.textContent = w;
    warn.appendChild(div);
  }

  let defaultBase = s.serverUrl || '';
  if (/^https?:\/\/localhost:\d+/.test(defaultBase)) defaultBase = defaultBase.replace(/^https?:\/\/localhost:\d+/, window.location.origin);
  if (!defaultBase) defaultBase = window.location.origin + '/mock';
  state.baseUrl = defaultBase;
  $('#baseUrl').value = defaultBase;
  $('#token').value = state.token;
}

function renderEndpoints() {
  const list = $('#endpointList');
  list.innerHTML = '';
  $('#endpointCount').textContent = state.spec.endpoints.length;

  for (const ep of state.spec.endpoints) {
    const row = document.createElement('label');
    row.className = 'ep-row is-on';
    const bodyFields = ep.bodySchema && ep.bodySchema.properties ? Object.keys(ep.bodySchema.properties).length : 0;
    const params = ep.params || [];
    row.innerHTML = `
      <input type="checkbox" checked data-key="${esc(ep.key)}" />
      <div class="ep-main">
        <div class="ep-line">
          <span class="m m-${esc(ep.method.toLowerCase())}">${esc(ep.method)}</span>
          <span class="ep-path">${esc(ep.path)}</span>
        </div>
        <div class="ep-summary">${esc(ep.summary || '(无描述)')}</div>
        <div class="ep-meta">
          ${params.length ? `<span class="tag">参数 ${params.length}</span>` : ''}
          ${bodyFields ? `<span class="tag">请求体字段 ${bodyFields}</span>` : ''}
          ${ep.requiresAuth ? '<span class="tag auth">需鉴权</span>' : ''}
          ${ep.deprecated ? '<span class="tag">已废弃</span>' : ''}
          ${ep.unsupportedBody ? '<span class="tag">请求体暂不支持</span>' : ''}
        </div>
      </div>
    `;
    const cb = row.querySelector('input');
    cb.addEventListener('change', () => {
      if (cb.checked) state.selected.add(ep.key);
      else state.selected.delete(ep.key);
      row.classList.toggle('is-on', cb.checked);
      updateEndpointCount();
    });
    list.appendChild(row);
  }
  updateEndpointCount();
}

function updateEndpointCount() {
  $('#epSelectedCount').textContent = state.selected.size;
  $('#btnGenerate').disabled = state.selected.size === 0;
}

/* ------------------------------- 生成用例 ------------------------------ */

async function generateCases() {
  if (!state.spec || state.selected.size === 0) return;
  const btn = $('#btnGenerate');
  btn.disabled = true;
  btn.textContent = '生成中…';

  state.baseUrl = $('#baseUrl').value.trim();
  state.token = $('#token').value.trim() || 'sk-demo-key';

  try {
    const data = await api('/api/generate', {
      spec: state.spec,
      endpointKeys: Array.from(state.selected),
      methods: state.methods,
      baseUrl: state.baseUrl,
    });
    state.groups = data.groups || [];
    state.cases = state.groups.flatMap((g) => g.cases);
    state.lastStats = data.stats || null;
    state.lastWarnings = data.warnings || [];
    state.filter = 'all';
    state.lastFailed = [];
    state.failedOnly = false;
    $('#runTargetHint').textContent = `执行目标：${state.baseUrl}`;
    renderFilters();
    renderGroups();
    updateCaseCounts();
    renderGenWarnings();
    state.maxStep = Math.max(state.maxStep, 3);
    goStep(3);
  } catch (e) {
    alert(`生成失败：${e.message}`);
  } finally {
    btn.disabled = state.selected.size === 0;
    btn.textContent = '生成测试用例';
  }
}

function renderGenWarnings() {
  const box = $('#genWarnings');
  if (!box) return;
  const list = state.lastWarnings || [];
  box.innerHTML = list.length ? list.map((w) => `<div class="warn">${esc(w)}</div>`).join('') : '';
  box.classList.toggle('hidden', !list.length);
}

/* ------------------------------- 用例渲染 ------------------------------ */

function renderFilters() {
  const wrap = $('#caseFilters');
  const total = state.cases.length;
  const items = [['all', '全部', total]].concat(state.groups.map((g) => [g.id, CATEGORY_LABEL[g.id] || g.title, g.cases.length]));
  wrap.innerHTML = items
    .map(([id, label, n]) => `<button class="filter ${state.filter === id ? 'is-on' : ''}" data-filter="${id}">${esc(label)}<span class="n">${n}</span></button>`)
    .join('');
}

function requestDetail(c) {
  const authText = (r) => (r.auth === 'none' ? '（不携带凭证）' : r.auth === 'invalid' ? 'Bearer sk-invalid' : 'Bearer <token>');
  if (Array.isArray(c.steps) && c.steps.length) {
    return c.steps
      .map((s, i) => {
        const r = s.request;
        return `【步骤 ${i + 1}】${s.name || ''}\n${r.method} ${r.path}\nAuthorization: ${authText(r)}\n\n${r.body !== undefined ? JSON.stringify(r.body, null, 2) : '(无请求体)'}`;
      })
      .join('\n\n' + '─'.repeat(48) + '\n\n');
  }
  const r = c.request || {};
  const qs = r.query && Object.keys(r.query).length ? `\n\n查询参数：${JSON.stringify(r.query)}` : '';
  return `${r.method} ${r.path}\nAuthorization: ${authText(r)}${qs}\n\n${r.body !== undefined ? JSON.stringify(r.body, null, 2) : '(无请求体)'}`;
}

function renderDecisionTable(table) {
  const wrap = document.createElement('div');
  wrap.className = 'dtable-wrap';
  const header = table.rules.map((r) => `<th>${esc(r.id)}</th>`).join('');
  const rows = table.conditions
    .map(
      (cond, i) =>
        `<tr><td class="cond" title="${esc(cond.detail || '')}">${esc(cond.label)}</td>${table.rules
          .map((r) => {
            const v = r.values[i];
            const cls = v === '-' ? 'dc' : v;
            return `<td class="${cls}">${v === '-' ? '—' : esc(v)}</td>`;
          })
          .join('')}</tr>`,
    )
    .join('');
  const actionRow = `<tr><td class="cond">预期结果</td>${table.rules.map((r) => `<td class="act">${esc(r.expect)}</td>`).join('')}</tr>`;
  wrap.innerHTML = `
    <div class="dtable-title">
      判定表 · ${esc(table.title)}
      <span class="dt-note">${table.rawCount ? `覆盖 ${table.rawCount} 种约束组合，合并为 ` : '合并为 '}${table.rules.length} 条最小规则；— 表示该条件不影响结果</span>
    </div>
    <table class="dtable">
      <thead><tr><th style="text-align:left">条件 / 规则</th>${header}</tr></thead>
      <tbody>${rows}${actionRow}</tbody>
    </table>
  `;
  return wrap;
}

function buildCaseEditor(c, onSaved) {
  const box = document.createElement('div');
  box.className = 'editor hidden';
  const current = expectMode(c.expect);
  const editableBody = (!Array.isArray(c.steps) || !c.steps.length) && c.request && c.request.body !== undefined;
  box.innerHTML = `
    <div class="editor-row">
      <label>期望结果
        <select class="ed-mode">
          <option value="success">成功 2xx</option>
          <option value="reject">拒绝 4xx</option>
          <option value="exact">指定状态码</option>
        </select>
      </label>
      <label class="ed-code-wrap">状态码
        <input class="ed-code" type="number" min="100" max="599" />
      </label>
    </div>
    ${editableBody
      ? `<label class="editor-row ed-body-wrap">请求体（JSON）
          <textarea class="ed-body" spellcheck="false">${esc(JSON.stringify(c.request.body, null, 2))}</textarea>
        </label>`
      : '<div class="hint">该用例为多步骤流程或没有请求体，仅支持调整期望结果。</div>'}
    <div class="editor-foot">
      <span class="hint ed-msg"></span>
      <button class="btn ghost ed-cancel" type="button">取消</button>
      <button class="btn primary ed-save" type="button">保存修改</button>
    </div>
  `;

  const modeSel = $('.ed-mode', box);
  const codeInput = $('.ed-code', box);
  const codeWrap = $('.ed-code-wrap', box);
  modeSel.value = current.mode;
  codeInput.value = current.code;
  codeWrap.classList.toggle('hidden', current.mode !== 'exact');
  modeSel.addEventListener('change', () => codeWrap.classList.toggle('hidden', modeSel.value !== 'exact'));

  $('.ed-cancel', box).addEventListener('click', () => box.classList.add('hidden'));
  $('.ed-save', box).addEventListener('click', () => {
    const msg = $('.ed-msg', box);
    msg.classList.remove('error');
    let body;
    const bodyArea = $('.ed-body', box);
    if (bodyArea) {
      try {
        body = JSON.parse(bodyArea.value);
      } catch (e) {
        msg.textContent = `请求体不是合法 JSON：${e.message}`;
        msg.classList.add('error');
        return;
      }
    }
    const next = { ...c.expect, kind: modeSel.value === 'reject' ? 'validation' : 'success' };
    delete next.statuses;
    delete next.statusRange;
    delete next.exclude;
    delete next.documented;
    if (modeSel.value === 'success') {
      next.statusRange = '2xx';
      next.note = '用户修改：期望请求成功';
    } else if (modeSel.value === 'reject') {
      next.statusRange = '4xx';
      next.note = '用户修改：期望服务端拒绝该请求';
    } else {
      const code = Number(codeInput.value);
      if (!Number.isInteger(code) || code < 100 || code > 599) {
        msg.textContent = '状态码需为 100–599 的整数';
        msg.classList.add('error');
        return;
      }
      next.statuses = [code];
      next.note = `用户修改：期望 ${code}`;
    }
    c.expect = next;
    if (bodyArea) c.request = { ...c.request, body };
    c.edited = true;
    box.classList.add('hidden');
    onSaved();
  });

  return box;
}

function renderGroup(g) {
  const section = document.createElement('section');
  section.className = 'group';

  const head = document.createElement('div');
  head.className = 'group-head';
  head.innerHTML = `
    <h3>${esc(g.title)}</h3>
    <span class="badge-n">${g.cases.length} 条</span>
    <span class="sub">${esc(g.subtitle)}</span>
  `;
  head.addEventListener('click', () => section.querySelector('.group-body').classList.toggle('hidden'));
  section.appendChild(head);

  const body = document.createElement('div');
  body.className = 'group-body';

  if (Array.isArray(g.tables) && g.tables.length) {
    for (const table of g.tables) body.appendChild(renderDecisionTable(table));
  }

  for (const c of g.cases) {
    const row = document.createElement('div');
    row.className = 'case';
    const badge = expectBadge(c.expect);
    row.innerHTML = `
      <input type="checkbox" ${c.enabled ? 'checked' : ''} data-id="${esc(c.id)}" />
      <div class="case-main">
        <div class="case-title">
          <span class="case-id">${esc(c.id)}</span>
          <span class="case-text">${esc(c.title)}</span>
          ${c.method === 'FLOW' ? '<span class="m m-flow">FLOW</span>' : ''}
          ${c.edited ? '<span class="tag edited">已修改</span>' : ''}
        </div>
        ${c.basis ? `<div class="case-basis">依据：${esc(c.basis)}</div>` : ''}
        <pre class="case-detail hidden"></pre>
      </div>
      <div class="case-right">
        <span class="expect ${badge.cls}" title="${esc(badge.note)}">${esc(badge.text)}</span>
        <button class="link-btn act-edit" type="button">编辑</button>
        <button class="link-btn act-req" type="button">请求</button>
      </div>
    `;

    const cb = row.querySelector('input');
    cb.addEventListener('change', () => {
      c.enabled = cb.checked;
      updateCaseCounts();
    });

    const detail = row.querySelector('.case-detail');
    row.querySelector('.act-req').addEventListener('click', (e) => {
      e.stopPropagation();
      if (detail.classList.contains('hidden')) {
        detail.textContent = requestDetail(c);
        detail.classList.remove('hidden');
        e.target.textContent = '收起';
      } else {
        detail.classList.add('hidden');
        e.target.textContent = '请求';
      }
    });

    const editor = buildCaseEditor(c, () => {
      const nextBadge = expectBadge(c.expect);
      const span = row.querySelector('.expect');
      span.textContent = nextBadge.text;
      span.className = `expect ${nextBadge.cls}`;
      span.title = nextBadge.note;
      if (!row.querySelector('.tag.edited')) {
        const tag = document.createElement('span');
        tag.className = 'tag edited';
        tag.textContent = '已修改';
        row.querySelector('.case-title').appendChild(tag);
      }
      if (!detail.classList.contains('hidden')) detail.textContent = requestDetail(c);
    });
    row.querySelector('.act-edit').addEventListener('click', (e) => {
      e.stopPropagation();
      editor.classList.toggle('hidden');
    });

    row.querySelector('.case-main').appendChild(editor);
    body.appendChild(row);
  }

  section.appendChild(body);
  return section;
}

function renderGroups() {
  const list = $('#groupList');
  list.innerHTML = '';
  const groups = state.filter === 'all' ? state.groups : state.groups.filter((g) => g.id === state.filter);
  if (!groups.length) {
    list.innerHTML = '<div class="empty">当前筛选条件下没有用例</div>';
    return;
  }
  for (const g of groups) list.appendChild(renderGroup(g));
}

function updateCaseCounts() {
  const total = state.cases.length;
  const enabled = state.cases.filter((c) => c.enabled).length;
  $('#caseSelectedCount').textContent = enabled;
  $('#caseTotalCount').textContent = total;
  $('#btnRun').disabled = enabled === 0 || state.running;
}

/* ------------------------------- 执行 ------------------------------ */

function resetResults() {
  $('#resultBody').innerHTML = '';
  $('#resultEmpty').classList.remove('hidden');
  $('#summary').innerHTML = '';
  $('#progressBar').style.width = '0%';
  $('#progressText').textContent = '等待执行';
  $('#runDigest').textContent = '';
}

function setProgress(done, total) {
  $('#progressBar').style.width = `${total ? Math.round((done / total) * 100) : 0}%`;
  $('#progressText').textContent = `执行中 ${done} / ${total}`;
}

function renderSummary(summary) {
  $('#summary').innerHTML = `
    <div class="sum-card"><div class="label">已执行</div><div class="value">${summary.total}</div></div>
    <div class="sum-card pass"><div class="label">通过</div><div class="value">${summary.pass}</div></div>
    <div class="sum-card fail"><div class="label">失败</div><div class="value">${summary.fail}</div></div>
    <div class="sum-card"><div class="label">通过率</div><div class="value">${summary.passRate}%</div></div>
    <div class="sum-card"><div class="label">平均耗时</div><div class="value">${summary.avgLatency}<span style="font-size:12px;color:var(--muted)"> ms</span></div></div>
    ${summary.notRun ? `<div class="sum-card"><div class="label">未执行</div><div class="value">${summary.notRun}</div></div>` : ''}
  `;
}

function createResultRow(c) {
  const tr = document.createElement('tr');
  tr.dataset.id = c.id;
  const badge = expectBadge(c.expect || {});
  tr.innerHTML = `
    <td><span class="case-id">${esc(c.id)}</span></td>
    <td>
      <div class="rt-title">${esc(c.title)}<small>${esc(c.method || '')} ${esc(c.path || '')}</small></div>
      <div class="rt-hint hidden"></div>
      <div class="steps-detail hidden"></div>
    </td>
    <td><span class="code-inline">${esc(CATEGORY_LABEL[c.category] || c.category || '')}</span></td>
    <td class="rt-status"><span class="code-inline">${esc(badge.text)}</span> → <b>—</b></td>
    <td class="rt-latency">—</td>
    <td class="rt-verdict"><span class="pill run">执行中</span></td>
  `;
  tr.addEventListener('click', () => tr.querySelector('.steps-detail').classList.toggle('hidden'));
  return tr;
}

function fillResultRow(tr, r) {
  const statusCell = tr.querySelector('.rt-status');
  const expected = tr.querySelector('.rt-status .code-inline').textContent;
  tr.querySelector('.rt-latency').textContent = `${r.totalLatency || 0} ms`;
  tr.querySelector('.rt-verdict').innerHTML = r.pass ? '<span class="pill pass">通过</span>' : '<span class="pill fail">失败</span>';
  statusCell.innerHTML = `<span class="code-inline">${esc(expected)}</span> → <b>${r.status || '—'}</b>`;

  const steps = (r.steps || [])
    .map(
      (s, i) => `
      <div class="step-line-item">
        <span class="sl-name">${i + 1}. ${esc(s.name || s.method || '')}</span>
        <span class="sl-url">${esc(s.method || '')} ${esc(s.url || '')}</span>
        <span class="pill ${s.skipped ? 'skip' : s.ok ? 'pass' : 'fail'}">${s.skipped ? '跳过' : s.status || '—'}</span>
        <span class="hint">${s.latency || 0}ms</span>
      </div>
      ${(s.assertions || []).filter((a) => !a.ok).map((a) => `<div class="assert-fail">✕ ${esc(a.name)}：${esc(a.detail)}</div>`).join('')}
    `,
    )
    .join('');

  const last = (r.steps || [])[r.steps.length - 1] || {};
  const preview = last.responsePreview
    ? `<div class="resp-preview">${esc(last.responsePreview)}</div>`
    : last.error
      ? `<div class="resp-preview">${esc(last.error)}</div>`
      : '';
  // 归因常驻显示在行内，步骤详情按需展开：几十条失败全部展开会让结果页难以浏览。
  const hintBox = tr.querySelector('.rt-hint');
  if (!r.pass && r.hint) {
    hintBox.textContent = `归因：${r.hint}`;
    hintBox.classList.remove('hidden');
  } else {
    hintBox.classList.add('hidden');
  }
  tr.querySelector('.steps-detail').innerHTML = steps + preview;

  if (!r.pass) tr.classList.add('is-fail');
}

async function startRun(list) {
  if (!list.length || state.running) return;
  state.running = true;
  state.baseUrl = $('#baseUrl').value.trim() || state.baseUrl;
  state.token = $('#token').value.trim() || state.token;
  state.maxStep = Math.max(state.maxStep, 4);
  goStep(4);
  resetResults();
  $('#btnRun').disabled = true;
  $('#btnStop').classList.remove('hidden');
  $('#btnRerun').disabled = true;
  $('#resultEmpty').classList.add('hidden');
  $('#runSub').textContent = `执行目标 ${state.baseUrl} · 共 ${list.length} 条用例`;
  $('#progressText').textContent = '正在提交已确认快照…';

  const body = $('#resultBody');
  const rows = new Map();
  for (const c of list) {
    const tr = createResultRow(c);
    rows.set(c.id, tr);
    body.appendChild(tr);
  }

  try {
    // 确认动作在这里落地：前端把用户勾选、编辑后的用例固化成服务端快照，执行时只认快照。
    const planRes = await api('/api/plans', {
      confirmed: true,
      baseUrl: state.baseUrl,
      specTitle: state.spec?.title || '',
      specVersion: state.spec?.version || '',
      cases: list.map(({ enabled, ...rest }) => rest),
      coverage: state.lastStats || {},
      warnings: state.lastWarnings || [],
    });
    state.plan = planRes.plan;
    $('#runDigest').innerHTML = `已确认快照 <code>${esc(String(planRes.plan.digest).slice(0, 12))}</code> · ${planRes.plan.count} 条用例 · ${esc(planRes.plan.approvedAt)}`;

    const jobRes = await api('/api/jobs', { planId: planRes.plan.id, token: state.token, timeoutMs: 15000 });
    state.jobId = jobRes.job.id;
    await pollJob(jobRes.job.id, rows);
  } catch (e) {
    $('#progressText').textContent = `执行未启动：${e.message}`;
    finishRun();
  }
}

async function pollJob(jobId, rows) {
  let seen = 0;
  for (;;) {
    // 只取新增结果：任务跑几千条用例时，整份轮询会把页面拖垮。
    const { job } = await api(`/api/jobs/${jobId}?from=${seen}`, undefined, 'GET');
    seen += job.results.length;
    state.job = job;
    for (const r of job.results) {
      const tr = rows.get(r.caseId);
      if (tr && !tr.dataset.done) {
        tr.dataset.done = '1';
        fillResultRow(tr, r);
      } else if (!tr) {
        // 服务端返回了前端没有的用例（理论上不会发生），兜底展示。
        const extra = createResultRow({ id: r.caseId, title: r.title, category: r.category, method: '', path: '', expect: {} });
        extra.dataset.done = '1';
        fillResultRow(extra, r);
        $('#resultBody').appendChild(extra);
      }
    }
    setProgress(job.summary.total, job.planned);
    renderSummary(job.summary);

    if (job.status !== 'running' && job.status !== 'stopping') {
      const done = job.status === 'completed' ? '执行完成' : job.status === 'cancelled' ? '已取消' : '执行中断';
      $('#progressText').textContent = `${done} ${job.summary.total} / ${job.planned}`;
      state.lastFailed = job.results.filter((r) => !r.pass).map((r) => r.caseId);
      applyFailedFilter();
      finishRun();
      return;
    }
    await sleep(700);
  }
}

function finishRun() {
  state.running = false;
  $('#btnStop').classList.add('hidden');
  $('#btnRerun').disabled = state.lastFailed.length === 0;
  $('#btnRun').disabled = state.cases.filter((c) => c.enabled).length === 0;
}

function applyFailedFilter() {
  const on = state.failedOnly;
  for (const tr of $$('#resultBody tr')) tr.classList.toggle('hidden', on && !tr.classList.contains('is-fail'));
}

async function stopRun() {
  if (!state.jobId) return;
  try {
    await api(`/api/jobs/${state.jobId}/stop`, {});
    $('#progressText').textContent = '正在停止…';
  } catch (e) {
    alert(`停止失败：${e.message}`);
  }
}

function rerunFailed() {
  const ids = new Set(state.lastFailed);
  if (!ids.size) {
    alert('当前没有失败用例');
    return;
  }
  const list = state.cases.filter((c) => ids.has(c.id));
  if (!list.length) {
    alert('失败用例不在当前用例集中（可能已重新生成），请重新执行全部。');
    return;
  }
  startRun(list);
}

/* ------------------------------- 事件绑定 ------------------------------ */

function bind() {
  $$('.step').forEach((s) => {
    s.addEventListener('click', () => {
      const n = Number(s.dataset.step);
      if (n <= state.maxStep) goStep(n);
    });
  });

  const dropzone = $('#dropzone');
  const fileInput = $('#fileInput');
  dropzone.addEventListener('click', () => fileInput.click());
  dropzone.addEventListener('dragover', (e) => {
    e.preventDefault();
    dropzone.classList.add('is-over');
  });
  dropzone.addEventListener('dragleave', () => dropzone.classList.remove('is-over'));
  dropzone.addEventListener('drop', (e) => {
    e.preventDefault();
    dropzone.classList.remove('is-over');
    const file = e.dataTransfer.files && e.dataTransfer.files[0];
    if (file) handleFile(file);
  });
  fileInput.addEventListener('change', () => {
    const file = fileInput.files && fileInput.files[0];
    if (file) handleFile(file);
  });

  $('#btnParse').addEventListener('click', () => parseDocument($('#specText').value, ''));
  $('#specText').addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') parseDocument($('#specText').value, '');
  });

  $('#btnSample').addEventListener('click', async () => {
    try {
      const res = await fetch('/samples/openai-compatible.yaml');
      const text = await res.text();
      $('#specText').value = text;
      await parseDocument(text, 'openai-compatible.yaml');
    } catch (e) {
      setHint(`示例加载失败：${e.message}`, true);
    }
  });

  $('#btnMock').addEventListener('click', () => {
    const url = window.location.origin + '/mock';
    if (state.step === 1 && !state.spec) {
      $('#btnSample').click();
      return;
    }
    $('#baseUrl').value = url;
    state.baseUrl = url;
    $('#token').value = 'sk-demo-key';
    state.token = 'sk-demo-key';
    $('#runTargetHint').textContent = `执行目标：${url}`;
    if (state.step < 2) goStep(2);
  });

  $('#btnSelectAllEp').addEventListener('click', () => {
    state.spec.endpoints.forEach((e) => state.selected.add(e.key));
    $$('#endpointList input').forEach((cb) => {
      cb.checked = true;
      cb.closest('.ep-row').classList.add('is-on');
    });
    updateEndpointCount();
  });
  $('#btnSelectNoneEp').addEventListener('click', () => {
    state.selected.clear();
    $$('#endpointList input').forEach((cb) => {
      cb.checked = false;
      cb.closest('.ep-row').classList.remove('is-on');
    });
    updateEndpointCount();
  });

  $('#methodToggles').addEventListener('change', (e) => {
    const m = e.target.dataset.method;
    if (!m) return;
    state.methods[m] = e.target.checked;
  });

  $('#btnGenerate').addEventListener('click', generateCases);

  $('#caseFilters').addEventListener('click', (e) => {
    const btn = e.target.closest('.filter');
    if (!btn) return;
    state.filter = btn.dataset.filter;
    renderFilters();
    renderGroups();
  });

  $('#btnSelectAllCase').addEventListener('click', () => {
    state.cases.forEach((c) => (c.enabled = true));
    renderGroups();
    updateCaseCounts();
  });
  $('#btnSelectNoneCase').addEventListener('click', () => {
    state.cases.forEach((c) => (c.enabled = false));
    renderGroups();
    updateCaseCounts();
  });

  $('#btnRun').addEventListener('click', () => startRun(state.cases.filter((c) => c.enabled)));
  $('#btnRerun').addEventListener('click', rerunFailed);
  $('#btnStop').addEventListener('click', stopRun);

  $('#failedOnly').addEventListener('change', (e) => {
    state.failedOnly = e.target.checked;
    applyFailedFilter();
  });

  $('#btnExport').addEventListener('click', () => {
    if (!state.jobId) {
      alert('还没有可导出的执行记录');
      return;
    }
    window.location.href = `/api/jobs/${state.jobId}/report`;
  });
}

function handleFile(file) {
  const reader = new FileReader();
  reader.onload = () => {
    const text = String(reader.result || '');
    $('#specText').value = text;
    parseDocument(text, file.name);
  };
  reader.onerror = () => setHint('文件读取失败', true);
  reader.readAsText(file);
}

bind();
checkServer();
