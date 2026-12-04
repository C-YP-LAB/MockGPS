/**
 * 应用入口。
 *
 * 顺序要求：Leaflet 自带样式必须先于设计令牌与布局层，后者才能覆盖它；
 * 令牌先于 app.css，布局层只使用令牌，不定义颜色字面量。
 */

import 'leaflet/dist/leaflet.css';
import './styles/tokens.css';
import './styles/app.css';

import { mount } from 'svelte';
import App from './App.svelte';

/**
 * 顶层错误边界。
 *
 * Svelte 的编译产物在模块求值或首次挂载期间抛错时，页面会停在空白 #app 上，
 * 对一个"定位模拟器"来说这是最糟的失败模式（用户以为服务挂了）。
 * 这里兜底渲染纯 DOM 错误卡片，并把原始信息留在可复制的文本里。
 */
function renderFatal(err: unknown): void {
  const root = document.getElementById('app');
  if (!root) return;

  const message = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
  const stack = err instanceof Error && err.stack ? err.stack : '';

  root.textContent = '';
  const box = document.createElement('div');
  box.setAttribute('role', 'alert');
  box.style.cssText =
    'height:100%;display:flex;flex-direction:column;justify-content:center;gap:12px;' +
    'padding:32px;max-width:900px;margin:0 auto;color:#e6edf6;' +
    'font:13px/1.5 ui-monospace,Consolas,monospace;';

  const title = document.createElement('h1');
  title.textContent = 'MockGPS 启动失败';
  title.style.cssText = 'margin:0;font-size:17px;color:#f87171;font-family:inherit;';

  const hint = document.createElement('p');
  hint.textContent = '界面初始化时出错。请检查浏览器控制台，或确认后端已在 8787 端口运行。';
  hint.style.cssText = 'margin:0;color:#93a1b5;font-family:-apple-system,"Segoe UI",sans-serif;';

  const pre = document.createElement('pre');
  pre.textContent = `${message}\n\n${stack}`;
  pre.style.cssText =
    'margin:0;padding:12px;border:1px solid #252d3a;border-radius:10px;background:#12161d;' +
    'white-space:pre-wrap;word-break:break-word;max-height:50vh;overflow:auto;color:#93a1b5;';

  const reload = document.createElement('button');
  reload.type = 'button';
  reload.textContent = '重新加载';
  reload.style.cssText =
    'align-self:flex-start;padding:6px 12px;border-radius:7px;border:1px solid #252d3a;' +
    'background:#1d2430;color:#e6edf6;cursor:pointer;font:inherit;';
  reload.addEventListener('click', () => location.reload());

  box.append(title, hint, pre, reload);
  root.append(box);
}

try {
  const target = document.getElementById('app');
  if (!target) throw new Error('未找到挂载节点 #app');
  mount(App, { target });
} catch (err) {
  // 只在真正致命时兜底；组件内部的异常由 Toast / 控制台呈现，不接管整页。
  console.error('[MockGPS] mount failed', err);
  renderFatal(err);
}
