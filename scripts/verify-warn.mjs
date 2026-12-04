/**
 * 手动选择失效瓦片源时的用户提示验证。
 *
 * 这是用户真正会踩到的路径：从下拉框选一个在中国网络下不可用的源，
 * 地图立刻变成空白。程序必须明确告诉用户"这个源不行 + 一键切走"，
 * 而不是让用户对着一块纯色矩形猜。
 */

import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';

const PORT = 9423;
const APP = process.env.APP_URL ?? 'http://127.0.0.1:8787/';
const EDGE = [
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
].find((p) => existsSync(p));

mkdirSync('tmp', { recursive: true });
const profile = path.join(os.tmpdir(), `mgps-warn-${Date.now()}`);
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
    setTimeout(() => { if (pending.has(i)) { pending.delete(i); reject(new Error(method + ' 超时')); } }, 40000);
  });
  const ev = async (expr) => {
    const r = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true, userGesture: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
    return r.result.value;
  };

  await send('Runtime.enable');
  await send('Page.enable');
  await sleep(4000);

  console.log('\n── 起始状态 ──');
  const sel = `(function(){
    var s = Array.from(document.querySelectorAll('select')).find(function(x){ return /esri|carto/i.test(x.innerHTML); });
    return s ? { value: s.value, opts: Array.from(s.options).map(function(o){ return o.value; }) } : null;
  })()`;
  const start = await ev(sel);
  console.log('  当前源:', start.value);
  check('默认是可用源', start.value === 'esri-imagery', start.value);

  console.log('\n── 手动选择失效源 carto-dark ──');
  await ev(`(function(){
    var s = Array.from(document.querySelectorAll('select')).find(function(x){ return /esri|carto/i.test(x.innerHTML); });
    s.value = 'carto-dark';
    s.dispatchEvent(new Event('change', { bubbles: true }));
    return s.value;
  })()`);

  // 等待探测完成（carto 会超时 4s）
  let toast = null;
  for (let i = 0; i < 30; i++) {
    await sleep(500);
    toast = await ev(`(function(){
      var nodes = document.querySelectorAll('[class*="toast" i]');
      var texts = Array.from(nodes).map(function(n){ return (n.innerText || '').trim(); }).filter(Boolean);
      if (!texts.length) { var all = document.body.innerText || ''; if (/不可用|占位|空白/.test(all)) return all.slice(0, 400); }
      return texts.join(' | ');
    })()`);
    if (toast) break;
  }
  console.log('  Toast:', JSON.stringify(toast));
  check('用户收到「该源不可用」的提示', !!toast && /不可用|占位|空白/.test(toast), String(toast).slice(0, 120));
  check('提示里包含可切换的目标', !!toast && /切到|切换/.test(toast), '');

  console.log('\n── 点提示里的「切到可用源」应恢复地图 ──');
  const clicked = await ev(`(function(){
    var btns = Array.from(document.querySelectorAll('button'));
    var t = btns.find(function(b){ return /切到/.test(b.innerText || b.textContent || ''); });
    if (!t) return false;
    t.click();
    return true;
  })()`);
  check('提示中存在可点击的切换按钮', clicked === true);
  await sleep(3500);

  const after = await ev(sel);
  console.log('  切换后源:', after.value);
  check('点击后已切到可用源', after.value !== 'carto-dark', after.value);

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
