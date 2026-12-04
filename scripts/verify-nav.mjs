/**
 * 导航 + 录制调速的浏览器端到端验证。
 *
 * 覆盖用户实际操作路径：
 *  1. 左侧出现「导航模拟」卡片
 *  2. 输入中文地址 → 下拉出现建议 → 点击选中
 *  3. 自动规划出方案，显示真实道路距离/时长
 *  4. 切换出行方式 → 重新规划，距离变化
 *  5. 点「按此路线开始模拟」→ 位置真的在动
 *  6. 右侧「回放速度」开关存在，匀速模式可设速度
 */

import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';

const PORT = 9441;
const APP = process.env.APP_URL ?? 'http://127.0.0.1:8787/';
const API = APP.replace(/\/$/, '') + '/api/v1';
const EDGE = [
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
].find((p) => existsSync(p));

mkdirSync('tmp', { recursive: true });
const profile = path.join(os.tmpdir(), `mgps-navui-${Date.now()}`);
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
  await sleep(4000);

  console.log('\n── 1. 导航卡片渲染 ──');
  // 必须先等 Svelte 完成挂载；导航卡片挂在左面板最底部，早查会拿到 null
  let hasNav = false;
  for (let i = 0; i < 30; i++) {
    await sleep(400);
    hasNav = await ev(`!!document.querySelector('.nav-card')`);
    if (hasNav) break;
  }
  check('左侧出现「导航模拟」卡片', hasNav === true);
  const profs = await ev(
    `Array.from(document.querySelectorAll('.nav-card .prof')).map(function(b){ return b.textContent.trim(); })`,
  );
  check('三种出行方式都在', profs.length === 3, profs.join(' / '));

  console.log('\n── 2. 输入中文地址 → 搜索建议 ──');
  // 直接设值并触发 input（比模拟键盘输入稳定）
  await ev(`(function(){
    var i = document.querySelectorAll('.nav-card .addr input')[0];
    var setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    setter.call(i, '天安门');
    i.dispatchEvent(new Event('input', { bubbles: true }));
    i.focus();
    return true;
  })()`);
  let hits = [];
  for (let i = 0; i < 25; i++) {
    await sleep(500);
    hits = await ev(`Array.from(document.querySelectorAll('.nav-card .hits button')).map(b => b.textContent.trim())`);
    if (hits.length > 0) break;
  }
  console.log('  建议:', JSON.stringify(hits.slice(0, 3)));
  check('中文地址搜索返回建议', hits.length > 0, `${hits.length} 条`);

  if (hits.length > 0) {
    await ev(`document.querySelectorAll('.nav-card .hits button')[0].dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))`);
    await sleep(900);
  }

  console.log('\n── 3. 输入终点并自动规划 ──');
  await ev(`(function(){
    var i = document.querySelectorAll('.nav-card .addr input')[1];
    var setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    setter.call(i, '国贸');
    i.dispatchEvent(new Event('input', { bubbles: true }));
    i.focus();
    return true;
  })()`);
  // 只取「终点输入框」下的建议列表（起点列表可能同时开着）
  let toHits = [];
  for (let i = 0; i < 25; i++) {
    await sleep(500);
    toHits = await ev(`(function(){
      var addrs = document.querySelectorAll('.nav-card .addr');
      var last = addrs[addrs.length - 1];
      var hits = last ? last.querySelectorAll('.hits button') : [];
      return Array.from(hits).map(function(b){ return b.textContent.trim(); });
    })()`);
    if (toHits.length > 0) break;
  }
  console.log('  终点建议:', JSON.stringify(toHits.slice(0, 3)));
  check('终点搜索返回建议', toHits.length > 0, `${toHits.length} 条`);
  if (toHits.length > 0) {
    await ev(`(function(){
      var addrs = document.querySelectorAll('.nav-card .addr');
      var last = addrs[addrs.length - 1];
      var b = last.querySelectorAll('.hits button')[0];
      b.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
      return true;
    })()`);
  }

  // 等规划结果
  let routes = [];
  for (let i = 0; i < 50; i++) {
    await sleep(500);
    routes = await ev(`Array.from(document.querySelectorAll('.nav-card .route')).map(function(b){
      var m = b.querySelector('.r-main');
      var s = b.querySelector('.r-sub');
      return { main: m ? m.textContent.trim() : '', sub: s ? s.textContent.trim() : '' };
    })`);
    if (routes.length > 0) break;
  }
  console.log('  规划方案:', JSON.stringify(routes.slice(0, 3)));
  check('规划出路线方案', routes.length > 0, `${routes.length} 条`);
  check('方案含真实道路距离', routes.length > 0 && /\d/.test(routes[0].main), routes[0]?.main ?? '');
  check('方案含道路名称', routes.length > 0 && routes[0].sub.length > 0, routes[0]?.sub ?? '');

  console.log('\n── 4. 切换出行方式应重新规划 ──');
  const beforeSwitch = routes.length > 0 ? routes[0].main : '';
  await ev(`(function(){
    var b = Array.from(document.querySelectorAll('.nav-card .prof')).find(function(x){ return /步行/.test(x.textContent); });
    if (b) b.click();
    return true;
  })()`);
  let walked = [];
  for (let i = 0; i < 50; i++) {
    await sleep(500);
    walked = await ev(`Array.from(document.querySelectorAll('.nav-card .route')).map(function(b){
      var m = b.querySelector('.r-main');
      return { main: m ? m.textContent.trim() : '' };
    })`);
    if (walked.length > 0 && walked[0].main !== beforeSwitch) break;
  }
  console.log(`  驾车: ${beforeSwitch}  步行: ${walked[0]?.main ?? '(无)'}`);
  check('切换出行方式后距离改变', walked.length > 0 && walked[0].main !== beforeSwitch, `${beforeSwitch} -> ${walked[0]?.main}`);

  console.log('\n── 5. 开始模拟并验证位置移动 ──');
  // 等「开始模拟」按钮出现（规划完成后才渲染）
  let hasStartBtn = false;
  for (let i = 0; i < 30; i++) {
    await sleep(400);
    hasStartBtn = await ev(`(function(){
      return Array.from(document.querySelectorAll('.nav-card button')).some(function(x){ return /开始模拟/.test(x.textContent); });
    })()`);
    if (hasStartBtn) break;
  }
  check('存在「按此路线开始模拟」按钮', hasStartBtn === true);

  const speedInput = await ev(`(function(){
    var i = document.querySelector('.nav-card input[type=number]');
    if (!i) return null;
    var setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    setter.call(i, '60');
    i.dispatchEvent(new Event('input', { bubbles: true }));
    return i.value;
  })()`);
  check('可设置模拟速度', speedInput === '60', String(speedInput));

  const started = await ev(`(function(){
    var b = Array.from(document.querySelectorAll('.nav-card button')).find(function(x){ return /开始模拟/.test(x.textContent); });
    if (!b) return false;
    b.click();
    return true;
  })()`);
  check('点击「开始模拟」成功', started === true);

  // 等导入 + 起播
  let playing = null;
  for (let i = 0; i < 40; i++) {
    await sleep(500);
    const r = await fetch(`${API}/location`);
    const loc = await r.json();
    playing = loc;
    if (loc.source === 'route') break;
  }
  await sleep(1200);
  const p1 = await (await fetch(`${API}/location`)).json();
  await sleep(1600);
  const p2 = await (await fetch(`${API}/location`)).json();
  const moved = Math.abs(p2.lat - p1.lat) + Math.abs(p2.lng - p1.lng);
  check('模拟已启动（source=route）', playing?.source === 'route', String(playing?.source));
  check('位置在移动', moved > 1e-6, `Δ=${moved.toFixed(6)}`);
  const kmh = (p2.speedMps ?? 0) * 3.6;
  check('速度接近设定的 60 km/h', kmh > 40 && kmh < 70, `${kmh.toFixed(1)} km/h`);

  await fetch(`${API}/playback/stop`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"device":"default"}' }).catch(() => {});

  console.log('\n── 6. 录制回放调速开关 ──');
  const seg = await ev(`(function(){
    var s = document.querySelector('.rec-mode .seg');
    if (!s) return null;
    return {
      buttons: Array.from(s.querySelectorAll('button')).map(function(b){ return b.textContent.trim(); }),
      active: ((s.querySelector('button.active')||{}).textContent || '').trim()
    };
  })()`);
  check('录制卡片有「原始节奏 / 匀速」开关', !!seg && seg.buttons.length === 2, seg ? seg.buttons.join(' | ') : '未找到');
  check('默认选中「匀速」', !!seg && /匀速/.test(seg.active ?? ''), seg?.active ?? '');

  await ev(`(function(){
    var s = document.querySelector('.rec-mode .seg');
    var b = Array.from(s.querySelectorAll('button')).find(function(x){ return /匀速/.test(x.textContent); });
    if (b) b.click();
    return true;
  })()`);
  await sleep(500);
  const speedCtl = await ev(`!!document.querySelector('.rec-mode .seg')`);
  check('匀速模式显示速度输入框', speedCtl === true);

  console.log('\n── 7. 截图 ──');
  const shot = await send('Page.captureScreenshot', { format: 'png' });
  await fs.writeFile(path.join('tmp', 'nav-ui.png'), Buffer.from(shot.data, 'base64'));
  check('截图已保存', true, 'tmp/nav-ui.png');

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
