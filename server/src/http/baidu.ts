/**
 * 百度地图开放平台适配层。
 *
 * 为什么需要它：OSM 在中国的门牌号覆盖率实测为 0（建国路93号万达广场、
 * 深南大道1003号等全部查不到），只有路名级数据。百度有完整的中文地址库，
 * 能把「世纪大道100号」这类地址精确到门牌。
 *
 * 关键约束（三个坐标系，弄错就会偏几百米）：
 *  - 百度所有接口都用 **BD-09** 坐标（bd09ll）。
 *  - 本项目内部权威表示恒为 **WGS-84**。
 *  - 因此：入参要先 WGS-84 → BD-09，出参要 BD-09 → WGS-84。
 *
 * 额度：地理编码类免费额度远高于路线规划。所以默认只把「地址搜索 / 门牌解析 /
 * 反向路名」交给百度，路线规划默认仍走 OSRM —— 除非显式开启 BAIDU_ROUTING=1。
 */

import { bd09ToWgs84, fromWgs84, toWgs84, type CoordSystem, type LatLng } from '../core/coords.ts';

const BAIDU_BASE = 'https://api.map.baidu.com';
const TIMEOUT_MS = 6_000;

/** 百度返回的 status 码中，这些代表「这个 AK 不能用」，此时应直接回退 OSM。 */
const FATAL_STATUS = new Set([
  1, // 服务器内部错误
  2, // 请求参数非法
  4, // 访问受限（配额用尽）
  5, // AK 不存在或被删除
  101, // AK 无效
  102, // AK 被禁用
  200, // APP 不存在
  201, // APP 被禁用
  202, // 权限不足
  203, // 权限校验失败
  210, // APP IP 校验失败（白名单没配 0.0.0.0/0）
  211, // 签名校验失败
  220, // 配额用尽
  240, // 服务不存在
  302, // 配额或权限不足
]);

export class BaiduError extends Error {
  /** 百度 status 码；网络层错误为 -1 */
  readonly status: number;
  /** 是否属于「AK/权限问题」——调用方应据此决定是否回退到 OSM */
  readonly fatal: boolean;
  constructor(message: string, status: number, fatal: boolean) {
    super(message);
    this.name = 'BaiduError';
    this.status = status;
    this.fatal = fatal;
  }
}

export interface BaiduOptions {
  ak: string;
  timeoutMs?: number;
}

interface BaiduEnvelope {
  status?: number;
  message?: string;
  msg?: string;
  result?: unknown;
}

/** 统一请求 + 状态码判读。百度即使出错也可能返回 HTTP 200，必须看 status 字段。 */
async function callBaidu(
  path: string,
  params: Record<string, string>,
  opts: BaiduOptions,
): Promise<unknown> {
  const url = `${BAIDU_BASE}${path}?${new URLSearchParams({ ...params, ak: opts.ak, output: 'json' }).toString()}`;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), opts.timeoutMs ?? TIMEOUT_MS);
  let text: string;
  try {
    const res = await fetch(url, {
      method: 'GET',
      signal: ctrl.signal,
      headers: { accept: 'application/json', 'user-agent': 'MockGPS/1.0 (local dev)' },
    });
    if (res.status === 401 || res.status === 403) {
      throw new BaiduError(`百度鉴权失败（HTTP ${res.status}），请检查 AK 是否有效`, res.status, true);
    }
    if (!res.ok) throw new BaiduError(`百度接口 HTTP ${res.status}`, res.status, false);
    text = await res.text();
  } catch (err) {
    if (err instanceof BaiduError) throw err;
    if (err instanceof Error && err.name === 'AbortError') {
      throw new BaiduError('百度接口响应超时', -1, false);
    }
    throw new BaiduError(`百度接口请求失败：${(err as Error).message}`, -1, false);
  } finally {
    clearTimeout(timer);
  }

  let json: BaiduEnvelope;
  try {
    json = JSON.parse(text) as BaiduEnvelope;
  } catch {
    throw new BaiduError('百度接口返回了非 JSON 内容（AK 可能未配置或已被拦截）', -1, true);
  }

  const status = typeof json.status === 'number' ? json.status : -1;
  if (status !== 0) {
    const msg = json.message ?? json.msg ?? `status=${status}`;
    throw new BaiduError(`百度接口错误：${msg}`, status, FATAL_STATUS.has(status));
  }
  return json.result;
}

// ═══ 地址 → 坐标（地理编码，门牌级） ═══════════════════════════════════

export interface BaiduPlace {
  name: string;
  address: string;
  /** WGS-84 */
  lat: number;
  lng: number;
  /** 命中级别：门牌 / 道路 / 行政区 / 兴趣点 */
  level: string;
  /** 百度给出的置信度 0-100 */
  confidence: number;
}

function levelText(raw: unknown): string {
  return typeof raw === 'string' && raw.trim() ? raw.trim() : '未知';
}

/**
 * 地址检索（地点输入提示）。
 *
 * 用 suggestion 而不是 geocoding：前者支持「世纪大道100」这种不完整输入，
 * 返回多条候选，适合做输入框的实时下拉；geocoding 只返回单条最佳匹配。
 */
export async function baiduSuggest(
  query: string,
  opts: BaiduOptions & { region?: string; limit?: number },
): Promise<BaiduPlace[]> {
  const result = await callBaidu(
    '/place/v2/suggestion',
    {
      query,
      region: opts.region ?? '全国',
      city_limit: 'false',
      output: 'json',
    },
    opts,
  );

  const list = Array.isArray(result) ? result : [];
  const out: BaiduPlace[] = [];
  for (const item of list.slice(0, opts.limit ?? 8)) {
    const rec = item as Record<string, unknown>;
    const lat = Number((rec.location as { lat?: unknown } | undefined)?.lat);
    const lng = Number((rec.location as { lng?: unknown } | undefined)?.lng);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) continue;
    // 百度返回 BD-09，转内部 WGS-84
    const w = bd09ToWgs84(lat, lng);
    out.push({
      name: String(rec.name ?? '').trim() || '(未命名)',
      address: String(rec.address ?? '').trim(),
      lat: w.lat,
      lng: w.lng,
      level: levelText(rec.tag),
      confidence: Number.isFinite(Number(rec.score)) ? Number(rec.score) : 0,
    });
  }
  return out;
}

/**
 * 精确地址解析（地理编码）。用于「用户输入的完整地址 → 单个坐标」，
 * 支持门牌级（「上海市浦东新区世纪大道100号」）。
 */
export async function baiduGeocode(
  address: string,
  opts: BaiduOptions & { city?: string },
): Promise<BaiduPlace | null> {
  const params: Record<string, string> = { address, output: 'json', ret_coordtype: 'bd09ll' };
  if (opts.city) params.city = opts.city;
  const result = await callBaidu('/geocoding/v3', params, opts);
  const rec = (result ?? {}) as Record<string, unknown>;
  const loc = rec.location as { lat?: unknown; lng?: unknown } | undefined;
  const lat = Number(loc?.lat);
  const lng = Number(loc?.lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  const w = bd09ToWgs84(lat, lng);
  return {
    name: address,
    address,
    lat: w.lat,
    lng: w.lng,
    level: levelText(rec.level),
    confidence: Number.isFinite(Number(rec.confidence)) ? Number(rec.confidence) : 100,
  };
}

// ═══ 坐标 → 路名（反向地理编码，地图选点的核心） ═══════════════════════

export interface BaiduAddress {
  /** 结构化地址，如「北京市朝阳区建国门外大街1号」 */
  formatted: string;
  /** 省 */
  province: string;
  /** 市 */
  city: string;
  /** 区/县 */
  district: string;
  /** 街道/镇 */
  township: string;
  /** 路名 —— 地图选点时最需要这个 */
  street: string;
  /** 门牌号 */
  streetNumber: string;
  /** 最近的地标/兴趣点，作为兜底描述 */
  poi: string;
  /** 命中级别 */
  level: string;
  /** WGS-84 */
  lat: number;
  lng: number;
}

/**
 * 反向地理编码：任意坐标 → 结构化地址 + 路名。
 *
 * 这是「地图选点」的关键：用户点地图任意位置，我们告诉他这落在哪条路上。
 * 百度在中国境内的路名覆盖远好于 Nominatim（后者常返回空 road）。
 */
export async function baiduReverse(
  lat: number,
  lng: number,
  opts: BaiduOptions,
): Promise<BaiduAddress | null> {
  // 入参是 WGS-84（本项目内部表示），必须转 BD-09 才能查百度
  const b = fromWgs84(lat, lng, 'bd09');
  const result = await callBaidu(
    '/reverse_geocoding/v3',
    { location: `${b.lat.toFixed(6)},${b.lng.toFixed(6)}`, output: 'json', coordtype: 'bd09ll' },
    opts,
  );

  const rec = (result ?? {}) as Record<string, unknown>;
  const comp = (rec.addressComponent ?? {}) as Record<string, unknown>;
  const poiList = Array.isArray(rec.pois) ? rec.pois : [];
  const firstPoi = poiList[0] as { name?: unknown } | undefined;

  const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');

  return {
    formatted: str(rec.formatted_address),
    province: str(comp.province),
    city: str(comp.city),
    district: str(comp.district),
    township: str(comp.town),
    street: str(comp.street),
    streetNumber: str(comp.street_number),
    poi: str(firstPoi?.name),
    level: str(rec.level),
    lat,
    lng,
  };
}

// ═══ 路线规划 ═══════════════════════════════════════════════════════════

export interface BaiduRoutePoint {
  lat: number;
  lng: number;
}

export interface BaiduRoute {
  distanceM: number;
  durationSec: number;
  points: BaiduRoutePoint[];
}

const ROUTING_PATH: Record<'driving' | 'walking' | 'cycling', string> = {
  driving: '/directionlite/v1/driving',
  walking: '/directionlite/v1/walking',
  cycling: '/directionlite/v1/riding',
};

/**
 * 路线规划（百度）。入参与出参都是 WGS-84。
 *
 * 注意：百度返回的路线坐标是 BD-09，且 **polyline 可能压缩**（形如
 * "lng,lat;lng,lat" 或带位移编码）。这里只处理最常见的分号分隔格式；
 * 遇到压缩格式直接返回空，让上层回退 OSRM —— 宁可少一个方案，
 * 也不要画出错误的线。
 */
export async function baiduRoute(
  from: LatLng,
  to: LatLng,
  profile: 'driving' | 'walking' | 'cycling',
  opts: BaiduOptions & { alternatives?: boolean },
): Promise<BaiduRoute[]> {
  const a = fromWgs84(from.lat, from.lng, 'bd09');
  const b = fromWgs84(to.lat, to.lng, 'bd09');

  const result = await callBaidu(
    ROUTING_PATH[profile],
    {
      origin: `${a.lat.toFixed(6)},${a.lng.toFixed(6)}`,
      destination: `${b.lat.toFixed(6)},${b.lng.toFixed(6)}`,
      coord_type: 'bd09ll',
      ret_coordtype: 'bd09ll',
      output: 'json',
    },
    opts,
  );

  const rec = (result ?? {}) as Record<string, unknown>;
  const rawRoutes = Array.isArray(rec.routes) ? rec.routes : [];
  const out: BaiduRoute[] = [];

  for (const r of rawRoutes.slice(0, opts.alternatives === false ? 1 : 3)) {
    const route = r as Record<string, unknown>;
    const distanceM = Number(route.distance);
    const durationSec = Number(route.duration);
    const points = decodePolyline(route.steps);
    if (!Number.isFinite(distanceM) || !Number.isFinite(durationSec) || points.length < 2) continue;
    out.push({
      distanceM,
      durationSec,
      points: points.map((p) => {
        const w = bd09ToWgs84(p.lat, p.lng);
        return { lat: w.lat, lng: w.lng };
      }),
    });
  }
  return out;
}

/**
 * 把百度 steps[].path（"lng,lat;lng,lat"）展开成点列。
 *
 * 百度有时返回形如 "lng,lat,-1.5,2.3" 的「相对位移」压缩串。识别到段内
 * 只有 2 个数字才认为是绝对坐标；否则视为压缩格式并放弃解析。
 */
function decodePolyline(steps: unknown): { lat: number; lng: number }[] {
  if (!Array.isArray(steps)) return [];
  const pts: { lat: number; lng: number }[] = [];
  for (const s of steps) {
    const path = (s as { path?: unknown }).path;
    if (typeof path !== 'string' || !path) continue;
    for (const pair of path.split(';')) {
      const nums = pair.split(',').map((n) => Number(n));
      // 绝对坐标必然是「lng,lat」两个数；压缩格式会有 4 个以上数字
      if (nums.length !== 2) return [];
      const lng = nums[0];
      const lat = nums[1];
      if (!Number.isFinite(lat) || !Number.isFinite(lng)) return [];
      pts.push({ lat, lng });
    }
  }
  return pts;
}

// ═══ 配置读取 ═══════════════════════════════════════════════════════════

/** 从环境变量读 AK。空字符串 = 未配置。 */
export function baiduAk(): string {
  return (process.env.BAIDU_AK ?? '').trim();
}

/** 是否启用百度路线规划（默认关闭，只把地址类接口交给百度以省额度）。 */
export function baiduRoutingEnabled(): boolean {
  const v = process.env.BAIDU_ROUTING;
  return v === '1' || v === 'true';
}

/** 把 BD-09 与 WGS-84 的往返转换暴露出去，便于测试与前端对齐。 */
export function wgs84ToBd09(lat: number, lng: number): LatLng {
  return fromWgs84(lat, lng, 'bd09');
}

export function toWgs84From(lat: number, lng: number, from: CoordSystem): LatLng {
  return toWgs84(lat, lng, from);
}
