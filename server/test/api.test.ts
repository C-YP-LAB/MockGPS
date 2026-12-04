/**
 * HTTP 接口测试（app.inject，不绑定端口）。
 *
 * 环境变量必须在导入 app.ts 之前设置：config.ts 在模块求值时就固化
 * DATA_DIR / PERSIST / LOG_LEVEL，晚一步就全用默认值（会写真实 data/ 目录）。
 * 因此这里用动态 import，而不是静态 import。
 *
 * 必须在 after() 里 app.close()：buildApp 会启动 Ticker（unref 的 setTimeout 链）
 * 与 WebSocketServer，不关闭会让测试进程挂住。
 */
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// ── 环境准备：必须早于 src/app.ts 的模块求值 ─────────────────────────────
const DATA_DIR = path.join(os.tmpdir(), `mgps-test-${randomBytes(6).toString('hex')}`);
process.env.DATA_DIR = DATA_DIR;
process.env.PERSIST = '0';
process.env.LOG_LEVEL = 'silent';
// 避免把父进程的端口/倍率配置带进来影响断言
delete process.env.MAX_MULTIPLIER;
delete process.env.DEFAULT_SPEED_MPS;

const { buildApp, nmeaGga } = await import('../src/app.ts');
type App = Awaited<ReturnType<typeof buildApp>>['app'];

let app: App;

const API = '/api/v1';

before(async () => {
  const built = await buildApp();
  app = built.app;
  await app.ready();
});

after(async () => {
  // 关闭 ticker / ws / SSE，否则进程无法退出
  await app.close();
  await fs.rm(DATA_DIR, { recursive: true, force: true });
});

/** 简化的 inject 封装，返回 { code, json }。 */
async function call(method: 'GET' | 'PUT' | 'POST' | 'DELETE', url: string, payload?: unknown) {
  const res = await app.inject({ method, url, ...(payload === undefined ? {} : { payload: payload as never }) });
  let json: any = null;
  if ((res.headers['content-type'] ?? '').toString().includes('application/json')) {
    json = res.json();
  }
  return { code: res.statusCode, headers: res.headers, body: res.body, json };
}

/** 构造 multipart 请求体（Buffer 版本，兼容二进制的 .xlsx）。 */
function multipart(
  fields: Record<string, string>,
  file: { field: string; filename: string; contentType: string; data: Buffer },
): { payload: Buffer; headers: Record<string, string> } {
  const boundary = `----mgpsTest${randomBytes(8).toString('hex')}`;
  const chunks: Buffer[] = [];
  for (const [k, v] of Object.entries(fields)) {
    chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`, 'utf8'));
  }
  chunks.push(
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="${file.field}"; filename="${file.filename}"\r\n` +
        `Content-Type: ${file.contentType}\r\n\r\n`,
      'utf8',
    ),
  );
  chunks.push(file.data);
  chunks.push(Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8'));
  return {
    payload: Buffer.concat(chunks),
    headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
  };
}

/** 导入一条 3 点路线，返回 routeId。 */
async function importJsonRoute(name = 'api-test'): Promise<string> {
  const dLat = 100 / 111320;
  const points = [0, 1, 2].map((i) => ({ lat: 39.9 + i * dLat, lng: 116.4 }));
  const res = await call('POST', `${API}/routes/import`, { points, name });
  assert.equal(res.code, 200, `导入路线失败：${res.body}`);
  assert.equal(res.json.points, 3);
  return res.json.routeId as string;
}

// ─── 健康检查 ────────────────────────────────────────────────────────────
test('GET /health → 200 ok:true', async () => {
  const res = await call('GET', `${API}/health`);
  assert.equal(res.code, 200);
  assert.equal(res.json.ok, true);
  assert.equal(typeof res.json.uptimeSec, 'number');
  assert.equal(typeof res.json.devices, 'number');
  assert.ok(res.json.devices >= 1, '至少存在 default 设备');
  assert.equal(res.json.subscribers.ws, 0);
  assert.equal(res.json.subscribers.sse, 0);
});

// ─── 位置读取 ────────────────────────────────────────────────────────────
test('GET /location → 200，含 lat/lng/seq/coord；coord=gcj02 返回不同坐标', async () => {
  const wgs = await call('GET', `${API}/location`);
  assert.equal(wgs.code, 200);
  for (const key of ['lat', 'lng', 'seq', 'coord']) {
    assert.ok(key in wgs.json, `缺少字段 ${key}`);
  }
  assert.equal(wgs.json.coord, 'wgs84');
  assert.equal(typeof wgs.json.seq, 'number');

  const gcj = await call('GET', `${API}/location?coord=gcj02`);
  assert.equal(gcj.code, 200);
  assert.equal(gcj.json.coord, 'gcj02');
  // 国内坐标必须加了偏移：纬度/经度都应变化
  assert.notEqual(gcj.json.lat, wgs.json.lat, 'GCJ-02 纬度应有偏移');
  assert.notEqual(gcj.json.lng, wgs.json.lng, 'GCJ-02 经度应有偏移');
  assert.ok(Math.abs(gcj.json.lat - wgs.json.lat) > 1e-5);
  // seq 是同一状态，读取不应自增
  assert.equal(gcj.json.seq, wgs.json.seq);
});

test('GET /location 未知 coord 参数回落到默认坐标系而不是报错', async () => {
  const res = await call('GET', `${API}/location?coord=not-a-crs`);
  assert.equal(res.code, 200);
  assert.equal(res.json.coord, 'wgs84');
});

// ─── 位置写入 ────────────────────────────────────────────────────────────
test('PUT /location 写入并反映到后续 GET；非法纬度 → 400', async () => {
  const put = await call('PUT', `${API}/location`, { lat: 31.230416, lng: 121.473701 });
  assert.equal(put.code, 200);
  assert.equal(put.json.pausedPlayback, false);

  const got = await call('GET', `${API}/location`);
  assert.equal(got.code, 200);
  assert.ok(Math.abs(got.json.lat - 31.230416) < 1e-9);
  assert.ok(Math.abs(got.json.lng - 121.473701) < 1e-9);
  assert.equal(got.json.source, 'manual');

  const bad = await call('PUT', `${API}/location`, { lat: 999, lng: 0 });
  assert.equal(bad.code, 400);
  assert.equal(bad.json.error.code, 'BAD_COORD');

  // 经度越界同样拒绝
  const badLng = await call('PUT', `${API}/location`, { lat: 0, lng: 181 });
  assert.equal(badLng.code, 400);

  // 非数字也拒绝
  const badType = await call('PUT', `${API}/location`, { lat: 'abc', lng: 'def' });
  assert.equal(badType.code, 400);
});

test('PUT /location 带 coord=gcj02 时内部存 WGS（GET ?coord=wgs84 与输入不同）', async () => {
  const input = { lat: 31.230416, lng: 121.473701 };
  const put = await call('PUT', `${API}/location`, { ...input, coord: 'gcj02' });
  assert.equal(put.code, 200);

  const wgs = await call('GET', `${API}/location?coord=wgs84`);
  assert.equal(wgs.code, 200);
  // 输入是 GCJ，内部应换算成 WGS：必须与输入不同，且偏差合理（几十~几百米）
  assert.notEqual(wgs.json.lat, input.lat);
  assert.notEqual(wgs.json.lng, input.lng);
  const dLatM = Math.abs(wgs.json.lat - input.lat) * 111320;
  assert.ok(dLatM > 5 && dLatM < 1000, `GCJ→WGS 纬度偏移应在 5–1000 m，实际 ${dLatM.toFixed(1)} m`);

  // 回到 gcj02 应接近原始输入（往返误差 < 1 m）
  const back = await call('GET', `${API}/location?coord=gcj02`);
  const errM = Math.hypot((back.json.lat - input.lat) * 111320, (back.json.lng - input.lng) * 111320 * Math.cos((input.lat * Math.PI) / 180));
  assert.ok(errM < 1, `GCJ 往返误差应 < 1 m，实际 ${errM.toFixed(3)} m`);
});

// ─── 坐标批量转换 ────────────────────────────────────────────────────────
test('POST /coords/convert 单点与 points 数组', async () => {
  const single = await call('POST', `${API}/coords/convert`, { lat: 39.908823, lng: 116.39747 });
  assert.equal(single.code, 200);
  assert.equal(single.json.from, 'wgs84');
  assert.equal(single.json.to, 'gcj02');
  assert.notEqual(single.json.lat, 39.908823);
  assert.ok(Math.abs(single.json.lat - 39.9102265) < 1e-6, '应与 coords.ts 的转换结果一致');

  const multi = await call('POST', `${API}/coords/convert`, {
    from: 'wgs84',
    to: 'bd09',
    points: [
      { lat: 39.908823, lng: 116.39747 },
      { lat: 31.230416, lng: 121.473701 },
    ],
  });
  assert.equal(multi.code, 200);
  assert.equal(multi.json.points.length, 2);
  assert.equal(multi.json.to, 'bd09');
  // 百度坐标相对 WGS 应有数百米级偏移
  assert.ok(Math.abs(multi.json.points[0].lat - 39.908823) > 1e-3);

  // 非法点 → 400 BAD_POINT
  const bad = await call('POST', `${API}/coords/convert`, { points: [{ lat: 'x', lng: 'y' }] });
  assert.equal(bad.code, 400);
  assert.equal(bad.json.error.code, 'BAD_POINT');
});

// ─── 路线生命周期（JSON 导入） ───────────────────────────────────────────
test('POST /routes/import（JSON points）→ 列表 / 详情 / 删除', async () => {
  const routeId = await importJsonRoute('lifecycle');

  const list = await call('GET', `${API}/routes`);
  assert.equal(list.code, 200);
  const found = list.json.routes.find((r: any) => r.id === routeId);
  assert.ok(found, '列表应包含新导入的路线');
  assert.equal(found.points, 3);
  assert.equal(found.name, 'lifecycle');
  assert.ok(found.distanceM > 190 && found.distanceM < 210);

  const detail = await call('GET', `${API}/routes/${routeId}`);
  assert.equal(detail.code, 200);
  assert.equal(detail.json.total, 3);
  assert.equal(detail.json.points.length, 3);
  assert.equal(detail.json.coord, 'wgs84');
  assert.ok(Math.abs(detail.json.points[0].lat - 39.9) < 1e-9);

  // 详情也支持坐标转换
  const gcj = await call('GET', `${API}/routes/${routeId}?coord=gcj02`);
  assert.equal(gcj.json.coord, 'gcj02');
  assert.notEqual(gcj.json.points[0].lat, detail.json.points[0].lat);

  // 分页
  const paged = await call('GET', `${API}/routes/${routeId}?offset=1&limit=1`);
  assert.equal(paged.json.points.length, 1);
  assert.equal(paged.json.offset, 1);

  // 删除
  const del = await call('DELETE', `${API}/routes/${routeId}`);
  assert.equal(del.code, 200);
  assert.equal(del.json.ok, true);

  const afterDel = await call('GET', `${API}/routes/${routeId}`);
  assert.equal(afterDel.code, 404);
  assert.equal(afterDel.json.error.code, 'NOT_FOUND');

  // 重复删除 → 404
  assert.equal((await call('DELETE', `${API}/routes/${routeId}`)).code, 404);

  const list2 = await call('GET', `${API}/routes`);
  assert.equal(list2.json.routes.some((r: any) => r.id === routeId), false);
});

test('POST /routes/import 缺少 points → 400 NO_FILE；非法点 → 400 BAD_POINT', async () => {
  const empty = await call('POST', `${API}/routes/import`, {});
  assert.equal(empty.code, 400);
  assert.equal(empty.json.error.code, 'NO_FILE');

  const bad = await call('POST', `${API}/routes/import`, { points: [{ lat: 200, lng: 0 }] });
  assert.equal(bad.code, 400);
  assert.equal(bad.json.error.code, 'BAD_POINT');
});

// ─── 回放控制 ────────────────────────────────────────────────────────────
test('回放：start → playing；pause → paused；seek；speed', async () => {
  const routeId = await importJsonRoute('playback');

  const start = await call('POST', `${API}/playback/start`, { routeId });
  assert.equal(start.code, 200);
  assert.equal(start.json.ok, true);
  assert.equal(start.json.playback.status, 'playing');
  assert.equal(start.json.playback.routeId, routeId);
  assert.equal(start.json.playback.dir, 1);
  assert.ok(start.json.playback.totalDistance > 190);

  const pause = await call('POST', `${API}/playback/pause`, {});
  assert.equal(pause.code, 200);
  assert.equal(pause.json.playback.status, 'paused');

  const seek = await call('PUT', `${API}/playback/seek`, { t: 0 });
  assert.equal(seek.code, 200);
  assert.equal(seek.json.ok, true);
  assert.equal(seek.json.playback.t, 0);

  // seek 越界被钳制
  const seekBig = await call('PUT', `${API}/playback/seek`, { t: 1e9 });
  assert.equal(seekBig.code, 200);
  assert.equal(seekBig.json.playback.t, seekBig.json.playback.totalDuration);

  const speed = await call('PUT', `${API}/playback/speed`, { multiplier: 2.5 });
  assert.equal(speed.code, 200);
  assert.equal(speed.json.multiplier, 2.5);
  assert.equal(speed.json.playback.multiplier, 2.5);

  // 非数字 → 400
  const badSpeed = await call('PUT', `${API}/playback/speed`, { multiplier: 'x' });
  assert.equal(badSpeed.code, 400);
  assert.equal(badSpeed.json.error.code, 'BAD_REQUEST');

  // multiplier 被钳制到上限
  const huge = await call('PUT', `${API}/playback/speed`, { multiplier: 1000 });
  assert.equal(huge.json.multiplier, 200);

  // resume 回到 playing
  const resume = await call('POST', `${API}/playback/resume`, {});
  assert.equal(resume.json.playback.status, 'playing');

  // 停止
  const stop = await call('POST', `${API}/playback/stop`, {});
  assert.equal(stop.json.playback.status, 'idle');

  await call('DELETE', `${API}/routes/${routeId}`);
});

test('回放：不存在的 routeId → 400/404；无路线 seek → 400 NO_ROUTE', async () => {
  const start = await call('POST', `${API}/playback/start`, { routeId: 'r_does_not_exist' });
  assert.equal(start.code, 400);
  assert.equal(start.json.error.code, 'ROUTE_NOT_FOUND');

  const noRouteId = await call('POST', `${API}/playback/start`, {});
  assert.equal(noRouteId.code, 400);

  // 停止后没有路线，seek 应报 NO_ROUTE
  await call('POST', `${API}/playback/stop`, {});
  const seek = await call('PUT', `${API}/playback/seek`, { t: 1 });
  assert.equal(seek.code, 400);
  assert.equal(seek.json.error.code, 'NO_ROUTE');
});

// ─── 设备化输出 ──────────────────────────────────────────────────────────
test('GET /device/nmea → text/plain 的 $GPGGA 语句，含校验和', async () => {
  const res = await call('GET', `${API}/device/nmea`);
  assert.equal(res.code, 200);
  assert.match(String(res.headers['content-type']), /text\/plain/);
  assert.ok(res.body.startsWith('$GPGGA,'), `应以 $GPGGA, 开头，实际 ${res.body.slice(0, 20)}`);
  assert.ok(res.body.includes('*'), '必须带 * 校验和分隔符');

  // 现场重算校验和
  const line = res.body.trim();
  const [bodyPart, sums] = line.slice(1).split('*');
  let x = 0;
  for (const ch of bodyPart) x ^= ch.charCodeAt(0);
  assert.equal(sums.slice(0, 2).toUpperCase(), x.toString(16).toUpperCase().padStart(2, '0'));
});

test('GET /device/plain → "lat,lng"', async () => {
  const res = await call('GET', `${API}/device/plain`);
  assert.equal(res.code, 200);
  assert.match(String(res.headers['content-type']), /text\/plain/);
  const parts = res.body.trim().split(',');
  assert.equal(parts.length, 2, `应只有两个字段，实际 ${res.body}`);
  for (const p of parts) assert.ok(Number.isFinite(Number(p)), `应为数字：${p}`);

  // csv 形态有 6 个字段
  const csv = await call('GET', `${API}/device/plain?fmt=csv`);
  assert.equal(csv.body.trim().split(',').length, 6);
});

test('nmeaGga() 校验和正确（含南纬/西经）', () => {
  const cases: Array<[number, number, number]> = [
    [39.908823, 116.39747, 45],
    [-33.8688, 151.2093, 12.5],
    [48.8566, -2.3522, 35],
  ];
  for (const [lat, lng, alt] of cases) {
    const line = nmeaGga(lat, lng, alt).trim();
    assert.ok(line.startsWith('$GPGGA,'), '固定语句头');
    const between = line.slice(1);
    const star = between.lastIndexOf('*');
    assert.ok(star > 0, '缺少校验和');
    const body = between.slice(0, star);
    const given = between.slice(star + 1, star + 3).toUpperCase();

    let x = 0;
    for (const ch of body) x ^= ch.charCodeAt(0);
    assert.equal(given, x.toString(16).toUpperCase().padStart(2, '0'), `校验和不匹配：${line}`);

    // 半球指示符正确
    assert.equal(body.includes(`,${lat >= 0 ? 'N' : 'S'},`), true);
    assert.equal(body.includes(`,${lng >= 0 ? 'E' : 'W'},`), true);
    // 高度字段保留 1 位小数
    assert.ok(body.includes(`,${alt.toFixed(1)},M,`), `缺少高度字段：${body}`);
  }
});

// ─── 404 ────────────────────────────────────────────────────────────────
test('GET /unknown → 404 且 error.code = NOT_FOUND', async () => {
  const res = await call('GET', `${API}/unknown`);
  assert.equal(res.code, 404);
  assert.equal(res.json.error.code, 'NOT_FOUND');
  assert.equal(typeof res.json.error.message, 'string');
});

// ─── xlsx multipart 导入 ────────────────────────────────────────────────
test('POST /routes/import（multipart .xlsx）→ 解析中文表头并返回点数', async () => {
  const ExcelJS = (await import('exceljs')).default;
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('轨迹');
  ws.addRow(['纬度', '经度']);
  const dLat = 100 / 111320;
  for (let i = 0; i < 5; i++) ws.addRow([39.9 + i * dLat, 116.4]);
  const buf = Buffer.from(await wb.xlsx.writeBuffer());

  const { payload, headers } = multipart({}, {
    field: 'file',
    filename: 'fixture.xlsx',
    contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    data: buf,
  });

  const res = await app.inject({ method: 'POST', url: `${API}/routes/import`, payload, headers });
  assert.equal(res.statusCode, 200, `导入失败：${res.body}`);
  const json = res.json();

  assert.equal(json.points, 5, '5 行数据都应导入');
  assert.equal(json.skipped, 0);
  assert.ok(json.routeId);
  // 自动识别中文表头
  assert.deepEqual(json.mapping, { lat: 0, lng: 1 });
  assert.equal(json.headerRow, 0);
  assert.deepEqual(json.sheetNames, ['轨迹']);
  assert.ok(json.distanceM > 390 && json.distanceM < 410, `总距离应 ≈ 400 m，实际 ${json.distanceM}`);

  // 详情可读回
  const detail = await call('GET', `${API}/routes/${json.routeId}`);
  assert.equal(detail.code, 200);
  assert.equal(detail.json.points.length, 5);
  assert.ok(Math.abs(detail.json.points[0].lat - 39.9) < 1e-9);

  await call('DELETE', `${API}/routes/${json.routeId}`);
});

test('POST /routes/preview（multipart .xlsx）返回表头与预览行', async () => {
  const ExcelJS = (await import('exceljs')).default;
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('S1');
  ws.addRow(['lat', 'lng', '备注']);
  ws.addRow([39.9, 116.4, 'a']);
  ws.addRow([39.91, 116.41, 'b']);
  const buf = Buffer.from(await wb.xlsx.writeBuffer());

  const { payload, headers } = multipart({}, {
    field: 'file',
    filename: 'preview.xlsx',
    contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    data: buf,
  });

  const res = await app.inject({ method: 'POST', url: `${API}/routes/preview`, payload, headers });
  assert.equal(res.statusCode, 200, `预览失败：${res.body}`);
  const json = res.json();
  assert.deepEqual(json.header, ['lat', 'lng', '备注']);
  assert.deepEqual(json.mapping, { lat: 0, lng: 1 });
  assert.equal(json.rows.length, 2);
  assert.equal(json.totalRows, 3);
});

// ═══════════════════════════════════════════════════════════════════════════
// Feature 1：录制 → 匀速路线 → 回放（端到端）
// ═══════════════════════════════════════════════════════════════════════════

/** 采样发生在 tick 循环（20Hz）里，每次注入后要等至少一个 tick 才会被记录 */
const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 80));

test('GET /recordings/:device/summary → 无数据时返回零值摘要而不是 404', async () => {
  const res = await call('GET', `${API}/recordings/never_recorded/summary`);
  assert.equal(res.code, 200);
  assert.equal(res.json.device, 'never_recorded');
  assert.equal(res.json.points, 0);
  assert.equal(res.json.durationSec, 0);
  assert.equal(res.json.distanceM, 0);
  assert.equal(res.json.avgSpeedKmh, 0);
  assert.equal(res.json.maxSpeedKmh, 0);
});

test('POST /recordings/:device/to-route 无数据 → 400 EMPTY', async () => {
  const res = await call('POST', `${API}/recordings/never_recorded/to-route`, { uniformSpeed: true });
  assert.equal(res.code, 400);
  assert.equal(res.json.error.code, 'EMPTY');
});

test('录制 → 转匀速路线 → 回放：end-to-end', async () => {
  const DEV = 'recdev';

  const start = await call('POST', `${API}/recordings/start`, { device: DEV });
  assert.equal(start.code, 200);
  assert.equal(start.json.device, DEV);
  await settle();

  // 手动注入几个相隔约 120 m 的点
  const base = { lat: 39.9, lng: 116.4 };
  const step = 120 / 111320;
  for (let i = 0; i < 4; i++) {
    const put = await call('PUT', `${API}/location`, { device: DEV, lat: base.lat + i * step, lng: base.lng });
    assert.equal(put.code, 200, `注入位置失败：${put.body}`);
    await settle();
  }

  const stop = await call('POST', `${API}/recordings/stop`, { device: DEV });
  assert.equal(stop.code, 200);
  assert.ok(stop.json.count >= 2, `应有至少 2 个采样点，实际 ${stop.json.count}`);

  const summary = await call('GET', `${API}/recordings/${DEV}/summary`);
  assert.equal(summary.code, 200);
  assert.equal(summary.json.device, DEV);
  assert.ok(summary.json.points >= 2);
  assert.ok(summary.json.distanceM > 100, `总距离应 > 100 m，实际 ${summary.json.distanceM}`);
  assert.ok(typeof summary.json.avgSpeedKmh === 'number');
  assert.ok(typeof summary.json.maxSpeedKmh === 'number');
  assert.ok(summary.json.startedAt > 0);
  assert.ok(summary.json.endedAt >= summary.json.startedAt);

  const conv = await call('POST', `${API}/recordings/${DEV}/to-route`, {
    name: 'rec-e2e',
    uniformSpeed: true,
    speedKmh: 30,
    coord: 'wgs84',
  });
  assert.equal(conv.code, 200, `转换失败：${conv.body}`);
  assert.equal(conv.json.name, 'rec-e2e');
  assert.equal(conv.json.uniformSpeed, true);
  assert.equal(conv.json.hasTimestamps, false, '匀速路线不得保留时间戳');
  assert.ok(conv.json.points >= 2);
  assert.ok(conv.json.distanceM > 100);
  const expected = conv.json.distanceM / (30 / 3.6);
  assert.ok(
    Math.abs(conv.json.duration - expected) < 0.5,
    `时长应 ≈ 距离/8.333 = ${expected.toFixed(1)}s，实际 ${conv.json.duration}`,
  );

  const play = await call('POST', `${API}/playback/start`, {
    device: DEV,
    routeId: conv.json.routeId,
    loop: 'none',
    multiplier: 1,
  });
  assert.equal(play.code, 200, `回放失败：${play.body}`);
  assert.equal(play.json.playback.status, 'playing');
  assert.equal(play.json.playback.routeId, conv.json.routeId);
  assert.ok(play.json.playback.totalDuration > 0);

  const list = await call('GET', `${API}/routes`);
  const item = (list.json.routes as { id: string; uniformSpeed: boolean }[]).find((r) => r.id === conv.json.routeId);
  assert.ok(item, '新路线应出现在列表里');
  assert.equal(item.uniformSpeed, true);

  await call('POST', `${API}/playback/stop`, { device: DEV });
  await call('DELETE', `${API}/routes/${conv.json.routeId}`);
});

test('POST /recordings/:device/to-route：未给速度时匀速模式默认 30 km/h', async () => {
  const DEV = 'recdefault';
  await call('POST', `${API}/recordings/start`, { device: DEV });
  await settle();
  const base = { lat: 39.9, lng: 116.4 };
  for (let i = 0; i < 3; i++) {
    await call('PUT', `${API}/location`, { device: DEV, lat: base.lat + i * (150 / 111320), lng: base.lng });
    await settle();
  }
  await call('POST', `${API}/recordings/stop`, { device: DEV });

  const conv = await call('POST', `${API}/recordings/${DEV}/to-route`, { uniformSpeed: true });
  assert.equal(conv.code, 200, conv.body);
  assert.ok(Math.abs(conv.json.speedKmh - 30) < 0.01, `默认速度应为 30 km/h，实际 ${conv.json.speedKmh}`);
  assert.ok(Math.abs(conv.json.duration - conv.json.distanceM / (30 / 3.6)) < 0.5, '时长应等于 距离 / 30km/h');

  await call('DELETE', `${API}/routes/${conv.json.routeId}`);
});

test('POST /routes/import（JSON）支持 uniformSpeed / speedKmh / rampSeconds 透传', async () => {
  const points = [0, 1, 2].map((i) => ({
    lat: 39.9 + i * (100 / 111320),
    lng: 116.4,
    // 时间戳极不均匀：若被尊重，时长会是 0.002 s
    time: 1_700_000_000_000 + i * 1000,
  }));

  const res = await call('POST', `${API}/routes/import`, {
    points,
    name: 'uniform-json',
    uniformSpeed: true,
    speedKmh: 36,
    rampSeconds: 2,
  });
  assert.equal(res.code, 200, res.body);
  assert.equal(res.json.uniformSpeed, true);
  assert.equal(res.json.hasTimestamps, false);
  assert.equal(res.json.rampSeconds, 2);
  assert.ok(Math.abs(res.json.duration - 20) < 0.5, `时长应 ≈ 20s，实际 ${res.json.duration}`);

  const detail = await call('GET', `${API}/routes/${res.json.routeId}`);
  assert.equal(detail.code, 200);
  assert.ok(Math.abs(detail.json.duration - 20) < 0.5);

  await call('DELETE', `${API}/routes/${res.json.routeId}`);
});

test('POST /routes/import（multipart CSV）支持 uniformSpeed 字段', async () => {
  const csv = [
    'lat,lng,time',
    '39.9,116.4,2024-01-01 00:00:00',
    '39.900898,116.4,2024-01-01 00:00:01',
    '39.901796,116.4,2024-01-01 00:00:02',
  ].join('\n');

  const { payload, headers } = multipart(
    { uniformSpeed: 'true', speedKmh: '36' },
    { field: 'file', filename: 'uniform.csv', contentType: 'text/csv', data: Buffer.from(csv, 'utf8') },
  );
  const res = await app.inject({ method: 'POST', url: `${API}/routes/import`, payload, headers });
  assert.equal(res.statusCode, 200, res.body);
  const json = res.json();
  assert.equal(json.uniformSpeed, true);
  assert.equal(json.hasTimestamps, false);
  assert.ok(Math.abs(json.duration - 20) < 0.5, `200m @ 10m/s = 20s，实际 ${json.duration}`);

  await call('DELETE', `${API}/routes/${json.routeId}`);
});

// ═══════════════════════════════════════════════════════════════════════════
// Feature 2：导航接口的错误路径（离线，不触网）
// ═══════════════════════════════════════════════════════════════════════════

test('GET /nav/route 参数校验：缺经纬度 / 越界 / 非法 profile → 400', async () => {
  const noParams = await call('GET', `${API}/nav/route`);
  assert.equal(noParams.code, 400);
  assert.equal(noParams.json.error.code, 'BAD_COORD');

  const badLat = await call('GET', `${API}/nav/route?fromLat=999&fromLng=116.4&toLat=39.9&toLng=116.5`);
  assert.equal(badLat.code, 400);
  assert.equal(badLat.json.error.code, 'BAD_COORD');

  const badProfile = await call(
    'GET',
    `${API}/nav/route?fromLat=39.9&fromLng=116.4&toLat=39.91&toLng=116.5&profile=flying`,
  );
  assert.equal(badProfile.code, 400);
  assert.equal(badProfile.json.error.code, 'BAD_PROFILE');
});

test('GET /nav/geocode 空 q → 400 BAD_REQUEST（不触网）', async () => {
  const res = await call('GET', `${API}/nav/geocode`);
  assert.equal(res.code, 400);
  assert.equal(res.json.error.code, 'BAD_REQUEST');
  assert.ok(res.json.error.message.length > 0, '要有面向用户的中文提示');

  const tooLong = await call('GET', `${API}/nav/geocode?q=${'x'.repeat(201)}`);
  assert.equal(tooLong.code, 400);
  assert.equal(tooLong.json.error.code, 'BAD_REQUEST');
});

test('POST /nav/import-route：points 建路线 → 可立即开始回放', async () => {
  const points = [0, 1, 2].map((i) => ({ lat: 39.9 + i * (100 / 111320), lng: 116.4 }));
  const res = await call('POST', `${API}/nav/import-route`, {
    name: '导航测试路线',
    profile: 'driving',
    coord: 'wgs84',
    points,
  });
  assert.equal(res.code, 200, res.body);
  assert.equal(res.json.name, '导航测试路线');
  assert.equal(res.json.points, 3);
  assert.equal(res.json.hasTimestamps, false);
  assert.ok(res.json.distanceM > 100);
  assert.ok(res.json.duration > 0);
  // 契约字段与 /routes/import 对齐，前端可直接 startPlayback
  for (const k of ['routeId', 'name', 'points', 'duration', 'distanceM', 'hasTimestamps']) {
    assert.ok(k in res.json, `响应缺少字段 ${k}`);
  }

  const play = await call('POST', `${API}/playback/start`, {
    device: 'default',
    routeId: res.json.routeId,
    loop: 'none',
  });
  assert.equal(play.code, 200, play.body);
  assert.equal(play.json.playback.status, 'playing');
  await call('POST', `${API}/playback/stop`, { device: 'default' });

  await call('DELETE', `${API}/routes/${res.json.routeId}`);
});

test('POST /nav/import-route：routes[index].points 形态与 points 等价', async () => {
  const mk = (dV: number) => [0, 1, 2].map((i) => ({ lat: 39.9 + i * dV, lng: 116.4 }));
  const res = await call('POST', `${API}/nav/import-route`, {
    coord: 'wgs84',
    routes: [
      { id: 'r0', points: mk(200 / 111320) },
      { id: 'r1', points: mk(100 / 111320) },
    ],
    index: 1,
  });
  assert.equal(res.code, 200, res.body);
  // 选中 index=1（每段 100 m → 200 m）
  assert.ok(Math.abs(res.json.distanceM - 200) < 2, `应选中第二条（≈200m），实际 ${res.json.distanceM}`);
  await call('DELETE', `${API}/routes/${res.json.routeId}`);
});

test('POST /nav/import-route：缺点 / 非法点 → 400', async () => {
  const missing = await call('POST', `${API}/nav/import-route`, {});
  assert.equal(missing.code, 400);
  assert.equal(missing.json.error.code, 'BAD_REQUEST');

  const bad = await call('POST', `${API}/nav/import-route`, {
    points: [{ lat: 39.9, lng: 116.4 }, { lat: 'x', lng: 116.5 }],
  });
  assert.equal(bad.code, 400);
  assert.equal(bad.json.error.code, 'BAD_POINT');

  // 只有一个点 → 无法构成路线
  const single = await call('POST', `${API}/nav/import-route`, { points: [{ lat: 39.9, lng: 116.4 }] });
  assert.equal(single.code, 400);
});
