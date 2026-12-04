/**
 * 「匀速播放」与缓动（Feature 1）的纯函数 + 端到端测试。
 *
 * 关键约定：
 *  - uniformSpeed 必须完全忽略点上的 time/speed/dwell —— 录制是 20Hz 采样，
 *    快速拖拽按原始时间戳会得到几千 km/h。
 *  - 缓动只能在「墙钟 → 轨迹」的时间映射上做，端点必须精确（0→0、T→T），
 *    且严格单调，否则位置会倒退或到不了终点。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { easeTime, prepareRoute, sampleRoute, speedFactorAt, type RouteSource } from '../src/core/route.ts';
import { Device } from '../src/core/state.ts';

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

/** 3 点、每段 100 m 的路线；时间戳故意做得极其不均匀（模拟快速拖拽）。 */
function jitteryTimedPoints(): RouteSource['points'] {
  const base = { lat: 39.9, lng: 116.4 };
  // 段 1：1 秒（100 m/s = 360 km/h）；段 2：0.001 秒（100000 m/s = 360000 km/h）
  return [
    { ...base, time: 1_700_000_000_000, speed: 3 },
    { lat: base.lat + stepLat(100), lng: base.lng, time: 1_700_000_001_000, speed: 50 },
    { lat: base.lat + 2 * stepLat(100), lng: base.lng, time: 1_700_000_001_001 },
  ];
}

test('uniformSpeed：忽略时间戳与逐点 speed，总时长 = 总距离 / baseSpeed', () => {
  const r = prepareRoute(src(jitteryTimedPoints()), { baseSpeedMps: 10, uniformSpeed: true });

  assert.equal(r.hasTimestamps, false, 'uniformSpeed 必须强制关闭时间戳');
  assert.ok(Math.abs(r.totalDistance - 200) < 1, `总距离应 ≈ 200 m，实际 ${r.totalDistance}`);
  // 契约是「时长 = 距离 / 速度」，与 haversine 的具体数值无关
  assert.ok(
    Math.abs(r.totalDuration - r.totalDistance / 10) < 1e-9,
    `总时长应为 距离/10 = ${r.totalDistance / 10} s，实际 ${r.totalDuration}`,
  );
});

test('uniformSpeed：相邻采样点的时间间隔完全相等（这就是「匀速」）', () => {
  const r = prepareRoute(src(jitteryTimedPoints()), { baseSpeedMps: 10, uniformSpeed: true });
  const dt1 = r.cumT[1] - r.cumT[0];
  const dt2 = r.cumT[2] - r.cumT[1];
  assert.ok(Math.abs(dt1 - dt2) < 1e-9, `两段 dt 应相等，实际 ${dt1} vs ${dt2}`);
  // 每段 100 m @ 10 m/s ≈ 10 s
  assert.ok(Math.abs(dt1 - 10) < 0.1, `每段应 ≈ 10 s，实际 ${dt1}`);
});

test('uniformSpeed：忽略逐点 speed（否则会按 3 m/s 走第一段）', () => {
  const r = prepareRoute(src(jitteryTimedPoints()), { baseSpeedMps: 10, uniformSpeed: true });
  const dt1 = r.cumT[1] - r.cumT[0];
  assert.ok(dt1 > 9, `若尊重 p.speed=3，第一段会是 33 s；实际 ${dt1}`);
});

test('uniformSpeed：dwell 也一并忽略（采样噪声不应变成停顿）', () => {
  const points: RouteSource['points'] = [
    { lat: 39.9, lng: 116.4, dwellMs: 60_000 },
    { lat: 39.9 + stepLat(120), lng: 116.4, dwellMs: 60_000 },
  ];
  const uniform = prepareRoute(src(points), { baseSpeedMps: 12, uniformSpeed: true });
  assert.ok(Math.abs(uniform.totalDuration - 10) < 0.1, `应为 120/12 = 10 s，实际 ${uniform.totalDuration}`);

  const original = prepareRoute(src(points), { baseSpeedMps: 12 });
  assert.ok(original.totalDuration > 60, '非匀速模式下 dwell 应计入总时长');
});

test('uniformSpeed:false 仍尊重时间戳（回归保护）', () => {
  const r = prepareRoute(src(jitteryTimedPoints()), { baseSpeedMps: 10 });
  assert.equal(r.hasTimestamps, true);
  assert.ok(Math.abs(r.totalDuration - 1.001) < 1e-6, `应信任时间戳 ≈ 1.001 s，实际 ${r.totalDuration}`);
});

test('ramp：easeTime 端点精确且严格单调', () => {
  const r = prepareRoute(src(jitteryTimedPoints()), { baseSpeedMps: 10, uniformSpeed: true, rampSeconds: 3 });
  assert.ok(r.ramp, '应生成缓动参数');
  assert.equal(r.ramp?.inSec, 3);
  assert.equal(r.ramp?.outSec, 3);

  const T = r.totalDuration;
  assert.equal(easeTime(r, 0), 0, 'easeTime(0) 必须精确为 0');
  assert.ok(Math.abs(easeTime(r, T) - T) < 1e-9, `easeTime(T) 必须为 T，实际 ${easeTime(r, T)}`);

  let prev = -1;
  for (let i = 0; i <= 400; i++) {
    const t = (T * i) / 400;
    const e = easeTime(r, t);
    assert.ok(e >= prev - 1e-12, `easeTime 必须单调不减（t=${t}）`);
    assert.ok(e >= 0 && e <= T + 1e-9, `easeTime 必须在 [0, T] 内，实际 ${e}`);
    prev = e;
  }
});

test('ramp：起点与中点之后的速度低于中段（起步慢、中段快）', () => {
  const r = prepareRoute(src(jitteryTimedPoints()), { baseSpeedMps: 10, uniformSpeed: true, rampSeconds: 3 });
  const T = r.totalDuration;

  // speedFactorAt 是「相对名义速度」的比例：0 处为 0，中段为 1
  assert.equal(speedFactorAt(r, 0), 0);
  assert.equal(speedFactorAt(r, T), 0);
  assert.equal(speedFactorAt(r, T / 2), 1);
  assert.ok(speedFactorAt(r, 0.5) < 0.5, `起点附近应明显低于中段，实际 ${speedFactorAt(r, 0.5)}`);
  assert.ok(speedFactorAt(r, T - 0.5) < 0.5, '终点附近同样应减速');

  // 实际位移速度：同一小段 dt 内，起步段的位移必须小于中段
  const dt = 0.25;
  const nearStart = sampleRoute(r, easeTime(r, dt)).distance - sampleRoute(r, easeTime(r, 0)).distance;
  const mid = sampleRoute(r, easeTime(r, T / 2 + dt)).distance - sampleRoute(r, easeTime(r, T / 2)).distance;
  assert.ok(nearStart < mid, `起步位移 ${nearStart.toFixed(3)} m 应小于中段 ${mid.toFixed(3)} m`);
});

test('ramp：位置单调推进且终点精确到达（缓动不改变总距离）', () => {
  const r = prepareRoute(src(jitteryTimedPoints()), { baseSpeedMps: 10, uniformSpeed: true, rampSeconds: 4 });
  const T = r.totalDuration;

  let prevDistance = -1;
  for (let i = 0; i <= 200; i++) {
    const s = sampleRoute(r, easeTime(r, (T * i) / 200));
    assert.ok(s.distance >= prevDistance - 1e-6, '距离必须单调不减');
    prevDistance = s.distance;
  }
  const last = sampleRoute(r, easeTime(r, T));
  assert.ok(Math.abs(last.distance - r.totalDistance) < 1e-6, `终点距离应等于总距离，实际 ${last.distance}`);
  assert.deepEqual(
    { lat: last.lat, lng: last.lng },
    { lat: r.xy[(r.count - 1) * 2], lng: r.xy[(r.count - 1) * 2 + 1] },
  );
});

test('ramp：单侧时长被钳制到总时长的 45%，短路线不生成斜坡', () => {
  const long = prepareRoute(src(jitteryTimedPoints()), { baseSpeedMps: 10, uniformSpeed: true, rampSeconds: 100 });
  assert.ok(long.ramp);
  assert.ok(
    (long.ramp?.inSec ?? 0) <= long.totalDuration * 0.45 + 1e-9,
    `单侧斜坡不得超过 45% 总时长，实际 ${long.ramp?.inSec} / ${long.totalDuration}`,
  );

  // 总时长 < 0.4s：直接放弃，避免整段都在加速
  const tiny = prepareRoute(
    src([
      { lat: 39.9, lng: 116.4 },
      { lat: 39.9 + stepLat(2), lng: 116.4 },
    ]),
    { baseSpeedMps: 10, uniformSpeed: true, rampSeconds: 5 },
  );
  assert.ok(tiny.totalDuration < 0.4);
  assert.equal(tiny.ramp, undefined);
  assert.equal(easeTime(tiny, tiny.totalDuration / 2), tiny.totalDuration / 2, '无斜坡时是恒等映射');
});

test('ramp：Device 回放走墙钟时间，起步慢、能到达终点', () => {
  const r = prepareRoute(src(jitteryTimedPoints()), { baseSpeedMps: 10, uniformSpeed: true, rampSeconds: 3 });
  const dev = new Device('ramp-dev');
  dev.startRoute(r, { loop: 'none' });

  const start = { lat: dev.lat, lng: dev.lng };
  dev.advance(0.5);
  const afterHalfSec = { lat: dev.lat, lng: dev.lng };
  const early = Math.hypot(afterHalfSec.lat - start.lat, afterHalfSec.lng - start.lng);

  dev.seek(r.totalDuration / 2);
  const midStart = { lat: dev.lat, lng: dev.lng };
  dev.advance(0.5);
  const mid = Math.hypot(dev.lat - midStart.lat, dev.lng - midStart.lng);

  assert.ok(early < mid, `起步 0.5s 位移 ${early} 应小于中段 ${mid}`);

  dev.seek(r.totalDuration - 0.001);
  dev.advance(10);
  assert.equal(dev.playback.status, 'ended');
  assert.ok(Math.abs(dev.playbackSnapshot().distance - r.totalDistance) < 1e-6);
});
