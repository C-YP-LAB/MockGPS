/**
 * 瓦片渲染真实性的像素级验证。
 *
 * 为什么需要这个脚本：之前的 E2E 只断言 `naturalWidth > 0`，
 * 而 CARTO 的空白占位图也有真实的 naturalWidth —— 于是把"整片空白"误判为"56/56 加载成功"。
 *
 * 这里做的是：加载页面 → 截取地图区域的 PNG → 解码像素 → 统计唯一色数/熵，
 * 与已知空白底图（单色 + 少量水印灰阶）区分开。
 */

import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';
import { PNG } from './png.mjs';

const PORT = 9421;
const APP = process.env.APP_URL ?? 'http://127.0.0.1:8787/';
const EDGE = [
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
].find((p) => existsSync(p));

const outDir = path.resolve('tmp');
mkdirSync(outDir, { recursive: true });
const profile = path.join(os.tmpdir(), `mgps-tile-${Date.now()}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok, detail });
  console.log(`${ok ? '  ✅' : '  ❌'} ${name}${detail ? ' — ' + detail : ''}`);
}

async function main() {
  const proc = spawn(
    EDGE,
    [
      `--remote-debugging-port=${PORT}`,
      `--user-data-dir=${profile}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-extensions',
      '--window-size=1400,900',
      APP,
    ],
    { stdio: 'ignore' },
  );

  let target = null;
  for (let i = 0; i < 50; i++) {
    await sleep(400);
    try {
      const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
      target = list.find((t) => t.type === 'page' && t.url.includes('127.0.0.1'));
      if (target) break;
    } catch {
      /* not ready */
    }
  }
  if (!target) throw new Error('CDP 目标未就绪');

  const ws = new WebSocket(target.webSocketDebuggerUrl, { perMessageDeflate: false });
  await new Promise((res, rej) => {
    ws.once('open', res);
    ws.once('error', rej);
  });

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
  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const i = ++id;
      pending.set(i, { resolve, reject });
      ws.send(JSON.stringify({ id: i, method, params }));
      setTimeout(() => {
        if (pending.has(i)) {
          pending.delete(i);
          reject(new Error(`${method} 超时`));
        }
      }, 30000);
    });
  const ev = async (expr) => {
    const r = await send('Runtime.evaluate', {
      expression: expr,
      awaitPromise: true,
      returnByValue: true,
      userGesture: true,
    });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
    return r.result.value;
  };

  await send('Runtime.enable');
  await send('Page.enable');

  console.log('\n── 1. 当前瓦片源与探测结果 ──');
  await sleep(3000);
  const provider = await ev(`(function(){
    var sel = document.querySelector('select');
    var sels = Array.from(document.querySelectorAll('select'));
    var psel = sels.find(function(s){ return /esri|carto|osm|amap|tianditu/i.test(s.innerHTML); });
    return {
      currentId: psel ? psel.value : null,
      allIds: psel ? Array.from(psel.options).map(function(o){ return o.value; }) : [],
      providerLabel: psel && psel.selectedIndex >= 0 ? psel.options[psel.selectedIndex].text : null
    };
  })()`);
  console.log('  当前源:', provider.currentId, '/', provider.providerLabel);
  check(
    '默认源不是已失效的 carto',
    !String(provider.currentId).startsWith('carto'),
    String(provider.currentId),
  );

  console.log('\n── 2. 用官方探测接口验证当前源 ──');
  const hasHook = await ev(`typeof window.__mockgpsProbe === 'function'`);
  check('暴露了 __mockgpsProbe 探针', hasHook === true);
  if (hasHook) {
    const probe = await ev(`window.__mockgpsProbe(${JSON.stringify(provider.currentId)}).then(function(r){ return r; })`);
    console.log('  探测结果:', JSON.stringify(probe));
    check(`当前源探测通过 (${probe.reason})`, probe.ok === true, probe.detail);
  }

  const realProbe = await ev(`window.__mockgpsProbe('esri-imagery').then(function(r){ return r; })`);
  check('esri-imagery 探测通过', realProbe.ok === true, `${realProbe.reason} / ${realProbe.colors} 色`);
  const cartoProbe = await ev(`window.__mockgpsProbe('carto-dark').then(function(r){ return r; })`);
  check('carto-dark 被正确识别为占位图', cartoProbe.ok === false, `${cartoProbe.reason} / ${cartoProbe.detail}`);

  console.log('\n── 3. 地图真实渲染（像素分析）──');
  // 等瓦片稳定
  await sleep(3500);
  const box = await ev(`(function(){
    var el = document.querySelector('.leaflet-container');
    var r = el.getBoundingClientRect();
    return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) };
  })()`);
  console.log(`  地图区域: ${box.w}x${box.h} @ (${box.x},${box.y})`);

  const shot = await send('Page.captureScreenshot', {
    format: 'png',
    clip: { x: box.x, y: box.y, width: box.w, height: box.h, scale: 1 },
    captureBeyondViewport: false,
  });
  const mapPng = Buffer.from(shot.data, 'base64');
  const mapPath = path.join(outDir, 'tile-map.png');
  await fs.writeFile(mapPath, mapPng);

  const full = await send('Page.captureScreenshot', { format: 'png' });
  await fs.writeFile(path.join(outDir, 'tile-full.png'), Buffer.from(full.data, 'base64'));

  const stats = analyzePng(mapPng);
  console.log(`  唯一色数: ${stats.colors}`);
  console.log(`  平均色: rgb(${stats.avgR},${stats.avgG},${stats.avgB})`);
  console.log(`  亮度标准差: ${stats.stdDev.toFixed(2)}`);
  console.log(`  色相多样性: ${stats.hueBuckets} 个色相桶`);
  console.log(`  边缘像素占比: ${(stats.edgeRatio * 100).toFixed(2)}%`);

  // 判定依据：真实地图有大量色阶 + 明显的空间结构（边缘）
  check('地图不是纯色（唯一色数 > 200）', stats.colors > 200, `${stats.colors} 色`);
  check('地图有空间结构（边缘占比 > 1%）', stats.edgeRatio > 0.01, `${(stats.edgeRatio * 100).toFixed(2)}%`);
  check('亮度有起伏（标准差 > 8）', stats.stdDev > 8, stats.stdDev.toFixed(2));
  check(
    '不是 CARTO 占位图特征（色数 16 且纯灰）',
    !(stats.colors <= 20 && stats.isGray),
    `colors=${stats.colors} gray=${stats.isGray}`,
  );

  console.log('\n── 4. 切换瓦片源后仍能正常渲染 ──');
  const switchRes = await ev(`(function(){
    var sels = Array.from(document.querySelectorAll('select'));
    var psel = sels.find(function(s){ return /esri|carto|osm|amap/i.test(s.innerHTML); });
    if (!psel) return { error: 'no select' };
    psel.value = 'esri-darkgray';
    psel.dispatchEvent(new Event('change', { bubbles: true }));
    return { switched: psel.value };
  })()`);
  await sleep(4000);
  const shot2 = await send('Page.captureScreenshot', {
    format: 'png',
    clip: { x: box.x, y: box.y, width: box.w, height: box.h, scale: 1 },
  });
  const stats2 = analyzePng(Buffer.from(shot2.data, 'base64'));
  console.log(`  切换后: ${stats2.colors} 色, stdDev=${stats2.stdDev.toFixed(2)}, edge=${(stats2.edgeRatio * 100).toFixed(2)}%`);
  check('切换到 esri-darkgray 后仍渲染出地图', stats2.colors > 50 && stats2.edgeRatio > 0.005, `${stats2.colors} 色`);

  ws.close();
  proc.kill();
  await sleep(600);
  await fs.rm(profile, { recursive: true, force: true }).catch(() => {});

  const pass = results.filter((r) => r.ok).length;
  const fail = results.length - pass;
  console.log(`\n══════ ${pass}/${results.length} 通过, ${fail} 失败 ══════`);
  if (fail > 0) {
    for (const r of results.filter((x) => !x.ok)) console.log(`  - ${r.name}: ${r.detail}`);
    process.exitCode = 1;
  }
}

function analyzePng(buf) {
  const png = PNG.decode(buf);
  const { width, height, data } = png;
  const colors = new Set();
  let sr = 0;
  let sg = 0;
  let sb = 0;
  let n = 0;

  // 亮度数组用于标准差与边缘检测
  const lum = new Float32Array(width * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      const r = data[i];
      const g = data[i + 1];
      const b = data[i + 2];
      colors.add((r << 16) | (g << 8) | b);
      sr += r;
      sg += g;
      sb += b;
      n++;
      lum[y * width + x] = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    }
  }

  let mean = 0;
  for (let i = 0; i < lum.length; i++) mean += lum[i];
  mean /= lum.length;
  let variance = 0;
  for (let i = 0; i < lum.length; i++) variance += (lum[i] - mean) ** 2;
  const stdDev = Math.sqrt(variance / lum.length);

  // 边缘：相邻像素亮度差超过 12 视为一条边
  let edge = 0;
  let edgeTotal = 0;
  for (let y = 1; y < height; y++) {
    for (let x = 1; x < width; x++) {
      const i = y * width + x;
      const d = Math.abs(lum[i] - lum[i - 1]) + Math.abs(lum[i] - lum[i - width]);
      if (d > 12) edge++;
      edgeTotal++;
    }
  }

  // 色相桶：真实地图的色相分布通常很分散
  const hueSet = new Set();
  for (let i = 0; i < data.length; i += 4 * 37) {
    const r = data[i];
    const g = data[i + 1];
    const b = data[i + 2];
    const max = Math.max(r, g, b);
    const min = Math.min(r, g, b);
    if (max - min < 18) continue; // 灰阶跳过
    let h;
    if (max === r) h = ((g - b) / (max - min)) % 6;
    else if (max === g) h = (b - r) / (max - min) + 2;
    else h = (r - g) / (max - min) + 4;
    h = Math.round(((h * 60 + 360) % 360) / 30);
    hueSet.add(h);
  }

  const avgR = Math.round(sr / n);
  const avgG = Math.round(sg / n);
  const avgB = Math.round(sb / n);
  const isGray = Math.abs(avgR - avgG) < 6 && Math.abs(avgG - avgB) < 6;

  return {
    width,
    height,
    colors: colors.size,
    avgR,
    avgG,
    avgB,
    stdDev,
    edgeRatio: edge / edgeTotal,
    hueBuckets: hueSet.size,
    isGray,
  };
}

main().catch((err) => {
  console.error('\n瓦片验证失败：', err.message);
  process.exit(1);
});
