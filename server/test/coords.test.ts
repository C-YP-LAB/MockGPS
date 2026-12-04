/**
 * 坐标转换与球面几何工具测试。
 *
 * 重点覆盖三件事：
 * 1. GCJ-02 / BD-09 的往返精度（内部权威表示恒为 WGS-84，入站/出站的往返误差
 *    必须小到不影响"回放轨迹看起来没偏移"）。
 * 2. 境外必须恒等 —— GCJ-02 只在中国生效，绝不能在境外加偏移。
 * 3. 距离/方位/经度归一化的数值正确性，这是回放时间轴与跨 180° 经线插值的基础。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  type LatLng,
  bd09ToGcj02,
  bd09ToWgs84,
  bearingDeg,
  fromWgs84,
  gcj02ToBd09,
  gcj02ToWgs84,
  haversineM,
  isInChina,
  toWgs84,
  wgs84ToBd09,
  wgs84ToGcj02,
  wrapLng,
} from '../src/core/coords.ts';

interface City {
  name: string;
  lat: number;
  lng: number;
}

/** 国内代表点：北方 / 华东 / 华南 / 西北，覆盖不同纬度（纬度越高经度偏移越大）。 */
const CHINA_CITIES: City[] = [
  { name: '天安门', lat: 39.908823, lng: 116.39747 },
  { name: '上海', lat: 31.230416, lng: 121.473701 },
  { name: '深圳', lat: 22.543099, lng: 114.057868 },
  { name: '乌鲁木齐', lat: 43.825592, lng: 87.616848 },
];

const distTo = (a: City, b: LatLng): number => haversineM(a.lat, a.lng, b.lat, b.lng);

test('isInChina 覆盖国内四点、排除境外点', () => {
  for (const c of CHINA_CITIES) {
    assert.equal(isInChina(c.lat, c.lng), true, `${c.name} 应在国内`);
  }
  assert.equal(isInChina(48.8566, 2.3522), false, '巴黎不应在中国范围内');
  assert.equal(isInChina(-33.8688, 151.2093), false, '悉尼不应在中国范围内');
});

test('WGS-84 → GCJ-02 → WGS-84 往返误差 < 0.5 m', () => {
  for (const c of CHINA_CITIES) {
    const gcj = wgs84ToGcj02(c.lat, c.lng);
    // 火星坐标相对真值应有明显偏移（否则说明 transform 没生效）
    const offset = haversineM(c.lat, c.lng, gcj.lat, gcj.lng);
    assert.ok(offset > 50 && offset < 1000, `${c.name} GCJ 偏移应在 50–1000 m，实际 ${offset.toFixed(1)} m`);

    const back = gcj02ToWgs84(gcj.lat, gcj.lng);
    const err = distTo(c, back);
    assert.ok(err < 0.5, `${c.name} 往返误差应 < 0.5 m，实际 ${err.toFixed(4)} m`);
  }
});

test('境外坐标 WGS-84 → GCJ-02 必须恒等', () => {
  const paris = { lat: 48.8566, lng: 2.3522 };
  assert.deepEqual(wgs84ToGcj02(paris.lat, paris.lng), paris);
  // 反向同样恒等，避免境外数据被误"纠正"
  assert.deepEqual(gcj02ToWgs84(paris.lat, paris.lng), paris);
  // 境外 BD-09 仍是纯数学变换（百度坐标系本身无国界），但不能出现 GCJ 的分段跳变
  const bd = wgs84ToBd09(paris.lat, paris.lng);
  assert.ok(Number.isFinite(bd.lat) && Number.isFinite(bd.lng));
});

test('BD-09 往返误差 < 1 m（WGS→BD→WGS 与 GCJ→BD→GCJ）', () => {
  for (const c of CHINA_CITIES) {
    const bd = wgs84ToBd09(c.lat, c.lng);
    const err = distTo(c, bd09ToWgs84(bd.lat, bd.lng));
    assert.ok(err < 1, `${c.name} WGS↔BD 往返误差应 < 1 m，实际 ${err.toFixed(4)} m`);

    const gcj = wgs84ToGcj02(c.lat, c.lng);
    const gcjAgain = bd09ToGcj02(gcj02ToBd09(gcj.lat, gcj.lng).lat, gcj02ToBd09(gcj.lat, gcj.lng).lng);
    const err2 = haversineM(gcj.lat, gcj.lng, gcjAgain.lat, gcjAgain.lng);
    assert.ok(err2 < 1, `${c.name} GCJ↔BD 往返误差应 < 1 m，实际 ${err2.toFixed(4)} m`);
  }
});

test('toWgs84 / fromWgs84 对 wgs84 恒等，且与直接转换结果一致', () => {
  const c = CHINA_CITIES[0];
  assert.deepEqual(toWgs84(c.lat, c.lng, 'wgs84'), { lat: c.lat, lng: c.lng });
  assert.deepEqual(fromWgs84(c.lat, c.lng, 'wgs84'), { lat: c.lat, lng: c.lng });

  const viaHelper = toWgs84(wgs84ToGcj02(c.lat, c.lng).lat, wgs84ToGcj02(c.lat, c.lng).lng, 'gcj02');
  assert.ok(distTo(c, viaHelper) < 0.5, 'toWgs84(gcj02) 应还原到原点 0.5 m 内');

  const viaHelper2 = fromWgs84(c.lat, c.lng, 'gcj02');
  const direct = wgs84ToGcj02(c.lat, c.lng);
  assert.equal(viaHelper2.lat, direct.lat);
  assert.equal(viaHelper2.lng, direct.lng);
});

test('haversineM：天安门 → 故宫约 838 m', () => {
  const d = haversineM(39.908823, 116.39747, 39.9163, 116.3972);
  assert.ok(Math.abs(d - 838) <= 30, `距离应 ≈ 838 ± 30 m，实际 ${d.toFixed(1)} m`);
  // 同点距离为 0，反向等长
  assert.equal(haversineM(39.9, 116.4, 39.9, 116.4), 0);
  assert.equal(haversineM(39.9, 116.4, 39.91, 116.4), haversineM(39.91, 116.4, 39.9, 116.4));
});

test('bearingDeg：天安门 → 故宫约正北（0° ± 3°）', () => {
  const b = bearingDeg(39.908823, 116.39747, 39.9163, 116.3972);
  assert.ok(Number.isFinite(b) && b >= 0 && b < 360, `方位角应在 [0,360)，实际 ${b}`);
  // 等价于 "距 0°（北）不超过 3°"，同时容纳 358° 这种绕回写法
  assert.ok(Math.min(b, 360 - b) <= 3, `方位角应 ≈ 0° ± 3°，实际 ${b.toFixed(2)}°`);

  // 正东方向基准：同纬度向东 → 90°
  const east = bearingDeg(39.9, 116.4, 39.9, 116.5);
  assert.ok(Math.abs(east - 90) < 0.5, `正东应为 90°，实际 ${east.toFixed(2)}°`);
  // 正南：同经度向南 → 180°
  const south = bearingDeg(39.9, 116.4, 39.8, 116.4);
  assert.ok(Math.abs(south - 180) < 0.5, `正南应为 180°，实际 ${south.toFixed(2)}°`);
});

test('wrapLng 把经度归一化到 [-180, 180]', () => {
  assert.equal(wrapLng(190), -170);
  assert.equal(wrapLng(-190), 170);
  // 边界值保持不变：±180 表示同一条经线，不应被折回 0
  assert.equal(wrapLng(180), 180);
  assert.equal(wrapLng(-180), -180);
  assert.equal(wrapLng(0), 0);
  assert.equal(wrapLng(360), 0);
  assert.equal(wrapLng(-540), -180);
  assert.equal(wrapLng(540), 180);
});
