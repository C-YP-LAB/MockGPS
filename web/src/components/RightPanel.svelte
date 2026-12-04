<script lang="ts">
  /**
   * 右侧：Excel 导入向导 + 路线库 + 回放控制 + 录制。
   *
   * 导入分两步：
   *  1) POST /routes/preview —— 只拿表头/前 20 行/自动列映射，让用户校正；
   *  2) POST /routes/import —— 带 columns 正式入库，随后立即起播。
   * 两步都用 multipart（服务端解析，前端不碰 xlsx 二进制）。
   */
  import { onDestroy, onMount } from 'svelte';
  import { api, type ImportResult, type PreviewResult, type RouteSummary } from '../lib/net/api.ts';
  import { ui } from '../lib/state/ui.svelte.ts';
  import { fmtBytes, fmtDistance, fmtDuration } from '../lib/format.ts';
  import type { CoordSystem } from '../lib/geo/transform.ts';
  import UrlHelp from './UrlHelp.svelte';

  type ColumnKey = 'lat' | 'lng' | 'time' | 'speed' | 'alt';

  const COLUMN_KEYS: { key: ColumnKey; label: string; required: boolean }[] = [
    { key: 'lat', label: '纬度', required: true },
    { key: 'lng', label: '经度', required: true },
    { key: 'time', label: '时间', required: false },
    { key: 'speed', label: '速度', required: false },
    { key: 'alt', label: '海拔', required: false },
  ];

  const COORDS: { id: CoordSystem; label: string }[] = [
    { id: 'wgs84', label: 'WGS-84' },
    { id: 'gcj02', label: 'GCJ-02' },
    { id: 'bd09', label: 'BD-09' },
  ];

  const LOOPS = [
    { id: 'none', label: '单次' },
    { id: 'loop', label: '循环' },
    { id: 'pingpong', label: '往返' },
  ];

  const SEEK_DEBOUNCE_MS = 180;

  let dragging = $state(false);
  let fileInput: HTMLInputElement | undefined = $state();
  let lastImport = $state<ImportResult | null>(null);
  let previewing = $state(false);
  let importing = $state(false);

  // 预览表可用的列数 = 表头与所有数据行的最大长度
  const colCount = $derived.by(() => {
    const p = ui.importPreview;
    if (!p) return 0;
    let n = p.header.length;
    for (const r of p.rows) n = Math.max(n, r.length);
    return n;
  });

  /**
   * 列选择器与表头共用同一套标签：服务端返回的 header 可能比数据行短，
   * 因此按 colCount 补齐成「第 N 列」，保证下拉项的索引与数据行一致。
   */
  const columnLabels = $derived.by(() => {
    const p = ui.importPreview;
    if (!p) return [] as string[];
    const labels: string[] = [];
    for (let i = 0; i < colCount; i++) {
      const h = p.header[i]?.trim();
      labels.push(h ? h : `第 ${i + 1} 列`);
    }
    return labels;
  });

  const mappedSet = $derived.by(() => {
    const set = new Set<number>();
    const c = ui.importColumns;
    if (!c) return set;
    for (const k of COLUMN_KEYS) {
      const idx = c[k.key];
      if (typeof idx === 'number') set.add(idx);
    }
    return set;
  });

  const canImport = $derived(
    !!ui.importFile &&
      !!ui.importColumns &&
      Number.isInteger(ui.importColumns.lat) &&
      Number.isInteger(ui.importColumns.lng) &&
      ui.importColumns.lat !== ui.importColumns.lng,
  );

  const rowErrors = $derived(lastImport?.errors ?? []);
  const activeRoute = $derived(ui.routes.find((r) => r.id === ui.activeRouteId) ?? null);

  function msgOf(e: unknown): string {
    return e instanceof Error ? e.message : String(e);
  }

  function isAccepted(file: File): boolean {
    const n = file.name.toLowerCase();
    return n.endsWith('.xlsx') || n.endsWith('.csv');
  }

  // ── 文件选择 / 拖放 ───────────────────────────────────────────────────────
  async function pickFile(file: File): Promise<void> {
    if (!isAccepted(file)) {
      ui.toast('warn', '只支持 .xlsx / .csv（.xls 请另存为 .xlsx）');
      return;
    }
    ui.importFile = file;
    ui.importOpen = true;
    ui.importPreview = null;
    ui.importColumns = null;
    lastImport = null;
    await runPreview(file);
  }

  async function runPreview(file: File, sheet?: string): Promise<void> {
    previewing = true;
    try {
      const p: PreviewResult = await api.previewFile(file, sheet);
      ui.importPreview = p;
      ui.importHeaderRow = p.headerRow;
      ui.importColumns = p.mapping ? { ...p.mapping } : { lat: 0, lng: 1 };
      if (p.sheetNames.length > 1) ui.toast('info', `工作表 ${p.sheet}，共 ${p.sheetNames.length} 个`);
      if (p.headerRow < 0) ui.toast('warn', '未识别到表头，已回退为「第 1 列纬度、第 2 列经度」');
    } catch (e) {
      ui.importPreview = null;
      ui.importColumns = null;
      ui.toast('err', msgOf(e));
    } finally {
      previewing = false;
    }
  }

  function onFileChange(e: Event): void {
    const input = e.currentTarget as HTMLInputElement;
    const file = input.files?.[0];
    input.value = ''; // 允许重复选择同一文件
    if (file) void pickFile(file);
  }

  function onDrop(e: DragEvent): void {
    e.preventDefault();
    dragging = false;
    const file = e.dataTransfer?.files?.[0];
    if (file) void pickFile(file);
  }

  function onDragOver(e: DragEvent): void {
    e.preventDefault();
    dragging = true;
  }

  function closeWizard(): void {
    ui.importOpen = false;
    ui.importFile = null;
    ui.importPreview = null;
    ui.importColumns = null;
    lastImport = null;
  }

  function setColumn(key: ColumnKey, raw: string): void {
    const base = ui.importColumns ?? { lat: 0, lng: 1 };
    const required = COLUMN_KEYS.find((c) => c.key === key)?.required ?? false;

    // 显式重建对象：直接 delete 联合 Key 会破坏必填字段的类型约束
    const next: NonNullable<typeof ui.importColumns> = { lat: base.lat, lng: base.lng };
    if (base.time !== undefined) next.time = base.time;
    if (base.speed !== undefined) next.speed = base.speed;
    if (base.alt !== undefined) next.alt = base.alt;

    const idx = Number(raw);
    if (raw === '' && !required) {
      // 可选列选回「不使用」：保持未设置，避免给服务端传无效索引
    } else if (Number.isInteger(idx) && idx >= 0) {
      next[key] = idx;
    }
    ui.importColumns = next;
  }

  async function reloadRoutes(): Promise<RouteSummary[]> {
    const { routes } = await api.listRoutes();
    ui.routes = routes;
    return routes;
  }

  async function doImport(): Promise<void> {
    if (!ui.importFile || !ui.importColumns) return;
    importing = true;
    ui.busy = true;
    try {
      const res = await api.importFile({
        file: ui.importFile,
        coord: ui.importCoord,
        columns: { ...ui.importColumns },
        // 必须把预览阶段确认过的表头行与工作表一起发回去：否则服务端会
        // 重新自动探测，可能得出与用户在预览表里看到的不一致的结果。
        headerRow: ui.importHeaderRow >= 0 ? ui.importHeaderRow : undefined,
        sheet: ui.importPreview?.sheet,
      });
      lastImport = res;
      ui.toast(
        res.skipped > 0 ? 'warn' : 'ok',
        `导入 ${res.points} 点${res.skipped ? `，跳过 ${res.skipped} 行` : ''} · ${fmtDistance(res.distanceM)}`,
      );

      await reloadRoutes();
      ui.activeRouteId = res.routeId;
      ui.importOpen = false;

      await api.startPlayback({
        routeId: res.routeId,
        loop: ui.playback.loop,
        multiplier: ui.multiplier,
        device: ui.device,
      });
      ui.toast('ok', `开始回放「${res.name}」`);
    } catch (e) {
      ui.toast('err', msgOf(e));
    } finally {
      importing = false;
      ui.busy = false;
    }
  }

  // ── 路线 ──────────────────────────────────────────────────────────────────
  /**
   * 点击路线 = 加载并在图上适配视野（MapView 监听 activeRouteId 完成实际加载），
   * 不自动起播 —— 起播是「导入并回放」与回放条的职责，避免误触把别人的定位改掉。
   */
  function selectRoute(r: RouteSummary): void {
    ui.activeRouteId = r.id;
  }

  async function deleteRoute(r: RouteSummary): Promise<void> {
    if (!window.confirm(`删除路线「${r.name}」？此操作不可撤销。`)) return;
    try {
      await api.deleteRoute(r.id);
      if (ui.activeRouteId === r.id) ui.activeRouteId = null;
      await reloadRoutes();
      ui.toast('ok', `已删除「${r.name}」`);
    } catch (e) {
      ui.toast('err', msgOf(e));
    }
  }

  async function refreshRoutes(): Promise<void> {
    try {
      await reloadRoutes();
    } catch (e) {
      ui.toast('err', msgOf(e));
    }
  }

  // ── 回放 ──────────────────────────────────────────────────────────────────
  async function play(): Promise<void> {
    try {
      if (ui.playback.status === 'playing') return;
      if (ui.playback.status === 'paused') {
        await api.resume(ui.device);
        return;
      }
      if (!ui.activeRouteId) {
        ui.toast('warn', '先在下方选择一条路线');
        return;
      }
      await api.startPlayback({
        routeId: ui.activeRouteId,
        loop: ui.playback.loop,
        multiplier: ui.multiplier,
        startAt: ui.playback.status === 'ended' ? 0 : ui.playback.t,
        device: ui.device,
      });
    } catch (e) {
      ui.toast('err', msgOf(e));
    }
  }

  async function pause(): Promise<void> {
    try {
      await api.pause(ui.device);
    } catch (e) {
      ui.toast('err', msgOf(e));
    }
  }

  async function stop(): Promise<void> {
    try {
      await api.stop(ui.device);
    } catch (e) {
      ui.toast('err', msgOf(e));
    }
  }

  async function setLoop(loop: string): Promise<void> {
    try {
      await api.setLoop(loop, ui.device);
      ui.playback.loop = loop;
    } catch (e) {
      ui.toast('err', msgOf(e));
    }
  }

  // 跳转：拖动期间只更新本地草稿，停止后才发请求
  let seekDraft = $state<number | null>(null);
  let seekTimer: number | null = null;

  const seekValue = $derived(seekDraft ?? ui.playback.progress);
  const seekTime = $derived(
    fmtDuration((seekDraft === null ? ui.playback.t : seekDraft * ui.playback.totalDuration)),
  );
  const totalTime = $derived(fmtDuration(ui.playback.totalDuration));

  async function commitSeek(progress: number): Promise<void> {
    const total = ui.playback.totalDuration;
    if (total <= 0) return;
    try {
      await api.seek(Math.round(progress * total * 100) / 100, ui.device);
    } catch (e) {
      ui.toast('err', msgOf(e));
    }
  }

  function onSeekInput(e: Event): void {
    const p = Number((e.currentTarget as HTMLInputElement).value);
    seekDraft = p;
    if (seekTimer !== null) window.clearTimeout(seekTimer);
    seekTimer = window.setTimeout(() => {
      seekTimer = null;
      void commitSeek(p);
    }, SEEK_DEBOUNCE_MS);
  }

  function onSeekCommit(e: Event): void {
    const p = Number((e.currentTarget as HTMLInputElement).value);
    if (seekTimer !== null) {
      window.clearTimeout(seekTimer);
      seekTimer = null;
    }
    void commitSeek(p);
    // 放开后交给服务端回推的 progress 接管
    window.setTimeout(() => (seekDraft = null), 240);
  }

  // ── 录制 ──────────────────────────────────────────────────────────────────
  async function toggleRecording(): Promise<void> {
    try {
      if (ui.recording) {
        const res = await api.recordingStop(ui.device);
        ui.recording = false;
        await refreshRecordingState();
        ui.toast('ok', `录制结束，共 ${res.count} 个采样点，可点「回放这段录制」`);
      } else {
        await api.recordingStart(ui.device);
        ui.recording = true;
        ui.toast('info', '开始录制当前轨迹');
      }
    } catch (e) {
      ui.toast('err', msgOf(e));
    }
  }

  const exportUrl = $derived(api.recordingExportUrl(ui.device, ui.coord));

  // ── 录制回放（问题②：解决几千 km/h）──────────────────────────────────────
  let converting = $state(false);
  let hasRecording = $state(false);

  /** 录制结束后刷新一次，用来决定「回放」按钮是否可用 */
  async function refreshRecordingState(): Promise<void> {
    try {
      const s = await api.recordingSummary(ui.device);
      hasRecording = s.points > 1;
    } catch {
      hasRecording = false;
    }
  }

  onMount(() => {
    void refreshRecordingState();
  });

  /**
   * 把当前录制转成路线并立即回放。
   *
   * 关键：匀速模式必须在**服务端建路线时**就把时间戳丢掉（uniformSpeed），
   * 而不是播放时再调整 —— 路线的时间轴在 prepare 阶段就已固化。
   */
  async function replayRecording(): Promise<void> {
    if (!hasRecording) {
      ui.toast('warn', '请先录制一段轨迹');
      return;
    }
    converting = true;
    try {
      const uniform = ui.recordPlayMode === 'uniform';
      const res = await api.recordingToRoute({
        device: ui.device,
        name: `录制回放 ${new Date().toLocaleTimeString('zh-CN')}`,
        uniformSpeed: uniform,
        speedKmh: uniform ? ui.uniformSpeedKmh : undefined,
        rampSeconds: uniform && ui.uniformRamp ? 3 : 0,
        coord: 'wgs84',
      });

      const { routes } = await api.listRoutes();
      ui.routes = routes;
      ui.activeRouteId = res.routeId;
      ui.multiplier = 1;
      await api.startPlayback({ routeId: res.routeId, loop: 'none', multiplier: 1, device: ui.device });

      const durText = fmtDuration(res.duration);
      const distText = fmtDistance(res.distanceM);
      ui.toast(
        'ok',
        uniform
          ? `匀速回放：${distText} @ ${ui.uniformSpeedKmh} km/h（${durText}）`
          : `按原始节奏回放：${distText}（${durText}）`,
      );
    } catch (e) {
      ui.toast('err', msgOf(e));
    } finally {
      converting = false;
    }
  }

  onDestroy(() => {
    if (seekTimer !== null) window.clearTimeout(seekTimer);
  });
</script>

<!-- ── 导入 ─────────────────────────────────────────────────────────────── -->
<section class="card">
  <header class="card-head">
    <span>Excel 导入</span>
    <button type="button" class="btn sm ghost" onclick={refreshRoutes} title="刷新路线列表">刷新</button>
  </header>
  <div class="card-body col">
    <button
      type="button"
      class="drop"
      class:dragging
      onclick={() => fileInput?.click()}
      ondragover={onDragOver}
      ondragleave={() => (dragging = false)}
      ondrop={onDrop}
      aria-describedby="import-hint"
    >
      <span class="big">⬆ 拖入 Excel / CSV</span>
      <span class="hint" id="import-hint">或点击选择文件 · 支持 .xlsx / .csv</span>
    </button>
    <input
      bind:this={fileInput}
      type="file"
      accept=".xlsx,.csv"
      class="sr-only"
      tabindex="-1"
      onchange={onFileChange}
      aria-label="选择轨迹文件"
    />

    {#if ui.importFile}
      <div class="file-chip">
        <span class="file-name mono" title={ui.importFile.name}>{ui.importFile.name}</span>
        <span class="file-size mono">{fmtBytes(ui.importFile.size)}</span>
        <button type="button" class="icon-btn" title="移除文件" aria-label="移除文件" onclick={closeWizard}>×</button>
      </div>
    {/if}
    {#if previewing}
      <p class="hint">正在解析…</p>
    {/if}
  </div>
</section>

<!-- ── 列映射 ───────────────────────────────────────────────────────────── -->
{#if ui.importOpen && ui.importPreview && ui.importColumns}
  <section class="card">
    <header class="card-head">
      <span>列映射预览</span>
      <span class="hint mono">{ui.importPreview.totalRows} 行 · {ui.importPreview.sheet}</span>
    </header>
    <div class="card-body col">
      {#if ui.importPreview.sheetNames.length > 1}
        <label class="fld">
          <span>工作表</span>
          <select
            class="field"
            value={ui.importPreview.sheet}
            onchange={(e) => ui.importFile && runPreview(ui.importFile, e.currentTarget.value)}
          >
            {#each ui.importPreview.sheetNames as s (s)}
              <option value={s}>{s}</option>
            {/each}
          </select>
        </label>
      {/if}

      <div class="grid2">
        {#each COLUMN_KEYS as ck (ck.key)}
          <label class="fld">
            <span>{ck.label}{ck.required ? ' *' : ''}</span>
            <select
              class="field"
              value={ui.importColumns[ck.key] ?? ''}
              onchange={(e) => setColumn(ck.key, e.currentTarget.value)}
            >
              {#if !ck.required}
                <option value="">不使用</option>
              {/if}
              {#each columnLabels as label, i (i)}
                <option value={i}>{label}</option>
              {/each}
            </select>
          </label>
        {/each}
      </div>

      <label class="fld">
        <span>文件坐标系</span>
        <select
          class="field"
          value={ui.importCoord}
          onchange={(e) => (ui.importCoord = e.currentTarget.value as CoordSystem)}
        >
          {#each COORDS as c (c.id)}
            <option value={c.id}>{c.label}</option>
          {/each}
        </select>
      </label>

      <div class="preview-scroll">
        <table class="ptable">
          <thead>
            <tr>
              <th>#</th>
              {#each columnLabels as label, i (i)}
                <th class:mapped={mappedSet.has(i)}>{label}</th>
              {/each}
            </tr>
          </thead>
          <tbody>
            {#each ui.importPreview.rows.slice(0, 8) as row, ri (ri)}
              <tr>
                <td>{ri + 1}</td>
                {#each columnLabels as _label, ci (ci)}
                  <td class:mapped={mappedSet.has(ci)}>{row[ci] ?? ''}</td>
                {/each}
              </tr>
            {/each}
          </tbody>
        </table>
      </div>

      {#if !canImport}
        <p class="hint err-note">请为纬度和经度选择不同的列。</p>
      {/if}

      <button type="button" class="btn primary" disabled={!canImport || importing} onclick={doImport}>
        {importing ? '导入中…' : '导入并回放'}
      </button>
    </div>
  </section>
{/if}

<!-- ── 校验结果 ─────────────────────────────────────────────────────────── -->
{#if lastImport && (rowErrors.length > 0 || lastImport.skipped > 0)}
  <section class="card">
    <header class="card-head">
      <span>校验结果</span>
      <span class="pill warn">{lastImport.skipped} 行跳过</span>
    </header>
    <div class="card-body col">
      <div class="kv"><span class="k">入库点数</span><span class="v mono">{lastImport.points}</span></div>
      <div class="kv"><span class="k">总时长</span><span class="v mono">{fmtDuration(lastImport.duration)}</span></div>
      <div class="kv"><span class="k">总距离</span><span class="v mono">{fmtDistance(lastImport.distanceM)}</span></div>
      {#if rowErrors.length > 0}
        <div class="err-list">
          {#each rowErrors.slice(0, 12) as err (err.row)}
            <div class="err-row"><span class="mono">第 {err.row} 行</span><span class="hint">{err.reason}</span></div>
          {/each}
          {#if rowErrors.length > 12}
            <p class="hint">…另有 {rowErrors.length - 12} 条</p>
          {/if}
        </div>
      {/if}
    </div>
  </section>
{/if}

<!-- ── 路线列表 ─────────────────────────────────────────────────────────── -->
<section class="card">
  <header class="card-head">
    <span>路线库</span>
    <span class="hint mono">{ui.routes.length} 条</span>
  </header>
  <div class="card-body col">
    {#if ui.routes.length === 0}
      <p class="empty">暂无路线，先导入一份 Excel。</p>
    {:else}
      <div class="route-list">
        {#each ui.routes as r (r.id)}
          <div class="route-item" class:active={ui.activeRouteId === r.id}>
            <button type="button" class="route-main" onclick={() => selectRoute(r)} title="载入并在地图上显示">
              <span class="route-name">{r.name}</span>
              <span class="route-meta mono">
                {r.points} 点 · {fmtDistance(r.distanceM)} · {fmtDuration(r.duration)}
                {#if r.hasTimestamps}<span class="ts-tag">时间戳</span>{/if}
              </span>
            </button>
            <button
              type="button"
              class="route-del"
              title="删除路线"
              aria-label={`删除路线 ${r.name}`}
              onclick={() => deleteRoute(r)}
            >
              ×
            </button>
          </div>
        {/each}
      </div>
    {/if}
  </div>
</section>

<!-- ── 回放控制 ─────────────────────────────────────────────────────────── -->
<section class="card">
  <header class="card-head">
    <span>回放控制</span>
    <span class="pill" class:ok={ui.playback.status === 'playing'} class:accent={ui.playback.status === 'paused'}>
      <span class="dot"></span>{ui.playback.status}
    </span>
  </header>
  <div class="card-body col">
    <div class="now-playing" title={activeRoute?.name ?? ''}>
      {activeRoute?.name ?? ui.playback.routeName ?? '未选择路线'}
    </div>

    <div class="transport">
      {#if ui.playback.status === 'playing'}
        <button type="button" class="btn primary" onclick={pause} title="暂停（Space）">⏸ 暂停</button>
      {:else}
        <button type="button" class="btn primary" onclick={play} title="播放（Space）">▶ 播放</button>
      {/if}
      <button type="button" class="btn danger" onclick={stop} disabled={ui.playback.status === 'idle'} title="停止">
        ⏹
      </button>
      <select
        class="field loop-sel"
        value={ui.playback.loop}
        onchange={(e) => setLoop(e.currentTarget.value)}
        aria-label="循环模式"
      >
        {#each LOOPS as l (l.id)}
          <option value={l.id}>{l.label}</option>
        {/each}
      </select>
    </div>

    <div class="slider-wrap">
      <input
        type="range"
        min="0"
        max="1"
        step="0.0005"
        value={seekValue}
        disabled={ui.playback.totalDuration <= 0}
        oninput={onSeekInput}
        onchange={onSeekCommit}
        aria-label="回放进度"
      />
      <div class="time-row mono">
        <span>{seekTime} / {totalTime}</span>
        <span class="hint">{fmtDistance(ui.playback.distance)} / {fmtDistance(ui.playback.totalDistance)}</span>
      </div>
    </div>
  </div>
</section>

<!-- ── 录制 ─────────────────────────────────────────────────────────────── -->
<section class="card">
  <header class="card-head">
    <span>轨迹录制</span>
    {#if ui.recording}<span class="pill err"><span class="dot"></span>REC</span>{/if}
  </header>
  <div class="card-body col">
    <div class="row">
      <button type="button" class="btn" class:danger={ui.recording} onclick={toggleRecording}>
        {ui.recording ? '⏹ 停止录制' : '⏺ 开始录制'}
      </button>
      <span class="spacer"></span>
      <a class="btn sm ghost" href={exportUrl} download>⬇ 导出 CSV</a>
    </div>

    <!-- 播放模式：这是「录制回放几千 km/h」的解法 -->
    <div class="rec-mode">
      <span class="lab">回放速度</span>
      <div class="seg" role="group" aria-label="回放速度模式">
        <button
          type="button"
          class:active={ui.recordPlayMode === 'original'}
          onclick={() => (ui.recordPlayMode = 'original')}
          title="严格按录制时的真实时间轴播放（快速拖拽会非常快）"
        >
          原始节奏
        </button>
        <button
          type="button"
          class:active={ui.recordPlayMode === 'uniform'}
          onclick={() => (ui.recordPlayMode = 'uniform')}
          title="忽略录制时间戳，按下面的速度匀速播放"
        >
          匀速
        </button>
      </div>
    </div>

    {#if ui.recordPlayMode === 'uniform'}
      <div class="row" style="gap:7px;align-items:flex-end">
        <label class="col" style="gap:4px;flex:1">
          <span class="lab">速度 (km/h)</span>
          <input
            class="field mono"
            type="number"
            min="1"
            max="200"
            step="1"
            value={ui.uniformSpeedKmh}
            oninput={(e) => (ui.uniformSpeedKmh = Math.max(1, Math.min(200, Number(e.currentTarget.value) || 1)))}
            aria-label="匀速播放速度"
          />
        </label>
        <label class="chk" title="起步加速、临近终点减速">
          <input type="checkbox" bind:checked={ui.uniformRamp} />
          缓动
        </label>
      </div>
    {/if}

    <button
      type="button"
      class="btn primary"
      disabled={converting || !hasRecording}
      onclick={() => void replayRecording()}
      title={hasRecording ? '把录制结果转为路线并立即回放' : '请先录制一段轨迹'}
    >
      {converting ? '转换中…' : '▶ 回放这段录制'}
    </button>

    <p class="hint">
      录制约 20Hz 采样，快速拖拽会产生几千 km/h —— 选「匀速」即可按设定速度平滑播放。
      最多保留 20 万个采样点；导出使用当前坐标系（{ui.coord}）。
    </p>
  </div>
</section>

<UrlHelp />

<style>
  .rec-mode {
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .rec-mode .lab,
  .card-body .lab {
    font-size: 10px;
    font-weight: 650;
    letter-spacing: 0.04em;
    text-transform: uppercase;
    color: var(--text-mute);
    white-space: nowrap;
  }
  .seg {
    display: inline-flex;
    flex: 1;
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    overflow: hidden;
  }
  .seg button {
    flex: 1;
    padding: 4px 8px;
    font-size: 11.5px;
    color: var(--text-dim);
    background: #0d1117;
    transition: all 0.12s;
  }
  .seg button:hover {
    color: var(--text);
    background: #141a23;
  }
  .seg button.active {
    background: #082027;
    color: var(--accent);
    font-weight: 650;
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
  .file-chip {
    display: flex;
    align-items: center;
    gap: 7px;
    padding: 5px 8px;
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    background: #0d1117;
  }
  .file-name {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-size: 11.5px;
    color: var(--text);
  }
  .file-size {
    flex: none;
    font-size: 10.5px;
    color: var(--text-mute);
  }

  .err-note {
    color: var(--err);
  }

  .err-list {
    display: flex;
    flex-direction: column;
    gap: 3px;
    max-height: 130px;
    overflow: auto;
    padding: 6px 8px;
    border: 1px solid #3a2026;
    border-radius: var(--radius-sm);
    background: #1b1114;
  }
  .err-row {
    display: flex;
    gap: 8px;
    font-size: 10.5px;
    color: var(--text-dim);
  }
  .err-row .mono {
    flex: none;
    color: var(--warn);
  }

  .route-list {
    display: flex;
    flex-direction: column;
    gap: 2px;
    max-height: 232px;
    overflow-y: auto;
  }
  .ts-tag {
    margin-left: 5px;
    padding: 0 3px;
    border-radius: 3px;
    font-size: 9px;
    color: var(--violet);
    background: rgba(167, 139, 250, 0.12);
  }

  .now-playing {
    padding: 5px 8px;
    border: 1px solid var(--border-soft);
    border-radius: var(--radius-sm);
    background: #0d1117;
    font-size: 12px;
    font-weight: 600;
    color: var(--text);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .transport {
    display: flex;
    align-items: center;
    gap: 6px;
  }
  .transport .btn {
    flex: none;
  }
  .loop-sel {
    width: auto;
    min-width: 72px;
    margin-left: auto;
  }

  .time-row {
    display: flex;
    justify-content: space-between;
    gap: 8px;
    font-size: 10.5px;
    color: var(--text-dim);
  }
</style>
