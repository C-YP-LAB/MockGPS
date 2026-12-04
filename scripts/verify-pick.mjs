/**
 * 地图选点 + 百度门牌级的端到端验证。
 *
 * 验证用户真实操作路径：
 *  1. 导航卡片有「📍」地图选点按钮
 *  2. 点按钮进入选点态（出现提示条、按钮变 ✕）
 *  3. 在地图上点击 → 路名被反查出来并显示
 *  4. 起点自动填入，坐标正确
 *  5. 选终点后自动规划出路线
 *  6. Esc 能取消选点态
 */

import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';

const PORT = 9461;
const APP = process.env.APP_URL ?? 'http://127.0.0.1:8787/';
const API = APP.replace(/\/$/, '') + '/api/v1';
const EDGE = [
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
].find((p) => existsSync(p));

mkdirSync('tmp', { recursive: true });
const profile = path.join(os.tmpdir(), `mgps-pick-${Date.now()}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const check = (n, ok, d = '') => {
  results.push({ n, ok, d });
  console.log(`${ok ? '  ✅' : '  ❌'} ${n}${d ? ' — ' + d : ''}`);
};

async function main() {
  const proc = spawn(EDGE, [
    `--remote-debugging-port=${PORT}`,
    `--user-data-dir=${profile}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--window-size=1500,950',
    APP,
  ], { stdio: 'ignore' });

  let target = null;
  for (let i = 0; i < 60; i++) {
    await sleep(400);
    try {
      const l = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
      target = l.find((t) => t.type === 'page' && t.url.includes('127.0.0.1'));
      if (target) break;
    } catch {}
  }
  if (!target) throw new Error('CDP 未就绪');

  const ws = new WebSocket(target.webSocketDebuggerUrl, { perMessageDeflate: false });
  await new Promise((res, rej) => { ws.once('open', res); ws.once('error', rej); });
  let id = 0;
  const pend = new Map();
  ws.on('message', (raw) => {
    const m = JSON.parse(raw.toString());
    if (m.id && pend.has(m.id)) {
      const p = pend.get(m.id);
      pend.delete(m.id);
      m.error ? p.reject(new Error(m.error.message)) : p.resolve(m.result);
    }
  });
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const i = ++id;
    pend.set(i, { resolve, reject });
    ws.send(JSON.stringify({ id: i, method, params }));
    setTimeout(() => { if (pend.has(i)) { pend.delete(i); reject(new Error(method + ' 超时')); } }, 45000);
  });
  const ev = async (expr) => {
    const r = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true, userGesture: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
    return r.result.value;
  };

  await send('Runtime.enable');
  await send('Page.enable');
  await sleep(4500);

  console.log('\n── 1. 选点按钮存在 ──');
  const hasPick = await ev(
    `document.querySelectorAll('.nav-card .pick').length`,
  );
  check('有 2 个地图选点按钮（起点/终点各一）', hasPick === 2, `${hasPick} 个`);

  console.log('\n── 2. 点击进入选点态 ──');
  await ev(`(function(){ document.querySelectorAll('.nav-card .pick')[0].click(); return true; })()`);
  await sleep(700);
  const pickState = await ev(`(function(){
    var tip = document.querySelector('.pick-tip');
    var btn = document.querySelectorAll('.nav-card .pick')[0];
    return { tip: tip ? tip.textContent.trim() : null, btnActive: btn ? btn.classList.contains('active') : false, btnText: btn ? btn.textContent.trim() : '' };
  })()`);
  console.log('  提示:', JSON.stringify(pickState));
  check('出现选点提示条', !!pickState.tip, pickState.tip ?? '');
  check('按钮进入 active 态并变 ✕', pickState.btnActive && pickState.btnText === '✕', pickState.btnText);

  console.log('\n── 3. 点击地图反查路名 ──');
  const box = await ev(`(function(){
    var el = document.querySelector('.leaflet-container');
    var r = el.getBoundingClientRect();
    return { x: r.x + r.width*0.55, y: r.y + r.height*0.45 };
  })()`);
  // 必须先 mouseMoved 再 click，让 Leaflet 定位正确
  await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: box.x, y: box.y, button: 'none', buttons: 0 });
  await sleep(120);
  await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: box.x, y: box.y, button: 'left', buttons: 1, clickCount: 1 });
  await sleep(80);
  await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: box.x, y: box.y, button: 'left', buttons: 0, clickCount: 1 });

  // 等反查结果
  let rev = null;
  for (let i = 0; i < 40; i++) {
    await sleep(500);
    rev = await ev(`(function(){
      var r = document.querySelector('.nav-card .rev');
      if (!r) return null;
      var val = r.querySelector('.rev-val');
      var full = r.querySelector('.rev-full');
      var src = r.querySelector('.pill');
      return { road: val ? val.textContent.trim() : '', full: full ? full.textContent.trim() : '', source: src ? src.textContent.trim() : '' };
    })()`);
    if (rev && rev.road) break;
  }
  console.log('  路名反查:', JSON.stringify(rev));
  check('反查出路名', !!rev && rev.road.length > 0, rev?.road ?? '');
  check('显示数据来源（百度/OSM）', !!rev && rev.source.length > 0, rev?.source ?? '');
  check('显示完整地址', !!rev && rev.full.length > 0, rev?.full ?? '');

  console.log('\n── 4. 起点被正确填入 ──');
  const fromVal = await ev(`document.querySelectorAll('.nav-card .addr input')[0].value`);
  check('起点输入框已填入路名', fromVal.length > 0, String(fromVal));
  check('起点内容与反查路名一致', fromVal === (rev?.road ?? ''), `${fromVal} vs ${rev?.road}`);

  const tipGone = await ev(`!document.querySelector('.pick-tip')`);
  check('选点完成后提示条消失', tipGone === true);

  console.log('\n── 5. 选终点并自动规划 ──');
  await ev(`(function(){ document.querySelectorAll('.nav-card .pick')[1].click(); return true; })()`);
  await sleep(700);
  const box2 = await ev(`(function(){
    var el = document.querySelector('.leaflet-container');
    var r = el.getBoundingClientRect();
    return { x: r.x + r.width*0.68, y: r.y + r.height*0.55 };
  })()`);
  await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: box2.x, y: box2.y, button: 'none', buttons: 0 });
  await sleep(120);
  await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: box2.x, y: box2.y, button: 'left', buttons: 1, clickCount: 1 });
  await sleep(80);
  await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: box2.x, y: box2.y, button: 'left', buttons: 0, clickCount: 1 });

  let routes = [];
  for (let i = 0; i < 50; i++) {
    await sleep(500);
    routes = await ev(`Array.from(document.querySelectorAll('.nav-card .route')).map(function(b){
      var m = b.querySelector('.r-main'); var s = b.querySelector('.r-sub');
      return { main: m ? m.textContent.trim() : '', sub: s ? s.textContent.trim() : '' };
    })`);
    if (routes.length > 0) break;
  }
  console.log('  规划:', JSON.stringify(routes.slice(0, 2)));
  check('两点选完后自动规划出路线', routes.length > 0, `${routes.length} 条`);

  console.log('\n── 6. Esc 取消选点 ──');
  await ev(`(function(){ document.querySelectorAll('.nav-card .pick')[0].click(); return true; })()`);
  await sleep(500);
  const inPick = await ev(`!!document.querySelector('.pick-tip')`);
  await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await sleep(600);
  const cancelled = await ev(`!document.querySelector('.pick-tip')`);
  check('Esc 能取消选点态', inPick === true && cancelled === true, `进入=${inPick} 取消后=${cancelled}`);

  console.log('\n── 7. 截图 ──');
  const shot = await send('Page.captureScreenshot', { format: 'png' });
  await fs.writeFile(path.join('tmp', 'pick-ui.png'), Buffer.from(shot.data, 'base64'));
  check('截图已保存', true, 'tmp/pick-ui.png');

  ws.close();
  proc.kill();
  await sleep(600);
  await fs.rm(profile, { recursive: true, force: true }).catch(() => {});

  const pass = results.filter((r) => r.ok).length;
  console.log(`\n══════ ${pass}/${results.length} 通过 ══════`);
  if (pass < results.length) {
    for (const r of results.filter((x) => !x.ok)) console.log(`  - ${r.n}: ${r.d}`);
    process.exitCode = 1;
  }
}

main().catch((e) => { console.error('\n失败：', e.message); process.exit(1); });
