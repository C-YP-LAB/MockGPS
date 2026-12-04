/**
 * 表头别名与单元格解析。
 *
 * 目标：用户拿到的 Excel 千奇百怪（中英文混排、全角、带空格、多一列备注），
 * 我们要尽可能自动认出 lat/lng，只在实在认不出时才让前端手动映射。
 */

export type ColumnRole = 'lat' | 'lng' | 'time' | 'speed' | 'alt' | 'dwell' | 'name';

export interface ColumnMap {
  lat: number;
  lng: number;
  time?: number;
  speed?: number;
  alt?: number;
  dwell?: number;
  name?: number;
}

const ALIASES: Record<ColumnRole, string[]> = {
  lat: ['lat', 'lattitude', 'latitude', 'lati', '纬度', '纬度度', 'latdeg', 'latdegree', 'wd', 'y'],
  lng: [
    'lng',
    'lon',
    'long',
    'longitude',
    'lngtitude',
    '经度',
    '经度度',
    'lngdeg',
    'lngdegree',
    'londeg',
    'jd',
    'x',
  ],
  time: ['time', 'timestamp', 'datetime', 'date', '时间', '时间戳', '采集时间', '时刻', 'gps时间', 'utc'],
  speed: ['speed', 'velocity', 'spd', '速度', '速率', 'kmh', 'kmph', 'mps'],
  alt: ['alt', 'altitude', 'elevation', 'height', '高程', '海拔', '高度'],
  dwell: ['dwell', 'stay', '停留', '驻留', '等待'],
  name: ['name', 'label', 'title', '名称', '点名', '地点'],
};

/** 全角转半角 + 去空白/下划线/连字符/括号内容，统一小写。 */
export function normalizeHeader(raw: unknown): string {
  if (raw === null || raw === undefined) return '';
  let s = String(raw).normalize('NFKD');
  // 全角 ASCII → 半角
  s = s.replace(/[\uFF01-\uFF5E]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0));
  s = s.replace(/\u3000/g, ' ');
  // 去掉单位括号里的内容： "纬度(度)" → "纬度"
  s = s.replace(/[（(\[].*?[)）\]]/g, '');
  s = s.toLowerCase();
  s = s.replace(/[\s_\-./\\*#:]+/g, '');
  return s;
}

function matchesRole(norm: string, role: ColumnRole): boolean {
  return ALIASES[role].includes(norm);
}

/**
 * 根据表头行解析列映射。
 * 返回 null 表示这一行看起来不像表头（应继续往下扫）。
 */
export function resolveColumns(headerRow: unknown[]): ColumnMap | null {
  const norms = headerRow.map(normalizeHeader);
  const found: Partial<Record<ColumnRole, number>> = {};

  for (let i = 0; i < norms.length; i++) {
    const n = norms[i];
    if (!n) continue;
    for (const role of Object.keys(ALIASES) as ColumnRole[]) {
      if (found[role] !== undefined) continue;
      if (matchesRole(n, role)) {
        found[role] = i;
        break;
      }
    }
  }

  // 必须同时认出经纬度
  if (found.lat === undefined || found.lng === undefined) return null;
  if (found.lat === found.lng) return null;

  const map: ColumnMap = { lat: found.lat, lng: found.lng };
  if (found.time !== undefined) map.time = found.time;
  if (found.speed !== undefined) map.speed = found.speed;
  if (found.alt !== undefined) map.alt = found.alt;
  if (found.dwell !== undefined) map.dwell = found.dwell;
  if (found.name !== undefined) map.name = found.name;
  return map;
}

/** 无表头文件的回退假设：第 0 列纬度、第 1 列经度、第 2 列时间（若像时间）。 */
export function fallbackColumns(sample: unknown[][]): ColumnMap {
  const map: ColumnMap = { lat: 0, lng: 1 };
  const third = sample.map((r) => r[2]).filter((v) => v !== undefined && v !== null);
  if (third.length > 0 && third.every((v) => looksLikeTime(v) || looksLikeTimeNumber(v))) {
    map.time = 2;
  }
  return map;
}

export function toNumber(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'bigint') return Number(v);
  if (v === null || v === undefined) return null;
  if (typeof v === 'object') {
    // exceljs 富文本 / 公式结果 / 超链接
    const o = v as Record<string, unknown>;
    if (Array.isArray(o.richText)) {
      return toNumber(o.richText.map((t) => (t as { text?: string }).text ?? '').join(''));
    }
    if ('result' in o) return toNumber(o.result);
    if ('text' in o) return toNumber(o.text);
    if ('hyperlink' in o && 'text' in o) return toNumber(o.text);
    if (Array.isArray(v)) return toNumber(v[0]);
    return null;
  }
  let s = String(v).trim();
  if (!s) return null;
  // 千分位
  s = s.replace(/[,\s]/g, '');
  // 全角符号
  s = s.replace(/[，．－]/g, (c) => ({ '，': ',', '．': '.', '－': '-' })[c] ?? c);
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

export function toText(v: unknown): string {
  if (v === null || v === undefined) return '';
  if (typeof v === 'object') {
    const o = v as Record<string, unknown>;
    if (Array.isArray(o.richText)) return o.richText.map((t) => (t as { text?: string }).text ?? '').join('');
    if ('text' in o) return String(o.text);
    if ('result' in o) return String(o.result ?? '');
  }
  return String(v).trim();
}

const ISO_LIKE = /^\d{4}-\d{1,2}-\d{1,2}([ T]\d{1,2}:\d{2}(:\d{2}(\.\d+)?)?)?(Z|[+-]\d{2}:?\d{2})?$/;
const SLASH_LIKE = /^\d{4}\/\d{1,2}\/\d{1,2}([ T]\d{1,2}:\d{2}(:\d{2})?)?$/;
/** 中文日期：支持 "2024年1月2日"、"2024年1月2日 3时4分5秒"、"2024年1月2日 03:04:05" */
const CN_DATE_TIME =
  /^\d{4}年\d{1,2}月\d{1,2}日(\s*\d{1,2}([:时])\d{1,2}(([:分])\d{1,2}(\.\d+)?秒?)?分?)?$/;
const CN_LIKE = CN_DATE_TIME;
const TIME_ONLY = /^\d{1,2}:\d{2}(:\d{2}(\.\d+)?)?$/;

export function looksLikeTime(v: unknown): boolean {
  if (v instanceof Date) return true;
  const s = toText(v);
  if (!s) return false;
  return ISO_LIKE.test(s) || SLASH_LIKE.test(s) || CN_LIKE.test(s) || TIME_ONLY.test(s) || /^\d{10}$|^\d{13}$/.test(s);
}

/** Excel 序列日期落在 [1970-01-01, 2100-01-01) 的数值区间。 */
export function looksLikeTimeNumber(v: unknown): boolean {
  const n = toNumber(v);
  if (n === null) return false;
  return (n >= 25569 && n < 73051) || n > 1e11;
}

/** Excel 序列日期基准：1899-12-30（含 1900 闰年 bug 的业界约定）。 */
const EXCEL_EPOCH_MS = Date.UTC(1899, 11, 30);

export interface ParsedTime {
  ms: number;
  /** 只有时分秒、没有日期 —— 属于"相对时间"，不能用于绝对时间轴 */
  timeOnly: boolean;
}

export function parseTime(v: unknown, baseDate = Date.UTC(1970, 0, 1)): ParsedTime | null {
  if (v === null || v === undefined) return null;
  if (v instanceof Date) {
    const ms = v.getTime();
    return Number.isFinite(ms) ? { ms, timeOnly: false } : null;
  }
  if (typeof v === 'number' && Number.isFinite(v)) {
    // 13 位 → 毫秒时间戳；10 位 → 秒时间戳；其余按 Excel 序列日
    if (v > 1e12) return { ms: Math.round(v), timeOnly: false };
    if (v > 1e9) return { ms: Math.round(v * 1000), timeOnly: false };
    if (v >= 25569 && v < 73051) return { ms: Math.round(EXCEL_EPOCH_MS + v * 86400000), timeOnly: false };
    // 一天之内的小数 → 时分秒
    if (v >= 0 && v < 1) return { ms: baseDate + Math.round(v * 86400000), timeOnly: true };
    return null;
  }

  const s = toText(v);
  if (!s) return null;

  if (/^\d{13}$/.test(s)) return { ms: Number(s), timeOnly: false };
  if (/^\d{10}$/.test(s)) return { ms: Number(s) * 1000, timeOnly: false };

  if (TIME_ONLY.test(s)) {
    const [h, m, sec] = s.split(':').map((x) => Number(x));
    return { ms: baseDate + ((h * 60 + m) * 60 + (sec || 0)) * 1000, timeOnly: true };
  }

  let iso = s;
  if (CN_LIKE.test(s)) {
    // 支持 "2024年1月2日 3时4分5秒" / "2024年1月2日 03:04" / "2024年1月2日"
    iso = s
      .replace(/年|月/g, '-')
      .replace(/日/g, ' ')
      .replace(/时/g, ':')
      .replace(/分/g, ':')
      .replace(/秒/g, '')
      .trim()
      .replace(/\s+/g, ' ')
      .replace(/[:：]+$/, ''); // "3时4分" → "3:4:" → 去掉尾部冒号
    // 补零：Date.parse 对 "2024-1-2T3:4" 的处理在各引擎不一致
    const m = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:[ T](\d{1,2}):(\d{1,2})(?::(\d{1,2}(?:\.\d+)?))?)?$/.exec(iso);
    if (m) {
      const [, y, mo, d, h, mi, sec] = m;
      iso =
        `${y}-${mo.padStart(2, '0')}-${d.padStart(2, '0')}` +
        (h === undefined ? '' : `T${h.padStart(2, '0')}:${mi.padStart(2, '0')}:${(sec ?? '00').padStart(2, '0')}`);
    }
  } else if (SLASH_LIKE.test(s)) {
    iso = s.replace(/\//g, '-').replace(' ', 'T');
    const m = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:[ T](\d{1,2}):(\d{1,2})(?::(\d{1,2}))?)?$/.exec(iso);
    if (m) {
      const [, y, mo, d, h, mi, sec] = m;
      iso =
        `${y}-${mo.padStart(2, '0')}-${d.padStart(2, '0')}` +
        (h === undefined ? '' : `T${h.padStart(2, '0')}:${mi.padStart(2, '0')}:${(sec ?? '00').padStart(2, '0')}`);
    }
  }
  // 无时区信息按本地时间解释（用户记录的坐标大概率是本地时间）。
  // 注意：只有日期没有时间的 ISO 形式会被 ES 规范强制按 UTC 解析，
  // 这里统一补成 T00:00:00，保证与带时间的行语义一致。
  const hasTz = /Z$|[+-]\d{2}:?\d{2}$/.test(iso);
  if (!hasTz && /^\d{4}-\d{2}-\d{2}$/.test(iso)) iso += 'T00:00:00';
  const ms = Date.parse(hasTz || iso.includes('T') ? iso : iso.replace(' ', 'T'));
  if (!Number.isFinite(ms)) return null;
  return { ms, timeOnly: false };
}

export interface RowError {
  row: number;
  reason: string;
}

export interface MappedRow {
  lat: number;
  lng: number;
  time?: number;
  speed?: number;
  alt?: number;
  dwellMs?: number;
  name?: string;
}

export interface MapResult {
  rows: MappedRow[];
  errors: RowError[];
  skipped: number;
  /** 检测到的时间列是否只有时分秒 */
  timeOnly: boolean;
}

/**
 * 把原始二维表映射成结构化行。
 * 坏行只记录错误，合法行照常返回 —— 不允许一行坏数据毁掉整个文件。
 */
export function mapRows(raw: unknown[][], map: ColumnMap, startRow: number, maxErrors = 100): MapResult {
  const rows: MappedRow[] = [];
  const errors: RowError[] = [];
  let skipped = 0;
  let timeOnly = false;
  let lastTime: number | null = null;
  let dayOffset = 0;

  for (let i = 0; i < raw.length; i++) {
    const row = raw[i];
    const rowNo = startRow + i + 1; // 1-based，对用户友好
    if (!row || row.every((c) => c === null || c === undefined || c === '')) {
      skipped++;
      continue;
    }

    const lat = toNumber(row[map.lat]);
    const lng = toNumber(row[map.lng]);
    if (lat === null || lng === null) {
      skipped++;
      if (errors.length < maxErrors) errors.push({ row: rowNo, reason: '经纬度不是有效数字' });
      continue;
    }
    if (lat < -90 || lat > 90) {
      skipped++;
      if (errors.length < maxErrors) errors.push({ row: rowNo, reason: `纬度 ${lat} 超出 [-90, 90]` });
      continue;
    }
    if (lng < -180 || lng > 180) {
      skipped++;
      if (errors.length < maxErrors) errors.push({ row: rowNo, reason: `经度 ${lng} 超出 [-180, 180]` });
      continue;
    }
    // (0,0) 几乎总是"空数据被读成 0"
    if (lat === 0 && lng === 0) {
      skipped++;
      if (errors.length < maxErrors) errors.push({ row: rowNo, reason: '坐标为 (0,0)，疑似空值' });
      continue;
    }

    const out: MappedRow = { lat, lng };

    if (map.time !== undefined) {
      const pt = parseTime(row[map.time]);
      if (pt) {
        if (pt.timeOnly) {
          timeOnly = true;
          // 时分秒跨午夜时自动加一天，避免时间轴倒退
          if (lastTime !== null && pt.ms < lastTime) dayOffset += 86400000;
          out.time = pt.ms + dayOffset;
        } else {
          out.time = pt.ms;
        }
        lastTime = out.time;
      }
    }

    if (map.speed !== undefined) {
      const sp = toNumber(row[map.speed]);
      if (sp !== null && sp > 0) out.speed = normalizeSpeed(sp);
    }
    if (map.alt !== undefined) {
      const alt = toNumber(row[map.alt]);
      if (alt !== null) out.alt = alt;
    }
    if (map.dwell !== undefined) {
      const dw = toNumber(row[map.dwell]);
      if (dw !== null && dw >= 0) out.dwellMs = dw > 1000 ? dw : dw * 1000; // 小数值按秒，大数值按毫秒
    }
    if (map.name !== undefined) {
      const nm = toText(row[map.name]);
      if (nm) out.name = nm;
    }

    rows.push(out);
  }

  return { rows, errors, skipped, timeOnly };
}

/**
 * 速度单位猜猜猜：Excel 里 60 可能是 km/h 也可能是 m/s。
 * 步行/骑行/驾车在真实世界中极少超过 60 m/s（216 km/h），
 * 因此 > 60 的值一律按 km/h 处理。
 */
export function normalizeSpeed(v: number): number {
  return v > 60 ? v / 3.6 : v;
}
