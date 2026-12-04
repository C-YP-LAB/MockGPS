<script lang="ts">
  /**
   * 左侧控制区：连接状态 / 交互模式 / 基础速度 / 三坐标系读数 / 回放倍率。
   *
   * 所有数值控件都在「用户停止操作 250ms 后」才下发，避免拖动滑块时把后端刷爆。
   */
  import { onDestroy, onMount } from 'svelte';
  import { api } from '../lib/net/api.ts';
  import { ui } from '../lib/state/ui.svelte.ts';
  import { copyText } from '../lib/clipboard.ts';
  import { fromWgs84, type CoordSystem } from '../lib/geo/transform.ts';
  import { fmtCoord } from '../lib/format.ts';
  import type { MouseMode } from '../lib/interaction/mouseLocate.ts';
  import NavPanel from './NavPanel.svelte';

  const SPEED_MIN = 0.5;
  const SPEED_MAX = 40;
  const MULT_MIN = 0.1;
  const MULT_MAX = 20;
  const DEBOUNCE_MS = 250;
  const HEALTH_MS = 5000;

  const MODES: { id: MouseMode; label: string; hint: string; key: string }[] = [
    { id: 'browse', label: '浏览', hint: '单击地图瞬移；拖拽平移地图不影响定位。', key: '1' },
    { id: 'hover', label: '悬停', hint: '鼠标移动即定位，写入走 130ms 防抖；拖拽被禁用。', key: '2' },
    { id: 'drag', label: '拖拽', hint: '按住左键连续滑行；松开立即写回。', key: '3' },
  ];

  const SYSTEMS: { id: CoordSystem; label: string }[] = [
    { id: 'wgs84', label: 'WGS-84' },
    { id: 'gcj02', label: 'GCJ-02' },
    { id: 'bd09', label: 'BD-09' },
  ];

  const SOURCE_LABEL: Record<string, string> = {
    idle: '空闲',
    manual: '手动',
    route: '回放',
  };

  // ── 对数刻度 ──────────────────────────────────────────────────────────────
  function toSlider(v: number, min: number, max: number): number {
    const t = Math.log(Math.max(v, min) / min) / Math.log(max / min);
    return Math.round(Math.min(1, Math.max(0, t)) * 1000) / 1000;
  }
  function fromSlider(t: number, min: number, max: number): number {
    const v = min * Math.pow(max / min, Math.min(1, Math.max(0, t)));
    return Math.round(v * 100) / 100;
  }

  // ── 连接统计 ──────────────────────────────────────────────────────────────
  let subs = $state({ ws: 0, sse: 0 });
  let healthTimer: number | null = null;

  async function pollHealth(): Promise<void> {
    try {
      const h = await api.health();
      subs = { ws: h.subscribers.ws, sse: h.subscribers.sse };
    } catch {
      // 后端未起时静默：顶栏已用 WS 连接状态提示，避免每 5s 刷屏。
      subs = { ws: 0, sse: 0 };
    }
  }

  // ── 基础速度（无时间戳路线生效） ──────────────────────────────────────────
  /**
   * api.ts 未导出 PUT /settings，但服务端明确用它更新 `defaultSpeedMps`
   * （无时间戳路线的段时长基准）。这里用同源 fetch 直连，并按 api.ts 的
   * ApiError 契约解析 {error:{code,message}}，保证错误提示与其余调用一致。
   */
  let speedTimer: number | null = null;

  async function putDefaultSpeed(mps: number): Promise<void> {
    let res: Response;
    try {
      res = await fetch('/api/v1/settings', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ defaultSpeedMps: mps }),
      });
    } catch (e) {
      throw new Error(`无法连接后端（${e instanceof Error ? e.message : String(e)}）`);
    }
    if (!res.ok) {
      const body = (await res.json().catch(() => null)) as { error?: { message?: string } } | null;
      throw new Error(body?.error?.message ?? `请求失败 (${res.status})`);
    }
  }

  async function pushDefaultSpeed(): Promise<void> {
    try {
      await putDefaultSpeed(ui.baseSpeedMps);
    } catch (e) {
      ui.toast('err', `同步基础速度失败：${e instanceof Error ? e.message : String(e)}`);
    }
  }

  function scheduleSpeedPush(): void {
    if (speedTimer !== null) window.clearTimeout(speedTimer);
    speedTimer = window.setTimeout(() => {
      speedTimer = null;
      void pushDefaultSpeed();
    }, DEBOUNCE_MS);
  }

  function setSpeedRaw(v: number): void {
    if (!Number.isFinite(v)) return;
    ui.baseSpeedMps = Math.max(SPEED_MIN, Math.min(SPEED_MAX, v));
    scheduleSpeedPush();
  }

  function onSpeedSlider(e: Event): void {
    setSpeedRaw(fromSlider(Number((e.currentTarget as HTMLInputElement).value), SPEED_MIN, SPEED_MAX));
  }

  /**
   * 数字框用 change 而非 input：滑块绑定的是 $derived 值，若在 input 期间
   * 就回写 ui，用户每敲一个字符都会把控件值重置成派生值（无法输入"12.5"）。
   * 校验失败时把控件值恢复成当前真值，避免显示与状态不一致。
   */
  function onSpeedInput(e: Event): void {
    const el = e.currentTarget as HTMLInputElement;
    const n = Number(el.value);
    if (Number.isFinite(n) && el.value.trim() !== '') {
      setSpeedRaw(ui.speedUnit === 'kmh' ? n / 3.6 : n);
    }
    el.value = String(ui.speedDisplay);
  }

  function toggleUnit(): void {
    ui.speedUnit = ui.speedUnit === 'kmh' ? 'mps' : 'kmh';
  }

  const speedSlider = $derived(toSlider(ui.baseSpeedMps, SPEED_MIN, SPEED_MAX));

  // ── 回放倍率 ──────────────────────────────────────────────────────────────
  let multTimer: number | null = null;
  let multTouched = false;

  async function pushMultiplier(): Promise<void> {
    try {
      const res = await api.setSpeed(ui.multiplier, ui.device);
      ui.multiplier = res.multiplier;
    } catch (e) {
      ui.toast('err', e instanceof Error ? e.message : String(e));
    }
  }

  function scheduleMultiplier(): void {
    if (multTimer !== null) window.clearTimeout(multTimer);
    multTimer = window.setTimeout(() => {
      multTimer = null;
      if (multTouched) void pushMultiplier();
    }, DEBOUNCE_MS);
  }

  function setMultiplier(v: number): void {
    if (!Number.isFinite(v)) return;
    ui.multiplier = Math.round(Math.max(MULT_MIN, Math.min(MULT_MAX, v)) * 100) / 100;
    multTouched = true;
    scheduleMultiplier();
  }

  const multSlider = $derived(toSlider(ui.multiplier, MULT_MIN, MULT_MAX));

  // ── 三坐标系读数 ──────────────────────────────────────────────────────────
  const readings = $derived.by(() => {
    const r = ui.readout;
    return SYSTEMS.map((s) => {
      const p = fromWgs84(r.lat, r.lng, s.id);
      return {
        id: s.id,
        label: s.label,
        text: `${fmtCoord(p.lat)}, ${fmtCoord(p.lng)}`,
        copy: `${p.lat.toFixed(7)},${p.lng.toFixed(7)}`,
      };
    });
  });

  async function copy(text: string, label: string): Promise<void> {
    if (await copyText(text)) ui.toast('ok', `已复制 ${label}`);
    else ui.toast('err', '复制失败，请手动选择文本');
  }

  onMount(() => {
    void pollHealth();
    healthTimer = window.setInterval(pollHealth, HEALTH_MS);
  });

  onDestroy(() => {
    if (healthTimer !== null) window.clearInterval(healthTimer);
    if (speedTimer !== null) window.clearTimeout(speedTimer);
    if (multTimer !== null) window.clearTimeout(multTimer);
  });
</script>

<!-- ── 连接状态 ─────────────────────────────────────────────────────────── -->
<section class="card">
  <header class="card-head">
    <span>连接状态</span>
    <span class="pill" class:ok={ui.connected} class:err={!ui.connected}>
      <span class="dot"></span>{ui.connected ? 'WS 在线' : '断线'}
    </span>
  </header>
  <div class="card-body col">
    <div class="kv">
      <span class="k">位置来源</span>
      <span class="pill" class:accent={ui.readout.source === 'manual'} class:ok={ui.readout.source === 'route'}>
        <span class="dot"></span>{SOURCE_LABEL[ui.readout.source] ?? ui.readout.source}
      </span>
    </div>
    <div class="kv">
      <span class="k">订阅者</span>
      <span class="v mono">WS {subs.ws} · SSE {subs.sse}</span>
    </div>
    <div class="kv">
      <span class="k">当前设备</span>
      <span class="v mono">{ui.devices.find((d) => d.id === ui.device)?.name ?? ui.device}</span>
    </div>

    <div class="divider"></div>

    <div class="kv">
      <span class="k">自动跟随</span>
      <label class="switch" title="回放/移动时地图自动跟随（F）">
        <input type="checkbox" checked={ui.follow} onchange={(e) => (ui.follow = e.currentTarget.checked)} />
        <span class="track"></span>
      </label>
    </div>
  </div>
</section>

<!-- ── 交互模式 ─────────────────────────────────────────────────────────── -->
<section class="card">
  <header class="card-head"><span>交互模式</span><span class="mono hint">1 / 2 / 3</span></header>
  <div class="card-body col">
    <div class="seg" role="group" aria-label="鼠标定位模式">
      {#each MODES as m (m.id)}
        <button
          type="button"
          class:on={ui.mouseMode === m.id}
          aria-pressed={ui.mouseMode === m.id}
          title={`${m.label}（${m.key}）`}
          onclick={() => (ui.mouseMode = m.id)}
        >
          {m.label}
        </button>
      {/each}
    </div>
    <p class="hint">{MODES.find((m) => m.id === ui.mouseMode)?.hint}</p>
    {#if ui.playback.status === 'playing'}
      <p class="hint warn-note">回放进行中，鼠标定位已临时禁用。</p>
    {/if}
  </div>
</section>

<!-- ── 速度控制 ─────────────────────────────────────────────────────────── -->
<section class="card">
  <header class="card-head"><span>基础速度</span><span class="hint mono">无时间戳路线</span></header>
  <div class="card-body col">
    <div class="slider-wrap">
      <div class="num-row">
        <input
          class="field"
          type="number"
          min={ui.speedUnit === 'kmh' ? 1.8 : 0.5}
          max={ui.speedUnit === 'kmh' ? 144 : 40}
          step={ui.speedUnit === 'kmh' ? 0.5 : 0.1}
          value={ui.speedDisplay}
          onchange={onSpeedInput}
          aria-label="基础移动速度"
        />
        <button type="button" class="btn sm unit-btn" onclick={toggleUnit} title="切换单位">
          {ui.speedUnit === 'kmh' ? 'km/h' : 'm/s'}
        </button>
      </div>
      <input
        type="range"
        min="0"
        max="1"
        step="0.001"
        value={speedSlider}
        oninput={onSpeedSlider}
        aria-label="基础移动速度滑块"
      />
      <div class="slider-scale"><span>{SPEED_MIN} m/s</span><span>{SPEED_MAX} m/s</span></div>
    </div>
    <p class="hint">仅对没有时间戳的轨迹生效；带时间戳的轨迹由「回放倍率」调速。</p>
  </div>
</section>

<!-- ── 坐标读数 ─────────────────────────────────────────────────────────── -->
<section class="card">
  <header class="card-head">
    <span>坐标读数</span>
    <span class="hint mono">真值 → 三系</span>
  </header>
  <div class="card-body">
    {#each readings as r (r.id)}
      <div class="coord-row">
        <span class="sys">{r.label}</span>
        <span class="val mono" title={r.copy}>{r.text}</span>
        <button
          type="button"
          class="icon-btn"
          title={`复制 ${r.label}`}
          aria-label={`复制 ${r.label} 坐标`}
          onclick={() => copy(r.copy, r.label)}
        >
          ⧉
        </button>
      </div>
    {/each}
  </div>
</section>

<!-- ── 回放倍率 ─────────────────────────────────────────────────────────── -->
<section class="card">
  <header class="card-head">
    <span>回放倍率</span>
    <span class="hint mono">{ui.playback.multiplier.toFixed(2)}× 生效</span>
  </header>
  <div class="card-body col">
    <div class="slider-wrap">
      <div class="num-row">
        <input
          class="field"
          type="number"
          min={MULT_MIN}
          max={MULT_MAX}
          step="0.1"
          value={ui.multiplier}
          onchange={(e) => setMultiplier(Number(e.currentTarget.value))}
          aria-label="回放倍率"
        />
        <span class="mono hint">×</span>
      </div>
      <input
        type="range"
        min="0"
        max="1"
        step="0.001"
        value={multSlider}
        oninput={(e) => setMultiplier(fromSlider(Number(e.currentTarget.value), MULT_MIN, MULT_MAX))}
        aria-label="回放倍率滑块"
      />
      <div class="slider-scale"><span>{MULT_MIN}×</span><span>1×</span><span>{MULT_MAX}×</span></div>
    </div>
  </div>
</section>

<NavPanel />

<style>
  .warn-note {
    color: var(--warn);
  }
</style>
