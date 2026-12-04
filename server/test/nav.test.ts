/**
 * 导航模块的离线测试（Feature 2）。
 *
 * 这里全程使用 fixture，绝不触网：CI 必须能在无网络环境跑绿。
 * 真实网络验证放在 `NAV_LIVE=1` 门禁后面，默认不执行。
 *
 * 重点保护两个「上过网的坑」：
 *  1. OSRM geojson 坐标是 [lng, lat]，顺序反了会得到经纬颠倒的轨迹；
 *  2. Nominatim 的 boundingbox 是 [south, north, west, east]。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  coordsFromGeoJson,
  formatDistance,
  formatDuration,
  normalizeNominatim,
  normalizeOsrmResponse,
  normalizePhoton,
  type NavProfile,
} from '../src/http/nav.ts';
import { ImportError } from '../src/importer/xlsx.ts';
import { parsePlaybackOpts, shouldPinPrep, toPrepareMeta } from '../src/http/playbackOpts.ts';

/**
 * 模仿 https://routing.openstreetmap.de/routed-car/route/v1/driving/... 的真实响应：
 * geometry.coordinates = [[lng, lat], ...]；
 * legs[].steps[].name 带真实路名（leg.summary 实测常为空，故实现优先读 steps）。
 */
const OSRM_FIXTURE = {
  code: 'Ok',
  routes: [
    {
      distance: 10020.4,
      duration: 528.7,
      geometry: {
        type: 'LineString',
        coordinates: [
          [116.39747, 39.908823],
          [116.41, 39.91],
          [116.42, 39.925],
          [116.4301, 39.94],
        ],
      },
      legs: [
        {
          summary: '',
          steps: [
            { name: '南池子大街', distance: 287.8 },
            { name: '-', distance: 40 },
            { name: '东长安街', distance: 1200 },
          ],
        },
      ],
    },
    {
      distance: 11400,
      duration: 610,
      geometry: {
        type: 'LineString',
        coordinates: [
          [116.39747, 39.908823],
          [116.45, 39.95],
        ],
      },
      legs: [{ summary: '', steps: [{ name: '中山路' }, { name: '人民大道' }] }],
    },
    {
      distance: 500,
      duration: 60,
      geometry: {
        type: 'LineString',
        coordinates: [
          [116.39747, 39.908823],
          [116.4, 39.91],
        ],
      },
      legs: [{ summary: '' }],
    },
  ],
  waypoints: [],
};

test('coordsFromGeoJson：[lng,lat] 必须重排成 {lat,lng}', () => {
  const pts = coordsFromGeoJson([
    [116.39747, 39.908823],
    [116.41, 39.91],
  ]);
  assert.equal(pts.length, 2);
  assert.equal(pts[0].lat, 39.908823);
  assert.equal(pts[0].lng, 116.39747);
  assert.equal(pts[1].lat, 39.91);
  assert.equal(pts[1].lng, 116.41);
  // 若顺序反了，北京坐标会变成 (lng>90, …) —— 明确断言这没有发生
  for (const p of pts) {
    assert.ok(Math.abs(p.lat) < 90, `纬度必须是 lat（实际 ${p.lat}）`);
    assert.ok(Math.abs(p.lng) > 90, `经度必须是 lng（实际 ${p.lng}）`);
  }
});

test('coordsFromGeoJson：丢弃非法/越界/非有限坐标，不产生 NaN 轨迹', () => {
  const pts = coordsFromGeoJson([
    [116.4, 39.9],
    ['x', 39.9],
    [116.4, 200],
    [181, 39.9],
    [null, null],
    [116.5],
    'not-an-array',
    [116.6, 39.91],
  ]);
  assert.equal(pts.length, 2, `只应保留两个合法点，实际 ${JSON.stringify(pts)}`);
  for (const p of pts) assert.ok(Number.isFinite(p.lat) && Number.isFinite(p.lng));

  // 非数组输入直接返回空
  assert.deepEqual(coordsFromGeoJson(null), []);
  assert.deepEqual(coordsFromGeoJson({ coordinates: [] }), []);
});

test('normalizeOsrmResponse：归一化成前端契约（id/文本/摘要/点）', () => {
  const routes = normalizeOsrmResponse(OSRM_FIXTURE, { profile: 'driving', coord: 'wgs84' });
  assert.equal(routes.length, 3);

  const [first, second, third] = routes;
  assert.equal(first.id, 'r0');
  assert.equal(second.id, 'r1');
  assert.equal(third.id, 'r2');

  assert.equal(first.distanceM, 10020.4);
  assert.equal(first.durationSec, 528.7);
  assert.equal(first.distanceText, '10.0 km');
  assert.equal(first.durationText, '8 分 49 秒'); // 528.7 → round 529
  // 优先用 steps 里的真实路名（leg.summary 为空），并跳过无意义的 "-"
  assert.equal(first.summary, '经由 南池子大街、东长安街');
  assert.equal(first.points.length, 4);
  assert.deepEqual(first.points[0], { lat: 39.908823, lng: 116.39747 });

  assert.equal(second.summary, '经由 中山路、人民大道');
  // 完全没有道路名时的回退文案
  assert.equal(third.summary, '按最短路径规划');
});

test('normalizeOsrmResponse：coord=gcj02 时输出几何被转换（内部仍按 WGS-84 解析）', () => {
  const wgs = normalizeOsrmResponse(OSRM_FIXTURE, { profile: 'driving', coord: 'wgs84' });
  const gcj = normalizeOsrmResponse(OSRM_FIXTURE, { profile: 'driving', coord: 'gcj02' });

  // 中国境内恒有偏移（GCJ-02 的"火星"偏移）
  const a = wgs[0].points[0];
  const b = gcj[0].points[0];
  assert.notEqual(a.lat, b.lat);
  assert.notEqual(a.lng, b.lng);
  // 偏移量是几百米量级，不会是 180° 那种级别（防止把 lat/lng 弄反）
  assert.ok(Math.abs(a.lat - b.lat) < 0.01, `纬度偏移应 < 0.01°，实际 ${Math.abs(a.lat - b.lat)}`);
  assert.ok(Math.abs(a.lng - b.lng) < 0.01, `经度偏移应 < 0.01°，实际 ${Math.abs(a.lng - b.lng)}`);
  // 距离/时长为原始上游值，与坐标系无关
  assert.equal(gcj[0].distanceM, wgs[0].distanceM);
});

test('normalizeOsrmResponse：NoRoute → NAV_NO_ROUTE（404 语义）', () => {
  assert.throws(
    () => normalizeOsrmResponse({ code: 'NoRoute', routes: [] }, { profile: 'driving', coord: 'wgs84' }),
    (err: unknown) => err instanceof ImportError && err.code === 'NAV_NO_ROUTE',
  );
  assert.throws(
    () => normalizeOsrmResponse({ code: 'NoSegment' }, { profile: 'walking', coord: 'wgs84' }),
    (err: unknown) => err instanceof ImportError && err.code === 'NAV_NO_ROUTE',
  );
});

test('normalizeOsrmResponse：垃圾响应 → NAV_BAD_RESPONSE', () => {
  for (const junk of [null, {}, { code: 'Ok' }, { routes: 'nope' }, '<html>502</html>']) {
    assert.throws(
      () => normalizeOsrmResponse(junk, { profile: 'driving' as NavProfile, coord: 'wgs84' }),
      (err: unknown) => err instanceof ImportError && err.code === 'NAV_BAD_RESPONSE',
      `响应 ${JSON.stringify(junk)} 应被识别为坏数据`,
    );
  }
});

test('normalizeOsrmResponse：只有零距离路线也视为无路线', () => {
  assert.throws(
    () =>
      normalizeOsrmResponse(
        {
          code: 'Ok',
          routes: [{ distance: 0, duration: 0, geometry: { coordinates: [[116.4, 39.9]] } }],
        },
        { profile: 'driving', coord: 'wgs84' },
      ),
    (err: unknown) => err instanceof ImportError && err.code === 'NAV_NO_ROUTE',
  );
});

test('formatDistance / formatDuration：中文可读文本', () => {
  assert.equal(formatDistance(0), '0 m');
  assert.equal(formatDistance(420), '420 m');
  assert.equal(formatDistance(999), '999 m');
  assert.equal(formatDistance(1000), '1.0 km');
  assert.equal(formatDistance(10020), '10.0 km');

  assert.equal(formatDuration(0), '0 秒');
  assert.equal(formatDuration(45), '45 秒');
  assert.equal(formatDuration(60), '1 分');
  assert.equal(formatDuration(528), '8 分 48 秒');
  assert.equal(formatDuration(3600), '1 小时 0 分');
  assert.equal(formatDuration(3725), '1 小时 2 分 5 秒');
});

/** Nominatim /search 的真实字段名是 display_name / boundingbox（下划线） */
const NOMINATIM_FIXTURE = [
  {
    place_id: 1,
    lat: '39.908823',
    lon: '116.39747',
    display_name: '天安门, 东长安街, 东城区, 北京市, 中国',
    name: '天安门',
    type: 'attraction',
    class: 'tourism',
    boundingbox: ['39.90', '39.92', '116.39', '116.40'],
  },
  {
    lat: '31.2397',
    lon: '121.4998',
    display_name: '外滩, 黄浦区, 上海市, 中国',
    type: 'neighbourhood',
  },
  { lat: 'bad', lon: '121.5', display_name: '坏数据' },
];

test('normalizeNominatim：字符串坐标转数值、name 回退、bbox 保留原顺序', () => {
  const hits = normalizeNominatim(NOMINATIM_FIXTURE);
  assert.equal(hits.length, 2, '非法坐标的条目要被丢弃');

  assert.equal(hits[0].name, '天安门');
  assert.equal(hits[0].lat, 39.908823);
  assert.equal(hits[0].lng, 116.39747);
  assert.equal(hits[0].type, 'attraction');
  assert.deepEqual(hits[0].bbox, [39.9, 39.92, 116.39, 116.4]);

  // 没有 name 字段 → 取 display_name 的第一段
  assert.equal(hits[1].name, '外滩');
  assert.equal(hits[1].type, 'neighbourhood');
  assert.equal(hits[1].bbox, undefined);
});

test('normalizeNominatim：非数组响应返回空数组（不抛错）', () => {
  assert.deepEqual(normalizeNominatim(null), []);
  assert.deepEqual(normalizeNominatim({ error: 'x' }), []);
  assert.deepEqual(normalizeNominatim('…'), []);
});

/** Photon 的返回是 GeoJSON FeatureCollection，坐标同样是 [lng, lat] */
const PHOTON_FIXTURE = {
  type: 'FeatureCollection',
  features: [
    {
      type: 'Feature',
      geometry: { type: 'Point', coordinates: [116.39747, 39.908823] },
      properties: { name: '天安门', osm_value: 'attraction', city: '北京市', state: '北京', country: '中国' },
    },
    {
      type: 'Feature',
      geometry: { type: 'Point', coordinates: [121.490317, 31.236305] },
      properties: { street: '南京东路', district: '黄浦区', city: '上海市', country: '中国' },
    },
    {
      type: 'Feature',
      geometry: { type: 'Point', coordinates: [999, 39] },
      properties: { name: '越界' },
    },
  ],
};

test('normalizePhoton：与 Nominatim 归一化成同一 GeocodeHit 契约', () => {
  const hits = normalizePhoton(PHOTON_FIXTURE);
  assert.equal(hits.length, 2, '越界坐标要被丢弃');

  assert.equal(hits[0].name, '天安门');
  assert.equal(hits[0].lat, 39.908823);
  assert.equal(hits[0].lng, 116.39747);
  assert.equal(hits[0].type, 'attraction');
  // 拼接的完整地址与 Nominatim display_name 风格一致，且不重复
  assert.equal(hits[0].displayName, '天安门, 北京市, 北京, 中国');

  // 无 name 时回退到 street
  assert.equal(hits[1].name, '南京东路');
  assert.equal(hits[1].displayName, '南京东路, 黄浦区, 上海市, 中国');
});

test('normalizePhoton：坏响应返回空数组', () => {
  assert.deepEqual(normalizePhoton(null), []);
  assert.deepEqual(normalizePhoton({ features: 'nope' }), []);
  assert.deepEqual(normalizePhoton({ type: 'FeatureCollection' }), []);
});

// ── 共用参数解析（multipart 字符串 vs JSON 原生类型） ─────────────────────
test('parsePlaybackOpts：字符串 "false" 必须解析为 false（不能靠 truthy）', () => {
  assert.equal(parsePlaybackOpts({ uniformSpeed: 'false' }).uniformSpeed, false);
  assert.equal(parsePlaybackOpts({ uniformSpeed: '0' }).uniformSpeed, false);
  assert.equal(parsePlaybackOpts({ uniformSpeed: 'true' }).uniformSpeed, true);
  assert.equal(parsePlaybackOpts({ uniformSpeed: '1' }).uniformSpeed, true);
  assert.equal(parsePlaybackOpts({ uniformSpeed: 'yes' }).uniformSpeed, true);
  assert.equal(parsePlaybackOpts({ uniformSpeed: true }).uniformSpeed, true);
  assert.equal(parsePlaybackOpts({ uniformSpeed: false }).uniformSpeed, false);
  // 未提供 → undefined（表示"继承既有设置"，不能当成 false 覆盖）
  assert.equal(parsePlaybackOpts({}).uniformSpeed, undefined);
  assert.equal(parsePlaybackOpts({ uniformSpeed: '' }).uniformSpeed, undefined);
});

test('parsePlaybackOpts：speedKmh→m/s 换算、speedMps 直通、非法值忽略', () => {
  assert.equal(parsePlaybackOpts({ speedKmh: 36 }).baseSpeedMps, 10);
  assert.equal(parsePlaybackOpts({ speedKmh: '36' }).baseSpeedMps, 10);
  assert.equal(parsePlaybackOpts({ speedMps: 7 }).baseSpeedMps, 7);
  // speedKmh 优先于 speedMps（两者同时给时以用户更常用的一方为准）
  assert.equal(parsePlaybackOpts({ speedKmh: 36, speedMps: 7 }).baseSpeedMps, 10);
  assert.equal(parsePlaybackOpts({ speedKmh: 0 }).baseSpeedMps, undefined);
  assert.equal(parsePlaybackOpts({ speedKmh: -5 }).baseSpeedMps, undefined);
  assert.equal(parsePlaybackOpts({ speedKmh: 'abc' }).baseSpeedMps, undefined);
});

test('parsePlaybackOpts：rampSeconds 只接受正数并钳制到 600', () => {
  assert.equal(parsePlaybackOpts({ rampSeconds: 3 }).rampSeconds, 3);
  assert.equal(parsePlaybackOpts({ rampSeconds: 9999 }).rampSeconds, 600);
  assert.equal(parsePlaybackOpts({ rampSeconds: 0 }).rampSeconds, undefined);
  assert.equal(parsePlaybackOpts({ rampSeconds: -2 }).rampSeconds, undefined);
  assert.equal(parsePlaybackOpts({ rampSeconds: 'NaN' }).rampSeconds, undefined);
});

test('shouldPinPrep / toPrepareMeta：只在显式指定时才把参数钉在路线上', () => {
  assert.equal(shouldPinPrep(parsePlaybackOpts({})), false);
  // 仅 uniformSpeed:false 等于默认行为（按原始时间戳），无需钉住参数
  assert.equal(shouldPinPrep(parsePlaybackOpts({ uniformSpeed: false })), false);
  assert.equal(shouldPinPrep(parsePlaybackOpts({ uniformSpeed: true })), true);
  assert.equal(shouldPinPrep(parsePlaybackOpts({ rampSeconds: 2 })), true);
  assert.equal(shouldPinPrep(parsePlaybackOpts({ speedKmh: 20 })), true);

  // 匀速但没给速度 → 用 30 km/h 默认值
  const uniformMeta = toPrepareMeta(parsePlaybackOpts({ uniformSpeed: true }), 99);
  assert.equal(uniformMeta.uniformSpeed, true);
  assert.ok(Math.abs((uniformMeta.baseSpeedMps ?? 0) - 30 / 3.6) < 1e-9);

  // 非匀速且没给速度 → 继承调用方给的基础速度
  const plainMeta = toPrepareMeta(parsePlaybackOpts({ rampSeconds: 2 }), 8.33);
  assert.equal(plainMeta.baseSpeedMps, 8.33);
  assert.equal(plainMeta.uniformSpeed, undefined);
  assert.equal(plainMeta.rampSeconds, 2);
});

// ── 可选的真实网络验证（默认跳过，CI 保持离线） ──────────────────────────
test('LIVE：真实 OSRM 规划（NAV_LIVE=1 才执行）', async (t) => {
  if (process.env.NAV_LIVE !== '1') {
    t.skip('设置 NAV_LIVE=1 可运行真实网络测试');
    return;
  }
  const url =
    'https://router.project-osrm.org/route/v1/driving/116.39747,39.908823;116.4301,39.94' +
    '?overview=full&geometries=geojson';
  const res = await fetch(url, { headers: { 'user-agent': 'MockGPS/1.0 (local dev)' } });
  assert.equal(res.status, 200);
  const routes = normalizeOsrmResponse(await res.json(), { profile: 'driving', coord: 'wgs84' });
  assert.ok(routes.length >= 1);
  assert.ok(routes[0].points.length > 2);
  assert.ok(routes[0].distanceM > 100);
});
