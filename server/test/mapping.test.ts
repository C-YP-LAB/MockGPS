/**
 * 表头归一化、列识别、行映射、时间/速度解析与 CSV 解析测试。
 *
 * 这些函数面对的是"用户随便上传的 Excel"，所以重点在容错：
 * 全角/空格/单位括号、混排中英文、坏行不毁整个文件、时区与序列日期歧义。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  fallbackColumns,
  looksLikeTime,
  looksLikeTimeNumber,
  mapRows,
  normalizeHeader,
  normalizeSpeed,
  parseTime,
  resolveColumns,
  toNumber,
  toText,
} from '../src/importer/mapping.ts';
import { importRoute, parseCsv } from '../src/importer/xlsx.ts';

// ─── 表头归一化 ──────────────────────────────────────────────────────────
test('normalizeHeader 去空格、去单位括号、全角转半角、去分隔符', () => {
  assert.equal(normalizeHeader(' 纬度 (度) '), '纬度');
  assert.equal(normalizeHeader('ＬＡＴ'), 'lat');
  assert.equal(normalizeHeader('Long_Deg'), 'longdeg');
  // 更多真实脏表头
  assert.equal(normalizeHeader('经度（度）'), '经度');
  assert.equal(normalizeHeader('  Latitude  '), 'latitude');
  assert.equal(normalizeHeader('lng/deg'), 'lngdeg');
  assert.equal(normalizeHeader('lon.deg'), 'londeg');
  assert.equal(normalizeHeader('WGS-84 经度'), 'wgs84经度');
  // null / undefined / 空串统一为 ''
  assert.equal(normalizeHeader(null), '');
  assert.equal(normalizeHeader(undefined), '');
  assert.equal(normalizeHeader('   '), '');
});

// ─── 列识别 ──────────────────────────────────────────────────────────────
test('resolveColumns 识别英文、中文、带单位与全角表头', () => {
  assert.deepEqual(resolveColumns(['lat', 'lng']), { lat: 0, lng: 1 });
  assert.deepEqual(resolveColumns(['纬度', '经度']), { lat: 0, lng: 1 });

  // 列顺序不同也要能认出来
  assert.deepEqual(resolveColumns(['Latitude', 'Longitude', '时间', '速度']), {
    lat: 0,
    lng: 1,
    time: 2,
    speed: 3,
  });
  assert.deepEqual(resolveColumns(['lat_deg', 'lng_deg']), { lat: 0, lng: 1 });
  assert.deepEqual(resolveColumns(['经度', '纬度']), { lat: 1, lng: 0 });

  // 混排 + 无关列
  assert.deepEqual(resolveColumns(['序号', 'LAT', 'LNG', '备注']), { lat: 1, lng: 2 });
  assert.deepEqual(resolveColumns(['名称', '纬度', '经度', '海拔', '速度']), {
    lat: 1,
    lng: 2,
    alt: 3,
    speed: 4,
    name: 0,
  });

  // 认不出 → null；只有一半也 → null
  assert.equal(resolveColumns(['a', 'b']), null);
  assert.equal(resolveColumns(['lat', 'b']), null);
  assert.equal(resolveColumns([]), null);
});

test('resolveColumns 不会把同一列同时当作纬度和经度', () => {
  // 'x' 只映射经度、'y' 只映射纬度，两者索引必须不同
  const both = resolveColumns(['y', 'x']);
  assert.deepEqual(both, { lat: 0, lng: 1 });
  const dup = resolveColumns(['lat', 'lat']);
  assert.equal(dup, null, '只有纬度列时应返回 null');
});

test('fallbackColumns 无表头时假设第 0/1 列，第三列像时间才认时间', () => {
  assert.deepEqual(fallbackColumns([[39.9, 116.4]]), { lat: 0, lng: 1 });
  assert.deepEqual(fallbackColumns([[39.9, 116.4, '03:04:05']]), { lat: 0, lng: 1, time: 2 });
  assert.deepEqual(fallbackColumns([[39.9, 116.4, 45292]]), { lat: 0, lng: 1, time: 2 });
  // 第三列是备注文字 → 不当时间
  assert.deepEqual(fallbackColumns([[39.9, 116.4, '天安门']]), { lat: 0, lng: 1 });
});

// ─── 行映射 ──────────────────────────────────────────────────────────────
test('mapRows 跳过非法行、保留合法行、错误行号从 1 开始', () => {
  const raw: unknown[][] = [
    [39.9, 116.4], // 1 OK
    ['abc', 116.4], // 2 非数字
    [91, 116.4], // 3 纬度越界
    [39.9, 181], // 4 经度越界
    [0, 0], // 5 疑似空值
    [39.91, 116.41], // 6 OK
    [null, null], // 7 全空
  ];
  const res = mapRows(raw, { lat: 0, lng: 1 }, 0);

  assert.deepEqual(
    res.rows.map((r) => [r.lat, r.lng]),
    [
      [39.9, 116.4],
      [39.91, 116.41],
    ],
  );
  assert.equal(res.skipped, 5);
  assert.deepEqual(
    res.errors.map((e) => e.row),
    [2, 3, 4, 5],
    '全空行只计 skipped，不产生 error',
  );
  assert.ok(res.errors.every((e) => typeof e.reason === 'string' && e.reason.length > 0));
});

test('mapRows 的 startRow 偏移决定对外行号（1-based）', () => {
  // 表头在第 1 行（0-based 0），数据从第 2 行开始 → startRow=1
  const res = mapRows([[39.9, 116.4], ['bad', 1]], { lat: 0, lng: 1 }, 1);
  assert.equal(res.rows.length, 1);
  assert.deepEqual(res.errors.map((e) => e.row), [3]);
});

test('mapRows 解析速度/海拔/驻留/名称并归一化速度单位', () => {
  const res = mapRows(
    [[39.9, 116.4, 100, 12.5, 3, '天安门']],
    { lat: 0, lng: 1, speed: 2, alt: 3, dwell: 4, name: 5 },
    0,
  );
  assert.equal(res.rows.length, 1);
  const r = res.rows[0];
  assert.ok(Math.abs((r.speed ?? 0) - 100 / 3.6) < 1e-9, '100 应被识别为 km/h');
  assert.equal(r.alt, 12.5);
  assert.equal(r.dwellMs, 3000, '小数驻留按秒 → 毫秒');
  assert.equal(r.name, '天安门');
});

test('mapRows 仅有时间列时按相对时间处理并处理跨午夜', () => {
  const res = mapRows(
    [
      [39.9, 116.4, '23:59:59'],
      [39.91, 116.41, '00:00:01'],
    ],
    { lat: 0, lng: 1, time: 2 },
    0,
  );
  assert.equal(res.timeOnly, true);
  const [a, b] = res.rows;
  assert.ok(typeof a.time === 'number' && typeof b.time === 'number');
  assert.ok((b.time ?? 0) > (a.time ?? 0), '跨午夜必须补一天，时间轴不能倒退');
  assert.equal((b.time ?? 0) - (a.time ?? 0), 2000);
});

test('toNumber / toText 处理千分位、全角标点、富文本与公式结果', () => {
  assert.equal(toNumber('1,234.5'), 1234.5);
  assert.equal(toNumber(' 39.9 '), 39.9);
  assert.equal(toNumber(''), null);
  assert.equal(toNumber('abc'), null);
  assert.equal(toNumber(Number.NaN), null);
  assert.equal(toNumber(true as unknown), null);
  assert.equal(toNumber({ richText: [{ text: '39.' }, { text: '9' }] }), 39.9);
  assert.equal(toNumber({ result: 42 }), 42);
  assert.equal(toNumber({ text: '7.5' }), 7.5);
  assert.equal(toText({ richText: [{ text: 'a' }, { text: 'b' }] }), 'ab');
  assert.equal(toText(null), '');
});

// ─── 时间解析 ────────────────────────────────────────────────────────────
test('parseTime 解析 ISO / 斜杠 / Excel 序列 / 秒与毫秒时间戳', () => {
  assert.equal(parseTime('2024-01-02T03:04:05Z')?.ms, Date.UTC(2024, 0, 2, 3, 4, 5));
  assert.equal(parseTime('2024-01-02T03:04:05Z')?.timeOnly, false);

  // 无时区信息按本地时间解释
  assert.equal(parseTime('2024/01/02 03:04:05')?.ms, new Date(2024, 0, 2, 3, 4, 5).getTime());
  assert.equal(parseTime('2024-01-02 03:04:05')?.ms, new Date(2024, 0, 2, 3, 4, 5).getTime());

  // 仅日期字符串：实现里统一补 T00:00:00，按本地时间解释，
  // 与带时间的行保持同一语义（否则同一文件内会差一个时区偏移）。
  assert.equal(parseTime('2024-01-02')?.ms, new Date(2024, 0, 2).getTime());

  // Excel 序列日期 45292 = 2024-01-01（UTC，Excel 基准 1899-12-30）
  assert.equal(parseTime(45292)?.ms, Date.UTC(2024, 0, 1));
  assert.equal(new Date(parseTime(45292)!.ms).toISOString().slice(0, 10), '2024-01-01');
  assert.equal(parseTime(45293)?.ms, Date.UTC(2024, 0, 2));

  // 13 位毫秒 / 10 位秒（字符串与数字两种形态）
  assert.equal(parseTime('1704164645000')?.ms, 1704164645000);
  assert.equal(parseTime('1704164645')?.ms, 1704164645000);
  assert.equal(parseTime(1704164645000)?.ms, 1704164645000);
  assert.equal(parseTime(1704164645)?.ms, 1704164645000);

  // Date 对象直通
  const d = new Date(Date.UTC(2024, 5, 6, 7, 8, 9));
  assert.equal(parseTime(d)?.ms, d.getTime());

  // 无效输入
  assert.equal(parseTime(''), null);
  assert.equal(parseTime(null), null);
  assert.equal(parseTime('不是时间'), null);
  assert.equal(parseTime(-5), null);
});

test('parseTime 中文日期：纯日期与日期+时间均可用', () => {
  // CN_LIKE 允许省略时间部分，这类表头很常见
  assert.equal(parseTime('2024年1月2日')?.ms, new Date(2024, 0, 2).getTime());
  assert.equal(parseTime('2024年1月2日')?.timeOnly, false);

  // 「时/分」中文单位形式
  assert.equal(parseTime('2024年1月2日 3时4分')?.ms, new Date(2024, 0, 2, 3, 4, 0).getTime());
  assert.equal(parseTime('2024年1月2日 3时4分5秒')?.ms, new Date(2024, 0, 2, 3, 4, 5).getTime());
  // 日期 + 冒号时间
  assert.equal(parseTime('2024年1月2日 03:04')?.ms, new Date(2024, 0, 2, 3, 4, 0).getTime());
  assert.equal(parseTime('2024年1月2日 03:04:05')?.ms, new Date(2024, 0, 2, 3, 4, 5).getTime());
  assert.equal(parseTime('2024年12月25日 08:30')?.ms, new Date(2024, 11, 25, 8, 30, 0).getTime());
});

test('中文时间列参与时间轴时确实产出时间戳', () => {
  assert.equal(looksLikeTime('2024年1月2日 03:04'), true);
  const res = mapRows(
    [
      [39.9, 116.4, '2024年1月2日 03:04'],
      [39.91, 116.41, '2024年1月2日 03:05'],
    ],
    { lat: 0, lng: 1, time: 2 },
    0,
  );
  assert.equal(res.rows.length, 2);
  assert.equal(res.rows[0].time, new Date(2024, 0, 2, 3, 4, 0).getTime());
  assert.equal(res.rows[1].time! - res.rows[0].time!, 60_000);
  assert.equal(res.timeOnly, false);
});

/**
 * 已修复缺陷的回归锁定（原缺陷：CN_LIKE 只接受 "HH:MM" 冒号形式，
 * "2024年1月2日 3时4分" 与日期+冒号时间都会静默返回 null，
 * 导致时间列被识别却全部丢弃，时间轴退化为按速度推算且无任何提示）。
 */
test('parseTime 支持中文「3时4分」与日期+冒号时间', () => {
  assert.ok(parseTime('2024年1月2日 3时4分'), '应能解析 时/分 形式');
  assert.ok(parseTime('2024年1月2日 03:04'), '应能解析 日期+冒号时间');
});

test('parseTime 中文日期缺陷已修复（回归锁定）', () => {
  assert.ok(parseTime('2024年1月2日 3时4分'), '应能解析 时/分 形式');
  assert.ok(parseTime('2024年1月2日 03:04'), '应能解析 日期+冒号时间');
});

test('CN 时间列解析成功后产出正确偏移', () => {
  const res = mapRows(
    [
      [39.9, 116.4, '2024年1月2日 03:04'],
      [39.91, 116.41, '2024年1月2日 03:05'],
    ],
    { lat: 0, lng: 1, time: 2 },
    0,
  );
  assert.equal(res.rows.length, 2, '行本身仍必须被保留');
  assert.ok(res.rows[0].time !== undefined, '中文时间应解析成功');
  assert.equal(res.timeOnly, false);
});

test('parseTime 只有时分秒 → timeOnly 标记', () => {
  const pt = parseTime('03:04:05');
  assert.ok(pt);
  assert.equal(pt.timeOnly, true);
  assert.equal(pt.ms, Date.UTC(1970, 0, 1) + ((3 * 60 + 4) * 60 + 5) * 1000);

  // 自定义基准日
  const base = Date.UTC(2024, 0, 2);
  assert.equal(parseTime('03:04', base)?.ms, base + (3 * 3600 + 4 * 60) * 1000);

  // 一天内的小数（Excel 时间）同样是 timeOnly
  const frac = parseTime(0.5);
  assert.equal(frac?.timeOnly, true);
  assert.equal(frac?.ms, Date.UTC(1970, 0, 1) + 12 * 3600 * 1000);
});

test('looksLikeTime / looksLikeTimeNumber 的判定边界', () => {
  for (const v of ['2024-01-02', '2024/01/02', '2024年1月2日', '03:04:05', '1704164645', '1704164645000']) {
    assert.equal(looksLikeTime(v), true, `应识别为时间：${v}`);
  }
  for (const v of ['天安门', '39.9', '', null, undefined]) {
    assert.equal(looksLikeTime(v), false, `不应识别为时间：${String(v)}`);
  }
  assert.equal(looksLikeTimeNumber(45292), true);
  assert.equal(looksLikeTimeNumber(1704164645000), true);
  assert.equal(looksLikeTimeNumber(39.9), false);
  assert.equal(looksLikeTimeNumber('abc'), false);
});

// ─── 速度归一化 ──────────────────────────────────────────────────────────
test('normalizeSpeed：≤60 视为 m/s，>60 视为 km/h', () => {
  assert.equal(normalizeSpeed(5), 5);
  assert.equal(normalizeSpeed(60), 60, '60 是阈值，仍按 m/s');
  assert.ok(Math.abs(normalizeSpeed(100) - 27.77777777777778) < 1e-9);
  assert.ok(Math.abs(normalizeSpeed(36) - 36) < 1e-12);
  assert.ok(Math.abs(normalizeSpeed(72) - 20) < 1e-9);
  assert.equal(normalizeSpeed(0), 0);
});

// ─── CSV 解析 ────────────────────────────────────────────────────────────
test('parseCsv：引号内的逗号与换行、CRLF、TSV、BOM', () => {
  // 引号包住的逗号
  assert.deepEqual(parseCsv('a,b\n"x,1",y\n'), [
    ['a', 'b'],
    ['x,1', 'y'],
  ]);

  // 引号内的换行属于同一字段
  assert.deepEqual(parseCsv('a,b\n"x\ny",z\n'), [
    ['a', 'b'],
    ['x\ny', 'z'],
  ]);

  // 转义双引号
  assert.deepEqual(parseCsv('a\n"he said ""hi"""\n'), [['a'], ['he said "hi"']]);

  // CRLF 不产生多余空行
  assert.deepEqual(parseCsv('a,b\r\n1,2\r\n'), [
    ['a', 'b'],
    ['1', '2'],
  ]);

  // TSV 自动识别（制表符优先于逗号）
  assert.deepEqual(parseCsv('a\tb\n1\t2\n'), [
    ['a', 'b'],
    ['1', '2'],
  ]);

  // BOM 必须被剥离，否则表头首列认不出来
  const bom = parseCsv('\ufefflat,lng\n39.9,116.4\n');
  assert.deepEqual(bom[0], ['lat', 'lng']);
  assert.equal(normalizeHeader(bom[0][0]), 'lat');

  // 末行无换行也要收进来
  assert.deepEqual(parseCsv('a,b\n1,2'), [
    ['a', 'b'],
    ['1', '2'],
  ]);

  // 空串
  assert.deepEqual(parseCsv(''), []);
});

test('importRoute 走 CSV 分支：识别表头、跳过坏行、输出 WGS 点', async () => {
  const csv = ['纬度,经度,速度', '39.9,116.4,36', 'bad,116.41,0', '39.91,116.41,72'].join('\n');
  const res = await importRoute({ buffer: Buffer.from(csv, 'utf8'), filename: 'route.csv' });

  assert.equal(res.route.points.length, 2);
  assert.equal(res.route.skipped, 1);
  assert.equal(res.headerRow, 0);
  assert.deepEqual(res.mapping, { lat: 0, lng: 1, speed: 2 });
  assert.equal(res.totalRows, 4);
  assert.deepEqual(res.sheetNames, ['CSV']);
  // 36 → 36 m/s，72 km/h → 20 m/s
  assert.equal(res.route.points[0].speed, 36);
  assert.ok(Math.abs((res.route.points[1].speed ?? 0) - 20) < 1e-9);
  // 坐标已是 WGS-84（coordIn 默认 wgs84）
  assert.equal(res.route.coordIn, 'wgs84');
  assert.equal(res.route.points[0].lat, 39.9);
});
