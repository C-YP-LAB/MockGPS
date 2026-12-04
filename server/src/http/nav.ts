/**
 * 导航路线规划（零 key）：Nominatim 地址检索 + OSRM / FOSSGIS 路网规划。
 *
 * 为什么放在服务端：
 *  - Nominatim 的 Usage Policy 要求可识别的 User-Agent 且 ≤1 req/s，
 *    只有集中出口才能把限速做对一个地方；浏览器直连必然被限流甚至封禁。
 *  - 上游坐标是 WGS-84，前端地图可能用 GCJ-02/BD-09，转换放在一处更可靠。
 *  - 缓存 + 在途去重能显著降低演示服务（project-osrm.org）的压力。
 *
 * ── 安全边界 ─────────────────────────────────────────────────────────────
 *  - 上游主机是硬编码白名单，绝不接受用户提供的 URL；
 *  - 查询参数只做数值/枚举校验，不拼接用户原文；
 *  - 所有出站请求都是 GET，8s 超时，不跟随重定向；
 *  - 规划结果不落盘（缓存仅内存），不写入 data/ 目录。
 */

import type { FastifyInstance } from 'fastify';
import { fromWgs84, isCoordSystem, toWgs84, type CoordSystem } from '../core/coords.ts';
import type { PreparedRoute, RoutePoint, RouteSource, RoutePrepareMeta } from '../core/route.ts';
import { ImportError } from '../importer/xlsx.ts';
import { config } from '../config.ts';
import { parsePlaybackOpts, shouldPinPrep, toPrepareMeta } from './playbackOpts.ts';
import { BaiduError, baiduAk, baiduGeocode, baiduReverse, baiduSuggest, type BaiduAddress } from './baidu.ts';

const API = '/api/v1';
const USER_AGENT = 'MockGPS/1.0 (local dev)';
const TIMEOUT_MS = 8_000;

export type NavProfile = 'driving' | 'walking' | 'cycling';
const PROFILES: NavProfile[] = ['driving', 'walking', 'cycling'];

export interface NavPoint {
  lat: number;
  lng: number;
}

export interface NavRouteOption {
  id: string;
  distanceM: number;
  durationSec: number;
  distanceText: string;
  durationText: string;
  summary: string;
  points: NavPoint[];
}

export interface NavRouteResult {
  profile: NavProfile;
  coord: CoordSystem;
  routes: NavRouteOption[];
}

export interface GeocodeHit {
  name: string;
  displayName: string;
  lat: number;
  lng: number;
  type: string;
  bbox?: [number, number, number, number];
}

/** 注入依赖：路由注册与默认速度来自 app.ts，nav.ts 不自己持有可变状态。 */
export interface NavDeps {
  /** 与 app.ts 内 registerRoute 一致的签名 */
  registerRoute: (src: RouteSource, prep?: RoutePrepareMeta) => PreparedRoute;
  settings: { defaultSpeedMps: number };
  /** 落日志（可选，便于测试静默） */
  log?: (msg: string) => void;
}

// ═══ 纯函数：坐标重排与响应归一化（导出便于离线单测） ═══════════════════

/**
 * GeoJSON LineString 的坐标是 [lng, lat]（与直觉相反！）。
 * 这里集中做一次重排，避免任何调用点再手写 [1]/[0]。
 * 非法坐标（越界/非有限/空值）直接丢弃 —— 宁可少一两个点，也不要生成 NaN 轨迹。
 *
 * 注意不能用裸 Number()：`Number(null) === 0`、`Number('') === 0`，
 * 上游返回空数组元素时会被错误地解释成赤道本初子午线上的 (0,0) 点。
 */
export function coordsFromGeoJson(coords: unknown): NavPoint[] {
  if (!Array.isArray(coords)) return [];
  const num = (v: unknown): number => {
    if (typeof v === 'number') return Number.isFinite(v) ? v : NaN;
    if (typeof v === 'string') {
      const t = v.trim();
      return t === '' ? NaN : Number(t);
    }
    return NaN;
  };
  const out: NavPoint[] = [];
  for (const raw of coords) {
    if (!Array.isArray(raw) || raw.length < 2) continue;
    const lng = num(raw[0]);
    const lat = num(raw[1]);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) continue;
    if (lat < -90 || lat > 90 || lng < -180 || lng > 180) continue;
    out.push({ lat, lng });
  }
  return out;
}

/** 米 → 人类可读距离。 */
export function formatDistance(m: number): string {
  if (!Number.isFinite(m) || m <= 0) return '0 m';
  if (m < 1000) return `${Math.round(m)} m`;
  return `${(m / 1000).toFixed(1)} km`;
}

/** 秒 → 「X 小时 Y 分」/「X 分 Y 秒」/「X 秒」。示例：528 → 「8 分 48 秒」 */
export function formatDuration(sec: number): string {
  if (!Number.isFinite(sec) || sec <= 0) return '0 秒';
  const total = Math.round(sec);
  if (total < 60) return `${total} 秒`;
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return s > 0 ? `${h} 小时 ${m} 分 ${s} 秒` : `${h} 小时 ${m} 分`;
  return s > 0 ? `${m} 分 ${s} 秒` : `${m} 分`;
}

/** OSRM legs[].steps[] 的最小形状（只需要 name） */
interface OsrmStepLike {
  name?: unknown;
}

/** OSRM（含 FOSSGIS）单条路线的最小形状 */
interface OsrmRouteLike {
  distance?: unknown;
  duration?: unknown;
  geometry?: { coordinates?: unknown };
  legs?: { summary?: unknown; steps?: OsrmStepLike[] }[];
}

export interface OsrmJsonLike {
  code?: unknown;
  message?: unknown;
  routes?: unknown;
}

/** 无意义的道路名：OSRM 对无名路段返回空串或 "-" */
function isUsableRoadName(name: string): boolean {
  return name.length > 0 && name !== '-' && name !== '无名路';
}

/**
 * 提炼「经由 X 路、Y 街」。
 *
 * 优先用 legs[].steps[].name：OSRM 的 leg.summary 常常是空串（实测 FOSSGIS 的
 * 驾车响应就是），而 steps 里每一段都带真实路名（如「南池子大街」「东长安街」）。
 * 取前两条不同道路即可 —— 再长会撑爆 UI，也没有信息增量。
 */
function summaryFromLegs(route: OsrmRouteLike): string {
  const parts: string[] = [];
  const push = (raw: string): void => {
    for (const name of raw.split(',')) {
      const t = name.trim();
      if (isUsableRoadName(t) && !parts.includes(t)) parts.push(t);
      if (parts.length >= 2) return;
    }
  };

  for (const leg of route.legs ?? []) {
    for (const step of leg?.steps ?? []) {
      if (typeof step?.name === 'string') push(step.name);
      if (parts.length >= 2) break;
    }
    if (parts.length >= 2) break;
    if (typeof leg?.summary === 'string') push(leg.summary);
    if (parts.length >= 2) break;
  }

  if (parts.length === 0) return '按最短路径规划';
  return `经由 ${parts.join('、')}`;
}

/**
 * 把 OSRM 响应归一化成前端契约形状。
 * @param outCoord 返回几何使用的坐标系（内部先按 WGS-84 解析，再整体转换）
 * @throws ImportError('NAV_NO_ROUTE') 当上游明确表示无路可走
 * @throws ImportError('NAV_BAD_RESPONSE') 当响应结构不可识别
 */
export function normalizeOsrmResponse(
  json: unknown,
  opts: { profile: NavProfile; coord: CoordSystem },
): NavRouteOption[] {
  const body = (json ?? {}) as OsrmJsonLike;
  const code = typeof body.code === 'string' ? body.code : '';

  if (code === 'NoRoute' || code === 'NoSegment') {
    throw new ImportError('NAV_NO_ROUTE', '两点之间没有找到可通行的路线，请换个起终点或出行方式');
  }

  if (!Array.isArray(body.routes)) {
    throw new ImportError('NAV_BAD_RESPONSE', '导航服务返回了无法识别的数据', code || undefined);
  }

  const routes: NavRouteOption[] = [];
  for (let i = 0; i < body.routes.length; i++) {
    const r = (body.routes[i] ?? {}) as OsrmRouteLike;
    const distanceM = Number(r.distance);
    const durationSec = Number(r.duration);
    if (!Number.isFinite(distanceM) || !Number.isFinite(durationSec)) continue;
    if (distanceM <= 0) continue;

    const wgsPoints = coordsFromGeoJson(r.geometry?.coordinates);
    if (wgsPoints.length < 2) continue;

    // 内部一律 WGS-84；只有输出时才转到请求的坐标系
    const points: NavPoint[] =
      opts.coord === 'wgs84'
        ? wgsPoints
        : wgsPoints.map((p) => {
            const c = fromWgs84(p.lat, p.lng, opts.coord);
            return { lat: c.lat, lng: c.lng };
          });

    routes.push({
      id: `r${routes.length}`,
      distanceM: Math.round(distanceM * 10) / 10,
      durationSec: Math.round(durationSec * 10) / 10,
      distanceText: formatDistance(distanceM),
      durationText: formatDuration(durationSec),
      summary: summaryFromLegs(r),
      points,
    });
  }

  if (routes.length === 0) {
    throw new ImportError('NAV_NO_ROUTE', '导航服务没有返回可用路线');
  }
  return routes;
}

// ═══ 通用：带超时的 GET + TTL/LRU 缓存 + 在途去重 ════════════════════════

interface CacheEntry<T> {
  value: T;
  at: number;
}

/** 极简 TTL + 容量上限缓存（插入顺序即淘汰顺序）。 */
class TtlCache<T> {
  private readonly map = new Map<string, CacheEntry<T>>();
  private readonly max: number;
  private readonly ttlMs: number;

  constructor(max: number, ttlMs: number) {
    this.max = max;
    this.ttlMs = ttlMs;
  }

  get(key: string): T | undefined {
    const e = this.map.get(key);
    if (!e) return undefined;
    if (Date.now() - e.at > this.ttlMs) {
      this.map.delete(key);
      return undefined;
    }
    return e.value;
  }

  set(key: string, value: T): void {
    if (this.max <= 0) return;
    if (this.map.has(key)) this.map.delete(key);
    this.map.set(key, { value, at: Date.now() });
    while (this.map.size > this.max) {
      const oldest = this.map.keys().next();
      if (oldest.done) break;
      this.map.delete(oldest.value);
    }
  }

  get size(): number {
    return this.map.size;
  }

  clear(): void {
    this.map.clear();
  }
}

/**
 * 发起 GET 并解析 JSON。
 *
 * 关键点：OSRM 用 **HTTP 400 + body {code:"NoRoute"}** 表达"无路可走"，
 * 所以不能一看到 !res.ok 就抛错 —— 否则前端只会看到笼统的"服务不可用"。
 * 这里把状态码和 JSON 一起返回，由调用方按业务码判断。
 */
async function fetchUpstreamJson(
  url: string,
  extraHeaders: Record<string, string> = {},
  timeoutMs: number = TIMEOUT_MS,
): Promise<{ status: number; json: unknown }> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: 'GET',
      redirect: 'error',
      signal: ctrl.signal,
      headers: {
        'user-agent': USER_AGENT,
        accept: 'application/json',
        ...extraHeaders,
      },
    });
    const text = await res.text();
    let json: unknown = null;
    try {
      json = text ? (JSON.parse(text) as unknown) : null;
    } catch {
      json = null;
    }
    return { status: res.status, json };
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') {
      throw new ImportError('NAV_TIMEOUT', '导航服务响应超时（8 秒），请稍后重试');
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

/** 严格版：只接受 2xx，其余一律抛错（用于地址检索）。 */
async function fetchJson(
  url: string,
  extraHeaders: Record<string, string> = {},
  timeoutMs: number = TIMEOUT_MS,
): Promise<unknown> {
  const { status, json } = await fetchUpstreamJson(url, extraHeaders, timeoutMs);
  if (status < 200 || status >= 300) throw new Error(`上游 HTTP ${status}`);
  return json;
}

/**
 * 地址检索的上游预算：比规划短（4s）。
 *
 * 理由：地址检索有两条候选上游，必须给后备留出时间，否则用户要等满 8+8 秒。
 * 规划只有一条主力上游（失败会换备选），8s 更从容。
 */
const GEOCODE_TIMEOUT_MS = 4_000;

// ═══ 地址检索（Nominatim，失败时回退 Photon） ═══════════════════════════

const NOMINATIM_URL = 'https://nominatim.openstreetmap.org/search';
/** 反向地理编码：坐标 → 路名。地图选点的兜底通道 */
const NOMINATIM_REVERSE_URL = 'https://nominatim.openstreetmap.org/reverse';
/** 备用地址检索：Photon 由 komoot 提供，同样无需 key，字段与 Nominatim 不同需单独归一化 */
const PHOTON_URL = 'https://photon.komoot.io/api/';
/** Usage Policy：≤1 req/s。用一条 promise 链做串行门闩，天然排队且不会并发突刺。 */
const NOMINATIM_MIN_INTERVAL_MS = 1000;
let nominatimGate: Promise<void> = Promise.resolve();
let nominatimLastCall = 0;

function nominatimQueue<T>(task: () => Promise<T>): Promise<T> {
  const run = nominatimGate.then(async () => {
    const wait = NOMINATIM_MIN_INTERVAL_MS - (Date.now() - nominatimLastCall);
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    try {
      return await task();
    } finally {
      nominatimLastCall = Date.now();
    }
  });
  // 门闩无论如何都要释放，否则一次失败会让后续请求永久挂起
  nominatimGate = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

/**
 * Photon（komoot）→ GeocodeHit。
 * Photon 的返回是 GeoJSON FeatureCollection，坐标顺序是 [lng, lat]，
 * properties 里带 name / city / street / osm_value，没有现成的完整地址串，这里自行拼接。
 */
export function normalizePhoton(json: unknown): GeocodeHit[] {
  const features = (json as { features?: unknown } | null)?.features;
  if (!Array.isArray(features)) return [];
  const out: GeocodeHit[] = [];

  for (const raw of features) {
    const f = (raw ?? {}) as { geometry?: { coordinates?: unknown }; properties?: Record<string, unknown> };
    const coords = f.geometry?.coordinates;
    if (!Array.isArray(coords) || coords.length < 2) continue;
    // Photon 同样是 [lng, lat]
    const pts = coordsFromGeoJson([coords]);
    if (pts.length === 0) continue;
    const { lat, lng } = pts[0];

    const p = f.properties ?? {};
    const str = (k: string): string => (typeof p[k] === 'string' ? (p[k] as string) : '');
    const name = str('name') || str('street') || str('city') || `${lat.toFixed(5)}, ${lng.toFixed(5)}`;
    // 拼一个与 Nominatim display_name 风格一致的完整地址（去重、由细到粗）
    const parts = [name, str('street'), str('district'), str('city'), str('county'), str('state'), str('country')]
      .map((s) => s.trim())
      .filter((s, i, arr) => s && arr.indexOf(s) === i);
    const displayName = parts.join(', ');

    out.push({
      name,
      displayName,
      lat,
      lng,
      type: str('osm_value') || str('type') || 'place',
    });
  }
  return out;
}

/** Nominatim → GeocodeHit。导出以便离线单测（传 fixture 即可）。 */
export function normalizeNominatim(json: unknown): GeocodeHit[] {
  if (!Array.isArray(json)) return [];
  const out: GeocodeHit[] = [];
  for (const raw of json) {
    const o = (raw ?? {}) as Record<string, unknown>;
    const lat = Number(o.lat);
    const lng = Number(o.lon ?? o.lng);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) continue;
    if (lat < -90 || lat > 90 || lng < -180 || lng > 180) continue;

    const displayName = typeof o.display_name === 'string' ? o.display_name : '';
    // name 取门牌/地名/道路的第一个非空字段；display_name 是完整地址
    const name =
      (typeof o.name === 'string' && o.name.trim()) ||
      displayName.split(',')[0]?.trim() ||
      `${lat.toFixed(5)}, ${lng.toFixed(5)}`;

    const hit: GeocodeHit = {
      name,
      displayName,
      lat,
      lng,
      type: typeof o.type === 'string' ? o.type : typeof o.class === 'string' ? o.class : 'place',
    };
    const bbox = o.boundingbox;
    if (Array.isArray(bbox) && bbox.length === 4) {
      const nums = bbox.map(Number);
      // Nominatim 的 boundingbox 顺序是 [south, north, west, east]
      if (nums.every(Number.isFinite)) {
        hit.bbox = [nums[0], nums[1], nums[2], nums[3]] as [number, number, number, number];
      }
    }
    out.push(hit);
  }
  return out;
}

// ═══ 路网规划上游 ════════════════════════════════════════════════════════

const OSRM_DEMO = 'https://router.project-osrm.org/route/v1';
const FOSSGIS = 'https://routing.openstreetmap.de';

/**
 * 每个 profile 的上游候选（按顺序尝试）。
 * FOSSGIS 的 foot/bike 仍然把 profile 写在路径里为 `driving`
 * —— 实际路由由主机名（routed-foot / routed-bike）决定，这是它的约定。
 */
function upstreamCandidates(profile: NavProfile): string[] {
  const forced = process.env.NAV_UPSTREAM === 'osrm';
  const osrm = `${OSRM_DEMO}/driving`;
  if (forced) return [osrm];
  switch (profile) {
    case 'walking':
      return [`${FOSSGIS}/routed-foot/route/v1/driving`, osrm];
    case 'cycling':
      return [`${FOSSGIS}/routed-bike/route/v1/driving`, osrm];
    case 'driving':
    default:
      return [`${FOSSGIS}/routed-car/route/v1/driving`, osrm];
  }
}

function osrmUrl(base: string, from: NavPoint, to: NavPoint, alternatives: boolean): string {
  // OSRM 路径里的坐标顺序是 lng,lat（!!! 与常见 lat,lng 相反）
  const coords = `${from.lng.toFixed(6)},${from.lat.toFixed(6)};${to.lng.toFixed(6)},${to.lat.toFixed(6)}`;
  const params = new URLSearchParams({
    overview: 'full',
    geometries: 'geojson',
    // steps=true 只为取真实路名做「经由 X 路」摘要：leg.summary 实测常为空。
    // 代价是响应体大 4 倍左右，但结果会缓存 5 分钟，实际请求量很低。
    steps: 'true',
    annotations: 'false',
    alternatives: alternatives ? '3' : 'false',
  });
  return `${base}/${coords}?${params.toString()}`;
}

// ═══ 路由注册 ════════════════════════════════════════════════════════════

export function registerNavRoutes(app: FastifyInstance, deps: NavDeps): void {
  const disabled = process.env.NAV_DISABLE === '1' || process.env.NAV_DISABLE === 'true';
  const geocodeCache = new TtlCache<GeocodeHit[]>(500, 10 * 60 * 1000);
  const routeCache = new TtlCache<NavRouteOption[]>(200, 5 * 60 * 1000);
  const reverseCache = new TtlCache<Record<string, unknown>>(500, 30 * 60 * 1000);
  /** 在途去重：相同 key 的并发请求共享同一次上游调用 */
  const inflight = new Map<string, Promise<NavRouteOption[]>>();
  const log = deps.log ?? (() => {});

  function ensureEnabled(): void {
    if (disabled) {
      throw new ImportError('NAV_DISABLED', '本机已通过 NAV_DISABLE=1 关闭导航功能');
    }
  }

  // ── GET /nav/geocode ────────────────────────────────────────────────────
  app.get(`${API}/nav/geocode`, async (req) => {
    ensureEnabled();
    const q = req.query as Record<string, unknown>;
    const text = typeof q.q === 'string' ? q.q.trim() : '';
    // 空搜索词是客户端错误，不该走 502 上游语义
    if (!text) throw new ImportError('BAD_REQUEST', '请输入要搜索的地点名称');
    if (text.length > 200) throw new ImportError('BAD_REQUEST', '搜索词过长（最多 200 字）');
    const limitRaw = Number(q.limit ?? 5);
    const limit = Number.isFinite(limitRaw) ? Math.max(1, Math.min(10, Math.round(limitRaw))) : 5;

    const ak = baiduAk();
    const key = `${ak ? 'bd' : 'osm'}|${text.toLowerCase()}|${limit}`;
    const hit = geocodeCache.get(key);
    if (hit) return hit;

    // 有百度 AK 时优先百度：它的中文门牌库远好于 OSM。
    // 遇到 AK/权限类错误（fatal）就不再重试，直接落到 OSM。
    if (ak) {
      try {
        const places = await baiduSuggest(text, { ak, limit });
        const hits: GeocodeHit[] = places.map((p) => ({
          name: p.name,
          // 百度把 name 与 address 分开给，拼起来才是完整的消歧信息
          displayName: p.address ? `${p.name}, ${p.address}` : p.name,
          lat: p.lat,
          lng: p.lng,
          type: p.level,
        }));
        if (hits.length > 0) {
          geocodeCache.set(key, hits);
          return hits;
        }
        log(`[nav] 百度地址搜索无结果，回退 OSM：${text}`);
      } catch (err) {
        const fatal = err instanceof BaiduError && err.fatal;
        log(`[nav] 百度地址搜索失败（${fatal ? 'AK/权限' : '临时'}）：${(err as Error).message}`);
      }
    }

    // 依次尝试：Nominatim（字段最全）→ Photon（备用基础设施）。
    // 两条上游都不通时才报错，避免单一服务抖动直接废掉整个功能。
    const errors: string[] = [];

    const nominatimParams = new URLSearchParams({
      q: text,
      format: 'json',
      limit: String(limit),
      addressdetails: '0',
      'accept-language': 'zh-CN',
    });
    try {
      const json = await nominatimQueue(() =>
        fetchJson(`${NOMINATIM_URL}?${nominatimParams.toString()}`, { 'accept-language': 'zh-CN' }, GEOCODE_TIMEOUT_MS),
      );
      const hits = normalizeNominatim(json);
      if (hits.length > 0) {
        geocodeCache.set(key, hits);
        return hits;
      }
      errors.push('Nominatim 无结果');
    } catch (err) {
      errors.push(`Nominatim：${err instanceof Error ? err.message : String(err)}`);
    }

    const photonParams = new URLSearchParams({ q: text, limit: String(limit), lang: 'default' });
    try {
      const json = await fetchJson(
        `${PHOTON_URL}?${photonParams.toString()}`,
        { 'accept-language': 'zh-CN' },
        GEOCODE_TIMEOUT_MS,
      );
      const hits = normalizePhoton(json);
      geocodeCache.set(key, hits);
      return hits;
    } catch (err) {
      errors.push(`Photon：${err instanceof Error ? err.message : String(err)}`);
    }

    log(`[nav] 地址搜索失败：${errors.join(' | ')}`);
    throw new ImportError(
      'GEOCODE_FAILED',
      '地址搜索服务暂时不可用，请稍后重试，或直接输入坐标（lat,lng）',
      errors,
    );
  });

  // ── GET /nav/reverse ────────────────────────────────────────────────────
  // 地图选点：任意坐标 → 结构化地址 + 路名。
  // 百度在中国境内的路名覆盖远好于 Nominatim（后者常返回空 road）。
  app.get(`${API}/nav/reverse`, async (req) => {
    ensureEnabled();
    const q = req.query as Record<string, unknown>;
    const lat = Number(q.lat);
    const lng = Number(q.lng);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
      throw new ImportError('BAD_COORD', '请提供有效的 lat/lng');
    }
    if (lat < -90 || lat > 90 || lng < -180 || lng > 180) {
      throw new ImportError('BAD_COORD', `坐标越界：${lat}, ${lng}`);
    }
    const from: CoordSystem = isCoordSystem(q.coord) ? q.coord : 'wgs84';
    // 统一到内部 WGS-84
    const w = toWgs84(lat, lng, from);

    const cacheKey = `${w.lat.toFixed(5)},${w.lng.toFixed(5)}`;
    const cached = reverseCache.get(cacheKey);
    if (cached) return cached;

    const ak = baiduAk();
    if (ak) {
      try {
        const addr = await baiduReverse(w.lat, w.lng, { ak });
        if (addr) {
          const out = {
            coord: 'wgs84' as const,
            lat: w.lat,
            lng: w.lng,
            /** 一句话地址，可直接填进输入框 */
            formatted:
              addr.formatted ||
              [addr.province, addr.city, addr.district, addr.street, addr.streetNumber].filter(Boolean).join(''),
            /** 路名 —— 地图选点时展示这个 */
            street: addr.street,
            streetNumber: addr.streetNumber,
            province: addr.province,
            city: addr.city,
            district: addr.district,
            township: addr.township,
            poi: addr.poi,
            level: addr.level,
            source: 'baidu' as const,
          };
          reverseCache.set(cacheKey, out);
          return out;
        }
      } catch (err) {
        log(`[nav] 百度反查路名失败，回退 Nominatim：${(err as Error).message}`);
      }
    }

    // 回退：Nominatim 反向地理编码（免 key，路名级可用）
    const params = new URLSearchParams({
      lat: String(w.lat),
      lon: String(w.lng),
      format: 'jsonv2',
      'accept-language': 'zh-CN',
      zoom: '18',
      addressdetails: '1',
    });
    try {
      const json = (await nominatimQueue(() =>
        fetchJson(`${NOMINATIM_REVERSE_URL}?${params.toString()}`, { 'accept-language': 'zh-CN' }, GEOCODE_TIMEOUT_MS),
      )) as Record<string, unknown>;
      const a = (json.address ?? {}) as Record<string, unknown>;
      const s = (v: unknown): string => (typeof v === 'string' ? v : '');
      const street = s(a.road) || s(a.pedestrian) || s(a.footway) || s(a.neighbourhood) || '';
      const out = {
        coord: 'wgs84' as const,
        lat: w.lat,
        lng: w.lng,
        formatted: s(json.display_name) || street,
        street,
        streetNumber: s(a.house_number),
        province: s(a.state) || s(a.province),
        city: s(a.city) || s(a.town) || s(a.county),
        district: s(a.suburb) || s(a.city_district),
        township: s(a.town) || s(a.village),
        poi: s(json.name),
        level: s(json.type),
        source: 'nominatim' as const,
      };
      reverseCache.set(cacheKey, out);
      return out;
    } catch (err) {
      log(`[nav] 反查路名全部失败：${(err as Error).message}`);
      throw new ImportError(
        'REVERSE_FAILED',
        '无法解析该位置的路名，请检查网络或改用地址输入',
      );
    }
  });

  // ── GET /nav/route ──────────────────────────────────────────────────────
  app.get(`${API}/nav/route`, async (req) => {
    ensureEnabled();
    const q = req.query as Record<string, unknown>;

    const num = (v: unknown): number => (typeof v === 'number' ? v : Number(v));
    const fromLat = num(q.fromLat);
    const fromLng = num(q.fromLng);
    const toLat = num(q.toLat);
    const toLng = num(q.toLng);
    for (const [name, v, min, max] of [
      ['fromLat', fromLat, -90, 90],
      ['toLat', toLat, -90, 90],
      ['fromLng', fromLng, -180, 180],
      ['toLng', toLng, -180, 180],
    ] as [string, number, number, number][]) {
      if (!Number.isFinite(v) || v < min || v > max) {
        throw new ImportError('BAD_COORD', `参数 ${name} 非法（应在 [${min}, ${max}] 内）`);
      }
    }

    const profileRaw = typeof q.profile === 'string' ? q.profile : 'driving';
    if (!PROFILES.includes(profileRaw as NavProfile)) {
      throw new ImportError('BAD_PROFILE', `profile 只能是 ${PROFILES.join(' | ')}`);
    }
    const profile = profileRaw as NavProfile;
    const coord: CoordSystem = isCoordSystem(q.coord) ? q.coord : 'wgs84';
    const alternatives = !(q.alternatives === 'false' || q.alternatives === '0' || q.alternatives === false);

    // 入站坐标可能是 gcj02/bd09 —— 上游只认 WGS-84
    const fromW = toWgs84(fromLat, fromLng, coord);
    const toW = toWgs84(toLat, toLng, coord);

    // 5 位小数 ≈ 1m：足够区分意图，又能让同一路口的重复点击命中缓存
    const key =
      `${fromW.lat.toFixed(5)},${fromW.lng.toFixed(5)};` +
      `${toW.lat.toFixed(5)},${toW.lng.toFixed(5)}|${profile}|${alternatives ? 'alt' : 'one'}|${coord}`;

    const cached = routeCache.get(key);
    if (cached) return { profile, coord, routes: cached } satisfies NavRouteResult;

    const existing = inflight.get(key);
    if (existing) return { profile, coord, routes: await existing } satisfies NavRouteResult;

    const task = (async (): Promise<NavRouteOption[]> => {
      const candidates = upstreamCandidates(profile);
      let lastErr: unknown = null;
      for (const base of candidates) {
        try {
          // OSRM 用 400 + {code:"NoRoute"} 表达无路，交给 normalizeOsrmResponse 归一化
          const { status, json } = await fetchUpstreamJson(osrmUrl(base, fromW, toW, alternatives));
          if (status < 200 || status >= 300) {
            const code = (json as { code?: unknown } | null)?.code;
            if (code === 'NoRoute' || code === 'NoSegment') {
              throw new ImportError('NAV_NO_ROUTE', '两点之间没有找到可通行的路线，请换个起终点或出行方式');
            }
            throw new Error(`上游 HTTP ${status}`);
          }
          const routes = normalizeOsrmResponse(json, { profile, coord });
          routeCache.set(key, routes);
          return routes;
        } catch (err) {
          lastErr = err;
          // 明确的业务错误（无路）不换上游重试，否则前端要白等一倍超时
          if (err instanceof ImportError && err.code === 'NAV_NO_ROUTE') throw err;
          log(`[nav] 上游 ${new URL(base).host} 失败：${err instanceof Error ? err.message : String(err)}`);
        }
      }
      if (lastErr instanceof ImportError) throw lastErr;
      throw new ImportError('NAV_BAD_RESPONSE', '所有导航服务都不可用，请稍后重试');
    })().finally(() => inflight.delete(key));

    inflight.set(key, task);
    return { profile, coord, routes: await task } satisfies NavRouteResult;
  });

  // ── POST /nav/import-route ──────────────────────────────────────────────
  app.post(`${API}/nav/import-route`, async (req) => {
    ensureEnabled();
    const body = (req.body ?? {}) as Record<string, unknown>;
    const coord: CoordSystem = isCoordSystem(body.coord) ? body.coord : 'wgs84';

    const profileRaw = typeof body.profile === 'string' ? body.profile : 'driving';
    const profile = PROFILES.includes(profileRaw as NavProfile) ? (profileRaw as NavProfile) : 'driving';

    // 两种入参形态：{points:[...]}（前端直传）或 {routes:[{points}], index:0}
    let rawPoints: unknown[] | null = Array.isArray(body.points) ? body.points : null;
    if (!rawPoints && Array.isArray(body.routes)) {
      const idxRaw = Number(body.index ?? 0);
      const idx = Number.isFinite(idxRaw) ? Math.max(0, Math.min(body.routes.length - 1, Math.round(idxRaw))) : 0;
      const chosen = body.routes[idx] as Record<string, unknown> | undefined;
      rawPoints = chosen && Array.isArray(chosen.points) ? chosen.points : null;
    }
    if (!rawPoints || rawPoints.length === 0) {
      throw new ImportError('BAD_REQUEST', '缺少 points 数组（或 routes[index].points）');
    }
    if (rawPoints.length > config.maxImportRows) {
      throw new ImportError('TOO_MANY_ROWS', `点数超过上限 ${config.maxImportRows}`);
    }

    const points: RoutePoint[] = rawPoints.map((p, i) => {
      const rec = (p ?? {}) as Record<string, unknown>;
      const lat = Number(rec.lat);
      const lng = Number(rec.lng);
      if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
        throw new ImportError('BAD_POINT', `第 ${i + 1} 个点缺少有效经纬度`);
      }
      if (lat < -90 || lat > 90 || lng < -180 || lng > 180) {
        throw new ImportError('BAD_POINT', `第 ${i + 1} 个点坐标越界`);
      }
      const w = toWgs84(lat, lng, coord);
      return { lat: w.lat, lng: w.lng };
    });

    // 相邻重复点会让采样出现零长度段，删掉更干净（导航折线本身很少有重复点）
    const dedup: RoutePoint[] = [];
    for (const p of points) {
      const last = dedup[dedup.length - 1];
      if (last && last.lat === p.lat && last.lng === p.lng) continue;
      dedup.push(p);
    }
    if (dedup.length < 2) {
      throw new ImportError('BAD_POINT', '路线至少需要两个不同的点');
    }

    const name =
      typeof body.name === 'string' && body.name.trim()
        ? body.name.trim()
        : `导航路线 ${new Date().toLocaleString('zh-CN', { hour12: false })}`;

    const src: RouteSource = {
      id: 'r_' + Math.random().toString(36).slice(2, 12),
      name,
      points: dedup,
      createdAt: Date.now(),
      coordIn: coord,
      warnings: [],
      skipped: 0,
    };

    // 规划路线没有时间戳；允许调用方顺带指定匀速与缓动（前端当前不传）。
    // 与 /routes/import 共用同一套解析，避免两处对 "false"/km-h 的处理产生分歧。
    const pb = parsePlaybackOpts(body);
    const prep: RoutePrepareMeta | undefined = shouldPinPrep(pb)
      ? toPrepareMeta(pb, deps.settings.defaultSpeedMps)
      : undefined;

    const prepared = deps.registerRoute(src, prep);

    return {
      routeId: src.id,
      name: src.name,
      points: dedup.length,
      duration: Math.round(prepared.totalDuration * 100) / 100,
      distanceM: Math.round(prepared.totalDistance * 10) / 10,
      hasTimestamps: prepared.hasTimestamps,
      profile,
      coord,
    };
  });

  app.addHook('onClose', async () => {
    geocodeCache.clear();
    routeCache.clear();
    inflight.clear();
  });

  app.log.info(
    disabled
      ? `导航功能已关闭（NAV_DISABLE=1）→ ${API}/nav/*`
      : `导航就绪 → ${API}/nav/geocode | ${API}/nav/route | ${API}/nav/import-route（上游 ${
          process.env.NAV_UPSTREAM ?? 'fossgis+osrm'
        }）`,
  );
}
