/**
 * 自动回退能力验证：故意选一个会失败的源，看是否自动切走。
 * 同时验证 Esri Street 在 z15 的空白是否被探测出来（当前探测固定 z12 的缺口）。
 */

import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';
import { PNG } from './png.mjs';

const PORT = 9422;
const APP = process.env.APP_URL ?? 'http://127.0.0.1:8787/';
const EDGE = [
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
].find((p) => existsSync(p));

mkdirSync('tmp', { recursive: true });
const profile = path.join(os.tmpdir(), `mgps-fb-${Date.now()}`);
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
    '--window-size=1400,900',
    APP,
  ], { stdio: 'ignore' });

  let target = null;
  for (let i = 0; i < 50; i++) {
    await sleep(400);
    try {
      const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
      target = list.find((t) => t.type === 'page' && t.url.includes('127.0.0.1'));
      if (target) break;
    } catch {}
  }
  if (!target) throw new Error('CDP 未就绪');

  const ws = new WebSocket(target.webSocketDebuggerUrl, { perMessageDeflate: false });
  await new Promise((res, rej) => { ws.once('open', res); ws.once('error', rej); });
  let id = 0;
  const pending = new Map();
  ws.on('message', (raw) => {
    const m = JSON.parse(raw.toString());
    if (m.id && pending.has(m.id)) {
      const p = pending.get(m.id);
      pending.delete(m.id);
      m.error ? p.reject(new Error(m.error.message)) : p.resolve(m.result);
    }
  });
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const i = ++id;
    pending.set(i, { resolve, reject });
    ws.send(JSON.stringify({ id: i, method, params }));
    setTimeout(() => { if (pending.has(i)) { pending.delete(i); reject(new Error(method + ' 超时')); } }, 30000);
  });
  const ev = async (expr) => {
    const r = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true, userGesture: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
    return r.result.value;
  };

  await send('Runtime.enable');
  await send('Page.enable');
  await ev(`window.__logs = []; (function(){ var o = console.warn; console.warn = function(){ window.__logs.push(Array.from(arguments).join(' ')); return o.apply(console, arguments); }; })()`);
  await sleep(3500);

  console.log('\n── 1. 探测在不同缩放级别的表现（缺口验证）──');
  // 直接调 probeProvider 的 zoom 参数看是否支持
  const probeZ12 = await ev(`window.__mockgpsProbe('esri-street').then(r => r)`);
  console.log('  esri-street 默认探测:', JSON.stringify(probeZ12));
  check('esri-street 探测通过（z12 确实有数据）', probeZ12.ok === true, probeZ12.detail);

  // 用 z15 直接请求瓦片，确认 z15 是空白
  const z15check = await ev(`(async function(){
    function tileXY(lat,lng,z){ var n=Math.pow(2,z); var rad=lat*Math.PI/180;
      return { x: Math.floor((lng+180)/360*n), y: Math.floor((1-Math.log(Math.tan(rad)+1/Math.cos(rad))/Math.PI)/2*n) }; }
    var a = tileXY(39.9088,116.3975,15), b = tileXY(48.8566,2.3522,15);
    var u1 = 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Street_Map/MapServer/tile/15/'+a.y+'/'+a.x;
    var u2 = 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Street_Map/MapServer/tile/15/'+b.y+'/'+b.x;
    var r1 = await fetch(u1), r2 = await fetch(u2);
    var b1 = await r1.arrayBuffer(), b2 = await r2.arrayBuffer();
    return { bj: b1.byteLength, paris: b2.byteLength, same: b1.byteLength === b2.byteLength };
  })()`);
  console.log('  esri-street @z15 字节:', JSON.stringify(z15check));
  check('已确认 esri-street 在 z15 无数据（maxZoom 13 兜底是必要的）', z15check.bj < 3000, `${z15check.bj}B`);

  console.log('\n── 2. 自动回退：选择 carto-dark 应被探测切走 ──');
  const before = await ev(`(function(){
    var sels = Array.from(document.querySelectorAll('select'));
    var p = sels.find(function(s){ return /esri|carto|osm|amap/i.test(s.innerHTML); });
    return p ? p.value : null;
  })()`);
  console.log('  切换前:', before);

  await ev(`(function(){
    var sels = Array.from(document.querySelectorAll('select'));
    var p = sels.find(function(s){ return /esri|carto|osm|amap/i.test(s.innerHTML); });
    p.value = 'carto-dark';
    p.dispatchEvent(new Event('change', { bubbles: true }));
    return p.value;
  })()`);
  // 回退是异步的（需要探测 2 个瓦片）
  await sleep(6000);

  const after = await ev(`(function(){
    var sels = Array.from(document.querySelectorAll('select'));
    var p = sels.find(function(s){ return /esri|carto|osm|amap/i.test(s.innerHTML); });
    return p ? p.value : null;
  })()`);
  console.log('  6 秒后:', after);
  check('选到 carto-dark 后被自动切走（未停留在空白源）', after !== 'carto-dark', `${before} → carto-dark → ${after}`);

  const toastText = await ev(`(document.body.innerText || '')`);
  check('用户收到自动切换提示', /自动|切换|不可用|占位/i.test(toastText), '（若已消失可忽略）');

  console.log('\n── 3. 回退后地图仍真实渲染 ──');
  await sleep(2500);
  const box = await ev(`(function(){ var r = document.querySelector('.leaflet-container').getBoundingClientRect();
    return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) }; })()`);
  const shot = await send('Page.captureScreenshot', {
    format: 'png',
    clip: { x: box.x, y: box.y, width: box.w, height: box.h, scale: 1 },
  });
  const png = PNG.decode(Buffer.from(shot.data, 'base64'));
  const colors = new Set();
  let lumSum = 0, n = 0;
  const lum = new Float32Array(png.width * png.height);
  for (let y = 0; y < png.height; y++) for (let x = 0; x < png.width; x++) {
    const i = (y * png.width + x) * 4;
    colors.add((png.data[i] << 16) | (png.data[i+1] << 8) | png.data[i+2]);
    const l = 0.2126*png.data[i] + 0.7152*png.data[i+1] + 0.0722*png.data[i+2];
    lum[y*png.width+x] = l; lumSum += l; n++;
  }
  let edge = 0, tot = 0;
  for (let y = 1; y < png.height; y++) for (let x = 1; x < png.width; x++) {
    const i = y*png.width+x;
    if (Math.abs(lum[i]-lum[i-1]) + Math.abs(lum[i]-lum[i-png.width]) > 12) edge++;
    tot++;
  }
  await fs.writeFile('tmp/fallback-map.png', Buffer.from(shot.data, 'base64'));
  console.log(`  回退后地图: ${colors.size} 色, 边缘 ${(edge/tot*100).toFixed(1)}%`);
  check('回退后地图仍有真实内容', colors.size > 200 && edge/tot > 0.01, `${colors.size} 色`);

  ws.close();
  proc.kill();
  await sleep(600);
  await fs.rm(profile, { recursive: true, force: true }).catch(() => {});

  const pass = results.filter(r => r.ok).length;
  console.log(`\n══════ ${pass}/${results.length} 通过 ══════`);
  if (pass < results.length) {
    for (const r of results.filter(x => !x.ok)) console.log(`  - ${r.n}: ${r.d}`);
    process.exitCode = 1;
  }
}

main().catch(e => { console.error('\n失败：', e.message); process.exit(1); });
