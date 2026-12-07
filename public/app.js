'use strict';

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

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
  results: [],
  filter: 'all',
  maxStep: 1,
  step: 1,
  running: false,
};

const esc = (s) =>
  String(s === undefined || s === null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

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

/* ------------------------------- 状态提示 ------------------------------ */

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
    const res = await fetch('/api/parse', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text, fileName }),
    });
    const data = await res.json();
    if (!data.ok) {
      setHint(data.error || '解析失败', true);
      return;
    }
    state.spec = data.spec;
    state.selected = new Set(data.spec.endpoints.map((e) => e.key));
    setHint(`解析成功，共识别 ${data.spec.endpoints.length} 个接口`);
    renderSpecMeta();
    renderEndpoints();
    state.maxStep = Math.max(state.maxStep, 2);
    goStep(2);
  } catch (e) {
    setHint(`请求失败：${e.message}`, true);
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
  if (/^https?:\/\/localhost:\d+/.test(defaultBase)) {
    defaultBase = defaultBase.replace(/^https?:\/\/localhost:\d+/, window.location.origin);
  }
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
          <span class="m m-${ep.method.toLowerCase()}">${esc(ep.method)}</span>
          <span class="ep-path">${esc(ep.path)}</span>
        </div>
        <div class="ep-summary">${esc(ep.summary || '(无描述)')}</div>
        <div class="ep-meta">
          ${params.length ? `<span class="tag">参数 ${params.length}</span>` : ''}
          ${bodyFields ? `<span class="tag">请求体字段 ${bodyFields}</span>` : ''}
          ${ep.requiresAuth ? '<span class="tag auth">需鉴权</span>' : ''}
          ${ep.deprecated ? '<span class="tag">已废弃</span>' : ''}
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
    const res = await fetch('/api/generate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        spec: state.spec,
        endpointKeys: Array.from(state.selected),
        methods: state.methods,
        baseUrl: state.baseUrl,
      }),
    });
    const data = await res.json();
    if (!data.ok) {
      alert(data.error || '生成失败');
      return;
    }
    state.groups = data.groups || [];
    state.cases = state.groups.flatMap((g) => g.cases);
    state.filter = 'all';
    state.results = [];
    $('#runTargetHint').textContent = `执行目标：${state.baseUrl}`;
    renderFilters();
    renderGroups();
    updateCaseCounts();
    state.maxStep = Math.max(state.maxStep, 3);
    goStep(3);
  } catch (e) {
    alert(`生成失败：${e.message}`);
  } finally {
    btn.disabled = state.selected.size === 0;
    btn.textContent = '生成测试用例';
  }
}

/* ------------------------------- 用例渲染 ------------------------------ */

function renderFilters() {
  const wrap = $('#caseFilters');
  const total = state.cases.length;
  const items = [['all', '全部', total]].concat(
    state.groups.map((g) => [g.id, CATEGORY_LABEL[g.id] || g.title, g.cases.length])
  );
  wrap.innerHTML = items
    .map(
      ([id, label, n]) =>
        `<button class="filter ${state.filter === id ? 'is-on' : ''}" data-filter="${id}">${esc(label)}<span class="n">${n}</span></button>`
    )
    .join('');
}

function requestDetail(c) {
  if (Array.isArray(c.steps) && c.steps.length) {
    return c.steps
      .map((s, i) => {
        const r = s.request;
        const auth = r.auth === 'none' ? '（不携带凭证）' : r.auth === 'invalid' ? 'Bearer sk-invalid' : 'Bearer <token>';
        return `【步骤 ${i + 1}】${s.name || ''}\n${r.method} ${r.path}\nAuthorization: ${auth}\n\n${r.body !== undefined ? JSON.stringify(r.body, null, 2) : '(无请求体)'}`;
      })
      .join('\n\n' + '─'.repeat(48) + '\n\n');
  }
  const r = c.request || {};
  const auth = r.auth === 'none' ? '（不携带凭证）' : r.auth === 'invalid' ? 'Bearer sk-invalid' : 'Bearer <token>';
  const qs = r.query && Object.keys(r.query).length ? `\n\n查询参数：${JSON.stringify(r.query)}` : '';
  return `${r.method} ${r.path}\nAuthorization: ${auth}${qs}\n\n${r.body !== undefined ? JSON.stringify(r.body, null, 2) : '(无请求体)'}`;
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
  head.addEventListener('click', () => {
    const body = section.querySelector('.group-body');
    body.classList.toggle('hidden');
  });
  section.appendChild(head);

  const body = document.createElement('div');
  body.className = 'group-body';

  if (Array.isArray(g.tables) && g.tables.length) {
    for (const table of g.tables) {
      const wrap = document.createElement('div');
      wrap.className = 'dtable-wrap';
      const header = table.rules.map((r) => `<th>${esc(r.id)}</th>`).join('');
      const rows = table.conditions
        .map(
          (cond, i) =>
            `<tr><td class="cond">${esc(cond)}</td>${table.rules
              .map((r) => `<td class="${r.values[i]}">${r.values[i]}</td>`)
              .join('')}</tr>`
        )
        .join('');
      const actionRow = `<tr><td class="cond">预期结果</td>${table.rules
        .map((r) => `<td class="act">${esc(r.expect)}</td>`)
        .join('')}</tr>`;
      wrap.innerHTML = `
        <div class="dtable-title">判定表 · ${esc(table.title)}</div>
        <table class="dtable">
          <thead><tr><th style="text-align:left">条件 / 规则</th>${header}</tr></thead>
          <tbody>${rows}${actionRow}</tbody>
        </table>
      `;
      body.appendChild(wrap);
    }
  }

  for (const c of g.cases) {
    const row = document.createElement('div');
    row.className = 'case';
    const expectCls = c.expect && c.expect.statusRange === '4xx' ? 'bad' : 'ok';
    const expectText = c.expect && c.expect.statusRange ? c.expect.statusRange.toUpperCase() : String(c.expect && c.expect.status);
    row.innerHTML = `
      <input type="checkbox" ${c.enabled ? 'checked' : ''} data-id="${esc(c.id)}" />
      <div class="case-main">
        <div class="case-title">
          <span class="case-id">${esc(c.id)}</span>
          <span>${esc(c.title)}</span>
          ${c.method === 'FLOW' ? '<span class="m m-flow">FLOW</span>' : ''}
        </div>
        <div class="case-design">${esc(c.design || '')}</div>
        <pre class="case-detail hidden"></pre>
      </div>
      <div class="case-right">
        <span class="expect ${expectCls}" title="${esc(c.expectNote || '')}">${esc(expectText)}</span>
        <button class="link-btn" type="button">请求</button>
      </div>
    `;
    const cb = row.querySelector('input');
    cb.addEventListener('change', () => {
      c.enabled = cb.checked;
      updateCaseCounts();
    });
    const detail = row.querySelector('.case-detail');
    row.querySelector('.link-btn').addEventListener('click', (e) => {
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
  state.results = [];
  $('#resultBody').innerHTML = '';
  $('#resultEmpty').classList.remove('hidden');
  $('#summary').innerHTML = '';
  $('#progressBar').style.width = '0%';
  $('#progressText').textContent = '等待执行';
}

function categoryOf(c) {
  return CATEGORY_LABEL[c.category] || c.category;
}

function createResultRow(c) {
  const tr = document.createElement('tr');
  tr.dataset.id = c.id;
  tr.innerHTML = `
    <td><span class="case-id">${esc(c.id)}</span></td>
    <td>
      <div class="rt-title">${esc(c.title)}<small>${esc(c.method)} ${esc(c.path)}</small></div>
      <div class="steps-detail hidden"></div>
    </td>
    <td><span class="code-inline">${esc(categoryOf(c))}</span></td>
    <td class="rt-status"><span class="code-inline">…</span></td>
    <td class="rt-latency">—</td>
    <td class="rt-verdict"><span class="pill run">执行中</span></td>
  `;
  tr.addEventListener('click', () => {
    const d = tr.querySelector('.steps-detail');
    d.classList.toggle('hidden');
  });
  return tr;
}

function fillResultRow(tr, c, payload) {
  const r = payload.result;
  const statusCell = tr.querySelector('.rt-status');
  const latencyCell = tr.querySelector('.rt-latency');
  const verdictCell = tr.querySelector('.rt-verdict');
  const detail = tr.querySelector('.steps-detail');

  if (!r) {
    statusCell.innerHTML = '<span class="code-inline">—</span>';
    latencyCell.textContent = '—';
    verdictCell.innerHTML = '<span class="pill fail">异常</span>';
    detail.innerHTML = `<div class="resp-preview">${esc(payload.error || '执行异常')}</div>`;
    detail.classList.remove('hidden');
    return;
  }

  const expected = c.expect && c.expect.statusRange ? c.expect.statusRange.toUpperCase() : String(c.expect && c.expect.status);
  statusCell.innerHTML = `<span class="code-inline">${esc(expected)}</span> → <b>${r.status || '—'}</b>`;
  latencyCell.textContent = `${r.totalLatency} ms`;
  verdictCell.innerHTML = r.pass ? '<span class="pill pass">通过</span>' : '<span class="pill fail">失败</span>';

  const steps = r.steps
    .map(
      (s, i) => `
      <div class="step-line-item">
        <span class="sl-name">${i + 1}. ${esc(s.name || s.method)}</span>
        <span class="sl-url">${esc(s.method)} ${esc(s.url)}</span>
        <span class="pill ${s.ok ? 'pass' : 'fail'}">${s.status || '—'}</span>
        <span class="hint">${s.latency}ms</span>
      </div>`
    )
    .join('');

  const last = r.steps[r.steps.length - 1] || {};
  const preview = last.responsePreview
    ? `<div class="resp-preview">${esc(last.responsePreview)}</div>`
    : last.error
      ? `<div class="resp-preview">${esc(last.error)}</div>`
      : '';

  detail.innerHTML = steps + preview;
  if (!r.pass) detail.classList.remove('hidden');
}

function renderSummary(list) {
  const total = list.length;
  const pass = list.filter((r) => r.pass).length;
  const fail = total - pass;
  const rate = total ? Math.round((pass / total) * 1000) / 10 : 0;
  const avg = total ? Math.round(list.reduce((n, r) => n + (r.totalLatency || 0), 0) / total) : 0;
  $('#summary').innerHTML = `
    <div class="sum-card"><div class="label">用例总数</div><div class="value">${total}</div></div>
    <div class="sum-card pass"><div class="label">通过</div><div class="value">${pass}</div></div>
    <div class="sum-card fail"><div class="label">失败</div><div class="value">${fail}</div></div>
    <div class="sum-card"><div class="label">通过率</div><div class="value">${rate}%</div></div>
    <div class="sum-card"><div class="label">平均耗时</div><div class="value">${avg}<span style="font-size:12px;color:var(--muted)"> ms</span></div></div>
  `;
}

async function runCases() {
  const list = state.cases.filter((c) => c.enabled);
  if (!list.length || state.running) return;

  state.running = true;
  state.baseUrl = $('#baseUrl').value.trim() || state.baseUrl;
  state.token = $('#token').value.trim() || state.token;

  state.maxStep = Math.max(state.maxStep, 4);
  goStep(4);
  resetResults();
  $('#runSub').textContent = `执行目标 ${state.baseUrl} · 共 ${list.length} 条用例 · 并发 3`;
  $('#btnRun').disabled = true;

  const body = $('#resultBody');
  $('#resultEmpty').classList.add('hidden');

  const rows = new Map();
  let done = 0;
  let cursor = 0;
  let passCount = 0;
  let failCount = 0;

  function tick() {
    done += 1;
    $('#progressBar').style.width = `${Math.round((done / list.length) * 100)}%`;
    $('#progressText').textContent = `执行中 ${done} / ${list.length}`;
  }

  async function worker() {
    while (cursor < list.length) {
      const idx = cursor;
      cursor += 1;
      const c = list[idx];
      const tr = createResultRow(c);
      rows.set(c.id, tr);
      body.appendChild(tr);

      try {
        const res = await fetch('/api/run', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            baseUrl: state.baseUrl,
            token: state.token,
            testCase: c,
            timeoutMs: 15000,
          }),
        });
        const data = await res.json();
        if (!data.ok) throw new Error(data.error || '执行失败');
        fillResultRow(tr, c, data);
        state.results.push({ caseId: c.id, title: c.title, category: c.category, endpointKey: c.endpointKey, ...data.result });
        if (data.result.pass) passCount += 1;
        else failCount += 1;
      } catch (e) {
        fillResultRow(tr, c, { error: e.message });
        failCount += 1;
        state.results.push({ caseId: c.id, title: c.title, pass: false, error: e.message });
      }
      tick();
      renderSummaryLive(passCount, failCount, list.length);
    }
  }

  await Promise.all([worker(), worker(), worker()]);

  state.running = false;
  $('#progressText').textContent = `执行完成 ${list.length} / ${list.length}`;
  $('#btnRun').disabled = false;
  renderSummary(state.results);
}

function renderSummaryLive(pass, fail, total) {
  const done = pass + fail;
  const rate = done ? Math.round((pass / done) * 1000) / 10 : 0;
  const avg = state.results.length
    ? Math.round(state.results.reduce((n, r) => n + (r.totalLatency || 0), 0) / state.results.length)
    : 0;
  $('#summary').innerHTML = `
    <div class="sum-card"><div class="label">用例总数</div><div class="value">${total}</div></div>
    <div class="sum-card pass"><div class="label">通过</div><div class="value">${pass}</div></div>
    <div class="sum-card fail"><div class="label">失败</div><div class="value">${fail}</div></div>
    <div class="sum-card"><div class="label">通过率</div><div class="value">${rate}%</div></div>
    <div class="sum-card"><div class="label">平均耗时</div><div class="value">${avg}<span style="font-size:12px;color:var(--muted)"> ms</span></div></div>
  `;
}

/* ------------------------------- 事件绑定 ------------------------------ */

function bind() {
  $$('.step').forEach((s) => {
    s.addEventListener('click', () => {
      const n = Number(s.dataset.step);
      if (n <= state.maxStep) goStep(n);
    });
  });

  // 上传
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

  $('#btnRun').addEventListener('click', runCases);
  $('#btnRerun').addEventListener('click', runCases);

  $('#btnExport').addEventListener('click', () => {
    if (!state.results.length) {
      alert('还没有执行结果');
      return;
    }
    const report = {
      generatedAt: new Date().toISOString(),
      specTitle: state.spec ? state.spec.title : '',
      baseUrl: state.baseUrl,
      summary: {
        total: state.results.length,
        pass: state.results.filter((r) => r.pass).length,
        fail: state.results.filter((r) => !r.pass).length,
      },
      results: state.results,
    };
    const blob = new Blob([JSON.stringify(report, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `api-test-report-${Date.now()}.json`;
    a.click();
    URL.revokeObjectURL(a.href);
  });
}

function handleFile(file) {
  const reader = new FileReader();
  reader.onload = () => {
    $('#specText').value = String(reader.result || '');
    parseDocument(String(reader.result || ''), file.name);
  };
  reader.onerror = () => setHint('文件读取失败', true);
  reader.readAsText(file);
}

bind();
checkServer();
