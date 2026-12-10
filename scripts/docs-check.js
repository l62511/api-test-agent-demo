'use strict';
/*
 * /docs 渲染自检：用 CDP 打开 FastAPI 的 Swagger UI，确认页面不是白屏、
 * 三个接口都能渲染出来，并截图存到 .shots/docs.png。
 *   node scripts/docs-check.js
 * 可用 DOCS_URL 指定地址，默认 http://127.0.0.1:8000/docs
 */
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const CANDIDATES = [
  process.env.BROWSER_PATH,
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
].filter(Boolean);

const BROWSER = CANDIDATES.find((p) => fs.existsSync(p));
const URL_ = process.env.DOCS_URL || 'http://127.0.0.1:8000/docs';
const PORT = Number(process.env.CDP_PORT) || 9334;
const OUT = path.join(__dirname, '..', '.shots');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let browser = null;

async function main() {
  if (!BROWSER) throw new Error('未找到可用浏览器，请用 BROWSER_PATH 指定');
  fs.mkdirSync(OUT, { recursive: true });

  browser = spawn(
    BROWSER,
    [
      '--headless=new',
      '--disable-gpu',
      '--no-first-run',
      '--no-default-browser-check',
      `--remote-debugging-port=${PORT}`,
      `--user-data-dir=${path.join(OUT, 'profile-docs')}`,
      '--window-size=1280,1200',
      URL_,
    ],
    { stdio: 'ignore' },
  );

  let page = null;
  for (let i = 0; i < 50 && !page; i += 1) {
    await sleep(300);
    try {
      const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
      page = list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
    } catch { /* 端口未就绪 */ }
  }
  if (!page) throw new Error('无法连接浏览器调试端口');

  const ws = new WebSocket(page.webSocketDebuggerUrl);
  const pending = new Map();
  const pageErrors = [];
  let seq = 0;

  ws.addEventListener('message', (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id && pending.has(msg.id)) {
      pending.get(msg.id)(msg);
      pending.delete(msg.id);
      return;
    }
    if (msg.method === 'Runtime.exceptionThrown') {
      const d = msg.params.exceptionDetails;
      pageErrors.push(d.exception?.description || d.text);
    }
    if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') {
      pageErrors.push(msg.params.args.map((a) => a.value ?? a.description).join(' '));
    }
  });

  await new Promise((res, rej) => {
    ws.addEventListener('open', res);
    ws.addEventListener('error', rej);
  });

  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = ++seq;
      pending.set(id, (msg) => (msg.error ? reject(new Error(`${method}: ${msg.error.message}`)) : resolve(msg.result)));
      ws.send(JSON.stringify({ id, method, params }));
    });

  const evaluate = async (expression) => {
    const res = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (res.exceptionDetails) throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text);
    return res.result ? res.result.value : null;
  };

  const waitFor = async (expression, label, timeout = 25000) => {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      if (await evaluate(expression)) return true;
      await sleep(250);
    }
    throw new Error(`等待超时：${label}`);
  };

  await send('Page.enable');
  await send('Runtime.enable');
  await send('Network.enable');

  const failedRequests = [];
  ws.addEventListener('message', (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.method === 'Network.responseReceived' && msg.params.response.status >= 400) {
      failedRequests.push(`${msg.params.response.status} ${msg.params.response.url}`);
    }
  });

  await send('Page.reload', { ignoreCache: true });

  // 1) Swagger UI 根节点挂载成功（白屏时这里会超时）
  await waitFor('!!document.querySelector(".swagger-ui .info")', 'Swagger UI 挂载');
  // 2) 三个接口的折叠块都渲染出来
  await waitFor('document.querySelectorAll(".swagger-ui .opblock").length >= 3', '接口区块渲染');
  // 3) 外部 CDN 未被引用
  const externalRefs = await evaluate(`
    Array.from(document.querySelectorAll('script[src], link[href]'))
      .map((el) => el.src || el.href)
      .filter((u) => u && !u.startsWith(location.origin) && !u.startsWith('data:'))
  `);

  const info = await evaluate(`(() => ({
    title: document.querySelector('.swagger-ui .info .title')?.innerText.trim() || '',
    version: document.querySelector('.swagger-ui .info .version')?.innerText.trim() || '',
    operations: Array.from(document.querySelectorAll('.swagger-ui .opblock')).map((el) => {
      const method = el.querySelector('.opblock-summary-method')?.innerText.trim() || '';
      const p = el.querySelector('.opblock-summary-path')?.innerText.trim() || '';
      const sum = el.querySelector('.opblock-summary-description')?.innerText.trim() || '';
      return method + ' ' + p + (sum ? '  // ' + sum : '');
    }),
  }))()`);

  // 展开前两个接口，让截图能看到「Try it out」按钮和参数/表单细节
  await evaluate(`
    document.querySelectorAll('.swagger-ui .opblock .opblock-summary-control').forEach((el, i) => {
      if (i < 2) el.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    })
  `);
  await waitFor('document.querySelectorAll(".swagger-ui .opblock-body").length >= 2', '接口展开');
  await sleep(500);
  const hasTryItOut = await evaluate('!!document.querySelector(".swagger-ui .try-out__btn")');
  const hasFileInput = await evaluate('!!document.querySelector(".swagger-ui input[type=file]")');
  console.log(`「Try it out」按钮：${hasTryItOut ? '已渲染' : '缺失'}`);
  console.log(`parse 接口的文件上传控件：${hasFileInput ? '已渲染' : '未渲染（需先点 Try it out）'}`);

  const { data } = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true });
  const shotPath = path.join(OUT, 'docs.png');
  fs.writeFileSync(shotPath, Buffer.from(data, 'base64'));

  console.log(`标题：${info.title} ${info.version}`.trim());
  console.log(`接口区块（${info.operations.length}）：`);
  for (const op of info.operations) console.log(`  - ${op}`);
  console.log(`外链资源：${externalRefs.length ? externalRefs.join(', ') : '无（全部本地）'}`);
  console.log(`HTTP 4xx/5xx 请求：${failedRequests.length ? failedRequests.join(', ') : '无'}`);
  console.log(`页面 JS 报错：${pageErrors.length ? pageErrors.join(' | ') : '无'}`);
  console.log(`截图：${shotPath}`);

  const ok = info.operations.length >= 3 && externalRefs.length === 0 && pageErrors.length === 0 && failedRequests.length === 0;
  console.log(ok ? '\n结论：/docs 渲染正常' : '\n结论：存在问题，见上');
  return ok ? 0 : 1;
}

main()
  .then((code) => {
    if (browser) browser.kill();
    process.exit(code);
  })
  .catch((err) => {
    console.error('自检失败：', err.message);
    if (browser) browser.kill();
    process.exit(1);
  });
