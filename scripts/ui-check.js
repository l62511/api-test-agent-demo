'use strict';
/*
 * 端到端自检：用 CDP 驱动无头浏览器，把「上传 → 解析 → 生成 → 编辑 → 确认执行 → 出结果」整条链路跑一遍。
 * 仅用于开发期自查，不参与线上运行。
 *   node scripts/ui-check.js [--no-shot]
 * 可用 BASE_URL 指定被测地址，默认 http://localhost:8787/。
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
const BASE = (process.env.BASE_URL || 'http://localhost:8787/').replace(/\/?$/, '/');
// 指向一个「实现有缺陷」的服务，可用于验证失败态渲染；不设则打内置 Mock。
const TARGET = process.env.TARGET || '';
const PORT = Number(process.env.CDP_PORT) || 9333;
const OUT = path.join(__dirname, '..', '.shots');
const SHOOT = !process.argv.includes('--no-shot');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let browser = null;

async function main() {
  if (!BROWSER) throw new Error('未找到可用浏览器，请通过 BROWSER_PATH 指定');
  fs.mkdirSync(OUT, { recursive: true });

  const proc = spawn(
    BROWSER,    [
      '--headless=new',
      '--disable-gpu',
      '--no-first-run',
      '--no-default-browser-check',
      `--remote-debugging-port=${PORT}`,
      `--user-data-dir=${path.join(OUT, 'profile')}`,
      '--window-size=1440,1000',
      BASE,
    ],
    { stdio: 'ignore' },
  );
  browser = proc;

  let page = null;
  for (let i = 0; i < 50 && !page; i += 1) {
    await sleep(300);
    try {
      const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
      page = list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
    } catch { /* 端口未就绪，继续重试 */ }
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

  const shot = async (name, full = true) => {
    if (!SHOOT) return;
    const { data } = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: full });
    fs.writeFileSync(path.join(OUT, name), Buffer.from(data, 'base64'));
  };

  // 视口截图：整页图太长，人眼核对版面时需要局部图
  const viewShot = async (name) => {
    if (!SHOOT) return;
    const { data } = await send('Page.captureScreenshot', {
      format: 'png',
      clip: { x: 0, y: 0, width: 1440, height: 1000, scale: 1 },
      captureBeyondViewport: true,
    });
    fs.writeFileSync(path.join(OUT, name), Buffer.from(data, 'base64'));
  };

  const waitFor = async (expression, label, timeout = 30000) => {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      if (await evaluate(expression)) return true;
      await sleep(250);
    }
    throw new Error(`等待超时：${label}`);
  };

  const step = (msg) => console.log(`  ${msg}`);

  await send('Page.enable');
  await send('Runtime.enable');
  await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false });
  // 复用同一个浏览器 profile，必须强制绕过 HTTP 缓存，否则改完样式/脚本看到的还是旧版本。
  await send('Page.reload', { ignoreCache: true });
  await sleep(900);

  console.log(`端到端自检 @ ${BASE}`);

  await viewShot('00-upload.png');

  await evaluate(`document.querySelector('#btnSample').click(); true`);
  await waitFor(`!document.querySelector('[data-panel="2"]').classList.contains('hidden')`, '进入步骤 2');
  step(`解析接口 ${await evaluate(`document.querySelectorAll('#endpointList .ep-row').length`)} 个`);
  await shot('01-endpoints.png');

  await evaluate(`document.querySelector('#btnGenerate').click(); true`);
  await waitFor(`!document.querySelector('[data-panel="3"]').classList.contains('hidden')`, '进入步骤 3');
  const caseCount = await evaluate(`document.querySelectorAll('#groupList .case').length`);
  const tableCount = await evaluate(`document.querySelectorAll('#groupList .dtable').length`);
  step(`生成用例 ${caseCount} 条，判定表 ${tableCount} 张`);

  // 期望徽章不允许出现 undefined
  const undefinedBadges = await evaluate(`Array.from(document.querySelectorAll('#groupList .expect')).filter(e=>/undefined/i.test(e.textContent)).length`);
  if (undefinedBadges) throw new Error(`有 ${undefinedBadges} 条用例的预期状态码渲染成了 undefined`);
  step('预期状态码渲染正常');

  // 编辑一条用例，确认改动能落到界面与快照里
  await evaluate(`document.querySelector('#groupList .case .act-edit').click(); true`);
  await waitFor(`!document.querySelector('#groupList .case .editor').classList.contains('hidden')`, '打开用例编辑器');
  await evaluate(`(()=>{
    const ed=document.querySelector('#groupList .case .editor');
    ed.querySelector('.ed-mode').value='exact';
    ed.querySelector('.ed-mode').dispatchEvent(new Event('change'));
    ed.querySelector('.ed-code').value='200';
    ed.querySelector('.ed-save').click();
    return true;
  })()`);
  await waitFor(`document.querySelector('#groupList .case .tag.edited') !== null`, '保存编辑');
  step('用例编辑并标记为已修改');
  await shot('02-cases.png');
  await viewShot('02b-cases-view.png');

  await evaluate(`document.querySelectorAll('#groupList .group').forEach(g=>{if(!g.querySelector('h3').innerText.includes('判定表'))g.style.display='none';}); true`);
  await sleep(300);
  await shot('03-decision-table.png', false);
  await evaluate(`document.querySelectorAll('#groupList .group').forEach(g=>{g.style.display='';}); true`);

  if (TARGET) {
    await evaluate(`(()=>{const i=document.querySelector('#baseUrl');i.value=${JSON.stringify(TARGET)};i.dispatchEvent(new Event('change'));return true})()`);
    step(`执行目标改为 ${TARGET}`);
  }

  await evaluate(`document.querySelector('#btnRun').click(); true`);
  await waitFor(`/执行完成|已取消|执行中断/.test(document.querySelector('#progressText').textContent)`, '执行完成', 120000);

  const summary = await evaluate(`Array.from(document.querySelectorAll('#summary .sum-card')).map(e=>e.innerText.replace(/\\n/g,' ')).join(' | ')`);
  step(`汇总：${summary}`);

  const digest = await evaluate(`document.querySelector('#runDigest').innerText`);
  if (!/已确认快照/.test(digest)) throw new Error('结果页未展示确认快照信息');
  step(`快照：${digest.replace(/\s+/g, ' ')}`);

  const verdict = await evaluate(`(()=>{const p=document.querySelectorAll('#resultBody .rt-verdict .pill.pass').length;const f=document.querySelectorAll('#resultBody .rt-verdict .pill.fail').length;return p+' pass / '+f+' fail'})()`);
  step(`结果：${verdict}`);

  await shot('04-results.png');
  await viewShot('04b-results-view.png');

  // 只看失败
  await evaluate(`(()=>{const c=document.querySelector('#failedOnly');c.checked=true;c.dispatchEvent(new Event('change'));return true})()`);
  const visible = await evaluate(`Array.from(document.querySelectorAll('#resultBody tr')).filter(t=>!t.classList.contains('hidden')).length`);
  const fails = await evaluate(`document.querySelectorAll('#resultBody .rt-verdict .pill.fail').length`);
  if (visible !== fails) throw new Error(`只看失败未生效：可见 ${visible} 行，失败 ${fails} 条`);
  step(`只看失败生效（${visible} 行）`);

  if (pageErrors.length) throw new Error(`页面控制台报错：\n${pageErrors.join('\n')}`);
  step('无控制台报错');

  console.log('自检通过');
  ws.close();
  proc.kill();
}

main()
  .catch((e) => {
    console.error(`自检失败：${e.message}`);
    process.exitCode = 1;
  })
  .finally(() => {
    // 失败时也要收掉无头浏览器，否则下次会连到残留实例上。
    if (browser) browser.kill();
  });
