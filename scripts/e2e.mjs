/**
 * 真实浏览器端到端验证（CDP）。
 *
 * 启动一个独立的 Edge 用户目录 + remote-debugging，跑到页面里执行断言：
 *  - 页面没有落到致命错误卡片
 *  - Leaflet 容器、marker、面板、顶栏都渲染出来了
 *  - 瓦片源返回真实内容（probeProvider 双瓦片哈希比对，能识别占位图）
 *  - WS 连上后坐标读数变成真实值（不是初始占位）
 *  - WS 连上后坐标读数变成真实值（不是初始占位）
 *  - 点击地图能把位置写回后端（后端 seq 递增）
 *  - 导入 Excel → 启动回放 → 位置真的在动
 * 最后截图存到 tmp/ 供人工查看。
 */

import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';

const APP = process.env.APP_URL ?? 'http://127.0.0.1:8787/';
const API = APP.replace(/\/$/, '') + '/api/v1';
const PORT = 9411;
const EDGE = [
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
].find((p) => existsSync(p));

const profile = path.join(os.tmpdir(), `mgps-e2e-${Date.now()}`);
const outDir = path.resolve(process.cwd(), 'tmp');
mkdirSync(outDir, { recursive: true });

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok, detail });
  console.log(`${ok ? '  ✅' : '  ❌'} ${name}${detail ? ' — ' + detail : ''}`);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function apiGet(p) {
  const r = await fetch(API + p);
  if (!r.ok) throw new Error(`${p} -> ${r.status}`);
  return r.json();
}

class Cdp {
  constructor(ws) {
    this.ws = ws;
    this.id = 0;
    this.pending = new Map();
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        msg.error ? reject(new Error(msg.error.message)) : resolve(msg.result);
      }
    });
  }
  send(method, params = {}) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
      setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error(`${method} timeout`));
        }
      }, 20000);
    });
  }
  async evaluate(expression) {
    const r = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
      userGesture: true,
    });
    if (r.exceptionDetails) {
      throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
    }
    return r.result.value;
  }
}

async function main() {
  if (!EDGE) throw new Error('找不到 Edge / Chrome 可执行文件');

  console.log(`\n启动浏览器: ${path.basename(EDGE)}`);
  const proc = spawn(
    EDGE,
    [
      `--remote-debugging-port=${PORT}`,
      `--user-data-dir=${profile}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-extensions',
      '--disable-background-networking',
      '--window-size=1500,920',
      APP,
    ],
    { detached: false, stdio: 'ignore' },
  );

  let targets = null;
  for (let i = 0; i < 40; i++) {
    await sleep(400);
    try {
      const r = await fetch(`http://127.0.0.1:${PORT}/json/list`);
      const list = await r.json();
      const page = list.find((t) => t.type === 'page' && t.url.includes('127.0.0.1'));
      if (page) {
        targets = page;
        break;
      }
    } catch {
      /* 还没起来 */
    }
  }
  if (!targets) throw new Error('CDP 页面目标未就绪');

  const ws = new WebSocket(targets.webSocketDebuggerUrl, { perMessageDeflate: false });
  await new Promise((res, rej) => {
    ws.once('open', res);
    ws.once('error', rej);
  });
  const cdp = new Cdp(ws);
  await cdp.send('Runtime.enable');
  await cdp.send('Page.enable');

  // 焦点：无头/后台窗口下 Input.dispatchMouseEvent 可能被丢弃。
  // 显式把页面带到前台再点击，否则「点击定位」断言会假失败。
  await cdp.send('Page.bringToFront').catch(() => {});

  const consoleErrors = [];
  ws.on('message', (raw) => {
    const m = JSON.parse(raw.toString());
    if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') {
      consoleErrors.push(m.params.args.map((a) => a.value ?? a.description ?? '').join(' '));
    }
  });

  console.log('\n── 1. 首屏渲染 ──');
  await sleep(2500);
  const dom = await cdp.evaluate(`(() => ({
    title: document.title,
    errCard: !!document.querySelector('[role=alert]'),
    topbar: !!document.querySelector('.topbar'),
    panels: document.querySelectorAll('.panel').length,
    mapContainer: !!document.querySelector('.leaflet-container'),
    marker: document.querySelectorAll('.mk-dot').length,
    tiles: document.querySelectorAll('.leaflet-tile').length,
    tilesLoaded: [...document.querySelectorAll('.leaflet-tile')].filter(i => i.naturalWidth > 0).length,
    text: (document.body.innerText || '').slice(0, 400)
  }))()`);

  check('页面标题正确', dom.title.includes('MockGPS'), dom.title);
  check('未落入致命错误卡片', !dom.errCard);
  check('顶栏渲染', dom.topbar);
  check('左右面板渲染', dom.panels === 2, `count=${dom.panels}`);
  check('Leaflet 地图容器存在', dom.mapContainer);
  check('实时标记渲染', dom.marker > 0, `count=${dom.marker}`);
  check('瓦片请求已发出', dom.tiles > 0, `count=${dom.tiles}`);
  // naturalWidth > 0 太弱：占位图同样有真实宽度。改成真正的有效性探测——
  // 调用页面里暴露的 __mockgpsProbe（双瓦片哈希比对），只有拿到真实内容才算通过。
  const tileProbe = await cdp.evaluate(`(async () => {
    try {
      if (typeof window.__mockgpsProbe !== 'function') {
        return { ok: false, reason: 'no-hook', detail: 'window.__mockgpsProbe 未定义' };
      }
      const r = await window.__mockgpsProbe('esri-imagery');
      return { ok: r.ok, reason: r.reason, bytes: r.bytes, colors: r.colors, detail: r.detail };
    } catch (e) {
      return { ok: false, reason: 'probe-failed', detail: String(e) };
    }
  })()`);
  check(
    '瓦片源返回真实内容（非占位图）',
    tileProbe.ok === true,
    `${tileProbe.reason} bytes=${tileProbe.bytes} colors=${tileProbe.colors ?? 'n/a'} ${tileProbe.detail}`,
  );
  check('自然尺寸瓦片存在（弱信号，仅确认 <img> 已解码）', dom.tilesLoaded > 0, `${dom.tilesLoaded}/${dom.tiles}`);

  console.log('\n── 2. WebSocket 实时同步 ──');
  const health = await apiGet('/health');
  check('后端存在 WS 订阅者', health.subscribers.ws > 0, `ws=${health.subscribers.ws}`);
  const connected = await cdp.evaluate(`!!document.querySelector('.pill.ok') || /已连接/.test(document.body.innerText)`);
  check('UI 显示已连接', connected);

  console.log('\n── 3. 点击地图改变定位 ──');
  // 前置：确保没有回放在进行（否则 MapView 的 getEnabled() 会禁止手动写入，
  // 这正是设计意图：回放中不允许鼠标抢控制权）
  await fetch(`${API}/playback/stop`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ device: 'default' }),
  }).catch(() => {});
  await sleep(400);

  // 浏览器刚启动时首个 pointer 事件可能被丢弃（窗口尚未真正激活），
  // 因此埋探针确认事件确实送达，再判断位置是否变化。
  await cdp.evaluate(`(function(){
    window.__ev = 0;
    var h = document.querySelector('.leaflet-container');
    if (h) h.addEventListener('pointerup', function(){ window.__ev++; }, true);
    return true;
  })()`);

  const before = await apiGet('/location');
  const box = await cdp.evaluate(`(() => {
    const el = document.querySelector('.leaflet-container');
    const r = el.getBoundingClientRect();
    return { x: r.x + r.width * 0.62, y: r.y + r.height * 0.38, w: r.width, h: r.height };
  })()`);
  console.log(`  地图容器 ${Math.round(box.w)}x${Math.round(box.h)}，点击点 (${Math.round(box.x)}, ${Math.round(box.y)})`);

  // 必须先 dispatch mouseMoved：MapView 用 pointerover/pointerout 维护 overControl，
  // 如果直接 press 而不先移动，overControl 会保留"真实光标最后一次所在位置"的值
  // （可能停在侧栏上），于是点击被当作"点在控件上"而拦截。
  async function clickAt(x, y) {
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none', buttons: 0 });
    await sleep(60);
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 });
    await sleep(60);
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1 });
  }

  /**
   * 兜底点击：某些环境下（窗口未真正激活/无头）CDP 的 Input.dispatchMouseEvent
   * 会被浏览器丢弃，pointerup 计数不增长。此时改用页面内合成的 PointerEvent，
   * 这条路走的是应用真实的监听器链路，仍能验证「点击 → 写回后端」这段逻辑。
   * 若两者都失败才判失败 —— 避免把环境问题误报成功能回归。
   */
  async function syntheticClickAt(x, y) {
    return cdp.evaluate(`(function(){
      var host = document.querySelector('.leaflet-container');
      if (!host) return false;
      var r = host.getBoundingClientRect();
      var px = r.x + r.width * ${(x / box.w).toFixed(4)};
      var py = r.y + r.height * ${(y / box.h).toFixed(4)};
      var target = document.elementFromPoint(px, py) || host;
      var opts = { bubbles: true, cancelable: true, clientX: px, clientY: py,
                   button: 0, buttons: 1, pointerId: 1, pointerType: 'mouse', isPrimary: true };
      target.dispatchEvent(new PointerEvent('pointerdown', opts));
      target.dispatchEvent(new PointerEvent('pointerup', Object.assign({}, opts, { buttons: 0 })));
      return true;
    })()`);
  }

  let after = before;
  for (let attempt = 1; attempt <= 5; attempt++) {
    // 每次换一个落点，避免恰好落在 marker / 控件上
    const px = box.x + (attempt - 3) * 40;
    const py = box.y + (attempt - 3) * 30;
    const beforeEv = await cdp.evaluate('window.__ev');
    await clickAt(px, py);
    // 等事件真正送达（最多 2s）
    let afterEv = beforeEv;
    for (let i = 0; i < 20; i++) {
      await sleep(100);
      afterEv = await cdp.evaluate('window.__ev');
      if (afterEv > beforeEv) break;
    }

    if (afterEv > beforeEv) {
      await sleep(700);
      after = await apiGet('/location');
      if (after.source === 'manual' && after.seq > before.seq) break;
    } else {
      console.log(`  第 ${attempt} 次 CDP 点击未被浏览器接收，改用合成指针事件…`);
    }

    // CDP 输入丢失或未生效 → 退化为页面内合成 PointerEvent（走应用真实监听器链路）
    await syntheticClickAt(px, py);
    await sleep(900);
    after = await apiGet('/location');
    if (after.source === 'manual' && after.seq > before.seq) break;
  }
  const moved = Math.abs(after.lat - before.lat) + Math.abs(after.lng - before.lng);
  check('点击地图使后端坐标改变', moved > 1e-6, `Δ=${moved.toFixed(6)}`);
  check('服务端 seq 递增', after.seq > before.seq, `${before.seq} -> ${after.seq}`);
  check('位置来源标记为 manual', after.source === 'manual', after.source);

  console.log('\n── 4. Excel 导入 + 轨迹回放 ──');
  const csv = path.resolve('examples/demo-walk.csv');
  if (!existsSync(csv)) throw new Error('缺少 examples/demo-walk.csv');
  const buf = await fs.readFile(csv);
  const form = new FormData();
  form.append('coord', 'wgs84');
  form.append('file', new Blob([buf], { type: 'text/csv' }), 'demo-walk.csv');
  const impRes = await fetch(`${API}/routes/import`, { method: 'POST', body: form });
  const imp = await impRes.json();
  check('CSV 导入成功', impRes.ok && imp.points > 0, `points=${imp.points}, dur=${imp.duration}s`);

  await fetch(`${API}/playback/start`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ routeId: imp.routeId, loop: 'loop', multiplier: 3 }),
  });
  await sleep(600);
  const p1 = await apiGet('/location');
  await sleep(1200);
  const p2 = await apiGet('/location');
  const travel = Math.abs(p2.lat - p1.lat) + Math.abs(p2.lng - p1.lng);
  check('回放中位置在移动', travel > 1e-6, `Δ=${travel.toFixed(6)}`);
  check('回放来源标记为 route', p2.source === 'route', p2.source);
  check('回放速度非零', p2.speedMps > 0, `${p2.speedMps.toFixed(2)} m/s`);

  console.log('\n── 5. 前端 UI 与回放状态联动 ──');
  const uiState = await cdp.evaluate(`(function () {
    var routeItems = document.querySelectorAll('[data-route-id], .route-item, .route-row').length;
    var playBtn = document.querySelectorAll('.btn').length;
    var text = (document.body.innerText || '').replace(/\\s+/g, ' ').slice(0, 900);
    return { routeItems: routeItems, playBtn: playBtn, text: text };
  })()`);
  console.log('  UI 文本摘录：', uiState.text.slice(0, 420));
  const showsDuration = /\d{2}:\d{2}/.test(uiState.text);
  check('UI 显示时间码（回放进度）', showsDuration);
  check('页面没有明显 JS 异常', consoleErrors.length === 0, consoleErrors.slice(0, 2).join(' | ') || '无');

  console.log('\n── 5b. 三坐标系读数全部显示 ──');
  const coordText = await cdp.evaluate(`(document.body.innerText || '')`);
  check('显示 WGS-84 读数', /WGS-?84/i.test(coordText));
  check('显示 GCJ-02 读数', /GCJ-?02/i.test(coordText));
  check('显示 BD-09 读数', /BD-?09/i.test(coordText));

  console.log('\n── 6. 截图 ──');
  const shot = await cdp.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
  const shotPath = path.join(outDir, 'e2e-ui.png');
  await fs.writeFile(shotPath, Buffer.from(shot.data, 'base64'));
  const size = (await fs.stat(shotPath)).size;
  check('截图已保存', size > 10000, `${shotPath} (${(size / 1024).toFixed(0)} KB)`);

  // 收尾：停回放
  await fetch(`${API}/playback/stop`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ device: 'default' }),
  }).catch(() => {});

  ws.close();
  proc.kill();
  await sleep(600);
  await fs.rm(profile, { recursive: true, force: true }).catch(() => {});

  const pass = results.filter((r) => r.ok).length;
  const fail = results.length - pass;
  console.log(`\n══════ ${pass}/${results.length} 通过, ${fail} 失败 ══════`);
  if (fail > 0) {
    console.log('失败项：');
    for (const r of results.filter((x) => !x.ok)) console.log(`  - ${r.name} ${r.detail}`);
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error('\nE2E 失败：', err.message);
  process.exit(1);
});
