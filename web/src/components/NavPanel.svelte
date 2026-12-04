<script lang="ts">
  /**
   * 导航卡片：地址 → 规划路线 → 选择一条 → 导入为可回放的模拟路线。
   *
   * 数据来自后端 /nav/* （零 key：OSRM / FOSSGIS + Nominatim）。
   * 这个组件只负责输入与选择，实际的「开始回放」仍走统一入口，
   * 以便沿用倍率、循环模式、单写者抢占等既有语义。
   */
  import { api, type GeocodeHit, type NavRouteOption, type ReverseHit } from '../lib/net/api.ts';
  import { ui } from '../lib/state/ui.svelte.ts';
  import { fmtDistance, fmtDuration } from '../lib/format.ts';
  import { mapPicker, subscribePickState, type PickTarget } from '../lib/interaction/mapPicker.ts';
  import { mapRef } from '../lib/state/mapRef.ts';

  let fromHits = $state<GeocodeHit[]>([]);
  let toHits = $state<GeocodeHit[]>([]);
  let fromSearching = $state(false);
  let toSearching = $state(false);
  let importing = $state(false);
  let showFromHits = $state(false);
  let showToHits = $state(false);

  /** 当前正在等待用户点地图的端点（null = 不在选点） */
  let picking = $state<PickTarget | null>(null);
  /** 反查路名的结果，用于在选点后展示「落在哪条路上」 */
  let reverseInfo = $state<ReverseHit | null>(null);
  let reverseBusy = $state(false);

  // 地图选点状态是模块级单例，这里把它桥接进响应式
  $effect(() => {
    const off = subscribePickState(() => (picking = mapPicker.target));
    return () => {
      off();
    };
  });

  // 用户在地图上点了：拿坐标反查路名，填进对应输入框
  $effect(() => {
    const off = mapPicker.onChange(async (target, lat, lng) => {
      await applyPoint(target, lat, lng);
    });
    return () => {
      off();
    };
  });

  /**
   * 把地图选中的点落到某个端点上。
   *
   * 关键：先用坐标立即生效（用户马上能看到点选成功），再异步反查路名，
   * 避免等网络时界面"没反应"。反查失败也不影响坐标本身可用。
   */
  async function applyPoint(target: PickTarget, lat: number, lng: number): Promise<void> {
    reverseBusy = true;
    reverseInfo = null;
    try {
      const rev = await api.reverse(lat, lng);
      reverseInfo = rev;
      // 优先用「路名+门牌」，没有路名就用完整地址，再没有就用兴趣点
      const label =
        rev.street && rev.streetNumber
          ? `${rev.street}${rev.streetNumber}`
          : rev.street || rev.formatted || rev.poi || `${lat.toFixed(5)}, ${lng.toFixed(5)}`;
      setPoint(target, lat, lng, label);
    } catch {
      setPoint(target, lat, lng, `${lat.toFixed(5)}, ${lng.toFixed(5)}`);
    } finally {
      reverseBusy = false;
    }
  }

  function setPoint(target: PickTarget, lat: number, lng: number, label: string): void {
    if (target === 'from') {
      ui.navFromPoint = { lat, lng, name: label };
      ui.navFrom = label;
      if (toHits.length > 1) toHits = rankByProximity(toHits, lat, lng);
    } else {
      ui.navToPoint = { lat, lng, name: label };
      ui.navTo = label;
      if (fromHits.length > 1) fromHits = rankByProximity(fromHits, lat, lng);
    }
    ui.navRoutes = [];
    ui.navError = null;
    void planIfReady();
  }

  function startPick(target: PickTarget): void {
    if (picking === target) {
      mapPicker.cancel();
      return;
    }
    mapPicker.request(target);
    ui.toast('info', `请在地图上点击选择${target === 'from' ? '起点' : '终点'}（Esc 取消）`, 5000);
  }

  const PROFILES = [
    { id: 'driving', label: '驾车', icon: '🚗' },
    { id: 'walking', label: '步行', icon: '🚶' },
    { id: 'cycling', label: '骑行', icon: '🚲' },
  ] as const;

  /** 每种出行方式的合理默认匀速（km/h） */
  const DEFAULT_KMH: Record<string, number> = { driving: 40, walking: 5, cycling: 15 };

  function msgOf(e: unknown): string {
    return e instanceof Error ? e.message : String(e);
  }

  function fmtCoord(p: { lat: number; lng: number }): string {
    return `${p.lat.toFixed(5)}, ${p.lng.toFixed(5)}`;
  }

  // ── 地址搜索（防抖 400ms，交由后端限速到 1 次/秒）────────────────────────
  let fromTimer: number | null = null;
  let toTimer: number | null = null;

  function searchFrom(v: string): void {
    ui.navFrom = v;
    ui.navFromPoint = null;
    ui.navRoutes = [];
    ui.navError = null;
    if (fromTimer !== null) window.clearTimeout(fromTimer);
    if (v.trim().length < 2) {
      fromHits = [];
      showFromHits = false;
      return;
    }
    fromTimer = window.setTimeout(async () => {
      fromSearching = true;
      try {
        const hits = await api.geocode(v.trim());
        // 若终点已确定，按到终点的距离排序，避免选中同名异地
        fromHits = ui.navToPoint ? rankByProximity(hits, ui.navToPoint.lat, ui.navToPoint.lng) : hits;
        showFromHits = fromHits.length > 0;
      } catch (e) {
        ui.navError = `地址搜索失败：${msgOf(e)}`;
      } finally {
        fromSearching = false;
      }
    }, 400);
  }

  function searchTo(v: string): void {
    ui.navTo = v;
    ui.navToPoint = null;
    ui.navRoutes = [];
    ui.navError = null;
    if (toTimer !== null) window.clearTimeout(toTimer);
    if (v.trim().length < 2) {
      toHits = [];
      showToHits = false;
      return;
    }
    toTimer = window.setTimeout(async () => {
      toSearching = true;
      try {
        const hits = await api.geocode(v.trim());
        // 若起点已确定，按到起点的距离排序 —— 「国贸」有深圳/海口/北京多个同名点
        toHits = ui.navFromPoint ? rankByProximity(hits, ui.navFromPoint.lat, ui.navFromPoint.lng) : hits;
        showToHits = toHits.length > 0;
      } catch (e) {
        ui.navError = `地址搜索失败：${msgOf(e)}`;
      } finally {
        toSearching = false;
      }
    }, 400);
  }

  function pickFrom(hit: GeocodeHit): void {
    ui.navFromPoint = { lat: hit.lat, lng: hit.lng, name: hit.name };
    ui.navFrom = hit.name;
    showFromHits = false;
    // 起点选定后，用它的位置重排终点建议 —— 避免「国贸」选中深圳、
    // 「三里屯」选中安徽这种同名异地问题
    if (toHits.length > 1) toHits = rankByProximity(toHits, hit.lat, hit.lng);
    void planIfReady();
  }

  function pickTo(hit: GeocodeHit): void {
    ui.navToPoint = { lat: hit.lat, lng: hit.lng, name: hit.name };
    ui.navTo = hit.name;
    showToHits = false;
    if (fromHits.length > 1) fromHits = rankByProximity(fromHits, hit.lat, hit.lng);
    void planIfReady();
  }

  /**
   * 按到「锚点」的球面距离升序重排同名结果。
   *
   * Nominatim 对中文地名的排序与用户直觉不符（搜「国贸」第一条是深圳），
   * 而用户一旦确定了起点，终点几乎必然在合理半径内。这样把真正的目标推到首位。
   */
  function rankByProximity(hits: GeocodeHit[], anchorLat: number, anchorLng: number): GeocodeHit[] {
    const d = (h: GeocodeHit): number =>
      Math.hypot((h.lat - anchorLat) * 111.32, (h.lng - anchorLng) * 111.32 * Math.cos((anchorLat * Math.PI) / 180));
    return [...hits].sort((a, b) => d(a) - d(b));
  }

  /** 从 displayName 里取出城市名，用于下拉项右侧的消歧标签 */
  function cityOf(h: GeocodeHit): string {
    const parts = h.displayName.split(',').map((s) => s.trim());
    // 常见顺序：名称, 街道, 区, 市, 省, 国家
    for (let i = parts.length - 1; i >= 0; i--) {
      const p = parts[i];
      if (/(市|省|自治区|特别行政区|县|州)$/.test(p)) {
        // 优先返回「省 + 市」中的市
        if (/市$/.test(p)) return p;
      }
    }
    for (let i = parts.length - 1; i >= 0; i--) {
      if (/(市|省|自治区|特别行政区|县|州)$/.test(parts[i])) return parts[i];
    }
    return parts.length > 1 ? parts[parts.length - 2] : '';
  }

  /** 两点距离（km），用于在下拉里提示「距起点 3.2km」 */
  function kmFromAnchor(h: GeocodeHit, anchor: { lat: number; lng: number } | null): number | null {
    if (!anchor) return null;
    const dy = (h.lat - anchor.lat) * 111.32;
    const dx = (h.lng - anchor.lng) * 111.32 * Math.cos((anchor.lat * Math.PI) / 180);
    return Math.hypot(dx, dy);
  }

  /** 起终点都有坐标时自动规划（切换出行方式也会重新规划） */
  async function planIfReady(): Promise<void> {
    const a = ui.navFromPoint;
    const b = ui.navToPoint;
    if (!a || !b) return;
    await plan();
  }

  async function plan(): Promise<void> {
    const a = ui.navFromPoint;
    const b = ui.navToPoint;
    if (!a || !b) {
      ui.navError = '请先选择起点和终点';
      return;
    }
    ui.navBusy = true;
    ui.navError = null;
    try {
      const r = await api.planRoute({
        fromLat: a.lat,
        fromLng: a.lng,
        toLat: b.lat,
        toLng: b.lng,
        profile: ui.navProfile,
        alternatives: true,
        coord: 'wgs84',
      });
      ui.navRoutes = r.routes;
      ui.navSelected = 0;
      if (r.routes.length === 0) ui.navError = '没有找到可行路线';
      else {
        // 按出行方式给一个合理的匀速默认值
        ui.uniformSpeedKmh = DEFAULT_KMH[ui.navProfile] ?? 40;
      }
    } catch (e) {
      ui.navRoutes = [];
      ui.navError = msgOf(e);
    } finally {
      ui.navBusy = false;
    }
  }

  async function setProfile(p: 'driving' | 'walking' | 'cycling'): Promise<void> {
    ui.navProfile = p;
    ui.uniformSpeedKmh = DEFAULT_KMH[p] ?? 40;
    if (ui.navFromPoint && ui.navToPoint) await plan();
  }

  /** 把选中的规划路线变为可回放路线并立即开始模拟 */
  async function startSimulation(): Promise<void> {
    const route = ui.navRoutes[ui.navSelected] as NavRouteOption | undefined;
    if (!route) return;
    importing = true;
    ui.navError = null;
    try {
      const from = ui.navFromPoint?.name ?? '起点';
      const to = ui.navToPoint?.name ?? '终点';
      const res = await api.importNavRoute({
        name: `${from} → ${to}`,
        profile: ui.navProfile,
        coord: 'wgs84',
        points: route.points,
        // 导航按用户设定的速度匀速模拟；缓动让起步/停车不突兀
        uniformSpeed: true,
        speedKmh: ui.uniformSpeedKmh,
        rampSeconds: ui.uniformRamp ? 3 : 0,
      });
      // 刷新路线库并选中
      const { routes } = await api.listRoutes();
      ui.routes = routes;
      ui.activeRouteId = res.routeId;
      ui.multiplier = 1;
      await api.startPlayback({
        routeId: res.routeId,
        loop: 'none',
        multiplier: 1,
        device: ui.device,
      });
      ui.toast('ok', `开始模拟：${fmtDistance(route.distanceM)} / ${fmtDuration(route.durationSec)}`);
    } catch (e) {
      ui.navError = msgOf(e);
      ui.toast('err', msgOf(e));
    } finally {
      importing = false;
    }
  }

  function swap(): void {
    const f = ui.navFromPoint;
    const ft = ui.navFrom;
    ui.navFromPoint = ui.navToPoint;
    ui.navFrom = ui.navTo;
    ui.navToPoint = f;
    ui.navTo = ft;
    ui.navRoutes = [];
    if (ui.navFromPoint && ui.navToPoint) void plan();
  }

  const canPlan = $derived(!!ui.navFromPoint && !!ui.navToPoint && !ui.navBusy);
</script>

<div class="card nav-card">
  <div class="card-head">
    <span>导航模拟</span>
    <span class="pill accent" style="font-size:9.5px">免 key</span>
  </div>

  <div class="card-body col" style="gap:9px">
    <div class="profiles" role="group" aria-label="出行方式">
      {#each PROFILES as p (p.id)}
        <button
          type="button"
          class="prof"
          class:active={ui.navProfile === p.id}
          onclick={() => setProfile(p.id)}
          title={p.label}
        >
          <span class="ico">{p.icon}</span>{p.label}
        </button>
      {/each}
    </div>

    <!-- 起点 -->
    <div class="addr">
      <span class="marker from" aria-hidden="true"></span>
      <input
        class="field"
        placeholder="起点地址，或点右侧按钮在地图上选"
        value={ui.navFrom}
        oninput={(e) => searchFrom(e.currentTarget.value)}
        onfocus={() => (showFromHits = fromHits.length > 0)}
        onblur={() => window.setTimeout(() => (showFromHits = false), 180)}
        aria-label="起点地址"
      />
      <button
        type="button"
        class="pick"
        class:active={picking === 'from'}
        onclick={() => startPick('from')}
        title={picking === 'from' ? '正在选点，去地图上点击（Esc 取消）' : '在地图上选起点'}
        aria-label="在地图上选起点"
      >
        {picking === 'from' ? '✕' : '📍'}
      </button>
      {#if fromSearching}<span class="spin" aria-label="搜索中"></span>{/if}
      {#if showFromHits}
        <ul class="hits">
          {#each fromHits as h (h.lat + ',' + h.lng)}
            <li>
              <button type="button" onmousedown={() => pickFrom(h)}>
                <span class="hit-line">
                  <b>{h.name}</b>
                  {#if cityOf(h)}<em class="city">{cityOf(h)}</em>{/if}
                  {#if kmFromAnchor(h, ui.navToPoint) !== null}
                    <span class="dist mono">{kmFromAnchor(h, ui.navToPoint)!.toFixed(0)}km</span>
                  {/if}
                </span>
                <small>{h.displayName}</small>
              </button>
            </li>
          {/each}
        </ul>
      {/if}
    </div>

    <button type="button" class="swap" onclick={swap} title="交换起终点" aria-label="交换起终点">⇅</button>

    <!-- 终点 -->
    <div class="addr">
      <span class="marker to" aria-hidden="true"></span>
      <input
        class="field"
        placeholder="终点地址，或点右侧按钮在地图上选"
        value={ui.navTo}
        oninput={(e) => searchTo(e.currentTarget.value)}
        onfocus={() => (showToHits = toHits.length > 0)}
        onblur={() => window.setTimeout(() => (showToHits = false), 180)}
        aria-label="终点地址"
      />
      <button
        type="button"
        class="pick"
        class:active={picking === 'to'}
        onclick={() => startPick('to')}
        title={picking === 'to' ? '正在选点，去地图上点击（Esc 取消）' : '在地图上选终点'}
        aria-label="在地图上选终点"
      >
        {picking === 'to' ? '✕' : '📍'}
      </button>
      {#if toSearching}<span class="spin" aria-label="搜索中"></span>{/if}
      {#if showToHits}
        <ul class="hits">
          {#each toHits as h (h.lat + ',' + h.lng)}
            <li>
              <button type="button" onmousedown={() => pickTo(h)}>
                <span class="hit-line">
                  <b>{h.name}</b>
                  {#if cityOf(h)}<em class="city">{cityOf(h)}</em>{/if}
                  {#if kmFromAnchor(h, ui.navFromPoint) !== null}
                    <span class="dist mono">{kmFromAnchor(h, ui.navFromPoint)!.toFixed(0)}km</span>
                  {/if}
                </span>
                <small>{h.displayName}</small>
              </button>
            </li>
          {/each}
        </ul>
      {/if}
    </div>

    {#if ui.navFromPoint && ui.navToPoint}
      <div class="picked mono">
        <span title="起点">{fmtCoord(ui.navFromPoint)}</span>
        <span class="arrow">→</span>
        <span title="终点">{fmtCoord(ui.navToPoint)}</span>
      </div>
    {/if}

    <!-- 选点状态提示 -->
    {#if picking}
      <div class="pick-tip">
        <span class="dot-pulse" aria-hidden="true"></span>
        正在地图上选{picking === 'from' ? '起点' : '终点'} —— 点击地图任意位置，Esc 取消
      </div>
    {/if}

    <!-- 路名反查结果：让用户确认「点到的确实是这条街」 -->
    {#if reverseBusy}
      <div class="rev-line"><span class="spin sm"></span>正在解析路名…</div>
    {:else if reverseInfo}
      <div class="rev">
        <div class="rev-row">
          <span class="rev-lab">路名</span>
          <span class="rev-val">
            {reverseInfo.street
              ? reverseInfo.street + (reverseInfo.streetNumber ? reverseInfo.streetNumber : '')
              : reverseInfo.poi || '（未命名的位置）'}
          </span>
          <span class="pill {reverseInfo.source === 'baidu' ? 'accent' : ''}" style="font-size:9px">
            {reverseInfo.source === 'baidu' ? '百度·门牌级' : 'OSM·路名级'}
          </span>
        </div>
        {#if reverseInfo.formatted}
          <div class="rev-full">{reverseInfo.formatted}</div>
        {/if}
      </div>
    {/if}

    <button
      type="button"
      class="btn primary"
      disabled={!canPlan}
      onclick={() => void plan()}
    >
      {ui.navBusy ? '规划中…' : ui.navRoutes.length > 0 ? '重新规划' : '规划路线'}
    </button>

    {#if ui.navError}
      <p class="err">{ui.navError}</p>
    {/if}

    {#if ui.navRoutes.length > 0}
      <div class="col" style="gap:6px">
        <span class="lab">规划方案（{ui.navRoutes.length}）</span>
        <ul class="routes">
          {#each ui.navRoutes as r, i (r.id)}
            <li>
              <button
                type="button"
                class="route"
                class:sel={i === ui.navSelected}
                onclick={() => (ui.navSelected = i)}
              >
                <span class="r-main">
                  <b class="mono">{fmtDistance(r.distanceM)}</b>
                  <span class="r-dur mono">{fmtDuration(r.durationSec)}</span>
                </span>
                <span class="r-sub">{r.summary || '常规路线'}</span>
              </button>
            </li>
          {/each}
        </ul>
      </div>

      <div class="row" style="gap:7px;align-items:flex-end">
        <label class="col" style="gap:4px;flex:1">
          <span class="lab">模拟速度 (km/h)</span>
          <input
            class="field mono"
            type="number"
            min="1"
            max="200"
            step="1"
            value={ui.uniformSpeedKmh}
            oninput={(e) => (ui.uniformSpeedKmh = Math.max(1, Math.min(200, Number(e.currentTarget.value) || 1)))}
          />
        </label>
        <label class="chk" title="按真实道路长度 ÷ 设定速度 计算时长">
          <input type="checkbox" bind:checked={ui.uniformRamp} />
          缓动
        </label>
      </div>

      <button
        type="button"
        class="btn primary"
        disabled={importing}
        onclick={() => void startSimulation()}
      >
        {importing ? '导入中…' : '按此路线开始模拟'}
      </button>

      <p class="hint">
        路程为真实道路长度（OSRM 路网），时长 = 路程 ÷ 设定速度。切换出行方式会重新规划。
      </p>
    {/if}
  </div>
</div>

<style>
  .nav-card {
    position: relative;
  }
  .profiles {
    display: grid;
    grid-template-columns: repeat(3, 1fr);
    gap: 5px;
  }
  .prof {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 4px;
    padding: 5px 4px;
    border-radius: 7px;
    border: 1px solid var(--border);
    background: var(--bg-elev);
    color: var(--text-dim);
    font-size: 11.5px;
    transition: all 0.13s;
  }
  .prof:hover {
    border-color: #354052;
    color: var(--text);
  }
  .prof.active {
    background: #082027;
    border-color: #14505c;
    color: var(--accent);
    font-weight: 650;
  }
  .ico {
    font-size: 12px;
  }

  .addr {
    position: relative;
  }
  .addr .field {
    padding-left: 26px;
    padding-right: 30px;
  }
  .pick {
    position: absolute;
    right: 4px;
    top: 50%;
    transform: translateY(-50%);
    width: 24px;
    height: 24px;
    display: flex;
    align-items: center;
    justify-content: center;
    border-radius: 5px;
    font-size: 12px;
    color: var(--text-mute);
    transition: all 0.12s;
  }
  .pick:hover {
    background: var(--bg-elev);
    color: var(--accent);
  }
  .pick.active {
    background: #082027;
    color: var(--accent);
    box-shadow: 0 0 0 1px #14505c inset;
  }
  .spin.sm {
    position: static;
    display: inline-block;
    width: 9px;
    height: 9px;
    margin: 0;
  }
  .pick-tip {
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 6px 8px;
    border-radius: var(--radius-sm);
    background: #082027;
    border: 1px solid #14505c;
    color: var(--accent);
    font-size: 10.5px;
    line-height: 1.35;
  }
  .dot-pulse {
    width: 6px;
    height: 6px;
    border-radius: 50%;
    background: var(--accent);
    flex: none;
    animation: pulse 1.2s ease-in-out infinite;
  }
  @keyframes pulse {
    0%,
    100% {
      opacity: 0.35;
      transform: scale(0.8);
    }
    50% {
      opacity: 1;
      transform: scale(1.25);
    }
  }
  .rev-line {
    display: flex;
    align-items: center;
    gap: 6px;
    font-size: 10.5px;
    color: var(--text-mute);
  }
  .rev {
    display: flex;
    flex-direction: column;
    gap: 3px;
    padding: 6px 8px;
    border-radius: var(--radius-sm);
    background: #0d1117;
    border: 1px solid var(--border-soft);
  }
  .rev-row {
    display: flex;
    align-items: center;
    gap: 6px;
  }
  .rev-lab {
    font-size: 9.5px;
    color: var(--text-mute);
    letter-spacing: 0.05em;
    flex: none;
  }
  .rev-val {
    font-size: 12px;
    font-weight: 650;
    color: var(--text);
    flex: 1;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .rev-full {
    font-size: 10px;
    color: var(--text-mute);
    line-height: 1.35;
    word-break: break-all;
  }
  .marker {
    position: absolute;
    left: 9px;
    top: 50%;
    transform: translateY(-50%);
    width: 7px;
    height: 7px;
    border-radius: 50%;
    pointer-events: none;
  }
  .marker.from {
    background: var(--ok);
    box-shadow: 0 0 0 3px rgba(52, 211, 153, 0.18);
  }
  .marker.to {
    background: var(--err);
    box-shadow: 0 0 0 3px rgba(248, 113, 113, 0.18);
  }
  .spin {
    position: absolute;
    right: 8px;
    top: 50%;
    width: 10px;
    height: 10px;
    margin-top: -5px;
    border: 1.5px solid var(--border);
    border-top-color: var(--accent);
    border-radius: 50%;
    animation: rot 0.7s linear infinite;
  }
  @keyframes rot {
    to {
      transform: rotate(360deg);
    }
  }

  .hits {
    position: absolute;
    z-index: 30;
    left: 0;
    right: 0;
    top: calc(100% + 3px);
    margin: 0;
    padding: 3px;
    list-style: none;
    background: var(--bg-panel-2);
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    box-shadow: var(--shadow);
    max-height: 220px;
    overflow: auto;
  }
  .hits button {
    display: block;
    width: 100%;
    text-align: left;
    padding: 5px 7px;
    border-radius: 5px;
    color: var(--text-dim);
  }
  .hits button:hover {
    background: var(--bg-elev);
    color: var(--text);
  }
  .hits b {
    display: block;
    font-size: 12px;
    color: var(--text);
  }
  .hit-line {
    display: flex;
    align-items: baseline;
    gap: 5px;
  }
  .hit-line em.city {
    font-style: normal;
    font-size: 10px;
    padding: 0 4px;
    border-radius: 3px;
    background: #1b2230;
    color: var(--accent);
    flex: none;
  }
  .hit-line span.dist {
    font-size: 9.5px;
    color: var(--text-mute);
    margin-left: auto;
    flex: none;
  }
  .hits small {
    display: block;
    font-size: 10.5px;
    color: var(--text-mute);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .swap {
    align-self: center;
    width: 100%;
    height: 16px;
    line-height: 14px;
    font-size: 12px;
    color: var(--text-mute);
    border-radius: 5px;
  }
  .swap:hover {
    background: var(--bg-elev);
    color: var(--accent);
  }

  .picked {
    display: flex;
    align-items: center;
    gap: 6px;
    font-size: 10px;
    color: var(--text-mute);
    padding: 0 2px;
  }
  .picked .arrow {
    color: var(--accent);
  }

  .lab {
    font-size: 10px;
    font-weight: 650;
    letter-spacing: 0.04em;
    text-transform: uppercase;
    color: var(--text-mute);
  }

  .routes {
    margin: 0;
    padding: 0;
    list-style: none;
    display: flex;
    flex-direction: column;
    gap: 4px;
    max-height: 190px;
    overflow: auto;
  }
  .route {
    display: block;
    width: 100%;
    text-align: left;
    padding: 6px 8px;
    border-radius: 7px;
    border: 1px solid var(--border-soft);
    background: #0d1117;
    transition: all 0.12s;
  }
  .route:hover {
    border-color: #354052;
  }
  .route.sel {
    border-color: #14505c;
    background: #082027;
    box-shadow: inset 2px 0 0 var(--accent);
  }
  .r-main {
    display: flex;
    justify-content: space-between;
    align-items: baseline;
    gap: 8px;
  }
  .r-main b {
    font-size: 12.5px;
    color: var(--text);
  }
  .r-dur {
    font-size: 11px;
    color: var(--accent);
  }
  .r-sub {
    display: block;
    font-size: 10.5px;
    color: var(--text-mute);
    margin-top: 1px;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .chk {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    font-size: 11px;
    color: var(--text-dim);
    white-space: nowrap;
    padding-bottom: 7px;
    cursor: pointer;
  }

  .err {
    margin: 0;
    font-size: 11px;
    color: var(--err);
    word-break: break-word;
  }
  .hint {
    margin: 0;
    font-size: 10.5px;
    color: var(--text-mute);
    line-height: 1.4;
  }
</style>
