<script lang="ts">
  /**
   * 顶栏：品牌 / 连接 / 瓦片源 / 坐标系 / 活速读数 / 设备。
   *
   * 只读 ui（低频桥），不接触 live.location —— 速度读数已是 10Hz 采样。
   */
  import { PROVIDERS, findProvider, isUnreliable, reliabilityBadge } from '../lib/map/tileProviders.ts';
  import { probeProvider, type TileProbeResult } from '../lib/map/tileProbe.ts';
  import { mapRef } from '../lib/state/mapRef.ts';
  import { api } from '../lib/net/api.ts';
  import { ui } from '../lib/state/ui.svelte.ts';
  import { fmtSpeed } from '../lib/format.ts';
  import type { CoordSystem } from '../lib/geo/transform.ts';

  const COORDS: { id: CoordSystem; label: string }[] = [
    { id: 'wgs84', label: 'WGS-84 真值' },
    { id: 'gcj02', label: 'GCJ-02 火星' },
    { id: 'bd09', label: 'BD-09 百度' },
  ];

  const provider = $derived(findProvider(ui.tileId));
  const speedText = $derived(fmtSpeed(ui.readout.speedMps, ui.speedUnit));

  /**
   * 已经提示过的 provider id（本次会话）。
   * 同一个失效源只提醒一次：用户可能就是想自己确认一下，
   * 反复弹同一个 toast 会盖住地图、也像程序出了故障。
   */
  let warnedProviders = $state<Set<string>>(new Set());

  function onProvider(id: string): void {
    ui.tileId = id;
    probeText = null; // 换源后清掉上一次的探测结论
    const p = findProvider(id);
    if (p.needsKey && !ui.tiandituKey) {
      ui.toast('warn', '该瓦片源需要 key，请在左侧输入框填入后回车');
      return;
    }
    void warnIfBroken(id);
  }

  /**
   * 手动换源后的后台体检。
   *
   * 为什么必须做：像 CARTO 这样的源返回 HTTP 200 + 一张空白占位图，
   * Leaflet 不会触发 tileerror，地图只是变成一块纯色 —— 用户完全无从知晓
   * 是"地图没加载"还是"这片区域本来就是这样"。
   *
   * 这里的策略是**只提示不强制切换**：尊重用户的选择权，但把事实说清楚，
   * 并在 toast 里给出可一键切到可用源的操作。
   */
  async function warnIfBroken(id: string): Promise<void> {
    const p = findProvider(id);
    try {
      const ctrl = mapRef.current;
      const r: TileProbeResult = ctrl
        ? await ctrl.probeProvider(id, p.needsKey ? ui.tiandituKey.trim() : '')
        : await probeProvider(id, { key: p.needsKey ? ui.tiandituKey.trim() : '' });
      // 用户可能在探测期间又换了源，此时结论已过期
      if (ui.tileId !== id) return;
      probeOk = r.ok;
      if (r.ok) {
        probeText = null;
        return;
      }

      probeText = `✗ ${r.reason === 'placeholder' ? '返回空白占位图' : r.detail}`;
      // 同一个源只提醒一次，避免重复弹窗盖住地图
      if (warnedProviders.has(id)) return;
      warnedProviders = new Set(warnedProviders).add(id);

      const fb = p.fallbackId ? findProvider(p.fallbackId) : null;
      ui.toast(
        'warn',
        `${p.label} 当前不可用（${r.reason === 'placeholder' ? '返回空白占位图' : r.detail}）` +
          (fb ? `。可切换到 ${fb.label}` : ''),
        9000,
        fb ? { label: `切到 ${fb.label}`, run: () => onProvider(fb.id) } : undefined,
      );
    } catch {
      /* 体检失败本身不打扰用户 —— 可能只是网络抖动 */
    }
  }

  // ── 瓦片源探测 ────────────────────────────────────────────────────────────
  /** null = 未探测；字符串 = 结论文本 */
  let probeText = $state<string | null>(null);
  let probeOk = $state(false);
  let probing = $state(false);

  async function runProbe(): Promise<void> {
    const id = ui.tileId;
    const key = findProvider(id).needsKey ? ui.tiandituKey.trim() : '';
    probing = true;
    probeText = '检测中…';
    try {
      // 优先走 MapController（与地图同一套 URL 规则）；地图未就绪时退回直接探测
      const ctrl = mapRef.current;
      const result: TileProbeResult = ctrl
        ? await ctrl.probeProvider(id, key)
        : await probeProvider(id, { key });
      probeOk = result.ok;
      probeText = result.ok
        ? `✓ 正常${result.colors !== null ? `（${result.colors} 色）` : ''}`
        : `✗ ${result.reason === 'placeholder' ? '返回空白占位图' : result.detail}`;
      if (!result.ok) ui.toast('warn', `${findProvider(id).label}：${result.detail}`, 6000);
    } catch (e) {
      probeOk = false;
      probeText = `✗ ${msgOf(e)}`;
    } finally {
      probing = false;
    }
  }

  function onKey(v: string): void {
    const trimmed = v.trim();
    ui.tiandituKey = trimmed;
    try {
      if (trimmed) localStorage.setItem('mgps.tiandituKey', trimmed);
      else localStorage.removeItem('mgps.tiandituKey');
    } catch {
      ui.toast('warn', 'localStorage 不可用，key 仅在本次会话生效');
    }
    if (trimmed && findProvider(ui.tileId).needsKey) ui.toast('ok', '天地图 key 已应用');
  }

  function msgOf(e: unknown): string {
    return e instanceof Error ? e.message : String(e);
  }

  let creating = $state(false);

  async function addDevice(): Promise<void> {
    const id = window.prompt('新设备 ID（字母/数字/_/-）', `dev_${Math.random().toString(36).slice(2, 6)}`);
    if (!id) return;
    const name = window.prompt('设备名称', id) || id;
    creating = true;
    try {
      await api.createDevice({ id: id.trim(), name });
      const devices = await api.listDevices();
      ui.devices = devices.map((d) => ({ id: d.id, name: d.name }));
      // 切到新设备：App 的 device $effect 会重建 WS 并拉取该设备的当前位置
      ui.device = id.trim();
      ui.toast('ok', `已创建设备 ${id}`);
    } catch (e) {
      ui.toast('err', msgOf(e));
    } finally {
      creating = false;
    }
  }
</script>

<div class="brand">
  <span class="glyph" aria-hidden="true">◈</span>
  <span class="name">MockGPS</span>
  <span class="sub">locator</span>
</div>

<span class="pill" class:ok={ui.connected} class:err={!ui.connected} title={ui.connected ? 'WebSocket 已连接' : 'WebSocket 断开，正在重连'}>
  <span class="dot"></span>{ui.connected ? '已连接' : '连接中'}
</span>

<div class="spacer"></div>

<label class="tb-lab" for="tb-tile">瓦片源</label>
<div class="tb-tile-group">
  <select id="tb-tile" class="field tb-sel" value={ui.tileId} onchange={(e) => onProvider(e.currentTarget.value)}>
    {#each PROVIDERS as p (p.id)}
      <option value={p.id}>{p.label}</option>
    {/each}
  </select>

  {#if isUnreliable(provider)}
    <span
      class="tb-badge {provider.reliability}"
      title={provider.reliabilityNote}
      aria-label={provider.reliabilityNote}
    >
      {reliabilityBadge(provider)}
    </span>
  {/if}

  <button
    type="button"
    class="btn sm ghost tb-probe"
    title="请求两个相距很远的瓦片并比对内容，检测该源是否返回真实地图"
    disabled={probing}
    onclick={runProbe}
  >
    {probing ? '检测…' : '检测'}
  </button>
</div>

{#if probeText}
  <span class="tb-probe-result {probeOk ? 'ok' : 'bad'}" role="status" title={provider.reliabilityNote}>
    {probeText}
  </span>
{/if}

{#if provider.needsKey}
  <!-- 只在 change（失焦/回车）时应用：每次按键都重设瓦片源会疯狂重建图层 -->
  <input
    class="field tb-key"
    type="text"
    placeholder="天地图 tk（回车应用）"
    title="填写后按回车或失焦生效，保存在 localStorage"
    aria-label="天地图访问密钥"
    value={ui.tiandituKey}
    onchange={(e) => onKey(e.currentTarget.value)}
  />
{/if}

<label class="tb-lab" for="tb-coord">坐标系</label>
<select
  id="tb-coord"
  class="field tb-sel"
  value={ui.coord}
  onchange={(e) => (ui.coord = e.currentTarget.value as CoordSystem)}
>
  {#each COORDS as c (c.id)}
    <option value={c.id}>{c.label}</option>
  {/each}
</select>

<span class="tb-sep" aria-hidden="true"></span>

<div class="tb-speed mono" title="当前实时速度">
  {speedText}
  {#if provider.crs === 'gcj02'}
    <small title="高德瓦片为 GCJ-02，地图已自动投影">GCJ</small>
  {/if}
</div>

<span class="tb-sep" aria-hidden="true"></span>

<label class="tb-lab" for="tb-device">设备</label>
<select
  id="tb-device"
  class="field tb-device"
  value={ui.device}
  onchange={(e) => (ui.device = e.currentTarget.value)}
>
  {#each ui.devices as d (d.id)}
    <option value={d.id}>{d.name}</option>
  {/each}
</select>

<button type="button" class="btn sm ghost" title="新建虚拟设备" aria-label="新建虚拟设备" disabled={creating} onclick={addDevice}>
  +
</button>

<style>
  .tb-lab {
    font-size: 10.5px;
    font-weight: 600;
    letter-spacing: 0.05em;
    text-transform: uppercase;
    color: var(--text-mute);
    flex: none;
  }

  /* 下拉框 + 徽标 + 检测按钮 视为一个整体，避免被顶栏的 flex 规则拆散 */
  .tb-tile-group {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    flex: none;
  }

  .tb-badge {
    display: inline-flex;
    align-items: center;
    height: 20px;
    padding: 0 6px;
    border-radius: 999px;
    font-size: 10px;
    font-weight: 650;
    letter-spacing: 0.02em;
    white-space: nowrap;
    cursor: help;
    border: 1px solid var(--border);
    background: #1b2230;
    color: var(--text-dim);
  }
  .tb-badge.flaky {
    color: var(--warn);
    border-color: #584316;
    background: #241d0a;
  }
  .tb-badge.cn-only {
    color: var(--violet);
    border-color: #3b3160;
    background: #1b1630;
  }
  .tb-badge.needs-key {
    color: var(--accent);
    border-color: #14505c;
    background: #082027;
  }

  .tb-probe {
    padding: 3px 7px;
    font-size: 11px;
    height: 26px;
  }

  .tb-probe-result {
    font-size: 11px;
    font-weight: 600;
    white-space: nowrap;
    flex: none;
  }
  .tb-probe-result.ok {
    color: var(--ok);
  }
  .tb-probe-result.bad {
    color: var(--err);
  }
</style>
