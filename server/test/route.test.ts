/**
 * 路线预处理、采样与回放状态机测试。
 *
 * 这些用例保护的是回放的正确性边界：时间轴不倒退、越界不抖动、
 * 极端几何（单点 / 重复点 / 跨 180° 经线）不产生 NaN。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { haversineM } from '../src/core/coords.ts';
import {
  type RouteSource,
  interpolateSegment,
  nearestTimeOnRoute,
  prepareRoute,
  sampleRoute,
} from '../src/core/route.ts';
import { Device, clampMultiplier } from '../src/core/state.ts';

/** 纬度方向 1 米 ≈ 1/111320 度，用来构造精确间距的点。 */
const M_PER_DEG_LAT = 111320;
const stepLat = (m: number): number => m / M_PER_DEG_LAT;

const src = (points: RouteSource['points'], name = 'test'): RouteSource => ({
  id: 'r_test',
  name,
  points,
  createdAt: 0,
  coordIn: 'wgs84',
  warnings: [],
  skipped: 0,
});

/** 沿纬度方向等距三点，间距 100 m。 */
function threePoints100m(): RouteSource['points'] {
  const base = { lat: 39.9, lng: 116.4 };
  return [0, 1, 2].map((i) => ({ lat: base.lat + i * stepLat(100), lng: base.lng }));
}

test('prepareRoute：3 点各距 100 m、速度 10 m/s → 距 200 m、时长 20 s', () => {
  const r = prepareRoute(src(threePoints100m()), { baseSpeedMps: 10 });
  assert.equal(r.count, 3);
  assert.ok(Math.abs(r.totalDistance - 200) < 1, `总距离应 ≈ 200 m，实际 ${r.totalDistance.toFixed(2)}`);
  assert.ok(Math.abs(r.totalDuration - 20) < 0.1, `总时长应 ≈ 20 s，实际 ${r.totalDuration.toFixed(3)}`);
  assert.equal(r.hasTimestamps, false);
  // 每段都是长 100 m 的独立段
  assert.equal(r.segD.length, 2);
  for (const d of r.segD) assert.ok(Math.abs(d - 100) < 0.6, `每段应 ≈ 100 m，实际 ${d.toFixed(2)}`);
});

test('sampleRoute：起点 / 终点 / 中点', () => {
  const r = prepareRoute(src(threePoints100m()), { baseSpeedMps: 10 });
  const first = sampleRoute(r, 0);
  const mid = sampleRoute(r, r.totalDuration / 2);
  const last = sampleRoute(r, r.totalDuration);

  assert.equal(first.lat, r.xy[0]);
  assert.equal(first.lng, r.xy[1]);
  assert.equal(first.distance, 0);

  // 中点应落在中间那个点上（±2 m）
  const midPoint = threePoints100m()[1];
  const dMid = haversineM(mid.lat, mid.lng, midPoint.lat, midPoint.lng);
  assert.ok(dMid <= 2, `中点偏差应 ≤ 2 m，实际 ${dMid.toFixed(3)} m`);

  assert.equal(last.lat, r.xy[(r.count - 1) * 2]);
  assert.equal(last.lng, r.xy[(r.count - 1) * 2 + 1]);
  assert.ok(Math.abs(last.distance - r.totalDistance) < 1e-6);
});

test('sampleRoute：t 越界会被钳制而不是溢出', () => {
  const r = prepareRoute(src(threePoints100m()), { baseSpeedMps: 10 });
  assert.equal(sampleRoute(r, -100).t, 0);
  assert.equal(sampleRoute(r, -100).distance, 0);
  const over = sampleRoute(r, r.totalDuration + 1000);
  assert.equal(over.t, r.totalDuration);
  assert.ok(Number.isFinite(over.lat) && Number.isFinite(over.lng));
});

test('单点路线：总时长为 0，采样返回该点且不崩溃', () => {
  const p = { lat: 39.9, lng: 116.4 };
  const r = prepareRoute(src([p]), { baseSpeedMps: 10 });
  assert.equal(r.count, 1);
  assert.equal(r.totalDistance, 0);
  assert.equal(r.totalDuration, 0);

  for (const t of [0, 1, 100]) {
    const s = sampleRoute(r, t);
    assert.equal(s.lat, p.lat);
    assert.equal(s.lng, p.lng);
    assert.equal(s.t, 0);
    assert.ok(Number.isFinite(s.heading) && Number.isFinite(s.distance));
  }

  // 空路线也不能炸（只断言契约字段，允许实现追加字段如 segSpeed）
  const empty = prepareRoute(src([]), { baseSpeedMps: 10 });
  assert.equal(empty.count, 0);
  assert.equal(empty.totalDuration, 0);
  const s0 = sampleRoute(empty, 10);
  assert.equal(s0.lat, 0);
  assert.equal(s0.lng, 0);
  assert.equal(s0.t, 0);
  assert.equal(s0.distance, 0);
  assert.equal(s0.segment, 0);
  assert.ok(Number.isFinite(s0.heading));
});

test('重复相邻点：不产生 NaN、不产生负时长', () => {
  const p = { lat: 39.9, lng: 116.4 };
  const r = prepareRoute(
    src([p, { ...p }, { lat: 39.91, lng: 116.4 }, { lat: 39.91, lng: 116.4 }]),
    { baseSpeedMps: 10 },
  );
  assert.equal(r.segD[0], 0, '重复点的段距离应为 0');
  assert.equal(r.segD[2], 0);
  assert.ok(r.totalDuration >= 0);
  for (const v of [...r.cumT, ...r.cumD, ...r.segD, r.totalDuration, r.totalDistance]) {
    assert.ok(Number.isFinite(v), `预处理结果不得出现 NaN/Infinity，发现 ${v}`);
  }
  // 在每一段边界采样都必须给有限值
  for (let i = 0; i <= r.count; i++) {
    const s = sampleRoute(r, r.cumT[Math.min(i, r.count - 1)]);
    assert.ok(Number.isFinite(s.lat) && Number.isFinite(s.lng) && Number.isFinite(s.distance));
  }
});

test('Excel 时间戳：间隔 5 s 的两点总时长 ≈ 10 s，与距离无关', () => {
  const base = { lat: 39.9, lng: 116.4 };
  const points = [0, 1, 2].map((i) => ({
    ...base,
    // 故意把点挪得很远（每段 ≈ 1 km），验证时间轴以时间戳为准
    lat: base.lat + i * stepLat(1000),
    time: 1_700_000_000_000 + i * 5000,
  }));
  const r = prepareRoute(src(points), { baseSpeedMps: 10 });
  assert.equal(r.hasTimestamps, true);
  assert.ok(Math.abs(r.totalDuration - 10) < 1e-6, `总时长应 ≈ 10 s，实际 ${r.totalDuration}`);
  assert.ok(r.totalDistance > 1900, '距离仍然按几何计算');
});

test('乱序时间戳：不得出现负时长，退化段按时速推算', () => {
  const base = { lat: 39.9, lng: 116.4 };
  const points = [
    { ...base, time: 1_700_000_010_000 },
    { lat: base.lat + stepLat(100), lng: base.lng, time: 1_700_000_005_000 },
    { lat: base.lat + 2 * stepLat(100), lng: base.lng, time: 1_700_000_000_000 },
  ];
  const r = prepareRoute(src(points), { baseSpeedMps: 10 });
  assert.equal(r.hasTimestamps, true);
  for (let i = 0; i < r.cumT.length; i++) {
    assert.ok(Number.isFinite(r.cumT[i]));
    if (i > 0) assert.ok(r.cumT[i] >= r.cumT[i - 1], `cumT 必须单调不减（下标 ${i}）`);
  }
  assert.ok(r.totalDuration > 0);
  // 两段几何各 100 m，按 10 m/s 兜底 → 约 20 s
  assert.ok(
    Math.abs(r.totalDuration - 20) < 1,
    `时间戳全乱序时应按速度兜底（≈20 s），实际 ${r.totalDuration.toFixed(3)}`,
  );
});

test('nearestTimeOnRoute：命中最近的点并返回其累计时间', () => {
  const r = prepareRoute(src(threePoints100m()), { baseSpeedMps: 10 });
  const target = threePoints100m()[2];
  const t = nearestTimeOnRoute(r, target.lat, target.lng);
  assert.ok(Math.abs(t - r.totalDuration) < 1e-6, `最近点应为终点（t=${r.totalDuration}），实际 ${t}`);
  // 中间点
  const mid = threePoints100m()[1];
  assert.ok(Math.abs(nearestTimeOnRoute(r, mid.lat, mid.lng) - (r.totalDuration / 2)) < 1e-6);
});

test('interpolateSegment：跨 180° 经线不越界，中点落在 ±180', () => {
  for (const slerp of [false, true]) {
    const p = interpolateSegment(10, 179, 10, -179, 0.5, slerp);
    assert.ok(Math.abs(p.lng) <= 180, `经度必须落在 [-180,180]，实际 ${p.lng}`);
    assert.ok(Math.abs(Math.abs(p.lng) - 180) < 1e-6, `中点应 ≈ ±180，实际 ${p.lng}`);
    // 线性插值纬度严格不变；大圆插值在中点会向极点略微鼓起（2° 经差 @ lat10 ≈ 0.0015°），
    // 这是球面几何的正确行为，因此只要求偏移在合理量级内。
    assert.ok(
      Math.abs(p.lat - 10) < (slerp ? 0.01 : 1e-9),
      `纬度应保持在 10 附近（slerp=${slerp}），实际 ${p.lat}`,
    );

    // 端点必须精确
    assert.deepEqual(interpolateSegment(10, 179, 10, -179, 0, slerp), { lat: 10, lng: 179, heading: p.heading });
    assert.deepEqual(interpolateSegment(10, 179, 10, -179, 1, slerp), { lat: 10, lng: -179, heading: p.heading });

    // 沿途各比例都不得越界
    for (let f = 0; f <= 1; f += 0.05) {
      const q = interpolateSegment(10, 179, 10, -179, f, slerp);
      assert.ok(Math.abs(q.lng) <= 180, `f=${f} 时经度越界：${q.lng}`);
      assert.ok(Number.isFinite(q.lat) && Number.isFinite(q.heading));
    }
  }
});

test('Device.advance：loop=none 越界后停在终点并 ended', () => {
  const r = prepareRoute(src(threePoints100m()), { baseSpeedMps: 10 });
  const dev = new Device('none');
  dev.startRoute(r, { loop: 'none' });
  assert.equal(dev.playback.status, 'playing');

  dev.advance(1000); // 远超总时长
  assert.equal(dev.playback.status, 'ended');
  assert.equal(dev.playback.t, r.totalDuration);
  // 结束后再推进不应再动
  const tAfter = dev.playback.t;
  assert.equal(dev.advance(10), false);
  assert.equal(dev.playback.t, tAfter);
});

test('Device.advance：loop=loop 越界后绕回并保持 playing', () => {
  const r = prepareRoute(src(threePoints100m()), { baseSpeedMps: 10 });
  const dev = new Device('loop');
  dev.startRoute(r, { loop: 'loop' });
  dev.advance(1000);

  assert.equal(dev.playback.status, 'playing');
  assert.ok(dev.playback.t >= 0 && dev.playback.t <= r.totalDuration);
  // loop 语义就是 t %= total：残留量必须等于 1000 对总时长的取模
  const expectResidual = 1000 % r.totalDuration;
  assert.ok(
    Math.abs(dev.playback.t - expectResidual) < 1e-6,
    `wrap 残差应为 ${expectResidual}，实际 ${dev.playback.t}`,
  );
  // 反复越界仍然稳定（guard 循环不能把状态搞坏）
  for (let i = 0; i < 5; i++) {
    dev.advance(1000);
    assert.equal(dev.playback.status, 'playing');
    assert.ok(Number.isFinite(dev.playback.t) && dev.playback.t >= 0 && dev.playback.t <= r.totalDuration);
  }
});

test('Device.advance：pingpong 用相位折返，大跨度推进不冻结', () => {
  const r = prepareRoute(src(threePoints100m()), { baseSpeedMps: 10 });
  const total = r.totalDuration; // 200m / 10 m/s = 20s

  // 小跨度：越过终点 5s → 应反射到 total-5 = 15s 且 dir = -1
  const a = new Device('pp-a');
  a.startRoute(r, { loop: 'pingpong' });
  assert.equal(a.playback.dir, 1);
  a.advance(total + 5);
  assert.equal(a.playback.status, 'playing');
  assert.equal(a.playback.dir, -1, '越过终点后方向应翻转');
  assert.ok(Math.abs(a.playback.t - (total - 5)) < 1e-6, `应反射到 ${total - 5}，实际 ${a.playback.t}`);

  // 大跨度：1000s 在 2*total=40s 的周期上整除 → 回到起点、方向为正向
  const b = new Device('pp-b');
  b.startRoute(r, { loop: 'pingpong' });
  b.advance(1000);
  assert.equal(b.playback.status, 'playing');
  assert.equal(b.playback.dir, 1);
  assert.ok(Math.abs(b.playback.t - (1000 % (2 * total))) < 1e-6);

  // 曾导致永久卡死的情形：单次推进 2.5x / 3x / 5x 总时长
  for (const k of [2.5, 3, 5]) {
    const d = new Device(`pp-${k}`);
    d.startRoute(r, { loop: 'pingpong' });
    d.advance(total * k);
    assert.equal(d.playback.status, 'playing', `${k}x 后仍应 playing`);
    assert.ok(
      d.playback.t >= 0 && d.playback.t <= total,
      `${k}x 后 t 必须在 [0,${total}]，实际 ${d.playback.t}`,
    );
    // 关键回归：不能停在 0 且 dir=-1（旧实现的冻结状态）
    assert.ok(!(d.playback.t === 0 && d.playback.dir === -1), `${k}x 后不得冻结在起点`);
    // 继续推进必须仍在有效区间内
    d.advance(total / 3);
    assert.ok(Number.isFinite(d.playback.t) && d.playback.t >= 0 && d.playback.t <= total);
    assert.equal(d.playback.status, 'playing');
  }
});

test('Device.advance：没有加载路线或非 playing 时不推进', () => {
  const dev = new Device('idle');
  assert.equal(dev.advance(1), false);
  assert.equal(dev.playback.t, 0);

  const r = prepareRoute(src(threePoints100m()), { baseSpeedMps: 10 });
  dev.startRoute(r, {});
  dev.pause();
  assert.equal(dev.advance(10), false);
  assert.equal(dev.playback.t, 0);
});

test('Device.seek：钳制到 [0, totalDuration] 并同步位置', () => {
  const r = prepareRoute(src(threePoints100m()), { baseSpeedMps: 10 });
  const dev = new Device('seek');
  dev.startRoute(r, {});

  dev.seek(-123);
  assert.equal(dev.playback.t, 0);

  dev.seek(1e9);
  assert.equal(dev.playback.t, r.totalDuration);

  const half = r.totalDuration / 2;
  dev.seek(half);
  assert.equal(dev.playback.t, half);
  const midPoint = threePoints100m()[1];
  assert.ok(haversineM(dev.lat, dev.lng, midPoint.lat, midPoint.lng) <= 2, 'seek 后应立即更新位置');

  // 没有路线时 seek 是空操作
  const bare = new Device('bare');
  bare.seek(50);
  assert.equal(bare.playback.t, 0);
});

test('Device.setMultiplier 与 clampMultiplier 边界', () => {
  assert.equal(clampMultiplier(0), 0.05);
  assert.equal(clampMultiplier(1000), 200);
  assert.equal(clampMultiplier(Number.NaN), 1);
  assert.equal(clampMultiplier(Number.POSITIVE_INFINITY), 1);
  assert.equal(clampMultiplier(-5), 0.05);
  assert.equal(clampMultiplier(2.5), 2.5);

  const dev = new Device('m');
  assert.equal(dev.setMultiplier(0), 0.05);
  assert.equal(dev.playback.multiplier, 0.05);
  assert.equal(dev.setMultiplier(1000), 200);
});

test('Device.startRoute：设置回放状态并从 startAt 采样', () => {
  const r = prepareRoute(src(threePoints100m()), { baseSpeedMps: 10 });
  const dev = new Device('start');
  dev.startRoute(r, { loop: 'loop', multiplier: 3, startAt: r.totalDuration });

  assert.equal(dev.playback.status, 'playing');
  assert.equal(dev.playback.routeId, r.id);
  assert.equal(dev.playback.loop, 'loop');
  assert.equal(dev.playback.multiplier, 3);
  assert.equal(dev.source, 'route');
  assert.equal(dev.playback.t, r.totalDuration);

  // startAt 越界也要被钳制
  dev.startRoute(r, { startAt: -100 });
  assert.equal(dev.playback.t, 0);

  // 零时长路线直接进入 ended，避免无限播放
  const single = prepareRoute(src([{ lat: 39.9, lng: 116.4 }]), { baseSpeedMps: 10 });
  const d2 = new Device('z');
  d2.startRoute(single, {});
  assert.equal(d2.playback.status, 'ended');
});

test('pingpong 单次推进 > 2×总时长时位置不丢失（已修复回归）', () => {
  // 原缺陷：advance() 的越界处理用 `for (guard = 0; guard < 3; guard++)`，
  // pingpong 每个来回只吸收「一倍总时长」，单次推进超过 2×total 时循环耗尽，
  // t 被钳到 0 且 dir=-1，回放永久卡在起点。
  // 触发条件真实可达：短路线（20 s）+ 最高倍率 200 + 0.5 s tick = 5×total。
  // 现改为闭式相位折返，任意跨度都一次算准。
  const r = prepareRoute(src(threePoints100m()), { baseSpeedMps: 10 });
  const T = r.totalDuration;
  const dev = new Device('pp-bug');
  dev.startRoute(r, { loop: 'pingpong' });

  for (const k of [2.5, 3, 5, 17.5]) {
    const d = new Device(`pp-${k}`);
    d.startRoute(r, { loop: 'pingpong' });
    d.advance(T * k);
    const p = (T * k) % (2 * T);
    const expectT = p <= T ? p : 2 * T - p;
    assert.ok(Math.abs(d.playback.t - expectT) < 1e-6, `${k}x：应位于 ${expectT}，实际 ${d.playback.t}`);
    assert.equal(d.playback.dir, p <= T ? 1 : -1, `${k}x：方向错误`);
    assert.equal(d.playback.status, 'playing');
  }
});

test('PlaybackSnapshot 的 progress 与 distance 单调合理', () => {
  const r = prepareRoute(src(threePoints100m()), { baseSpeedMps: 10 });
  const dev = new Device('snap');
  dev.startRoute(r, {});
  dev.seek(0);
  assert.equal(dev.playbackSnapshot().progress, 0);
  assert.equal(dev.playbackSnapshot().distance, 0);

  dev.seek(r.totalDuration);
  const snap = dev.playbackSnapshot();
  assert.equal(snap.progress, 1);
  assert.ok(Math.abs(snap.distance - r.totalDistance) < 1e-6);
  assert.equal(snap.totalDuration, r.totalDuration);
  assert.equal(snap.routeName, r.name);

  // 无路线时快照也不能出现 NaN
  const bare = new Device('bare2');
  const s = bare.playbackSnapshot();
  assert.equal(s.progress, 0);
  assert.equal(s.distance, 0);
  assert.equal(s.totalDuration, 0);
});
