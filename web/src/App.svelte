<script lang="ts">
  /**
   * 单屏应用外壳。
   *
   * 职责边界（重要）：
   *  - 这里持有 LiveSocket 与「唯一」的 live→ui 低频同步桥（10Hz）。
   *  - 地图实例与鼠标定位状态机由 MapView 创建/销毁（它独占 Leaflet 容器），
   *    但写回后端的通道统一由本组件的 commitPosition 负责。
   *  - 位置热路径绝不进入响应式系统：组件只读 ui.readout / ui.playback。
   */
  import { onDestroy, onMount } from 'svelte';
  import { api } from './lib/net/api.ts';
  import { LiveSocket } from './lib/net/ws.ts';
  import { live } from './lib/state/live.ts';
  import { ui } from './lib/state/ui.svelte.ts';
  import type { LatLng } from './lib/geo/transform.ts';
  import { mapPicker } from './lib/interaction/mapPicker.ts';
  import TopBar from './components/TopBar.svelte';
  import LeftPanel from './components/LeftPanel.svelte';
  import MapView from './components/MapView.svelte';
  import RightPanel from './components/RightPanel.svelte';
  import Toast from './components/Toast.svelte';

  const SIDEBAR_LEFT = 320;
  const SIDEBAR_RIGHT = 340;
  const SYNC_MS = 100;

  const socket = new LiveSocket('wgs84', ui.device);

  let leftOpen = $state(true);
  let rightOpen = $state(true);

  let syncTimer: number | null = null;
  let ready = false;

  function msgOf(e: unknown): string {
    return e instanceof Error ? e.message : String(e);
  }

  /**
   * 唯一的 live → ui 桥（完整同步，可从 $effect 安全调用）。
   *
   * live.location 以 10~20Hz 被 WS 覆写；如果直接在模板里读它，Svelte 每帧都会
   * diff 整棵组件树。所有写入都经由本函数 / syncIfChanged() 采样，UI 侧因此
   * 只剩低频更新。
   *
   * ⚠️ 本函数只读 live.*，不读 ui.*（唯一例外是一次连接态比较）。若改成读
   * ui.* 再做"变化检测"，调用方若在 $effect 内就会把 ui 变成自己的依赖，
   * 而本函数又写 ui → 自触发循环。定时器路径用 syncIfChanged()，它不参与
   * 依赖收集，可以安全地做脏检查。
   */
  function forceSyncFromLive(): void {
    const l = live.location;
    const p = live.playback;
    ui.readout = { lat: l.lat, lng: l.lng, heading: l.heading, speedMps: l.speedMps, source: l.source };
    ui.playback = {
      status: p.status,
      routeName: p.routeName,
      t: p.t,
      progress: p.progress,
      totalDuration: p.totalDuration,
      distance: p.distance,
      totalDistance: p.totalDistance,
      loop: p.loop,
      multiplier: p.multiplier,
    };
    ui.connected = live.connected;
  }

  /**
   * 手动定位写回。
   *
   * 优先走 WS：立即本地回显（乐观写入）+ 服务端同帧应用，延迟最低。
   * WS 未连接时退回 HTTP，避免「点了地图但位置没变」这种静默失败。
   *
   * 注意 live.connected 只表示"套接字已开"，不代表服务端真的收到了帧；
   * 因此 HTTP 回退只在明确断线时触发，且用 inFlight 防止连点产生重复请求。
   */
  let commitInFlight = false;

  function commitPosition(p: LatLng): void {
    socket.sendLocal(p.lat, p.lng, 'wgs84');
    if (live.connected || commitInFlight) return;

    commitInFlight = true;
    void api
      .setLocation({ lat: p.lat, lng: p.lng, coord: 'wgs84', device: ui.device })
      .then((res) => {
        if (res.pausedPlayback) ui.toast('warn', '手动置位已抢占回放（已暂停）');
      })
      .catch((e: unknown) => ui.toast('err', msgOf(e)))
      .finally(() => {
        commitInFlight = false;
      });
  }

  async function bootstrap(): Promise<void> {
    try {
      const loc = await api.getLocation('wgs84', ui.device);
      // 首帧之前先让地图/读数有真实值，避免闪现北京默认坐标
      live.location.lat = loc.lat;
      live.location.lng = loc.lng;
      live.location.heading = loc.heading;
      live.location.speedMps = loc.speedMps;
      live.location.seq = loc.seq;
      live.location.source = loc.source;
      live.location.ts = loc.ts;
    } catch (e) {
      ui.toast('err', `读取当前位置失败：${msgOf(e)}`);
    }

    try {
      const [{ routes }, devices] = await Promise.all([api.listRoutes(), api.listDevices()]);
      ui.routes = routes;
      ui.devices = devices.length > 0 ? devices.map((d) => ({ id: d.id, name: d.name })) : ui.devices;
      if (!ui.devices.some((d) => d.id === ui.device)) ui.device = ui.devices[0]?.id ?? 'default';
    } catch (e) {
      ui.toast('err', `初始化列表失败：${msgOf(e)}`);
    }
  }

  // ── 快捷键 ────────────────────────────────────────────────────────────────
  const MOUSE_MODES = [
    { id: 'browse', key: '1' },
    { id: 'hover', key: '2' },
    { id: 'drag', key: '3' },
  ] as const;

  function isTypingTarget(target: EventTarget | null): boolean {
    const el = target as HTMLElement | null;
    if (!el) return false;
    const tag = el.tagName;
    return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el.isContentEditable;
  }

  async function togglePlay(): Promise<void> {
    try {
      if (ui.playback.status === 'playing') {
        await api.pause(ui.device);
      } else if (ui.playback.status === 'paused') {
        await api.resume(ui.device);
      } else if (ui.activeRouteId) {
        await api.startPlayback({
          routeId: ui.activeRouteId,
          loop: ui.playback.loop,
          multiplier: ui.playback.multiplier,
          device: ui.device,
        });
      } else {
        ui.toast('warn', '先在右侧选择一条路线');
      }
    } catch (e) {
      ui.toast('err', msgOf(e));
    }
  }

  function onKeydown(ev: KeyboardEvent): void {
    if (ev.defaultPrevented || ev.repeat) return;
    if (isTypingTarget(ev.target)) return;
    if (ev.ctrlKey || ev.metaKey || ev.altKey) return;

    switch (ev.key) {
      case ' ':
        ev.preventDefault();
        void togglePlay();
        break;
      case 'Escape':
        // 选点优先于其他 Esc 语义：用户正在地图上选点时，Esc 应该先取消选点
        if (mapPicker.target) {
          ev.preventDefault();
          mapPicker.cancel();
          break;
        }
        if (ui.importOpen) {
          ev.preventDefault();
          // 与 RightPanel.closeWizard 保持一致：Esc 是真正的「取消」
          ui.importOpen = false;
          ui.importFile = null;
          ui.importPreview = null;
          ui.importColumns = null;
        }
        break;
      case 'f':
      case 'F':
        ev.preventDefault();
        ui.follow = !ui.follow;
        break;
      case '1':
      case '2':
      case '3': {
        const hit = MOUSE_MODES.find((m) => m.key === ev.key);
        if (hit) {
          ev.preventDefault();
          ui.mouseMode = hit.id;
        }
        break;
      }
      case '[':
        ev.preventDefault();
        leftOpen = !leftOpen;
        break;
      case ']':
        ev.preventDefault();
        rightOpen = !rightOpen;
        break;
      default:
        break;
    }
  }

  /**
   * 定时器版本：只在数值真的变化时才赋新对象。
   * 定时器不参与依赖收集，所以这里读 ui.* 是安全的。
   */
  function syncIfChanged(): void {
    const l = live.location;
    const r = ui.readout;
    if (
      r.lat !== l.lat ||
      r.lng !== l.lng ||
      r.heading !== l.heading ||
      r.speedMps !== l.speedMps ||
      r.source !== l.source
    ) {
      ui.readout = { lat: l.lat, lng: l.lng, heading: l.heading, speedMps: l.speedMps, source: l.source };
    }

    const p = live.playback;
    const q = ui.playback;
    if (
      q.status !== p.status ||
      q.routeName !== p.routeName ||
      q.t !== p.t ||
      q.progress !== p.progress ||
      q.totalDuration !== p.totalDuration ||
      q.distance !== p.distance ||
      q.totalDistance !== p.totalDistance ||
      q.loop !== p.loop ||
      q.multiplier !== p.multiplier
    ) {
      ui.playback = {
        status: p.status,
        routeName: p.routeName,
        t: p.t,
        progress: p.progress,
        totalDuration: p.totalDuration,
        distance: p.distance,
        totalDistance: p.totalDistance,
        loop: p.loop,
        multiplier: p.multiplier,
      };
    }

    if (ui.connected !== live.connected) ui.connected = live.connected;
  }

  onMount(() => {
    socket.onStatus = (ok) => {
      ui.connected = ok;
      // 重连成功后立刻对齐一次：断线期间可能换过设备或路线，
      // 服务端的 hello/playback 帧也会到，但这里先让 UI 与正史一致。
      if (ok) {
        void api
          .getLocation('wgs84', ui.device)
          .then((loc) => {
            live.location.lat = loc.lat;
            live.location.lng = loc.lng;
            live.location.speedMps = loc.speedMps;
            live.location.heading = loc.heading;
            live.location.source = loc.source;
            live.location.ts = loc.ts;
            forceSyncFromLive();
          })
          .catch(() => {
            /* 重连风暴期间静默：状态灯已经反映连接情况 */
          });
      }
    };
    socket.connect();

    // 记录挂载时的设备：上面那个 $effect 只应在「用户切换」时联网
    lastDevice = ui.device;

    syncTimer = window.setInterval(syncIfChanged, SYNC_MS);
    ready = true;
    void bootstrap();

    window.addEventListener('keydown', onKeydown);
  });

  onDestroy(() => {
    window.removeEventListener('keydown', onKeydown);
    if (syncTimer !== null) window.clearInterval(syncTimer);
    syncTimer = null;
    socket.close();
  });

  /**
   * 设备切换：重连 WS 并重新拉一次该设备的当前位置。
   *
   * 传输层恒用 wgs84 —— live.location 是非响应式的权威真值（WGS-84），
   * 任何"显示成 GCJ-02/BD-09"都只发生在渲染层（MapView 的 HUD 与地图投影），
   * 一旦让 WS 按显示坐标系推数据，真值就会被污染成叠加偏移后的数值。
   * ui.coord 只影响显示、导出与对第三方的 URL 生成。
   */
  let lastDevice = '';
  $effect(() => {
    const device = ui.device;
    if (!ready || device === lastDevice) return; // 挂载时 bootstrap 已拉过一次
    lastDevice = device;
    socket.reconnectWith('wgs84', device);
    void api
      .getLocation('wgs84', device)
      .then((loc) => {
        if (ui.device !== device) return; // 快速切换时丢弃过期响应
        live.location.lat = loc.lat;
        live.location.lng = loc.lng;
        live.location.speedMps = loc.speedMps;
        live.location.heading = loc.heading;
        live.location.source = loc.source;
        live.location.seq = loc.seq;
        forceSyncFromLive();
      })
      .catch((e: unknown) => ui.toast('err', msgOf(e)));
  });
</script>

<div class="app">
  <div class="topbar">
    <TopBar />
  </div>

  <div
    class="shell"
    style="--col-left:{leftOpen ? `${SIDEBAR_LEFT}px` : '0px'};--col-right:{rightOpen ? `${SIDEBAR_RIGHT}px` : '0px'}"
  >
    <!-- 收起时用 inert 杜绝 Tab 进入不可见控件 -->
    <aside
      class="panel left"
      class:is-collapsed={!leftOpen}
      aria-label="连接与定位控制"
      inert={!leftOpen}
    >
      <LeftPanel />
    </aside>

    <main class="map-cell">
      <button
        type="button"
        class="edge edge-left"
        title={leftOpen ? '收起左侧栏（[）' : '展开左侧栏（[）'}
        aria-label={leftOpen ? '收起左侧栏' : '展开左侧栏'}
        aria-expanded={leftOpen}
        onclick={() => (leftOpen = !leftOpen)}
      >
        {leftOpen ? '‹' : '›'}
      </button>

      <MapView {socket} onCommit={commitPosition} />

      <button
        type="button"
        class="edge edge-right"
        title={rightOpen ? '收起右侧栏（]）' : '展开右侧栏（]）'}
        aria-label={rightOpen ? '收起右侧栏' : '展开右侧栏'}
        aria-expanded={rightOpen}
        onclick={() => (rightOpen = !rightOpen)}
      >
        {rightOpen ? '›' : '‹'}
      </button>
    </main>

    <aside class="panel right" class:is-collapsed={!rightOpen} aria-label="导入与回放" inert={!rightOpen}>
      <RightPanel />
    </aside>
  </div>

  <Toast />
</div>
