'use strict';
/* 通过 CDP 驱动 Edge 无头模式，验证页面交互并截图（仅开发自检用） */
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const EDGE = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const PORT = 9333;
const OUT = path.join(__dirname, '..', '.shots');

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function main() {
  fs.mkdirSync(OUT, { recursive: true });
  const profile = path.join(OUT, 'profile');
  const proc = spawn(
    EDGE,
    [
      '--headless=new',
      '--disable-gpu',
      '--no-first-run',
      '--no-default-browser-check',
      `--remote-debugging-port=${PORT}`,
      `--user-data-dir=${profile}`,
      '--window-size=1440,1000',
      'http://localhost:8787/',
    ],
    { stdio: 'ignore' }
  );

  let targets = null;
  for (let i = 0; i < 40; i += 1) {
    await sleep(300);
    try {
      const res = await fetch(`http://127.0.0.1:${PORT}/json/list`);
      targets = await res.json();
      if (targets.some((t) => t.type === 'page' && t.webSocketDebuggerUrl)) break;
    } catch {
      /* retry */
    }
  }
  if (!targets) throw new Error('无法连接浏览器调试端口');
  const page = targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
  if (!page) throw new Error('未找到页面目标');

  const ws = new WebSocket(page.webSocketDebuggerUrl);
  const pending = new Map();
  let seq = 0;
  ws.addEventListener('message', (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id && pending.has(msg.id)) {
      pending.get(msg.id)(msg);
      pending.delete(msg.id);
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

  const evaluate = async (expression, awaitPromise = true) => {
    const res = await send('Runtime.evaluate', { expression, awaitPromise, returnByValue: true });
    if (res.exceptionDetails) throw new Error(JSON.stringify(res.exceptionDetails.exception || res.exceptionDetails.text));
    return res.result ? res.result.value : null;
  };

  const shot = async (name, full = true) => {
    const { data } = await send('Page.captureScreenshot', {
      format: 'png',
      captureBeyondViewport: full,
      ...(full ? {} : { clip: { x: 0, y: 0, width: 1440, height: 1000, scale: 1 } }),
    });
    fs.writeFileSync(path.join(OUT, name), Buffer.from(data, 'base64'));
    console.log('saved', name);
  };

  await send('Page.enable');
  await send('Runtime.enable');
  await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false });
  await sleep(800);
  await shot('01-upload.png');

  await evaluate(`document.querySelector('#btnSample').click(); true`);
  await sleep(1500);
  await shot('02-endpoints.png');

  const epCount = await evaluate(`document.querySelectorAll('#endpointList .ep-row').length`);
  console.log('接口行数', epCount);

  await evaluate(`document.querySelector('#btnGenerate').click(); true`);
  await sleep(1800);
  await shot('03-cases.png');
  await evaluate(`window.scrollTo(0,0); true`);
  await sleep(400);
  await shot('03b-cases-view.png', false);
  await evaluate(`(()=>{document.querySelectorAll('#groupList .group').forEach(g=>{if(!g.querySelector('h3').innerText.includes('判定表'))g.style.display='none';});window.scrollTo(0,0);return true})()`);
  await sleep(400);
  await shot('03c-decision-view.png', false);
  await evaluate(`(()=>{document.querySelectorAll('#groupList .group').forEach(g=>{g.style.display='';});return true})()`);

  const caseCount = await evaluate(`document.querySelectorAll('#groupList .case').length`);
  const tableCount = await evaluate(`document.querySelectorAll('#groupList .dtable').length`);
  console.log('用例行数', caseCount, '判定表', tableCount);

  await evaluate(`document.querySelector('#btnRun').click(); true`);
  await sleep(12000);
  await shot('04-results.png');
  await evaluate(`window.scrollTo(0,0); true`);
  await sleep(400);
  await shot('04b-results-view.png', false);

  const summary = await evaluate(
    `Array.from(document.querySelectorAll('#summary .sum-card')).map(el=>el.innerText.replace(/\\n/g,' ')).join(' | ')`
  );
  console.log('汇总:', summary);

  const verdict = await evaluate(
    `(()=>{const p=document.querySelectorAll('#resultBody .pill.pass').length;const f=document.querySelectorAll('#resultBody .pill.fail').length;return p+' pass / '+f+' fail'})()`
  );
  console.log('结果标记:', verdict);

  const errs = await evaluate(`window.__errors ? window.__errors.join(' | ') : 'none'`);
  console.log('页面错误:', errs);

  const failed = await evaluate(
    `Array.from(document.querySelectorAll('#resultBody tr')).filter(tr=>tr.querySelector('.rt-verdict .pill.fail')).map(tr=>tr.querySelector('.rt-title').innerText.replace(/\\n/g,' | ')+(tr.querySelector('.steps-detail')?(' >> '+tr.querySelector('.steps-detail').innerText.replace(/\\n/g,' ; ').slice(0,200)):'')).join('\\n')`
  );
  console.log('失败用例:\n' + failed);

  ws.close();
  proc.kill();
  await sleep(300);
}

main().catch((e) => {
  console.error('FAILED', e.message);
  process.exit(1);
});
