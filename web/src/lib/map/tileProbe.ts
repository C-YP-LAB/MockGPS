/**
 * 瓦片有效性探测（「空白占位图」识别）。
 *
 * ── 为什么不能只用 tileerror ───────────────────────────────────────────────
 * Carto 的占位图返回 HTTP 200 + `Content-Type: image/png` + `Access-Control-Allow-Origin: *`，
 * Leaflet 完全不会触发 `tileerror`，地图只是渲染出一块纯色矩形。
 * 也**不能**用 `naturalWidth > 0` 判断 —— 占位图是有真实尺寸的完整 PNG。
 *
 * ── 为什么不用「颜色数阈值」 ──────────────────────────────────────────────
 * 颜色数阈值必然要在某个数字上做猜测，两头都会误判：
 *  - 假阳性：Esri World Street 的稀疏瓦片可能只有 75 色，阈值设 64 会把正常瓦片判死；
 *    高德/Esri 纯海面瓦片色数同样极低。
 *  - 假阴性：占位图未必纯色（Carto 的占位图有 16 色水印文字），阈值设 8 就抓不到。
 *
 * ── 采用的主判据：双瓦片字节比对 ─────────────────────────────────────────
 * 取两个**相距很远**的地理位置各请求一张瓦片，比较字节长度与内容哈希。
 * 真实地图瓦片不可能在两个不同区域完全一致；占位图则对所有 z/x/y 返回同一字节流
 * （实测 Carto 恒为 2513 字节、MD5 相同）。
 * 这个判据没有任何阈值猜测，对任意 provider 都成立。
 *
 * 颜色数只作为**辅助信号**：能读像素时报告出来供 UI 展示（也可识别纯色海面），
 * 但绝不单独用于判定。
 *
 * ── 读取像素与 CORS ─────────────────────────────────────────────────────
 * 这里用 `fetch` 拿字节流而非 <img>，因此：
 *  1) 需要上游带 `Access-Control-Allow-Origin`（本目录内各源实测均带 `*`）；
 *  2) `fetch → Blob → createImageBitmap → OffscreenCanvas` 不会污染画布，
 *     所以无需给 <img> 加 crossOrigin 也能读像素；
 *  3) 万一只读不到像素，颜色数返回 null，主判据（字节比对）依然有效。
 */

import {
  findProvider,
  normalizeTileCoord,
  tileUrlAt,
  type TileProvider,
} from './tileProviders.ts';

export type ProbeReason =
  | 'ok'
  | 'placeholder'
  | 'blank-solid'
  | 'needs-key'
  | 'http-error'
  | 'network-error'
  | 'inconclusive';

export interface TileProbeResult {
  /** 是否判定为「可用」 */
  ok: boolean;
  reason: ProbeReason;
  /** 抽样得到的唯一色数；无法读取像素时为 null（不影响 ok 判定） */
  colors: number | null;
  /** 两张瓦片中较大者的字节数 */
  bytes: number;
  /** 第一张瓦片的内容哈希（FNV-1a 32bit，十六进制） */
  hash: string;
  /** 面向用户/日志的一句话说明 */
  detail: string;
}

export interface ProbeOptions {
  /** 天地图等需要 key 的源 */
  key?: string;
  /** 探测用的缩放级别（默认多档，见 PROBE_ZOOMS） */
  zoom?: number;
  /** 单档请求超时，默认 4000ms —— 探测是"体检"，不该让用户等 8 秒 */
  timeoutMs?: number;
  /** 外部取消信号 */
  signal?: AbortSignal;
}

/** 探测采样点：global 用「北京 / 巴黎」，cn 用「北京 / 广州」——都相距足够远。 */
const PROBE_POINTS: Record<'global' | 'cn', readonly (readonly [number, number])[]> = {
  global: [
    [39.908823, 116.39747], // 北京
    [48.8566, 2.3522], // 巴黎
  ],
  cn: [
    [39.908823, 116.39747], // 北京
    [23.1291, 113.2644], // 广州
  ],
};

/** Web Mercator 经纬度 → 瓦片坐标（与 Leaflet 同一公式）。 */
export function latLngToTile(lat: number, lng: number, z: number): { x: number; y: number } {
  const n = 2 ** z;
  const rad = (lat * Math.PI) / 180;
  const x = Math.floor(((lng + 180) / 360) * n);
  const y = Math.floor(((1 - Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / Math.PI) / 2) * n);
  return { x, y };
}

/** FNV-1a 32bit；对整段字节求哈希，用于「不同坐标却是同一张图」判定。 */
export function hashBytes(bytes: Uint8Array): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < bytes.length; i++) {
    h ^= bytes[i];
    // *= 16777619，用移位避免 32 位溢出问题
    h = (h + (h << 1) + (h << 4) + (h << 7) + (h << 8) + (h << 24)) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

/** 合并多个取消信号（不依赖 AbortSignal.any，兼容较旧 WebView）。 */
function linkSignals(signals: (AbortSignal | undefined)[]): { signal: AbortSignal; dispose: () => void } {
  const ctrl = new AbortController();
  const onAbort = (): void => ctrl.abort();
  const active = signals.filter((s): s is AbortSignal => !!s);
  for (const s of active) {
    if (s.aborted) ctrl.abort();
    else s.addEventListener('abort', onAbort, { once: true });
  }
  return {
    signal: ctrl.signal,
    dispose: () => active.forEach((s) => s.removeEventListener('abort', onAbort)),
  };
}

/** 抽样统计唯一色数；读不到像素（解码失败/无 OffscreenCanvas）时返回 null。 */
async function countColors(blob: Blob): Promise<number | null> {
  if (typeof createImageBitmap !== 'function' || typeof OffscreenCanvas !== 'function') return null;
  let bitmap: ImageBitmap | null = null;
  try {
    bitmap = await createImageBitmap(blob);
    const w = 64;
    const h = 64;
    const canvas = new OffscreenCanvas(w, h);
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    ctx.drawImage(bitmap, 0, 0, w, h);
    const { data } = ctx.getImageData(0, 0, w, h);
    const seen = new Set<number>();
    for (let i = 0; i < data.length; i += 4) {
      // 忽略全透明像素，避免把 alpha=0 当成一种"颜色"
      if (data[i + 3] === 0) continue;
      seen.add((data[i] << 16) | (data[i + 1] << 8) | data[i + 2]);
      if (seen.size > 4096) break; // 真实影像色数很高，早停即可
    }
    return seen.size;
  } catch {
    return null;
  } finally {
    bitmap?.close();
  }
}

interface FetchedTile {
  bytes: number;
  hash: string;
  colors: number | null;
}

/** 探测判定所依据的单张瓦片事实（不含 blob，便于单测构造）。 */
export interface TileFacts {
  bytes: number;
  hash: string;
  colors: number | null;
}

export interface Verdict {
  ok: boolean;
  reason: ProbeReason;
  detail: string;
}

/**
 * 纯判定函数（可单测，不触网）。
 *
 * 主判据：两张不同地理位置的瓦片字节数与哈希完全相同 → 占位图。
 * 辅助：两张都 <= 2 色 → 纯色空瓦片。
 */
export function judgeTiles(a: TileFacts, b: TileFacts): Verdict {
  if (a.bytes === b.bytes && a.hash === b.hash) {
    return {
      ok: false,
      reason: 'placeholder',
      detail: `两个相距很远的区域返回同一张图（${a.bytes}B），判定为占位图`,
    };
  }
  if (a.colors !== null && b.colors !== null && a.colors <= 2 && b.colors <= 2) {
    return {
      ok: false,
      reason: 'blank-solid',
      detail: `两张瓦片均近乎纯色（${a.colors}/${b.colors} 色）`,
    };
  }
  return {
    ok: true,
    reason: 'ok',
    detail: a.colors === null ? '内容正常（像素不可读，仅按字节比对）' : `内容正常（${a.colors} 色）`,
  };
}

/** 拉取单张瓦片；失败抛错由调用方归类。 */
async function fetchTile(url: string, signal: AbortSignal): Promise<FetchedTile> {
  const res = await fetch(url, {
    mode: 'cors',
    credentials: 'omit',
    signal,
  });
  if (!res.ok) throw new HttpStatusError(res.status);
  const blob = await res.blob();
  // Content-Type 不是图片时直接视为无效（天地图在 key 失效时返回 HTML 错误页）
  if (blob.type && !blob.type.startsWith('image/')) {
    throw new NotImageError(blob.type, blob.size);
  }
  const buf = new Uint8Array(await blob.arrayBuffer());
  return {
    bytes: buf.byteLength,
    hash: hashBytes(buf),
    colors: await countColors(blob),
  };
}

class HttpStatusError extends Error {
  readonly status: number;
  constructor(status: number) {
    super(`HTTP ${status}`);
    this.name = 'HttpStatusError';
    this.status = status;
  }
}

class NotImageError extends Error {
  readonly contentType: string;
  readonly bytes: number;
  constructor(contentType: string, bytes: number) {
    super(`非图片响应 (${contentType}, ${bytes}B)`);
    this.name = 'NotImageError';
    this.contentType = contentType;
    this.bytes = bytes;
  }
}

/**
 * 实际使用的缩放等级集合。
 *
 * 探两档：概览（z12）与用户打开页面时真正看到的默认档（z15）。
 * 若 provider 的 maxZoom 与这两档都不同，额外把 maxZoom 也纳入，
 * 因为那是用户放大后真正会看到的画面。
 */
const PROBE_ZOOMS = [12, 15] as const;

/** 探测结果里附带失效的缩放级别（便于 UI 精确说明） */
export interface ProbeDetail extends TileProbeResult {
  /** 失效的缩放级别；全部正常时为空数组 */
  failedZooms?: number[];
}

export async function probeProvider(id: string, opts: ProbeOptions = {}): Promise<TileProbeResult> {
  const p: TileProvider = findProvider(id);
  const timeoutMs = opts.timeoutMs ?? 4000;

  if (p.needsKey && !opts.key) {
    return {
      ok: false,
      reason: 'needs-key',
      colors: null,
      bytes: 0,
      hash: '',
      detail: '该源需要 key，请先填写后重试',
    };
  }

  // 单档探测（指定 zoom）。外部显式传 zoom 时只探这一档（供测试/高级用法）。
  if (opts.zoom !== undefined) {
    return probeAtZoom(p, Math.max(1, Math.min(opts.zoom, p.maxZoom)), opts, timeoutMs);
  }

  // 多档探测：逐档串行，遇到第一档失效就停 —— 既省请求，又能精确报告失效级别。
  //
  // 探哪些档：概览 z12、默认 z15（用户打开即看到的画面）、以及 provider 声明的 maxZoom。
  // 判定语义的区别很重要：
  //  - z12 / z15 失效  → 整个源不可用（打不开就是打不开）；
  //  - 仅 maxZoom 档失效 → 源可用，但 maxZoom 声明虚高，回报 usableMaxZoom 让上层下调。
  //    不能因为 maxZoom 虚高就把整个源判死，否则会误伤 esri-imagery
  //    （声明 19，但 z20 确实无数据 —— 那是正常的，19 是对的）。
  const zooms = new Set<number>();
  for (const z of PROBE_ZOOMS) if (z <= p.maxZoom) zooms.add(z);
  if (p.maxZoom >= 7 && !zooms.has(p.maxZoom)) zooms.add(p.maxZoom);
  const uniqueZooms = [...zooms].sort((a, b) => a - b);

  const requiredZooms = new Set<number>(PROBE_ZOOMS.filter((z) => z <= p.maxZoom));

  const failedZooms: number[] = [];
  let lastOk: TileProbeResult | null = null;
  let usableMaxZoom = p.maxZoom;

  for (const z of uniqueZooms) {
    const r = await probeAtZoom(p, z, opts, timeoutMs);
    if (r.ok) {
      lastOk = r;
      continue;
    }
    failedZooms.push(z);
    if (requiredZooms.has(z)) {
      // 必需档失效 → 整个源不可用
      return {
        reason: r.reason,
        ok: false,
        colors: r.colors,
        bytes: r.bytes,
        hash: r.hash,
        detail: `${r.detail}（z${z} 无内容）`,
        ...({ failedZooms, usableMaxZoom: z - 1 } as object),
      };
    }
    // 只有 maxZoom 档失效：下调可用上限，源本身仍然可用
    usableMaxZoom = Math.min(usableMaxZoom, z - 1);
    break;
  }

  if (!lastOk) {
    return {
      ok: false,
      reason: 'network-error',
      colors: null,
      bytes: 0,
      hash: '',
      detail: '所有探测缩放级别均无可用瓦片',
      ...({ failedZooms } as object),
    };
  }

  const capped = usableMaxZoom < p.maxZoom;
  return {
    ...lastOk,
    detail: capped
      ? `${lastOk.detail}；但 z${failedZooms[0]} 起无数据，建议上限降为 ${usableMaxZoom}`
      : lastOk.detail,
    ...({ failedZooms, usableMaxZoom } as object),
  };
}

/** 在指定缩放级别做双点比对。 */
async function probeAtZoom(
  p: TileProvider,
  zoom: number,
  opts: ProbeOptions,
  timeoutMs: number,
): Promise<TileProbeResult> {
  const points = PROBE_POINTS[p.region];
  const coords = points.map(([lat, lng]) => {
    const t = latLngToTile(lat, lng, zoom);
    return normalizeTileCoord(zoom, t.x, t.y);
  });

  // 两个采样点若落在同一张瓦片（极低 zoom），比对没有意义 → 提高 zoom 重算
  const distinct = coords[0].x !== coords[1].x || coords[0].y !== coords[1].y;
  const zFinal = distinct ? zoom : Math.min(p.maxZoom, zoom + 4);
  const finalCoords = distinct
    ? coords
    : points.map(([lat, lng]) => {
        const t = latLngToTile(lat, lng, zFinal);
        return normalizeTileCoord(zFinal, t.x, t.y);
      });

  const urls = finalCoords.map((c) => tileUrlAt(p, c.z, c.x, c.y, opts.key ?? ''));

  const timeoutCtrl = new AbortController();
  const timer = setTimeout(() => timeoutCtrl.abort(), timeoutMs);
  const link = linkSignals([opts.signal, timeoutCtrl.signal]);

  try {
    const results = await Promise.allSettled(urls.map((u) => fetchTile(u, link.signal)));    const fulfilled = results.filter((r): r is PromiseFulfilledResult<FetchedTile> => r.status === 'fulfilled');

    if (fulfilled.length === 0) {
      const first = results.find((r): r is PromiseRejectedResult => r.status === 'rejected');
      const err = first?.reason;
      if (err instanceof HttpStatusError) {
        return {
          ok: false,
          reason: 'http-error',
          colors: null,
          bytes: 0,
          hash: '',
          detail: `上游返回 HTTP ${err.status}`,
        };
      }
      if (err instanceof NotImageError) {
        return {
          ok: false,
          reason: 'http-error',
          colors: null,
          bytes: err.bytes,
          hash: '',
          detail: err.message,
        };
      }
      return {
        ok: false,
        reason: 'network-error',
        colors: null,
        bytes: 0,
        hash: '',
        detail: `请求失败：${err instanceof Error ? err.message : String(err)}`,
      };
    }

    if (fulfilled.length === 1) {
      // 只有一张成功：无法做双瓦片比对，保守判为可用，但把不确定性说清楚
      const one = fulfilled[0].value;
      return {
        ok: true,
        reason: 'inconclusive',
        colors: one.colors,
        bytes: one.bytes,
        hash: one.hash,
        detail: '仅取到一张瓦片，无法做双点比对（可能网络部分可用）',
      };
    }

    const [a, b] = [fulfilled[0].value, fulfilled[1].value];
    const verd = judgeTiles(a, b);
    return {
      ok: verd.ok,
      reason: verd.reason,
      colors: a.colors,
      bytes: Math.max(a.bytes, b.bytes),
      hash: a.hash,
      detail: verd.detail,
    };
  } finally {
    clearTimeout(timer);
    link.dispose();
  }
}
