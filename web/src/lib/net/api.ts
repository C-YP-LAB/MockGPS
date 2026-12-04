/** 后端 API 客户端。所有请求走同源 /api（dev 由 vite proxy 转发）。 */

const BASE = '/api/v1';

export class ApiError extends Error {
  code: string;
  status: number;
  details?: unknown;
  constructor(message: string, code = 'ERROR', status = 0, details?: unknown) {
    super(message);
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`${BASE}${path}`, init);
  } catch (err) {
    throw new ApiError(`无法连接后端（${(err as Error).message}）`, 'NETWORK');
  }
  const text = await res.text();
  let body: unknown = null;
  if (text) {
    try {
      body = JSON.parse(text);
    } catch {
      body = text;
    }
  }
  if (!res.ok) {
    const e = (body as { error?: { code?: string; message?: string; details?: unknown } })?.error;
    throw new ApiError(e?.message ?? `请求失败 (${res.status})`, e?.code ?? 'HTTP_ERROR', res.status, e?.details);
  }
  return body as T;
}

// ── 类型定义 ──────────────────────────────────────────────────────────────
export interface LocationView {
  deviceId: string;
  deviceName: string;
  lat: number;
  lng: number;
  alt: number;
  accuracy: number;
  speedMps: number;
  heading: number;
  source: 'idle' | 'manual' | 'route';
  routeId: string | null;
  ts: number;
  seq: number;
  coord: string;
}

export interface PlaybackView {
  status: 'idle' | 'playing' | 'paused' | 'ended';
  routeId: string | null;
  routeName: string | null;
  t: number;
  dir: 1 | -1;
  loop: 'none' | 'loop' | 'pingpong';
  multiplier: number;
  totalDuration: number;
  totalDistance: number;
  distance: number;
  progress: number;
}

export interface RouteSummary {
  id: string;
  name: string;
  points: number;
  createdAt: number;
  duration: number;
  distanceM: number;
  hasTimestamps: boolean;
}

export interface RoutePointView {
  lat: number;
  lng: number;
  time?: number;
  speed?: number;
  alt?: number;
}

export interface RouteDetail {
  id: string;
  name: string;
  total: number;
  offset: number;
  limit: number;
  coord: string;
  duration: number;
  distanceM: number;
  warnings: { row: number; reason: string }[];
  points: RoutePointView[];
}

export interface ImportResult {
  routeId: string;
  name: string;
  points: number;
  skipped: number;
  errors: { row: number; reason: string }[];
  duration: number;
  distanceM: number;
  coordIn: string;
  hasTimestamps: boolean;
  mapping: { lat: number; lng: number; time?: number; speed?: number; alt?: number };
  headerRow: number;
  sheetNames: string[];
  totalRows: number;
}

export interface PreviewResult {
  sheetNames: string[];
  sheet: string;
  headerRow: number;
  mapping: { lat: number; lng: number; time?: number; speed?: number; alt?: number } | null;
  header: string[];
  rows: string[][];
  totalRows: number;
}

// ── 导航 ──────────────────────────────────────────────────────────────────
export interface GeocodeHit {
  name: string;
  displayName: string;
  lat: number;
  lng: number;
  type: string;
}

/** 反向地理编码结果：坐标 → 路名（地图选点用） */
export interface ReverseHit {
  coord: string;
  lat: number;
  lng: number;
  /** 完整地址，可直接填进输入框 */
  formatted: string;
  /** 路名 —— 选点时最重要的是这个 */
  street: string;
  streetNumber: string;
  province: string;
  city: string;
  district: string;
  township: string;
  poi: string;
  level: string;
  /** 实际使用的上游：baidu（门牌级）或 nominatim（路名级） */
  source: 'baidu' | 'nominatim';
}

export interface NavRouteOption {
  id: string;
  distanceM: number;
  durationSec: number;
  distanceText: string;
  durationText: string;
  summary: string;
  points: { lat: number; lng: number }[];
}

export interface NavRouteResult {
  profile: string;
  coord: string;
  routes: NavRouteOption[];
}

export interface RecordingSummary {
  device: string;
  points: number;
  durationSec: number;
  distanceM: number;
  avgSpeedKmh: number;
  maxSpeedKmh: number;
}

// ── 接口 ──────────────────────────────────────────────────────────────────
export const api = {
  health: () => request<{ ok: boolean; subscribers: { ws: number; sse: number }; tickHz: number }>('/health'),

  getLocation: (coord: string, device = 'default') =>
    request<LocationView>(`/location?coord=${coord}&device=${encodeURIComponent(device)}`),

  setLocation: (p: { lat: number; lng: number; coord?: string; device?: string }) =>
    request<LocationView & { pausedPlayback: boolean }>('/location', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(p),
    }),

  listRoutes: () => request<{ routes: RouteSummary[] }>('/routes'),

  getRoute: (id: string, coord: string, limit = 20000) =>
    request<RouteDetail>(`/routes/${id}?coord=${coord}&limit=${limit}`),

  deleteRoute: (id: string) => request<{ ok: boolean }>(`/routes/${id}`, { method: 'DELETE' }),

  previewFile: (file: File, sheet?: string) => {
    const fd = new FormData();
    fd.append('file', file);
    if (sheet) fd.append('sheet', sheet);
    return request<PreviewResult>('/routes/preview', { method: 'POST', body: fd });
  },

  importFile: (opts: {
    file: File;
    coord: string;
    sheet?: string;
    headerRow?: number;
    columns?: { lat: number; lng: number; time?: number; speed?: number; alt?: number };
  }) => {
    const fd = new FormData();
    fd.append('file', opts.file);
    fd.append('coord', opts.coord);
    if (opts.sheet) fd.append('sheet', opts.sheet);
    if (opts.headerRow !== undefined) fd.append('headerRow', String(opts.headerRow));
    if (opts.columns) fd.append('columns', JSON.stringify(opts.columns));
    return request<ImportResult>('/routes/import', { method: 'POST', body: fd });
  },

  startPlayback: (p: { routeId: string; loop?: string; multiplier?: number; startAt?: number; device?: string }) =>
    request<{ ok: boolean; playback: PlaybackView; location: LocationView }>('/playback/start', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(p),
    }),

  pause: (device = 'default') =>
    request<{ ok: boolean; playback: PlaybackView }>('/playback/pause', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ device }),
    }),

  resume: (device = 'default') =>
    request<{ ok: boolean; playback: PlaybackView }>('/playback/resume', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ device }),
    }),

  stop: (device = 'default') =>
    request<{ ok: boolean; playback: PlaybackView }>('/playback/stop', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ device }),
    }),

  seek: (t: number, device = 'default') =>
    request<{ ok: boolean; playback: PlaybackView; location: LocationView }>('/playback/seek', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ t, device }),
    }),

  setSpeed: (multiplier: number, device = 'default') =>
    request<{ ok: boolean; multiplier: number; playback: PlaybackView }>('/playback/speed', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ multiplier, device }),
    }),

  setLoop: (loop: string, device = 'default') =>
    request<{ ok: boolean; playback: PlaybackView }>('/playback/loop', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ loop, device }),
    }),

  listDevices: () =>
    request<{ id: string; name: string; location: LocationView; playback: PlaybackView }[]>('/devices'),

  createDevice: (p: { id?: string; name?: string; lat?: number; lng?: number; coord?: string }) =>
    request<LocationView & { ok: boolean }>('/devices', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(p),
    }),

  deleteDevice: (id: string) => request<{ ok: boolean }>(`/devices/${id}`, { method: 'DELETE' }),

  convertCoords: (p: {
    from: string;
    to: string;
    lat?: number;
    lng?: number;
    points?: { lat: number; lng: number }[];
  }) =>
    request<{ from: string; to: string; lat?: number; lng?: number; points?: { lat: number; lng: number }[] }>(
      '/coords/convert',
      { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(p) },
    ),

  recordingStart: (device = 'default') =>
    request<{ ok: boolean }>('/recordings/start', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ device }),
    }),

  recordingStop: (device = 'default') =>
    request<{ ok: boolean; count: number }>('/recordings/stop', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ device }),
    }),

  recordingExportUrl: (device = 'default', coord = 'wgs84') =>
    `${BASE}/recordings/${encodeURIComponent(device)}/export?coord=${coord}`,

  // ── 导航 ────────────────────────────────────────────────────────────────
  geocode: (q: string, limit = 5) =>
    request<GeocodeHit[]>(`/nav/geocode?q=${encodeURIComponent(q)}&limit=${limit}`),

  /** 坐标 → 路名（地图选点） */
  reverse: (lat: number, lng: number, coord = 'wgs84') =>
    request<ReverseHit>(`/nav/reverse?lat=${lat}&lng=${lng}&coord=${coord}`),

  planRoute: (p: {
    fromLat: number;
    fromLng: number;
    toLat: number;
    toLng: number;
    profile: 'driving' | 'walking' | 'cycling';
    alternatives?: boolean;
    coord?: string;
  }) =>
    request<NavRouteResult>(
      `/nav/route?fromLat=${p.fromLat}&fromLng=${p.fromLng}` +
        `&toLat=${p.toLat}&toLng=${p.toLng}&profile=${p.profile}` +
        `&alternatives=${p.alternatives === false ? 'false' : 'true'}` +
        `&coord=${p.coord ?? 'wgs84'}`,
    ),

  /** 把选中规划路线导入为可回放的路线 */
  importNavRoute: (p: {
    name?: string;
    profile?: string;
    coord?: string;
    points: { lat: number; lng: number }[];
    uniformSpeed?: boolean;
    speedKmh?: number;
    rampSeconds?: number;
  }) =>
    request<{
      routeId: string;
      name: string;
      points: number;
      duration: number;
      distanceM: number;
      hasTimestamps: boolean;
    }>('/nav/import-route', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: p.name,
        profile: p.profile,
        coord: p.coord,
        points: p.points,
        uniformSpeed: p.uniformSpeed,
        speedKmh: p.speedKmh,
        rampSeconds: p.rampSeconds,
      }),
    }),

  // ── 录制转路线（问题②）──────────────────────────────────────────────────
  recordingSummary: (device = 'default') =>
    request<RecordingSummary>(`/recordings/${encodeURIComponent(device)}/summary`),

  recordingToRoute: (p: {
    device?: string;
    name?: string;
    uniformSpeed?: boolean;
    speedKmh?: number;
    rampSeconds?: number;
    coord?: string;
  }) =>
    request<{
      routeId: string;
      name: string;
      points: number;
      duration: number;
      distanceM: number;
      hasTimestamps: boolean;
    }>(`/recordings/${encodeURIComponent(p.device ?? 'default')}/to-route`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: p.name,
        uniformSpeed: p.uniformSpeed,
        speedKmh: p.speedKmh,
        rampSeconds: p.rampSeconds,
        coord: p.coord,
      }),
    }),
};
