/**
 * 坐标系转换：WGS-84（GPS 真值） / GCJ-02（国测局火星坐标，高德、腾讯） / BD-09（百度）。
 *
 * 内部权威表示恒为 WGS-84。入站时可声明来源坐标系，出站时按需转换。
 */

export type CoordSystem = 'wgs84' | 'gcj02' | 'bd09';

export interface LatLng {
  lat: number;
  lng: number;
}

const PI = Math.PI;
const A = 6378245.0; // 克拉索夫斯基椭球长半轴
const EE = 0.00669342162296594323; // 偏心率平方
const X_PI = (PI * 3000.0) / 180.0;

export function isCoordSystem(v: unknown): v is CoordSystem {
  return v === 'wgs84' || v === 'gcj02' || v === 'bd09';
}

/** 粗略判断是否在国内（GCJ-02 只在国境内生效）。 */
export function isInChina(lat: number, lng: number): boolean {
  return lng > 73.66 && lng < 135.05 && lat > 3.86 && lat < 53.55;
}

function transformLat(x: number, y: number): number {
  let ret = -100.0 + 2.0 * x + 3.0 * y + 0.2 * y * y + 0.1 * x * y + 0.2 * Math.sqrt(Math.abs(x));
  ret += ((20.0 * Math.sin(6.0 * x * PI) + 20.0 * Math.sin(2.0 * x * PI)) * 2.0) / 3.0;
  ret += ((20.0 * Math.sin(y * PI) + 40.0 * Math.sin((y / 3.0) * PI)) * 2.0) / 3.0;
  ret += ((160.0 * Math.sin((y / 12.0) * PI) + 320 * Math.sin((y * PI) / 30.0)) * 2.0) / 3.0;
  return ret;
}

function transformLng(x: number, y: number): number {
  let ret = 300.0 + x + 2.0 * y + 0.1 * x * x + 0.1 * x * y + 0.1 * Math.sqrt(Math.abs(x));
  ret += ((20.0 * Math.sin(6.0 * x * PI) + 20.0 * Math.sin(2.0 * x * PI)) * 2.0) / 3.0;
  ret += ((20.0 * Math.sin(x * PI) + 40.0 * Math.sin((x / 3.0) * PI)) * 2.0) / 3.0;
  ret += ((150.0 * Math.sin((x / 12.0) * PI) + 300.0 * Math.sin((x / 30.0) * PI)) * 2.0) / 3.0;
  return ret;
}

function delta(lat: number, lng: number): { dLat: number; dLng: number } {
  let dLat = transformLat(lng - 105.0, lat - 35.0);
  let dLng = transformLng(lng - 105.0, lat - 35.0);
  const radLat = (lat / 180.0) * PI;
  let magic = Math.sin(radLat);
  magic = 1 - EE * magic * magic;
  const sqrtMagic = Math.sqrt(magic);
  dLat = (dLat * 180.0) / (((A * (1 - EE)) / (magic * sqrtMagic)) * PI);
  dLng = (dLng * 180.0) / ((A / sqrtMagic) * Math.cos(radLat) * PI);
  return { dLat, dLng };
}

export function wgs84ToGcj02(lat: number, lng: number): LatLng {
  if (!isInChina(lat, lng)) return { lat, lng };
  const { dLat, dLng } = delta(lat, lng);
  return { lat: lat + dLat, lng: lng + dLng };
}

/**
 * GCJ-02 → WGS-84：没有解析解，用不动点迭代反解。
 * 3 次迭代即可收敛到 < 0.1m。
 */
export function gcj02ToWgs84(lat: number, lng: number): LatLng {
  if (!isInChina(lat, lng)) return { lat, lng };
  let wLat = lat;
  let wLng = lng;
  for (let i = 0; i < 3; i++) {
    const g = wgs84ToGcj02(wLat, wLng);
    wLat += lat - g.lat;
    wLng += lng - g.lng;
  }
  return { lat: wLat, lng: wLng };
}

export function gcj02ToBd09(lat: number, lng: number): LatLng {
  const z = Math.sqrt(lng * lng + lat * lat) + 0.00002 * Math.sin(lat * X_PI);
  const theta = Math.atan2(lat, lng) + 0.000003 * Math.cos(lng * X_PI);
  return { lat: z * Math.sin(theta) + 0.006, lng: z * Math.cos(theta) + 0.0065 };
}

export function bd09ToGcj02(lat: number, lng: number): LatLng {
  const x = lng - 0.0065;
  const y = lat - 0.006;
  const z = Math.sqrt(x * x + y * y) - 0.00002 * Math.sin(y * X_PI);
  const theta = Math.atan2(y, x) - 0.000003 * Math.cos(x * X_PI);
  return { lat: z * Math.sin(theta), lng: z * Math.cos(theta) };
}

export function wgs84ToBd09(lat: number, lng: number): LatLng {
  const g = wgs84ToGcj02(lat, lng);
  return gcj02ToBd09(g.lat, g.lng);
}

export function bd09ToWgs84(lat: number, lng: number): LatLng {
  const g = bd09ToGcj02(lat, lng);
  return gcj02ToWgs84(g.lat, g.lng);
}

/** 从源坐标系转换到内部权威的 WGS-84。 */
export function toWgs84(lat: number, lng: number, from: CoordSystem): LatLng {
  switch (from) {
    case 'wgs84':
      return { lat, lng };
    case 'gcj02':
      return gcj02ToWgs84(lat, lng);
    case 'bd09':
      return bd09ToWgs84(lat, lng);
  }
}

/** 从内部 WGS-84 转换到目标坐标系。 */
export function fromWgs84(lat: number, lng: number, to: CoordSystem): LatLng {
  switch (to) {
    case 'wgs84':
      return { lat, lng };
    case 'gcj02':
      return wgs84ToGcj02(lat, lng);
    case 'bd09':
      return wgs84ToBd09(lat, lng);
  }
}

/** 地球平均半径（米），与 haversine 一致。 */
export const EARTH_RADIUS_M = 6371008.8;

const toRad = (d: number): number => (d * PI) / 180;
const toDeg = (r: number): number => (r * 180) / PI;

/** 两点间球面距离（米）。 */
export function haversineM(aLat: number, aLng: number, bLat: number, bLng: number): number {
  const dLat = toRad(bLat - aLat);
  const dLng = toRad(bLng - aLng);
  const s =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(aLat)) * Math.cos(toRad(bLat)) * Math.sin(dLng / 2) * Math.sin(dLng / 2);
  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(s)));
}

/** 方位角（度，正北为 0，顺时针）。 */
export function bearingDeg(aLat: number, aLng: number, bLat: number, bLng: number): number {
  const p1 = toRad(aLat);
  const p2 = toRad(bLat);
  const dL = toRad(bLng - aLng);
  const y = Math.sin(dL) * Math.cos(p2);
  const x = Math.cos(p1) * Math.sin(p2) - Math.sin(p1) * Math.cos(p2) * Math.cos(dL);
  return (toDeg(Math.atan2(y, x)) + 360) % 360;
}

/** 归一化经度到 [-180, 180]，跨 180° 经线插值时必须调用。 */
export function wrapLng(lng: number): number {
  let v = lng;
  while (v > 180) v -= 360;
  while (v < -180) v += 360;
  return v;
}
