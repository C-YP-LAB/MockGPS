/**
 * 瓦片源声明（唯一事实来源：前端渲染、空白探测、服务端代理白名单都读这里）。
 *
 * crs 是该瓦片所在坐标系 —— Leaflet 只认一种投影，所以当瓦片是 GCJ-02 时，
 * 所有 WGS-84 真值在渲染前必须做投影（见 mapController.project）。
 *
 * ── URL 占位符顺序是最容易踩的坑 ───────────────────────────────────────────
 *  - OSM / Carto / 高德 / 天地图：`{z}/{x}/{y}`（列在行前）
 *  - ArcGIS REST (Esri)：         `{z}/{y}/{x}`（**行在列前**）
 * 写反不会报错，只会静默返回错位图或 400。新增 Esri 源时务必确认顺序。
 *
 * ── 可用性结论均有实测依据 ─────────────────────────────────────────────────
 * 同一台中国网络机器，z12 / z15 / z17 三点采样（北京、上海、巴黎），
 * 记录字节数 + MD5 + 唯一色数。关键发现：
 *  - Carto：所有 z/x/y 返回同一张 2513 字节、16 色占位图（HTTP 200）→ 视觉空白。
 *  - Esri World_Street_Map：中国境内 z>=14 全部返回 2521 字节「无数据瓦片」；
 *    用户在 z15（本应用默认缩放）打开会看到空白矩形。故 maxZoom 压到 13。
 *  - Esri Canvas/World_*_Gray_Base：全球 z>=17 无数据，故 maxZoom=16。
 *  - Esri World_Imagery：中国/欧美 z12–z19 均返回真实影像 → 选为默认。
 *  - 高德：中国境内正常；境外返回 179 字节空白 → 标记 cn-only。
 * 详见 README「瓦片源」一节，请勿仅凭直觉修改 reliability / maxZoom 字段。
 */

export type TileCrs = 'wgs84' | 'gcj02';

/**
 * 可靠性提示，用于 UI 徽标与「是否需要探测/回退」判断：
 *  - verified  ：实测可返回真实内容，可安全做默认；
 *  - flaky     ：部分网络/区域返回空白占位图，需探测与回退；
 *  - cn-only   ：仅中国境内有效，境外返回空白；
 *  - needs-key ：需用户自备密钥，未配置必然失败。
 */
export type TileReliability = 'verified' | 'flaky' | 'cn-only' | 'needs-key';

/** 覆盖范围：global = 全球，cn = 主要面向中国境内。 */
export type TileRegion = 'global' | 'cn';

export interface TileProvider {
  id: string;
  label: string;
  /** 含占位符的 URL 模板（{z}/{x}/{y}/{s}/{r}/{key}） */
  url: string;
  attribution: string;
  subdomains?: string[];
  /** Leaflet 侧的最大缩放；超出后 Leaflet 不再请求瓦片（会显示空白） */
  maxZoom: number;
  crs: TileCrs;
  /** 是否需要用户自备 key */
  needsKey?: boolean;
  /** 本地自用/合规提示 */
  note?: string;
  /**
   * 该源不可用时自动切换到的目标源 id。
   * 必须存在于 PROVIDERS 中，且不得指向自身（见 validateProviderCatalog）。
   */
  fallbackId?: string;
  reliability: TileReliability;
  region: TileRegion;
  /** 面向用户的可用性说明（顶栏 tooltip 直接展示） */
  reliabilityNote: string;
}

/**
 * 默认瓦片源。
 *
 * 为什么不选 Esri World Street（按色数/延迟它更"漂亮"）：实测它在**中国境内
 * z>=14 全部返回无数据瓦片**，而本应用默认缩放是 15 —— 选它等于复现
 * 「打开看不到地图」的原 bug。World Imagery 在 z12–z19 全程有真实内容，
 * 全球可用且免 key，因此作为唯一无争议的默认。
 *
 * 想换风格请改这里，不要改 PROVIDERS 顺序 —— MapController/UI/文档都读此常量。
 */
export const DEFAULT_PROVIDER_ID = 'esri-imagery';

export const PROVIDERS: TileProvider[] = [
  // ── Esri（ArcGIS REST，注意 {z}/{y}/{x} 顺序） ───────────────────────────
  {
    id: 'esri-imagery',
    label: 'Esri 卫星影像（推荐·免key）',
    url: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
    attribution: 'Tiles &copy; Esri &mdash; Source: Esri, Maxar, Earthstar Geographics',
    maxZoom: 19,
    crs: 'wgs84',
    reliability: 'verified',
    region: 'global',
    reliabilityNote: '实测中国/欧美 z12–z19 均为真实影像',
    // 回退目标必须是同一 CRS（wgs84）：自动回退时悄悄切到高德（GCJ-02）会让
    // 视口整体偏移 300–500m，用户会以为“地图跳了”。宁可换服务不换坐标系。
    fallbackId: 'esri-darkgray',
  },
  {
    id: 'esri-darkgray',
    label: 'Esri 暗色底图（免key·z≤16）',
    url: 'https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Base/MapServer/tile/{z}/{y}/{x}',
    attribution: 'Tiles &copy; Esri &mdash; Esri, HERE, Garmin, OpenStreetMap contributors',
    // 实测全球 z>=17 均为 2521 字节无数据瓦片；把上限压到 16，
    // 让 Leaflet 主动钳制缩放，而不是让用户在 17 级看到灰块。
    maxZoom: 16,
    crs: 'wgs84',
    reliability: 'verified',
    region: 'global',
    reliabilityNote: '实测全球 z≤16 有内容；z≥17 为无数据瓦片，故上限 16',
    fallbackId: 'esri-imagery',
  },
  {
    id: 'esri-street',
    label: 'Esri 街道图（中国区 z≤13）',
    url: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Street_Map/MapServer/tile/{z}/{y}/{x}',
    attribution: 'Tiles &copy; Esri &mdash; Esri, HERE, Garmin, OpenStreetMap contributors',
    // 实测：中国（北京/上海）z>=14 全部返回无数据瓦片，只有 z<=13 有真实内容。
    maxZoom: 13,
    crs: 'wgs84',
    reliability: 'flaky',
    region: 'global',
    reliabilityNote: '中国境内 z≥14 无数据（Esri 中国区未收录），故上限 13',
    fallbackId: 'esri-imagery',
  },

  // ── Carto（实测失效，保留以便按需排查/回退） ─────────────────────────────
  {
    id: 'carto-dark',
    label: 'Carto 暗色（⚠ 部分网络返回空白占位图）',
    url: 'https://{s}.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}{r}.png',
    attribution: '&copy; OpenStreetMap &copy; CARTO',
    subdomains: ['a', 'b', 'c', 'd'],
    maxZoom: 20,
    crs: 'wgs84',
    reliability: 'flaky',
    region: 'global',
    reliabilityNote: '实测本网络下所有瓦片均为同一张 2513 字节占位图（HTTP 200）',
    note: '占位图不会触发 tileerror，只能靠空白探测识别',
    fallbackId: 'esri-imagery',
  },
  {
    id: 'carto-light',
    label: 'Carto 亮色（⚠ 部分网络返回空白占位图）',
    url: 'https://{s}.basemaps.cartocdn.com/light_all/{z}/{x}/{y}{r}.png',
    attribution: '&copy; OpenStreetMap &copy; CARTO',
    subdomains: ['a', 'b', 'c', 'd'],
    maxZoom: 20,
    crs: 'wgs84',
    reliability: 'flaky',
    region: 'global',
    reliabilityNote: '与 dark_all 同一 CDN，实测同样返回空白占位图',
    fallbackId: 'esri-imagery',
  },

  // ── OSM ──────────────────────────────────────────────────────────────────
  {
    id: 'osm',
    label: 'OpenStreetMap（免key·国内可能不可达）',
    url: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
    attribution: '&copy; OpenStreetMap contributors',
    maxZoom: 19,
    crs: 'wgs84',
    reliability: 'flaky',
    region: 'global',
    reliabilityNote: '本机网络下连接超时，国内多数网络不稳定',
    fallbackId: 'esri-imagery',
  },

  // ── 高德（GCJ-02，仅中国境内有内容） ────────────────────────────────────
  {
    id: 'amap',
    label: '高德地图（国内最快·仅中国境内）',
    url: 'https://webrd0{s}.is.autonavi.com/appmaptile?lang=zh_cn&size=1&scale=1&style=8&x={x}&y={y}&z={z}',
    attribution: '&copy; 高德地图',
    subdomains: ['1', '2', '3', '4'],
    maxZoom: 18,
    crs: 'gcj02',
    reliability: 'cn-only',
    region: 'cn',
    reliabilityNote: '实测中国境内正常；境外（巴黎/纽约）返回 179 字节空白',
    note: '非官方公开端点，请仅用于个人本地调试',
    // 同类互为回退（同为 GCJ-02），避免跨坐标系导致视口偏移
    fallbackId: 'amap-sat',
  },
  {
    id: 'amap-sat',
    label: '高德卫星（仅中国境内）',
    url: 'https://webst0{s}.is.autonavi.com/appmaptile?style=6&x={x}&y={y}&z={z}',
    attribution: '&copy; 高德地图',
    subdomains: ['1', '2', '3', '4'],
    maxZoom: 18,
    crs: 'gcj02',
    reliability: 'cn-only',
    region: 'cn',
    reliabilityNote: '实测中国境内正常；境外返回空白占位图',
    note: '非官方公开端点，请仅用于个人本地调试',
    fallbackId: 'amap',
  },

  // ── 天地图 ───────────────────────────────────────────────────────────────
  {
    id: 'tianditu',
    label: '天地图（需自备 key）',
    url: 'https://t{s}.tianditu.gov.cn/vec_w/wmts?SERVICE=WMTS&REQUEST=GetTile&VERSION=1.0.0&LAYER=vec&STYLE=default&TILEMATRIXSET=w&FORMAT=tiles&TILEMATRIX={z}&TILEROW={y}&TILECOL={x}&tk={key}',
    attribution: '&copy; 天地图',
    subdomains: ['0', '1', '2', '3', '4', '5', '6', '7'],
    maxZoom: 18,
    crs: 'wgs84',
    needsKey: true,
    reliability: 'needs-key',
    region: 'cn',
    reliabilityNote: '未填 key 或 key 失效时会返回错误页而非图片',
    fallbackId: 'esri-imagery',
  },
];

/** 按 id 精确查表（不兜底，供内部与校验使用）。 */
export function providerById(id: string): TileProvider | undefined {
  return PROVIDERS.find((p) => p.id === id);
}

/** 未知 id 回退到默认源，避免调用方到处判空。 */
export function findProvider(id: string): TileProvider {
  return providerById(id) ?? (providerById(DEFAULT_PROVIDER_ID) as TileProvider);
}

/**
 * 把 {key} 替换为天地图密钥；其余占位符（{z}/{x}/{y}/{s}/{r}）交给 Leaflet。
 *
 * 需要 key 的源在**没有** key 时必须把 {key} 替换为空串，绝不能原样保留：
 * Leaflet 的 Util.template 遇到未赋值的 `{key}` 会直接抛
 * `No value provided for variable {key}`，导致整个图层创建失败、一张瓦片都不请求
 * （用户只会看到一个死掉的地图，且不触发任何 tileerror，无法被回退逻辑感知）。
 * 替换成空串后请求会真实发出并失败，从而走正常的 tileerror → 自动回退路径。
 */
export function tileUrl(p: TileProvider, key: string): string {
  if (!p.needsKey) return p.url;
  return p.url.replace('{key}', encodeURIComponent(key));
}

/**
 * 独立（不依赖 Leaflet）地构造某个具体瓦片的 URL。
 * 供空白探测与服务端代理复用，保证 URL 规则只有一处实现。
 */
export function tileUrlAt(
  p: TileProvider,
  z: number,
  x: number,
  y: number,
  key = '',
  subdomain?: string,
): string {
  let url = p.url
    .replace('{z}', String(z))
    .replace('{x}', String(x))
    .replace('{y}', String(y))
    .replace('{r}', '')
    .replace('{key}', encodeURIComponent(key));
  const s = subdomain ?? p.subdomains?.[0];
  if (s !== undefined) url = url.replace('{s}', s);
  return url;
}

/** 把 z/x/y 规整到合法范围（跨国际日期变更线时 x 环绕，y 钳制）。 */
export function normalizeTileCoord(z: number, x: number, y: number): { z: number; x: number; y: number } {
  const zi = Math.max(0, Math.min(22, Math.trunc(z)));
  const n = 2 ** zi;
  const xi = ((Math.trunc(x) % n) + n) % n;
  const yi = Math.max(0, Math.min(n - 1, Math.trunc(y)));
  return { z: zi, x: xi, y: yi };
}

/** 该源是否应在 UI 上显示「可能不可用」徽标。 */
export function isUnreliable(p: TileProvider): boolean {
  return p.reliability !== 'verified';
}

/** 徽标短文本（verified 返回空串）。 */
export function reliabilityBadge(p: TileProvider): string {
  switch (p.reliability) {
    case 'flaky':
      return '⚠不稳';
    case 'cn-only':
      return '仅中国';
    case 'needs-key':
      return '需key';
    default:
      return '';
  }
}

/**
 * 校验 PROVIDERS 的完整性（被测试调用）。
 * 返回人类可读的错误列表；空数组表示通过。
 */
export function validateProviderCatalog(): string[] {
  const errors: string[] = [];
  const ids = new Set<string>();
  for (const p of PROVIDERS) {
    if (ids.has(p.id)) errors.push(`重复 id: ${p.id}`);
    ids.add(p.id);
    if (!/^https:\/\//.test(p.url)) errors.push(`${p.id}: url 必须是 https`);
    if (!Number.isFinite(p.maxZoom) || p.maxZoom < 1) errors.push(`${p.id}: maxZoom 非法`);
  }
  for (const p of PROVIDERS) {
    if (!p.fallbackId) continue;
    if (p.fallbackId === p.id) errors.push(`${p.id}: fallbackId 不能指向自身`);
    const target = providerById(p.fallbackId);
    if (!target) {
      errors.push(`${p.id}: fallbackId ${p.fallbackId} 不存在`);
      continue;
    }
    // 自动回退不得改变瓦片坐标系，否则视口会整体偏移数百米
    if (target.crs !== p.crs) {
      errors.push(`${p.id}: fallbackId ${p.fallbackId} 的 crs(${target.crs}) 与原源(${p.crs}) 不一致`);
    }
    // 回退目标不能是需要 key 的源（自动回退时没有 key 可用）
    if (target.needsKey) {
      errors.push(`${p.id}: fallbackId ${p.fallbackId} 需要 key，不能作为自动回退目标`);
    }
  }
  if (!ids.has(DEFAULT_PROVIDER_ID)) errors.push(`DEFAULT_PROVIDER_ID ${DEFAULT_PROVIDER_ID} 不存在`);
  return errors;
}
