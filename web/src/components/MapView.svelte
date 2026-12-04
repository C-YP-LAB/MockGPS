<script lang="ts">
  /**
   * 地图视图 —— 全应用唯一持有 Leaflet 容器的组件。
   *
   * 生命周期：
   *  - onMount 创建 MapController + MouseLocator，并订阅 WS 帧。
   *  - onDestroy 反序销毁二者，避免 rAF / 事件监听泄漏。
   *
   * 响应式边界：
   *  - 瓦片源、鼠标模式通过 $effect 增量下发，不重建地图。
   *  - 位置帧直接调用 setTarget()（不进响应式系统）；HUD 只读 ui.readout（10Hz 低频桥）。
   */
  import { onMount } from 'svelte';
  import type { LiveSocket, WsMessage } from '../lib/net/ws.ts';
  import { MapController } from '../lib/map/mapController.ts';
  import { findProvider } from '../lib/map/tileProviders.ts';
  import { MouseLocator } from '../lib/interaction/mouseLocate.ts';
  import { mapPicker } from '../lib/interaction/mapPicker.ts';
  import { mapRef } from '../lib/state/mapRef.ts';
  import { ui } from '../lib/state/ui.svelte.ts';
  import { live } from '../lib/state/live.ts';
  import { api } from '../lib/net/api.ts';
  import { copyText } from '../lib/clipboard.ts';
  import { fromWgs84, type LatLng } from '../lib/geo/transform.ts';
  import { fmtCoord, fmtSpeed } from '../lib/format.ts';

  interface Props {
    socket: LiveSocket;
    onCommit: (p: LatLng) => void;
  }

  let { socket, onCommit }: Props = $props();

  let host: HTMLDivElement | undefined = $state();
  let mapReady = $state(false);

  let ctrl: MapController | null = null;
  let locator: MouseLocator | null = null;
  let offSocket: (() => void) | null = null;
  let resizeObserver: ResizeObserver | null = null;
  /** 地图选点监听器的清理函数 */
  let pickClickCleanup: (() => void) | null = null;

  /** 指针是否停在 Leaflet 控件上 */
  let overControl = false;
  /**
   * 浏览模式下的平移判定：Leaflet 拖拽与 MouseLocator 的"单击"共用 pointer 事件，
   * 需要用位移阈值区分，否则平移地图会顺带把 marker 瞬移。
   */
  let panStart: { x: number; y: number } | null = null;
  let panning = false;
  const PAN_THRESHOLD_PX = 5;

  /** 已加载路线的 WGS-84 几何（非响应式：仅供 fit 与销毁时清理） */
  let routeGeom: LatLng[] = [];
  let routeToken = 0;
  /** 构造时已应用的瓦片签名，避免首个 $effect 重复建图层 */
  let appliedTile = '';

  /** 跟随死区：marker 在屏幕中央这块区域内移动时不挪地图，避免持续抖动 */
  const FOLLOW_DEADZONE_RATIO = 0.2;

  function num(v: unknown): number {
    const n = Number(v);
    return Number.isFinite(n) ? n : NaN;
  }

  /** 从 WS 帧取出一条位置记录（单条或同批数组）。 */
  function pickLocation(data: unknown): Record<string, unknown> | null {
    if (!data) return null;
    if (Array.isArray(data)) {
      const list = data as Record<string, unknown>[];
      return list.find((r) => r && r.deviceId === ui.device) ?? list[0] ?? null;
    }
    return data as Record<string, unknown>;
  }

  function onFrameMsg(msg: WsMessage): void {
    if (msg.type !== 'location' && msg.type !== 'hello') return;
    const item = pickLocation(msg.data);
    if (!item) return;

    // WS 订阅时声明了 coord=wgs84，因此这里拿到的就是真值。
    const lat = num(item.lat);
    const lng = num(item.lng);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) return;

    ctrl?.setTarget(lat, lng, num(item.heading) || 0, num(item.speedMps) || 0);
  }

  /**
   * 跟随：基于平滑后的「显示位置」做死区推进。
   *
   * 为什么不在每帧 panTo：Leaflet 每次移动都会重算可视瓦片，60fps 平移等于
   * 持续重新加载，CPU 直接起飞。这里只有 marker 越出中央死区才平移一次，
   * 且不开动画（动画会与下一次平移叠加产生橡皮筋感）。
   */
  function followFrame(state: { lat: number; lng: number }): void {
    const c = ctrl;
    if (!c || !ui.follow) return;

    const size = c.map.getSize();
    const d = c.toDisplay(state);
    const p = c.map.latLngToContainerPoint([d.lat, d.lng]);
    const dx = p.x - size.x / 2;
    const dy = p.y - size.y / 2;
    const maxX = (size.x / 2) * FOLLOW_DEADZONE_RATIO;
    const maxY = (size.y / 2) * FOLLOW_DEADZONE_RATIO;
    if (Math.abs(dx) < maxX && Math.abs(dy) < maxY) return;

    c.map.panTo([d.lat, d.lng], { animate: false });
  }

  function fitToRoute(): void {
    if (!ctrl) return;
    if (routeGeom.length > 1) {
      const lls = routeGeom.map((p) => {
        const d = ctrl!.toDisplay(p);
        return [d.lat, d.lng] as [number, number];
      });
      ctrl.map.fitBounds(lls, { padding: [70, 70], maxZoom: 17 });
      return;
    }
    const p = ctrl.livePosition;
    ctrl.flyTo(p.lat, p.lng, 16);
  }

  function invalidate(): void {
    mapRef.current?.invalidate();
  }

  onMount(() => {
    if (!host) return;
    // 收窄后另存一份，供内部新增的选点监听使用（避免每处都做非空断言）
    const el = host;

    const start: LatLng = { lat: live.location.lat, lng: live.location.lng };
    // 用 ui 里已有的选择构造，而不是写死默认源：避免「用户上次选了高德，
    // 但构造时先加载默认源、随后 effect 再切一次」造成的双份请求闪烁。
    const initialId = ui.tileId;
    const initialKey = findProvider(initialId).needsKey ? ui.tiandituKey.trim() : '';
    const c = new MapController(host, start, {
      providerId: initialId,
      tileKey: initialKey,
      onProviderChange: (ev) => {
        // 用户手动切换由 TopBar 写入 ui；这里只同步「自动回退」的结果，
        // 否则会与 TopBar 的 onchange 形成回环。
        if (ev.reason === 'auto') ui.tileId = ev.to;
      },
    });
    ctrl = c;
    mapRef.current = c;

    c.onProviderError = (p, err) => {
      ui.toast('err', `瓦片源「${p.label}」初始化失败：${err instanceof Error ? err.message : String(err)}`, 7000);
    };

    // 自动回退时提示用户，并给出「撤销」入口（点一下即可切回原图源）
    c.onFallback = (provider, trigger, fromId) => {
      const reasonText = trigger === 'probe' ? '探测到空白瓦片' : '瓦片持续加载失败';
      ui.toast('warn', `${reasonText}，已自动切换到「${provider.label}」`, 9000, {
        label: '撤销',
        run: () => {
          ui.tileId = fromId;
        },
      });
    };

    // 与"位置不进响应式"同一原则：HUD 由 100ms 桥驱动，这里只做地图跟随。
    c.onFrame = (state) => followFrame(state);

    /**
     * 地图选点：导航面板请求「点地图选起点/终点」时，这次点击只用来取坐标，
     * 不能同时把模拟位置也挪过去（否则一次点击干了两件事，用户会困惑）。
     * 因此放在 MouseLocator 之前的捕获阶段，用 consume 抢占。
     */
    const onPickClick = (ev: MouseEvent): void => {
      if (!mapPicker.target) return;
      const target = ev.target as HTMLElement | null;
      if (target?.closest('.leaflet-control')) return;
      const rect = el.getBoundingClientRect();
      const display = c.containerPointToLatLng(ev.clientX - rect.left, ev.clientY - rect.top);
      const w = c.unproject(display.lat, display.lng);
      // 消费掉这次点击，并阻止它继续传递到 MouseLocator
      if (mapPicker.consume(w.lat, w.lng)) {
        ev.stopPropagation();
        ev.preventDefault();
      }
    };
    el.addEventListener('click', onPickClick, true);
    pickClickCleanup = () => el.removeEventListener('click', onPickClick, true);

    locator = new MouseLocator(host, {
      map: c,
      onCommit,
      getMode: () => ui.mouseMode,
      // 回放进行中禁止手动写入；平移/点在控件上也不写。选点模式下也不写。
      getEnabled: () => !mapPicker.target && !overControl && !panning && ui.playback.status !== 'playing',
    });
    locator.applyMode(ui.mouseMode);

    const markControl = (ev: PointerEvent): void => {
      const el = ev.target as HTMLElement | null;
      overControl = !!el?.closest('.leaflet-control');
    };
    host.addEventListener('pointerover', markControl);
    host.addEventListener('pointerout', markControl);

    // 区分「单击定位」与「拖拽平移」。
    //
    // 浏览模式下 Leaflet 同时开启了 dragging，所以一次平移的 pointerup 也会被
    // MouseLocator 当成"点击"去提交坐标 —— 于是平移地图会顺手把 marker 瞬移。
    // 这里在容器的捕获阶段先跑：一旦位移超过阈值就置 panning，MouseLocator
    // 的 onPointerUp 会先问 getEnabled()，拿到 false 便不提交。无需改 lib。
    const onDown = (ev: PointerEvent): void => {
      if (ev.button !== 0) return;
      const el = ev.target as HTMLElement | null;
      if (el?.closest('.leaflet-control')) return;
      panStart = { x: ev.clientX, y: ev.clientY };
      panning = false;
    };
    const onMove = (ev: PointerEvent): void => {
      if (!panStart || panning) return;
      if (Math.hypot(ev.clientX - panStart.x, ev.clientY - panStart.y) > PAN_THRESHOLD_PX) {
        panning = true;
      }
    };
    const onUp = (): void => {
      panStart = null;
      // 捕获阶段先于 MouseLocator 的冒泡监听执行；延后一拍再复位，
      // 保证后者读取 getEnabled() 时仍能看到 panning=true。
      if (panning) window.setTimeout(() => (panning = false), 0);
    };
    host.addEventListener('pointerdown', onDown, true);
    host.addEventListener('pointermove', onMove, true);
    host.addEventListener('pointerup', onUp, true);
    host.addEventListener('pointercancel', onUp, true);

    offSocket = socket.on(onFrameMsg);

    resizeObserver = new ResizeObserver(invalidate);
    resizeObserver.observe(host);
    window.addEventListener('resize', invalidate);
    window.addEventListener('orientationchange', invalidate);

    // 首帧：把已知位置立即摆上去，避免等待下一帧广播。
    c.setTarget(live.location.lat, live.location.lng, live.location.heading, live.location.speedMps);

    // MapController 构造时已按 ui 的当前值建好图层；把「真实已应用值」写进
    // appliedTile，避免首个 $effect 重复建图层。
    appliedTile = `${c.currentProviderId}|${initialKey}`;

    // 最后再置位：以上初始化全部完成，$effect 才会被允许操作 ctrl/locator。
    mapReady = true;

    // 启动探测：仅当初始源「未被验证」且用户尚未手动选择时运行。
    // 放在 mapReady 之后、且不 await，避免阻塞首屏渲染。
    void c.probeAtStartup(initialKey).catch(() => {
      /* 探测失败不应影响地图可用性，静默忽略 */
    });

    // ── 自动化测试钩子 ────────────────────────────────────────────────────
    // E2E（scripts/e2e.mjs）需要断言「瓦片源返回的是真实内容而非占位图」，
    // 但生产构建没有 /src/... 路径可动态 import。这里暴露一个只读探测函数；
    // 它不修改任何状态，也不接受任意 URL（只接受 provider id），故无安全风险。
    const w = window as unknown as { __mockgpsProbe?: (id: string, key?: string) => Promise<unknown> };
    w.__mockgpsProbe = (id: string, key = '') => c.probeProvider(id, key);

    return () => {
      window.removeEventListener('resize', invalidate);
      window.removeEventListener('orientationchange', invalidate);
      resizeObserver?.disconnect();
      resizeObserver = null;
      pickClickCleanup?.();
      pickClickCleanup = null;
      host?.removeEventListener('pointerover', markControl);
      host?.removeEventListener('pointerout', markControl);
      host?.removeEventListener('pointerdown', onDown, true);
      host?.removeEventListener('pointermove', onMove, true);
      host?.removeEventListener('pointerup', onUp, true);
      host?.removeEventListener('pointercancel', onUp, true);

      offSocket?.();
      offSocket = null;

      locator?.destroy();
      locator = null;

      c.destroy();
      if (mapRef.current === c) mapRef.current = null;
      ctrl = null;
      mapReady = false;
      routeGeom = [];
    };
  });

  // ── 瓦片源 ────────────────────────────────────────────────────────────────
  // 依赖 mapReady（在 onMount 末尾置位）+ ui.tileId + 天地图 key。
  // 只有需要 key 的源才把 key 传下去，避免切到免 key 源后还要重建图层。
  $effect(() => {
    const ready = mapReady;
    const id = ui.tileId;
    const key = findProvider(id).needsKey ? ui.tiandituKey.trim() : '';
    if (!ready || !ctrl) return;

    const sig = `${id}|${key}`;
    if (sig === appliedTile) return; // 构造函数/上一次切换已应用，避免重复请求

    // 自动回退时 onProviderChange 会写 ui.tileId，触发本 effect 再跑一次。
    // 此时图层已由 setProvider 建好，直接记录签名即可，绝不能再次切换
    // （否则 auto → user 语义被改写，回退链也会被重置）。
    if (id === ctrl.currentProviderId && ctrl.lastChangeReason === 'auto') {
      appliedTile = sig;
      return;
    }

    appliedTile = sig;
    // 走到这里的都是用户显式选择（下拉框 onchange → ui.tileId）
    ctrl.setProvider(id, key, 'user');
  });

  // ── 鼠标模式 ──────────────────────────────────────────────────────────────
  $effect(() => {
    const ready = mapReady;
    const mode = ui.mouseMode;
    if (!ready || !locator) return;
    locator.applyMode(mode);
  });

  // ── 路线几何：随 activeRouteId 加载 ───────────────────────────────────────
  $effect(() => {
    const id = ui.activeRouteId;
    const ready = mapReady;
    if (!ready || !ctrl) return;

    const token = ++routeToken;
    if (!id) {
      routeGeom = [];
      ctrl.clearRoute();
      return;
    }

    void api
      .getRoute(id, 'wgs84')
      .then((detail) => {
        if (token !== routeToken || !ctrl) return; // 过期响应丢弃
        routeGeom = detail.points.map((p) => ({ lat: p.lat, lng: p.lng }));
        ctrl.setRoute(routeGeom);
        // 读取发生在异步回调里，不会给上面的 effect 建立依赖（Svelte 只在
        // 同步执行期间收集依赖），因此这里安全地把当前进度补画上色。
        ctrl.setProgress(ui.playback.progress);
      })
      .catch((e: unknown) => {
        if (token !== routeToken) return;
        ui.toast('err', e instanceof Error ? e.message : String(e));
      });
  });

  // ── 已走/未走着色：progress 低频变化 ──────────────────────────────────────
  $effect(() => {
    const ready = mapReady;
    const progress = ui.playback.progress;
    if (!ready || !ctrl) return;
    ctrl.setProgress(progress);
  });

  // ── HUD 读数（ui 桥，10Hz） ───────────────────────────────────────────────
  const hud = $derived.by(() => {
    const r = ui.readout;
    const p = fromWgs84(r.lat, r.lng, ui.coord);
    return {
      lat: fmtCoord(p.lat),
      lng: fmtCoord(p.lng),
      speed: fmtSpeed(r.speedMps, ui.speedUnit),
      heading: Number.isFinite(r.heading) ? `${r.heading.toFixed(0)}°` : '--',
      source: r.source,
    };
  });

  const coordLabel = $derived(
    ui.coord === 'wgs84' ? 'WGS-84' : ui.coord === 'gcj02' ? 'GCJ-02' : 'BD-09',
  );

  async function copyCoords(): Promise<void> {
    const text = `${hud.lat},${hud.lng}`;
    if (await copyText(text)) ui.toast('ok', `已复制 ${coordLabel} 坐标`);
    else ui.toast('err', '复制失败，请手动选择文本');
  }

  const modeHint = $derived(
    ui.playback.status === 'playing'
      ? '回放中：手动定位已暂停'
      : ui.mouseMode === 'browse'
        ? '单击定位 · 拖动平移地图'
        : ui.mouseMode === 'hover'
          ? '移动即定位 · 中键/空格平移'
          : '按住左键滑行定位',
  );
</script>

<div class="map-wrap">
  <!-- Leaflet 容器：必须有显式尺寸；position:absolute/inset:0 由 .map-canvas 保证 -->
  <div class="map-canvas" bind:this={host}></div>

  <div class="hud" aria-live="off">
    <div class="hud-coord">
      <span class="hud-sys mono">{coordLabel}</span>
      <button type="button" class="hud-copy" title="复制当前坐标" aria-label="复制当前坐标" onclick={copyCoords}>
        ⧉
      </button>
      <span class="hud-lat mono">{hud.lat}</span>
      <span class="hud-lng mono">{hud.lng}</span>
    </div>

    <div class="hud-meta">
      <span class="pill" class:accent={hud.source === 'manual'} class:ok={hud.source === 'route'}>
        <span class="dot"></span>{hud.source}
      </span>
      <span class="mono hud-speed">{hud.speed}</span>
      <span class="mono hud-heading">{hud.heading}</span>
    </div>

    <div class="hud-actions">
      <label class="hud-toggle" title="地图自动跟随实时位置（F）">
        <span class="switch">
          <input type="checkbox" checked={ui.follow} onchange={(e) => (ui.follow = e.currentTarget.checked)} />
          <span class="track"></span>
        </span>
        锁定跟随
      </label>
      <button type="button" class="btn sm" onclick={fitToRoute} title="缩放到整条路线 / 当前点">
        ⤢ 适应视野
      </button>
    </div>

    <p class="hud-hint">{modeHint}</p>
  </div>
</div>

<style>
  .map-wrap {
    position: absolute;
    inset: 0;
  }

  .map-canvas {
    position: absolute;
    inset: 0;
    /* 显式高度是 Leaflet 正确计算容器尺寸的前提 */
    height: 100%;
    width: 100%;
  }

  /* ── 浮动 HUD ─────────────────────────────────────────────────────────── */
  .hud {
    position: absolute;
    left: 10px;
    bottom: 10px;
    z-index: 620;
    display: flex;
    flex-direction: column;
    gap: 5px;
    min-width: 232px;
    padding: 8px 10px;
    border: 1px solid var(--border);
    border-radius: var(--radius);
    background: rgba(13, 17, 23, 0.9);
    backdrop-filter: blur(8px);
    box-shadow: var(--shadow);
    pointer-events: auto;
    user-select: none;
  }

  .hud-coord {
    display: flex;
    align-items: baseline;
    gap: 6px;
    font-size: 11.5px;
  }

  .hud-sys {
    font-size: 9px;
    font-weight: 700;
    letter-spacing: 0.06em;
    color: var(--accent);
    background: rgba(34, 211, 238, 0.1);
    border: 1px solid #14505c;
    border-radius: 4px;
    padding: 0 4px;
  }

  .hud-copy {
    padding: 0 2px;
    color: var(--text-mute);
    font-size: 11px;
    line-height: 1;
  }
  .hud-copy:hover {
    color: var(--accent);
  }

  .hud-lat,
  .hud-lng {
    color: var(--text);
    font-size: 11.5px;
  }

  .hud-meta {
    display: flex;
    align-items: center;
    gap: 8px;
    font-size: 10.5px;
    color: var(--text-mute);
  }

  .hud-speed {
    color: var(--text-dim);
  }
  .hud-heading {
    color: var(--text-mute);
  }

  .hud-actions {
    display: flex;
    align-items: center;
    gap: 8px;
    padding-top: 4px;
    border-top: 1px solid var(--border-soft);
  }

  .hud-toggle {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    font-size: 11px;
    color: var(--text-dim);
    cursor: pointer;
  }

  .hud-hint {
    margin: 0;
    font-size: 10px;
    line-height: 1.3;
    color: var(--text-mute);
  }
</style>
