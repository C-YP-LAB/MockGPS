/**
 * 路线几何与回放预处理。
 *
 * 设计要点：
 * - 预处理成扁平 Float64Array（累积时间/累积距离），tick 时只做二分查找，零分配。
 * - 距离用 haversine；长段（>2km）用大圆 slerp 插值，短段用线性 lerp（误差可忽略）。
 * - 时间轴优先信任 Excel 里的时间戳；没有时间戳时按距离 / 速度 推导。
 */

import { type LatLng, haversineM, bearingDeg, wrapLng, EARTH_RADIUS_M } from './coords.ts';

export type LoopMode = 'none' | 'loop' | 'pingpong';

/** 导入后的原始点（WGS-84） */
export interface RoutePoint {
  lat: number;
  lng: number;
  /** 绝对时间戳（ms）。来自 Excel 时间列，可选。 */
  time?: number;
  /** 该点出发段的覆盖速度 m/s，可选。 */
  speed?: number;
  /** 到达该点后的驻留毫秒数，可选。 */
  dwellMs?: number;
  alt?: number;
}

export interface RouteSource {
  id: string;
  name: string;
  points: RoutePoint[];
  createdAt: number;
  /** 导入时声明的坐标系，仅用于展示与追溯 */
  coordIn: string;
  warnings: { row: number; reason: string }[];
  skipped: number;
  /**
   * 预处理参数（可选）。只有调用方显式指定了速度/匀速/缓动时才写入，
   * 这样 `PUT /settings` 修改默认速度时不会覆盖逐条路线自己的选择。
   */
  prepare?: RoutePrepareMeta;
}

/** 预处理后的可回放路线（只读，可被多次回放共享）。 */
export interface PreparedRoute {
  id: string;
  name: string;
  count: number;
  /** 扁平 [lat0,lng0,lat1,lng1,...] */
  xy: Float64Array;
  /** 每段起点处的累积时间（秒），长度 = count-1，最后一段的终点单独存 totalDuration */
  cumT: Float64Array;
  /** 每段起点处的累积距离（米） */
  cumD: Float64Array;
  /** 每段长度（米） */
  segD: Float64Array;
  /** 该段是否用大圆插值（长段） */
  segSlerp: Uint8Array;
  dwell: Float64Array;
  totalDuration: number;
  totalDistance: number;
  /** 是否使用了 Excel 时间戳 */
  hasTimestamps: boolean;
  /**
   * 起步/停车缓动（可选）。存在时 `PlaybackState.t` 依然是"墙钟时间"，
   * 但采样前需要用 `easeTime()` 把它映射成轨迹时间。
   */
  ramp?: RampSpec;
}

/**
 * 缓动参数（秒）。inSec/outSec 已按总时长钳制，保证 inSec+outSec ≤ 0.9·total。
 */
export interface RampSpec {
  inSec: number;
  outSec: number;
  total: number;
}

export interface PrepareOptions {
  /** 基础速度（m/s），仅在没有时间戳、且点本身没有 speed 时生效 */
  baseSpeedMps: number;
  /** 时间戳单位自动识别时的上限：超过该值的段时长会被钳制 */
  maxSegmentSeconds?: number;
  /** true = 完全忽略点上的 time 字段（以及 speed/dwell），按 baseSpeedMps 匀速推进 */
  uniformSpeed?: boolean;
  /** 平滑加减速时长（秒）。0 = 不做斜坡。默认 0，由调用方显式开启 */
  rampSeconds?: number;
}

/** 落盘到 RouteSource 上的预处理参数，便于设置变更/重启后重建同样的时间轴 */
export interface RoutePrepareMeta {
  baseSpeedMps: number;
  uniformSpeed?: boolean;
  rampSeconds?: number;
}

const SLERP_THRESHOLD_M = 2000;

function toUnitVec(lat: number, lng: number): [number, number, number] {
  const φ = (lat * Math.PI) / 180;
  const λ = (lng * Math.PI) / 180;
  const c = Math.cos(φ);
  return [c * Math.cos(λ), c * Math.sin(λ), Math.sin(φ)];
}

function fromUnitVec(x: number, y: number, z: number): LatLng {
  const lat = (Math.atan2(z, Math.sqrt(x * x + y * y)) * 180) / Math.PI;
  const lng = (Math.atan2(y, x) * 180) / Math.PI;
  return { lat, lng };
}

/** 在 a→b 之间按比例 f∈[0,1] 插值。跨 180° 经线安全。 */
export function interpolateSegment(aLat: number, aLng: number, bLat: number, bLng: number, f: number, slerp: boolean): LatLng & { heading: number } {
  if (f <= 0) return { lat: aLat, lng: aLng, heading: bearingDeg(aLat, aLng, bLat, bLng) };
  if (f >= 1) return { lat: bLat, lng: bLng, heading: bearingDeg(aLat, aLng, bLat, bLng) };

  const heading = bearingDeg(aLat, aLng, bLat, bLng);

  if (slerp) {
    const v1 = toUnitVec(aLat, aLng);
    const v2 = toUnitVec(bLat, bLng);
    const dot = Math.min(1, Math.max(-1, v1[0] * v2[0] + v1[1] * v2[1] + v1[2] * v2[2]));
    const ω = Math.acos(dot);
    if (ω < 1e-9) return { lat: aLat, lng: aLng, heading };
    const s = Math.sin(ω);
    const c1 = Math.sin((1 - f) * ω) / s;
    const c2 = Math.sin(f * ω) / s;
    const p = fromUnitVec(v1[0] * c1 + v2[0] * c2, v1[1] * c1 + v2[1] * c2, v1[2] * c1 + v2[2] * c2);
    return { lat: p.lat, lng: p.lng, heading };
  }

  // 线性插值，但要处理跨 ±180 经线的短路
  let dLng = bLng - aLng;
  if (dLng > 180) dLng -= 360;
  if (dLng < -180) dLng += 360;
  return {
    lat: aLat + (bLat - aLat) * f,
    lng: wrapLng(aLng + dLng * f),
    heading,
  };
}

export function prepareRoute(src: RouteSource, opts: PrepareOptions): PreparedRoute {
  const pts = src.points;
  const n = pts.length;
  const xy = new Float64Array(n * 2);
  for (let i = 0; i < n; i++) {
    xy[i * 2] = pts[i].lat;
    xy[i * 2 + 1] = pts[i].lng;
  }

  if (n === 0) {
    return {
      id: src.id,
      name: src.name,
      count: 0,
      xy,
      cumT: new Float64Array(0),
      cumD: new Float64Array(0),
      segD: new Float64Array(0),
      segSlerp: new Uint8Array(0),
      dwell: new Float64Array(0),
      totalDuration: 0,
      totalDistance: 0,
      hasTimestamps: false,
    };
  }

  const segCount = Math.max(0, n - 1);
  const segD = new Float64Array(segCount);
  const cumD = new Float64Array(segCount + 1);
  const cumT = new Float64Array(segCount + 1);
  const segSlerp = new Uint8Array(segCount);
  const dwell = new Float64Array(n);

  const baseSpeed = opts.baseSpeedMps > 0 ? opts.baseSpeedMps : 8.33;
  const maxSeg = opts.maxSegmentSeconds ?? 6 * 3600;
  const uniform = opts.uniformSpeed === true;
  const tsCount = pts.reduce((acc, p) => acc + (typeof p.time === 'number' ? 1 : 0), 0);
  // 只有时间戳覆盖率够高才信任时间轴，否则混合数据会出现诡异的加速段。
  // uniformSpeed 强制放弃时间轴：录制点以 20Hz 采样，快速拖拽会被解读成几千 km/h。
  const hasTimestamps = !uniform && tsCount >= Math.max(2, Math.ceil(n * 0.8));

  let t = 0;
  let d = 0;
  for (let i = 0; i < n; i++) {
    const p = pts[i];
    // 匀速模式下 dwell 也是"原始采样噪声"的一部分，一并忽略
    dwell[i] = uniform ? 0 : Math.max(0, p.dwellMs ?? 0);
    if (i === 0) continue;

    const prev = pts[i - 1];
    const dist = haversineM(prev.lat, prev.lng, p.lat, p.lng);
    segD[i - 1] = dist;
    segSlerp[i - 1] = dist > SLERP_THRESHOLD_M ? 1 : 0;
    cumD[i] = cumD[i - 1] + dist;

    let segSeconds: number;
    if (uniform) {
      // 匀速：只由几何长度与 baseSpeedMps 决定，逐点 speed 也不参与
      segSeconds = dist / baseSpeed;
    } else if (hasTimestamps && typeof prev.time === 'number' && typeof p.time === 'number') {
      const raw = (p.time - prev.time) / 1000;
      // 时间戳乱序/重复 → 该段退化为按速度推导，避免负时长
      segSeconds = raw > 0 ? Math.min(raw, maxSeg) : dist > 0 ? dist / (p.speed ?? prev.speed ?? baseSpeed) : 0;
    } else {
      const spd = p.speed ?? prev.speed ?? baseSpeed;
      segSeconds = dist > 0 ? dist / (spd > 0 ? spd : baseSpeed) : 0;
    }

    t += dwell[i - 1] + segSeconds;
    cumT[i] = t;
    d = cumD[i];
  }
  // 末尾驻留计入总时长，使回放到终点后原地停留再循环
  const totalDuration = t + dwell[n - 1];

  const total = Math.max(0, totalDuration);
  const ramp = makeRamp(total, opts.rampSeconds);

  return {
    id: src.id,
    name: src.name,
    count: n,
    xy,
    cumT,
    cumD,
    segD,
    segSlerp,
    dwell,
    totalDuration: total,
    totalDistance: d,
    hasTimestamps,
    ...(ramp ? { ramp } : {}),
  };
}

/** 斜坡单侧最多占总时长的 45%，保证中段仍有一段恒速，也不会首尾相接 */
const RAMP_MAX_SIDE_SHARE = 0.45;

/**
 * 构造缓动参数。单侧时长 = min(请求值, 0.45·total)。
 * 总时长过短（< 0.4s）时直接放弃斜坡 —— 否则会退化成"整段都在加速"。
 */
function makeRamp(totalSec: number, requested?: number): RampSpec | undefined {
  if (!requested || !Number.isFinite(requested) || requested <= 0 || totalSec < 0.4) return undefined;
  const side = Math.min(requested, totalSec * RAMP_MAX_SIDE_SHARE);
  if (!(side > 0)) return undefined;
  return { inSec: side, outSec: side, total: totalSec };
}

/**
 * 缓动的速度比例曲线（0..1）：起步段 smoothstep 0→1，尾部对称 1→0，中段恒 1。
 * 用 smoothstep（3u²-2u³）而不是线性，起步更缓和、衔接处无折角。
 * 注意：这是"相对名义速度的因子"，实际位移速度还要乘补偿系数 T/K（见 easeTime）。
 */
export function speedFactorAt(r: PreparedRoute, t: number): number {
  const ramp = r.ramp;
  if (!ramp || ramp.total <= 0) return 1;
  const { inSec, outSec, total } = ramp;
  if (inSec > 0 && t < inSec) {
    const u = Math.max(0, Math.min(1, t / inSec));
    return u * u * (3 - 2 * u);
  }
  if (outSec > 0 && t > total - outSec) {
    const u = Math.max(0, Math.min(1, (total - t) / outSec));
    return u * u * (3 - 2 * u);
  }
  return 1;
}

/**
 * 墙钟时间 → 轨迹时间 的单调映射（缓动的实际实现）。
 *
 * tRoute(tWall) = ∫₀^{tWall} rampProfile(τ)dτ / K × T
 *
 * 性质（都是必须满足的契约）：
 *  - easeTime(0) = 0，easeTime(T) = T（端点精确，回放仍能到终点）；
 *  - 导数 = rampProfile(t)·T/K ≥ 0 ⇒ 严格单调不减，位置永不倒退；
 *  - 中段导数 = T/K > 1 ⇒ 起步/停车"慢"，中段略快，用户观感自然。
 *
 * 分段积分（u = 归一化进度）：
 *  - 起步段：∫ smoothstep = inSec/2；
 *  - 尾部段：对称，贡献 outSec/2；
 *  - 中段：tWall - 已走过的时间。
 */
export function easeTime(r: PreparedRoute, tWall: number): number {
  const ramp = r.ramp;
  if (!ramp || ramp.total <= 0) return Math.max(0, Math.min(r.totalDuration, tWall));
  const T = ramp.total;
  const tw = Math.max(0, Math.min(T, tWall));
  const inSec = ramp.inSec;
  const outSec = ramp.outSec;
  const k = T - (inSec + outSec) / 2;
  if (k <= 1e-9) return tw;

  /** ∫₀^{λ} smoothstep(u) du = λ³ - λ⁴/2（λ∈[0,1]），乘长度得到秒数 */
  const smoothIntegral = (lambda: number): number => lambda ** 3 - (lambda ** 4) / 2;

  let integral: number;
  if (inSec > 0 && tw < inSec) {
    integral = inSec * smoothIntegral(tw / inSec);
  } else if (outSec > 0 && tw > T - outSec) {
    // 尾部用对称关系：∫_{tw}^{T} = outSec·∫₀^{(T-tw)/outSec} smoothstep
    const rest = outSec * smoothIntegral((T - tw) / outSec);
    integral = k - rest;
  } else {
    integral = inSec / 2 + (tw - inSec);
  }

  return Math.max(0, Math.min(T, (integral / k) * T));
}

export interface RouteSample extends LatLng {
  heading: number;
  /** 当前在轨迹上的时间（秒） */
  t: number;
  /** 所在段的索引（0-based） */
  segment: number;
  /** 走过的距离（米） */
  distance: number;
  /** 该段的轨迹原生速度（m/s，未乘回放倍率）；驻留或段长为 0 时为 0 */
  segSpeed: number;
}

function upperBound(arr: Float64Array, len: number, v: number): number {
  let lo = 0;
  let hi = len;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (arr[mid] <= v) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/**
 * 采样指定时刻的位置。
 * t ∈ [0, totalDuration]；不在区间内会被钳制。
 */
export function sampleRoute(r: PreparedRoute, t: number): RouteSample {
  if (r.count === 0) return { lat: 0, lng: 0, heading: 0, t: 0, segment: 0, distance: 0, segSpeed: 0 };
  if (r.count === 1) {
    return { lat: r.xy[0], lng: r.xy[1], heading: 0, t: 0, segment: 0, distance: 0, segSpeed: 0 };
  }
  const clamped = Math.max(0, Math.min(r.totalDuration, t));
  const segCount = r.count - 1;
  // cumT 的每个下标是"到达该点"的时刻
  let i = upperBound(r.cumT, segCount, clamped) - 1;
  if (i < 0) i = 0;
  if (i > segCount - 1) i = segCount - 1;

  const segStart = r.cumT[i];
  const segEnd = r.cumT[i + 1];
  const segSpan = segEnd - segStart;

  // 点在"到达"之前的驻留期：原地不动
  const dwellAtPrev = r.dwell[i];
  const dist = r.segD[i];
  const movingSpan = Math.max(1e-9, segSpan - dwellAtPrev);
  let f: number;
  let segSpeed = 0;
  if (dwellAtPrev > 0 && clamped < segStart + dwellAtPrev) {
    f = 0;
  } else if (segSpan <= 0) {
    f = 1;
  } else {
    f = Math.min(1, Math.max(0, (clamped - segStart - dwellAtPrev) / movingSpan));
    if (f > 0 && f < 1) segSpeed = dist / movingSpan;
  }

  const aLat = r.xy[i * 2];
  const aLng = r.xy[i * 2 + 1];
  const bLat = r.xy[(i + 1) * 2];
  const bLng = r.xy[(i + 1) * 2 + 1];
  const p = interpolateSegment(aLat, aLng, bLat, bLng, f, r.segSlerp[i] === 1);
  return {
    lat: p.lat,
    lng: p.lng,
    heading: p.heading,
    t: clamped,
    segment: i,
    distance: r.cumD[i] + dist * f,
    segSpeed,
  };
}

/** 找出距离给定坐标最近的轨迹时刻（用于 seek 到最近点等场景）。 */
export function nearestTimeOnRoute(r: PreparedRoute, lat: number, lng: number): number {
  let best = Infinity;
  let bestT = 0;
  const step = Math.max(1, Math.floor(r.count / 512));
  for (let i = 0; i < r.count; i += step) {
    const d = haversineM(lat, lng, r.xy[i * 2], r.xy[i * 2 + 1]);
    if (d < best) {
      best = d;
      bestT = r.cumT[i];
    }
  }
  return bestT;
}

/** 把点和距离换算成地球尺度上的粗略面积（仅用于日志） */
export function routeBounds(r: PreparedRoute): { minLat: number; maxLat: number; minLng: number; maxLng: number } {
  let minLat = 90;
  let maxLat = -90;
  let minLng = 180;
  let maxLng = -180;
  for (let i = 0; i < r.count; i++) {
    const lat = r.xy[i * 2];
    const lng = r.xy[i * 2 + 1];
    if (lat < minLat) minLat = lat;
    if (lat > maxLat) maxLat = lat;
    if (lng < minLng) minLng = lng;
    if (lng > maxLng) maxLng = lng;
  }
  return { minLat, maxLat, minLng, maxLng };
}

export { EARTH_RADIUS_M };
