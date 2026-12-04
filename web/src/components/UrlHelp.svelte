<script lang="ts">
  /**
   * 接入帮助：给用户的「其他项目」用的只读端点点位表。
   *
   * URL 全部基于 location.origin 现算，因此 dev(5180, vite proxy) 与
   * prod(8787, 后端直出) 都能直接复制使用。
   */
  import { ui } from '../lib/state/ui.svelte.ts';
  import { copyText } from '../lib/clipboard.ts';

  interface Endpoint {
    id: string;
    title: string;
    desc: string;
    path: string;
    /** 是否可以就地 fetch 预览（SSE/WS 不行） */
    probe: boolean;
    /** 展示用的 cURL / 说明 */
    note?: string;
  }

  let open = $state(false);
  let probeBusy = $state<string | null>(null);
  let probeResult = $state<Record<string, string>>({});

  const origin = $derived(typeof location !== 'undefined' ? location.origin : '');

  const endpoints = $derived.by<Endpoint[]>(() => {
    const q = `coord=${ui.coord}&device=${encodeURIComponent(ui.device)}`;
    return [
      {
        id: 'location',
        title: 'GET /api/v1/location',
        desc: '一次性读取当前位置（JSON）。最适合定时轮询。',
        path: `/api/v1/location?${q}`,
        probe: true,
      },
      {
        id: 'stream',
        title: 'GET /api/v1/stream',
        desc: 'SSE 推送，浏览器直接用 EventSource 订阅。',
        path: `/api/v1/stream?${q}`,
        probe: false,
        note: "new EventSource(url).addEventListener('location', e => JSON.parse(e.data).data)",
      },
      {
        id: 'ws',
        title: 'WS /api/v1/ws',
        desc: 'WebSocket 双向：可读位置，也可反写位置。',
        path: `/api/v1/ws?${q}`,
        probe: false,
        note: "new WebSocket('ws://' + location.host + path)",
      },
      {
        id: 'nmea',
        title: 'GET /api/v1/device/nmea',
        desc: '伪装硬件接收机：单行 $GPGGA（含校验和）。',
        path: `/api/v1/device/nmea?${q}`,
        probe: true,
      },
      {
        id: 'plain',
        title: 'GET /api/v1/device/plain',
        desc: '纯文本 lat,lng；可选 fmt=csv|json。',
        path: `/api/v1/device/plain?${q}&fmt=latlng`,
        probe: true,
      },
      {
        id: 'convert',
        title: 'POST /api/v1/coords/convert',
        desc: '批量坐标转换（WGS-84 / GCJ-02 / BD-09）。',
        path: '/api/v1/coords/convert',
        probe: false,
        note: '{"from":"wgs84","to":"gcj02","lat":39.9,"lng":116.4}',
      },
    ];
  });

  function fullUrl(path: string): string {
    // WS 路径需要 ws(s):// 前缀，其余用同源 http(s)
    if (path.startsWith('/api/v1/ws')) {
      const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
      return `${proto}//${location.host}${path}`;
    }
    return `${origin}${path}`;
  }

  async function copy(path: string, title: string): Promise<void> {
    if (await copyText(fullUrl(path))) ui.toast('ok', `已复制 ${title}`);
    else ui.toast('err', '复制失败，请手动选择文本');
  }

  async function probe(ep: Endpoint): Promise<void> {
    if (probeBusy) return;
    probeBusy = ep.id;
    try {
      const res = await fetch(ep.path);
      const text = await res.text();
      const trimmed = text.length > 600 ? `${text.slice(0, 600)}…` : text;
      probeResult = {
        ...probeResult,
        [ep.id]: `HTTP ${res.status}\n${trimmed || '(空响应)'}`,
      };
    } catch (e) {
      probeResult = {
        ...probeResult,
        [ep.id]: `请求失败：${e instanceof Error ? e.message : String(e)}`,
      };
    } finally {
      probeBusy = null;
    }
  }
</script>

<section class="card">
  <header class="card-head">
    <button
      type="button"
      class="collapse"
      aria-expanded={open}
      onclick={() => (open = !open)}
      title="展开/收起接入说明"
    >
      <span class="chev">{open ? '▾' : '▸'}</span>
      接入其他项目
    </button>
    <span class="pill accent">API</span>
  </header>

  {#if open}
    <div class="card-body col">
      <p class="hint">
        下面的地址已带上当前坐标系与设备参数，可直接复制到你的其他项目。SSE / WS 无法在此内联预览。
      </p>

      {#each endpoints as ep (ep.id)}
        <div class="ep">
          <div class="ep-head">
            <span class="ep-title mono">{ep.title}</span>
            <button type="button" class="icon-btn" title="复制地址" aria-label={`复制 ${ep.title}`} onclick={() => copy(ep.path, ep.title)}>
              ⧉
            </button>
            {#if ep.probe}
              <button
                type="button"
                class="btn sm"
                disabled={probeBusy !== null}
                onclick={() => probe(ep)}
                title="发送一次 GET 并显示原始响应"
              >
                {probeBusy === ep.id ? '…' : '试一下'}
              </button>
            {/if}
          </div>
          <p class="hint">{ep.desc}</p>
          <code class="ep-url mono">{fullUrl(ep.path)}</code>
          {#if ep.note}
            <code class="ep-note mono">{ep.note}</code>
          {/if}
          {#if probeResult[ep.id]}
            <pre class="ep-res mono">{probeResult[ep.id]}</pre>
          {/if}
        </div>
      {/each}
    </div>
  {/if}
</section>

<style>
  .collapse {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    font-size: 11.5px;
    font-weight: 650;
    letter-spacing: 0.055em;
    text-transform: uppercase;
    color: var(--text-mute);
  }
  .collapse:hover {
    color: var(--text-dim);
  }
  .chev {
    font-size: 9px;
    color: var(--accent);
  }

  .ep {
    display: flex;
    flex-direction: column;
    gap: 3px;
    padding: 7px 0;
    border-bottom: 1px dashed var(--border-soft);
  }
  .ep:last-child {
    border-bottom: 0;
    padding-bottom: 0;
  }

  .ep-head {
    display: flex;
    align-items: center;
    gap: 5px;
  }
  .ep-title {
    flex: 1;
    min-width: 0;
    font-size: 11px;
    color: var(--text);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .ep-url,
  .ep-note {
    display: block;
    padding: 4px 6px;
    border-radius: 5px;
    background: #0d1117;
    border: 1px solid var(--border-soft);
    font-size: 10px;
    color: var(--accent);
    overflow-x: auto;
    white-space: nowrap;
  }
  .ep-note {
    color: var(--text-mute);
    white-space: pre-wrap;
    word-break: break-all;
  }

  .ep-res {
    margin: 0;
    padding: 6px 8px;
    max-height: 150px;
    overflow: auto;
    border-radius: 5px;
    border: 1px solid var(--border);
    background: #0a0d12;
    font-size: 10px;
    line-height: 1.4;
    color: var(--text-dim);
    white-space: pre-wrap;
    word-break: break-all;
  }
</style>
