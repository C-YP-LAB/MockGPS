/**
 * 坐标系转换（与 server/src/core/coords.ts 保持同一算法）。
 * 前端需要它来做「高德瓦片(GCJ-02) ↔ 真值(WGS-84)」的显示投影。
 */

export type CoordSystem = 'wgs84' | 'gcj02' | 'bd09';

export interface LatLng {
  lat: number;
  lng: number;
}

const PI = Math.PI;
const A = 6378245.0;
const EE = 0.00669342162296594323;
const X_PI = (PI * 3000.0) / 180.0;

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

export function wgs84ToGcj02(lat: number, lng: number): LatLng {
  if (!isInChina(lat, lng)) return { lat, lng };
  let dLat = transformLat(lng - 105.0, lat - 35.0);
  let dLng = transformLng(lng - 105.0, lat - 35.0);
  const radLat = (lat / 180.0) * PI;
  let magic = Math.sin(radLat);
  magic = 1 - EE * magic * magic;
  const sqrtMagic = Math.sqrt(magic);
  dLat = (dLat * 180.0) / (((A * (1 - EE)) / (magic * sqrtMagic)) * PI);
  dLng = (dLng * 180.0) / ((A / sqrtMagic) * Math.cos(radLat) * PI);
  return { lat: lat + dLat, lng: lng + dLng };
}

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

export function fromWgs84(lat: number, lng: number, to: CoordSystem): LatLng {
  if (to === 'gcj02') return wgs84ToGcj02(lat, lng);
  if (to === 'bd09') return wgs84ToBd09(lat, lng);
  return { lat, lng };
}

export function toWgs84(lat: number, lng: number, from: CoordSystem): LatLng {
  if (from === 'gcj02') return gcj02ToWgs84(lat, lng);
  if (from === 'bd09') return bd09ToWgs84(lat, lng);
  return { lat, lng };
}

export const EARTH_RADIUS_M = 6371008.8;

const rad = (d: number): number => (d * PI) / 180;

export function distanceM(aLat: number, aLng: number, bLat: number, bLng: number): number {
  const dLat = rad(bLat - aLat);
  const dLng = rad(bLng - aLng);
  const s =
    Math.sin(dLat / 2) ** 2 + Math.cos(rad(aLat)) * Math.cos(rad(bLat)) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(s)));
}

/** Douglas-Peucker 抽稀：把 10 万点的轨迹降到可渲染规模，视觉上几乎无损。 */
export function simplifyPath<T extends { lat: number; lng: number }>(pts: T[], tolerance = 1.2e-5): T[] {
  const n = pts.length;
  if (n <= 2) return pts.slice();
  const keep = new Uint8Array(n);
  keep[0] = 1;
  keep[n - 1] = 1;
  const stack: [number, number][] = [[0, n - 1]];
  const tol2 = tolerance * tolerance;

  while (stack.length > 0) {
    const seg = stack.pop();
    if (!seg) break;
    const [first, last] = seg;
    const p1 = pts[first];
    const p2 = pts[last];
    let maxD = -1;
    let idx = -1;
    for (let i = first + 1; i < last; i++) {
      const p = pts[i];
      // 投影到线段上的平方距离（经纬度平面近似，够用）
      const dx = p2.lng - p1.lng;
      const dy = p2.lat - p1.lat;
      const len2 = dx * dx + dy * dy;
      let t = len2 === 0 ? 0 : ((p.lng - p1.lng) * dx + (p.lat - p1.lat) * dy) / len2;
      t = t < 0 ? 0 : t > 1 ? 1 : t;
      const ex = p.lng - (p1.lng + t * dx);
      const ey = p.lat - (p1.lat + t * dy);
      const d2 = ex * ex + ey * ey;
      if (d2 > maxD) {
        maxD = d2;
        idx = i;
      }
    }
    if (maxD > tol2 && idx > 0) {
      keep[idx] = 1;
      stack.push([first, idx], [idx, last]);
    }
  }

  const out: T[] = [];
  for (let i = 0; i < n; i++) if (keep[i]) out.push(pts[i]);
  return out;
}
