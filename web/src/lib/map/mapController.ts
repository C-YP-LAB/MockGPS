/**
 * 地图控制器：唯一持有 Leaflet 实例的地方。
 *
 * 关键设计：位置热路径完全不经过 Svelte 响应式系统。
 * 外部只调用 setTarget()/applyLive()，内部由单一 rAF 循环做指数平滑与
 * marker.setLatLng，因此 10Hz 的服务端帧在屏幕上被补成 60fps 且无抖动。
 */

import L from 'leaflet';
import { distanceM, fromWgs84, gcj02ToWgs84, type CoordSystem, type LatLng } from '../geo/transform.ts';
import {
  DEFAULT_PROVIDER_ID,
  findProvider,
  providerById,
  tileUrl,
  type TileProvider,
} from './tileProviders.ts';
import { probeProvider as probeTileProvider, type TileProbeResult } from './tileProbe.ts';

export type MouseMode = 'browse' | 'hover' | 'drag';

/** 瓦片源变更原因：init=构造时，user=用户手动选择，auto=探测/tileerror 自动回退。 */
export type ProviderChangeReason = 'init' | 'user' | 'auto';

export interface ProviderChangeEvent {
  from: string;
  to: string;
  reason: ProviderChangeReason;
}

export interface MapControllerOptions {
  /** 初始瓦片源 id；缺省用 DEFAULT_PROVIDER_ID */
  providerId?: string;
  /** 初始源的 key（天地图） */
  tileKey?: string;
  /** provider 变化回调（用户切换或自动回退都会触发） */
  onProviderChange?: (ev: ProviderChangeEvent) => void;
}

/** 连续多少个 tileerror 触发自动回退。阈值太低会被偶发 5xx 误触发。 */
const TILE_ERROR_THRESHOLD = 3;
/** tileerror 计数窗口：窗口外重新计数，避免历史错误累积成误回退。 */
const TILE_ERROR_WINDOW_MS = 8000;
/** 启动探测最多沿 fallbackId 走几跳，防止链式回退拖慢首屏。 */
const PROBE_MAX_HOPS = 3;

export interface MarkerState extends LatLng {
  heading: number;
  speedMps: number;
}

const SMOOTH_TAU_MS = 120;
const SNAP_DISTANCE_M = 260;
const MARKER_SPRITE = `
<svg viewBox="0 0 40 48" xmlns="http://www.w3.org/2000/svg">
  <defs>
    <radialGradient id="glow" cx="50%" cy="50%" r="50%">
      <stop offset="0%" stop-color="#22d3ee" stop-opacity="0.55"/>
      <stop offset="100%" stop-color="#22d3ee" stop-opacity="0"/>
    </radialGradient>
  </defs>
  <circle cx="20" cy="20" r="20" fill="url(#glow)"/>
  <circle cx="20" cy="20" r="7.5" fill="#22d3ee" stroke="#031419" stroke-width="2.5"/>
  <circle cx="20" cy="20" r="2.4" fill="#031419"/>
</svg>`;

export class MapController {
  readonly map: L.Map;
  private marker: L.Marker;
  private tileLayer: L.TileLayer | null = null;
  private provider: TileProvider;
  private tileKey = '';

  /** 最近一次 provider 变更的原因，供 UI 区分「用户选择」与「自动回退」 */
  private changeReason: ProviderChangeReason = 'init';
  /** 本次选择下是否已自动回退过（每次 setProvider 重置，保证「一次选择最多回退一次」） */
  private fallbackDoneForSelection = false;
  /** 累计是否发生过自动回退（诊断/展示用） */
  private autoFallbackUsed = false;
  /** 自动回退链：阻断 A→B→A 抖动 */
  private fallbackChain: string[] = [];
  /** 用户是否已经手动选过源；手动选择后禁止启动探测再覆盖 */
  private userChose = false;

  private tileErrorCount = 0;
  private tileErrorWindowStart = 0;
  private tileErrorHandler: ((ev: L.TileErrorEvent) => void) | null = null;
  private readonly onProviderChange?: (ev: ProviderChangeEvent) => void;

  private routeLayer: L.Polyline | null = null;
  private routeTraveled: L.Polyline | null = null;
  private routePending: L.Polyline | null = null;
  private routePoints: LatLng[] = [];
  private routeRendered: LatLng[] = [];

  /** 目标位置（WGS-84 真值） */
  private target: MarkerState = { lat: 39.908823, lng: 116.39747, heading: 0, speedMps: 0 };
  /** 平滑后的当前显示位置（WGS-84 真值） */
  private current: MarkerState = { ...this.target };

  private rafId = 0;
  private lastFrame = 0;
  private lastTraveledUpdate = 0;
  private settled = true;

  /** 投影函数：内部真值 → 地图显示坐标 */
  private project: (p: LatLng) => LatLng;

  /** 明确定义为可写：构造函数里赋值，之后由 autoFallback 设置 */
  onFallback?: (provider: TileProvider, trigger: 'tileerror' | 'probe', fromId: string) => void;

  /** 图层创建失败（模板异常等）时回调，便于 UI 记录/提示 */
  onProviderError?: (provider: TileProvider, err: unknown) => void;

  /** 位置变化回调（每帧一次，低频订阅者用） */
  onFrame?: (state: MarkerState) => void;

  constructor(container: HTMLElement, center: LatLng, options: MapControllerOptions = {}) {
    this.provider = findProvider(options.providerId ?? DEFAULT_PROVIDER_ID);
    this.tileKey = options.tileKey ?? '';
    this.onProviderChange = options.onProviderChange;

    this.map = L.map(container, {
      center: [center.lat, center.lng],
      zoom: 15,
      zoomControl: false,
      attributionControl: true,
      preferCanvas: true,
      worldCopyJump: true,
      zoomSnap: 0.25,
      wheelPxPerZoomLevel: 90,
    });

    L.control.zoom({ position: 'bottomright' }).addTo(this.map);
    this.map.attributionControl.setPrefix(false);

    this.target = { ...this.target, ...center };
    this.current = { ...this.target };
    this.project = (p) => p;

    const icon = L.divIcon({
      className: 'mk-dot',
      html: MARKER_SPRITE,
      iconSize: [40, 48],
      iconAnchor: [20, 20],
    });

    const disp = this.project(this.current);
    this.marker = L.marker([disp.lat, disp.lng], {
      icon,
      interactive: false,
      keyboard: false,
      zIndexOffset: 1000,
    }).addTo(this.map);

    this.setProvider(this.provider.id, this.tileKey, 'init');
  }

  // ── 瓦片源 ──────────────────────────────────────────────────────────────
  /**
   * 切换瓦片源。
   *
   * @param id     目标源 id（未知 id 会落到默认源）
   * @param key    天地图等需要 key 的源的密钥
   * @param reason 变更原因：user=用户在顶栏选择；auto=探测/tileerror 回退。
   *               只有 'user' 会设置 userChose 标记，从而阻止启动探测再覆盖。
   *
   * 坐标系变化（gcj02 ↔ wgs84）时必须重建投影函数并重绘覆盖物，
   * 否则 marker / 轨迹会偏移 300–500m。
   */
  setProvider(id: string, key = '', reason: ProviderChangeReason = 'user'): void {
    const p = findProvider(id);
    const prevId = this.provider.id;

    if (reason === 'user') this.userChose = true;

    this.provider = p;
    this.tileKey = key;
    this.changeReason = reason;
    // 每次切换（含用户手动选择）都重置「本选择内的回退预算」，
    // 这样用户手动切到某个 flaky 源后，若它真的持续失败，tileerror 回退仍会生效一次。
    this.fallbackDoneForSelection = false;
    // 手动切换即视为一条新的回退链起点；自动回退则继续累积
    if (reason !== 'auto') this.fallbackChain = [p.id];
    else if (!this.fallbackChain.includes(p.id)) this.fallbackChain.push(p.id);

    // 坐标系变化时重建投影函数
    this.setProjectFor(p.crs);

    // 旧图层的 tileerror 监听必须显式解绑：Leaflet 的 removeLayer 不会
    // 移除挂在 layer 上的事件，残留的监听会在新图层出错时误触发回退。
    if (this.tileLayer) {
      if (this.tileErrorHandler) this.tileLayer.off('tileerror', this.tileErrorHandler);
      this.map.removeLayer(this.tileLayer);
      this.tileLayer = null;
    }

    this.tileErrorCount = 0;
    this.tileErrorWindowStart = 0;

    const layer = L.tileLayer(tileUrl(p, key), {
      subdomains: p.subdomains ?? 'abc',
      maxZoom: p.maxZoom,
      attribution: p.attribution,
      crossOrigin: true,
      keepBuffer: 3,
      updateWhenIdle: false,
      // 关掉 retina 探测：Leaflet 在 retina 屏会把 maxZoom-1 当上限并请求 z+1 的
      // 四张瓦片。对 Esri 这类有明确 coverage 上限的源，z+1 会直接落到「无数据」
      // 瓦片；同时也把上游请求量放大 4 倍（多数瓦片服务 ToS 不欢迎）。
      detectRetina: false,
    });

    this.tileErrorHandler = (ev: L.TileErrorEvent): void => {
      // 放大时旧瓦片被裁掉也会偶发 error，用时间窗 + 计数过滤
      void ev;
      const now = performance.now();
      if (now - this.tileErrorWindowStart > TILE_ERROR_WINDOW_MS) {
        this.tileErrorWindowStart = now;
        this.tileErrorCount = 0;
      }
      this.tileErrorCount++;
      if (this.tileErrorCount < TILE_ERROR_THRESHOLD) return;
      this.tileErrorCount = 0;
      this.autoFallback('tileerror');
    };
    layer.on('tileerror', this.tileErrorHandler);

    try {
      this.tileLayer = layer.addTo(this.map);
    } catch (err) {
      // 模板变量缺失等异常会让 addTo 抛错。绝不能让它冒泡 —— 否则地图彻底空白
      // 且没有任何回退信号。改为记录并触发一次自动回退。
      this.tileLayer = null;
      this.onProviderError?.(p, err);
      this.autoFallback('tileerror');
      return;
    }

    // 坐标系切换后所有覆盖物都要按新投影重绘
    this.reprojectOverlays();

    if (prevId !== p.id) {
      this.onProviderChange?.({ from: prevId, to: p.id, reason });
    }

    // maxZoom 可能从 20 降到 13/16：已有的缩放级别会超过新上限，钳回来
    const z = this.map.getZoom();
    if (z > p.maxZoom) this.map.setZoom(p.maxZoom);
  }

  private setProjectFor(crs: TileProvider['crs']): void {
    this.project =
      crs === 'gcj02'
        ? (v: LatLng) => fromWgs84(v.lat, v.lng, 'gcj02')
        : (v: LatLng) => v;
  }

  /**
   * 自动回退到当前源的 fallbackId。
   *
   * 幂等性保护：
   *  1. `fallbackDoneForSelection`：同一选择内最多自动切一次 —— 杜绝回退循环；
   *  2. `fallbackChain`：本次回退链里出现过的源不再进入（阻断 A→B→A 抖动）；
   *  3. 每次 setProvider 都会重置 (1)，所以用户手动换源后仍可获得一次回退机会。
   */
  private autoFallback(trigger: 'tileerror' | 'probe'): void {
    if (this.fallbackDoneForSelection) return;
    const targetId = this.provider.fallbackId;
    if (!targetId) return;
    const target = providerById(targetId);
    if (!target) return;
    if (this.fallbackChain.includes(target.id)) return;
    // 回退不得跨越坐标系：wgs84 → gcj02 会让视口整体偏移数百米，
    // 用户会误以为“地图跳动/定位漂移”。宁可保留旧源也不换投影。
    if (target.crs !== this.provider.crs) return;

    this.fallbackDoneForSelection = true;
    this.autoFallbackUsed = true;
    const fromId = this.provider.id;
    // 回退链里不会出现 needs-key 源，故 key 传空
    this.setProvider(target.id, '', 'auto');
    this.onFallback?.(this.provider, trigger, fromId);
  }

  /**
   * 启动探测：只在用户尚未手动选择时运行，最多沿 fallbackId 走 PROBE_MAX_HOPS 跳。
   * 成功则不打扰用户；失败则切到第一个通过探测的回退源。
   *
   * 只探测「非 verified」源 —— verified 源（如默认的 Esri Imagery）没必要多花请求。
   */
  async probeAtStartup(key = '', signal?: AbortSignal): Promise<TileProbeResult | null> {
    if (this.userChose) return null;
    if (this.provider.reliability === 'verified') return null;

    const startId = this.provider.id;
    let current: TileProvider | undefined = this.provider;
    const visited = new Set<string>([startId]);

    for (let hop = 0; hop < PROBE_MAX_HOPS && current; hop++) {
      if (signal?.aborted) return null;
      const result = await probeTileProvider(current.id, { key, signal });
      if (result.ok) {
        // 探测通过：若走过回退链，切到该源。
        // 注意：用户若在探测进行中手动换了源，这里必须放弃，不能覆盖用户选择。
        if (this.userChose) return result;
        if (current.id !== startId) {
          this.fallbackDoneForSelection = true;
          this.autoFallbackUsed = true;
          const fromId = this.provider.id;
          this.setProvider(current.id, key, 'auto');
          this.onFallback?.(this.provider, 'probe', fromId);
        }
        return result;
      }
      const nextId = current.fallbackId;
      if (!nextId || visited.has(nextId)) return result;
      const nextProvider = providerById(nextId);
      // 与 autoFallback 同一约束：探测回退也不得跨坐标系
      if (!nextProvider || nextProvider.crs !== this.provider.crs) return result;
      visited.add(nextId);
      current = nextProvider;
    }
    return null;
  }

  private reprojectOverlays(): void {
    const disp = this.project(this.current);
    this.marker.setLatLng([disp.lat, disp.lng]);
    if (this.routePoints.length > 0) this.renderRoute(this.routePoints, this.progressT);
  }

  // ── 位置热路径 ──────────────────────────────────────────────────────────
  /** 由 WS 消息调用。不触发任何框架渲染。 */
  setTarget(lat: number, lng: number, heading = 0, speedMps = 0): void {
    this.target.lat = lat;
    this.target.lng = lng;
    this.target.heading = heading;
    this.target.speedMps = speedMps;

    // 瞬移（如点击地图、seek 跳转）直接对齐，不做拖尾动画
    if (distanceM(this.current.lat, this.current.lng, lat, lng) > SNAP_DISTANCE_M) {
      this.current.lat = lat;
      this.current.lng = lng;
      this.current.heading = heading;
      this.current.speedMps = speedMps;
      this.applyLive();
      this.settled = true;
      return;
    }
    this.settled = false;
    this.startLoop();
  }

  /** 立刻把显示位置对齐到目标（拖拽地图时用，保证零延迟跟手）。 */
  snapTo(lat: number, lng: number): void {
    this.target.lat = lat;
    this.target.lng = lng;
    this.current.lat = lat;
    this.current.lng = lng;
    this.applyLive();
    this.settled = true;
  }

  private startLoop(): void {
    if (this.rafId) return;
    this.lastFrame = performance.now();
    const loop = (now: number): void => {
      this.rafId = 0;
      const dt = Math.min(now - this.lastFrame, 120);
      this.lastFrame = now;

      // 指数平滑：与帧率无关，10Hz 输入也能补成丝滑运动
      const alpha = 1 - Math.exp(-dt / SMOOTH_TAU_MS);
      this.current.lat += (this.target.lat - this.current.lat) * alpha;
      this.current.lng += (this.target.lng - this.current.lng) * alpha;
      this.current.heading = this.target.heading;
      this.current.speedMps = this.target.speedMps;

      this.applyLive();

      const remaining = distanceM(this.current.lat, this.current.lng, this.target.lat, this.target.lng);
      if (remaining < 0.25) {
        this.current.lat = this.target.lat;
        this.current.lng = this.target.lng;
        this.applyLive();
        this.settled = true;
        return; // 收敛即停表，空闲零开销
      }
      this.rafId = requestAnimationFrame(loop);
    };
    this.rafId = requestAnimationFrame(loop);
  }

  private applyLive(): void {
    const disp = this.project(this.current);
    this.marker.setLatLng([disp.lat, disp.lng]);
    this.onFrame?.(this.current);
  }

  /** 是否已静止；用于控制「自动跟随」时的节流判断。 */
  get isSettled(): boolean {
    return this.settled;
  }

  /** 平滑后的真实坐标（WGS-84） */
  get livePosition(): MarkerState {
    return { ...this.current };
  }

  // ── 轨迹 ────────────────────────────────────────────────────────────────
  private progressT = 0;

  setRoute(points: LatLng[], scale = 1): void {
    this.routePoints = points;
    this.routeRendered = scale === 1 ? points : this.downsample(points, scale);
    this.renderRoute(points, 0);
    if (points.length > 1) {
      const lls = this.routeRendered.map((p) => {
        const d = this.project(p);
        return [d.lat, d.lng] as [number, number];
      });
      const bounds = L.latLngBounds(lls);
      if (bounds.isValid()) this.map.fitBounds(bounds, { padding: [70, 70], maxZoom: 17 });
    }
  }

  private downsample(points: LatLng[], target: number): LatLng[] {
    if (points.length <= target) return points;
    const step = points.length / target;
    const out: LatLng[] = [];
    for (let i = 0; i < points.length; i += step) out.push(points[Math.floor(i)]);
    out.push(points[points.length - 1]);
    return out;
  }

  private renderRoute(points: LatLng[], progress: number): void {
    this.clearRouteLayers();
    if (points.length < 2) return;

    const all = points.map((p) => {
      const d = this.project(p);
      return [d.lat, d.lng] as [number, number];
    });

    const idx = Math.max(0, Math.min(all.length - 1, Math.round(progress * (all.length - 1))));

    this.routePending = L.polyline(all, {
      color: '#64748b',
      weight: 3,
      opacity: 0.55,
      dashArray: '6 8',
      interactive: false,
      lineCap: 'round',
    }).addTo(this.map);

    if (idx > 0) {
      this.routeTraveled = L.polyline(all.slice(0, idx + 1), {
        color: '#22d3ee',
        weight: 4,
        opacity: 0.95,
        interactive: false,
        lineCap: 'round',
      }).addTo(this.map);
    }

    this.routeLayer = this.routePending;
  }

  /** 更新已走/未走着色。节流到 ~4Hz，避免折线重绘拖慢帧率。 */
  setProgress(progress: number, centerOn?: boolean): void {
    this.progressT = progress;
    if (this.routeRendered.length < 2) return;
    const now = performance.now();
    if (now - this.lastTraveledUpdate < 220) return;
    this.lastTraveledUpdate = now;

    const pts = this.routeRendered;
    const idx = Math.max(0, Math.min(pts.length - 1, Math.round(progress * (pts.length - 1))));
    const traveled = pts.slice(0, idx + 1).map((p) => {
      const d = this.project(p);
      return [d.lat, d.lng] as [number, number];
    });
    if (traveled.length < 2) return;

    if (!this.routeTraveled) {
      this.routeTraveled = L.polyline(traveled, {
        color: '#22d3ee',
        weight: 4,
        opacity: 0.95,
        interactive: false,
        lineCap: 'round',
      }).addTo(this.map);
    } else {
      this.routeTraveled.setLatLngs(traveled);
    }

    if (centerOn) {
      const tail = traveled[traveled.length - 1];
      if (tail) this.map.panTo(tail, { animate: true, duration: 0.25 });
    }
  }

  clearRoute(): void {
    this.clearRouteLayers();
    this.routePoints = [];
    this.routeRendered = [];
    this.progressT = 0;
  }

  private clearRouteLayers(): void {
    for (const l of [this.routeLayer, this.routeTraveled, this.routePending]) {
      if (l) this.map.removeLayer(l);
    }
    this.routeLayer = null;
    this.routeTraveled = null;
    this.routePending = null;
  }

  // ── 交互投影 ────────────────────────────────────────────────────────────
  /** 屏幕经纬度（地图坐标系）→ 内部 WGS-84 真值 */
  unproject(lat: number, lng: number): LatLng {
    if (this.provider.crs !== 'gcj02') return { lat, lng };
    return gcj02ToWgs84(lat, lng);
  }

  /** 内部 WGS-84 → 屏幕经纬度 */
  toDisplay(p: LatLng): LatLng {
    return this.project(p);
  }

  /** 把地图坐标系下的经纬度转成 Leaflet 容器像素坐标 */
  latLngToContainerPoint(lat: number, lng: number): L.Point {
    return this.map.latLngToContainerPoint([lat, lng]);
  }

  containerPointToLatLng(x: number, y: number): LatLng {
    const ll = this.map.containerPointToLatLng([x, y]);
    return { lat: ll.lat, lng: ll.lng };
  }

  flyTo(lat: number, lng: number, zoom?: number): void {
    const d = this.project({ lat, lng });
    this.map.flyTo([d.lat, d.lng], zoom ?? this.map.getZoom(), { duration: 0.6 });
  }

  panTo(lat: number, lng: number): void {
    const d = this.project({ lat, lng });
    this.map.panTo([d.lat, d.lng], { animate: true, duration: 0.25 });
  }

  setZoom(z: number): void {
    this.map.setZoom(z);
  }

  invalidate(): void {
    this.map.invalidateSize();
  }

  destroy(): void {
    if (this.rafId) cancelAnimationFrame(this.rafId);
    this.rafId = 0;
    if (this.tileLayer && this.tileErrorHandler) {
      this.tileLayer.off('tileerror', this.tileErrorHandler);
      this.tileErrorHandler = null;
    }
    this.clearRouteLayers();
    this.map.remove();
  }

  /** 当前瓦片坐标系（供 UI 提示：高德下坐标显示会偏移 300-500m 于真值） */
  get displayCrs(): CoordSystem {
    return this.provider.crs;
  }

  get currentProviderId(): string {
    return this.provider.id;
  }

  /** 当前 provider 变更原因 */
  get lastChangeReason(): ProviderChangeReason {
    return this.changeReason;
  }

  /** 是否已发生过自动回退 */
  get didAutoFallback(): boolean {
    return this.autoFallbackUsed;
  }

  /**
   * 探测任意瓦片源是否真的在工作（公开 API：顶栏「检测」按钮、E2E 断言都调用）。
   *
   * 不切换当前图层 —— 只报告结果，由调用方决定是否应用。
   * 纯函数式封装，不做 UI 副作用，便于在自动化测试里直接断言。
   */
  probeProvider(id: string, key = ''): Promise<TileProbeResult> {
    return probeTileProvider(id, { key });
  }

  get tilesLoaded(): number {
    return this.tileLayer ? 1 : 0;
  }
}
