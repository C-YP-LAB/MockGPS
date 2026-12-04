/**
 * Excel / CSV 解析入口。
 *
 * 服务端解析的理由：让 curl / 第三方脚本也能导入路线，不依赖浏览器；
 * 前端因此不必打包 SheetJS（省 ~90KB gzip）。
 */

import { createHash } from 'node:crypto';
import ExcelJS from 'exceljs';
import { config } from '../config.ts';
import { toWgs84, type CoordSystem } from '../core/coords.ts';
import type { RoutePoint, RouteSource } from '../core/route.ts';
import {
  fallbackColumns,
  mapRows,
  resolveColumns,
  toText,
  type ColumnMap,
  type RowError,
} from './mapping.ts';

export interface ImportResult {
  route: RouteSource;
  /** 不落盘的兼容返回：前端映射预览需要 */
  mapping: ColumnMap;
  headerRow: number;
  totalRows: number;
  timeOnly: boolean;
  sheetNames: string[];
}

export class ImportError extends Error {
  code: string;
  details?: unknown;
  constructor(code: string, message: string, details?: unknown) {
    super(message);
    this.code = code;
    this.details = details;
  }
}

function newRouteId(seed: string): string {
  return 'r_' + createHash('sha1').update(seed + Math.random()).digest('hex').slice(0, 10);
}

function isCsv(name: string, mime: string | undefined): boolean {
  const lower = name.toLowerCase();
  if (lower.endsWith('.csv') || lower.endsWith('.txt') || lower.endsWith('.tsv')) return true;
  return mime === 'text/csv' || mime === 'text/plain' || mime === 'application/csv';
}

/** 极简但够用的 CSV/TSV 解析：支持引号包裹、引号内换行、\r\n。 */
export function parseCsv(text: string): string[][] {
  const delimiter = detectDelimiter(text);
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;

  // 去掉 BOM
  const src = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;

  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (inQuotes) {
      if (ch === '"') {
        if (src[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
    } else if (ch === delimiter) {
      row.push(field);
      field = '';
    } else if (ch === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else if (ch === '\r') {
      // 交给 \n 处理
    } else {
      field += ch;
    }
    if (rows.length > config.maxImportRows + 5) {
      throw new ImportError('TOO_MANY_ROWS', `行数超过上限 ${config.maxImportRows}`);
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

function detectDelimiter(text: string): string {
  const head = text.slice(0, 4096);
  const counts = { ',': 0, '\t': 0, ';': 0 };
  for (const ch of head) {
    if (ch in counts) counts[ch as keyof typeof counts]++;
  }
  // 优先制表符（TSV），否则取最多的
  const entries = Object.entries(counts) as [string, number][];
  entries.sort((a, b) => b[1] - a[1]);
  return entries[0][1] === 0 ? ',' : entries[0][0];
}

function detectHeader(rows: unknown[][]): { map: ColumnMap; headerRow: number } {
  const scanLimit = Math.min(rows.length, 10);
  for (let i = 0; i < scanLimit; i++) {
    const map = resolveColumns(rows[i] ?? []);
    if (map) return { map, headerRow: i };
  }
  // 没有表头：判断第一行是否已经是数字
  const sample = rows.slice(0, 5);
  return { map: fallbackColumns(sample), headerRow: -1 };
}

async function readWorkbook(buffer: Buffer, name: string): Promise<{ sheets: { name: string; rows: unknown[][] }[] }> {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buffer as unknown as ArrayBuffer);
  const sheets: { name: string; rows: unknown[][] }[] = [];
  wb.eachSheet((ws) => {
    const rows: unknown[][] = [];
    ws.eachRow({ includeEmpty: false }, (row) => {
      if (rows.length >= config.maxImportRows + 5) return;
      const values = row.values as unknown[];
      // exceljs 的 row.values 是 1-based，index 0 为 undefined
      const arr = Array.isArray(values) ? values.slice(1) : [];
      rows.push(arr);
    });
    sheets.push({ name: ws.name, rows });
  });
  if (sheets.length === 0) throw new ImportError('EMPTY_WORKBOOK', `${name} 中没有工作表`);
  return { sheets };
}

export interface ImportOptions {
  /** 文件内容 */
  buffer: Buffer;
  /** 文件名（用于判断格式与路线名） */
  filename: string;
  mimeType?: string;
  /** 数据所在坐标系 */
  coordIn?: CoordSystem;
  /** 前端手工指定的列映射（覆盖自动探测） */
  columns?: ColumnMap;
  /** 指定工作表名 */
  sheet?: string;
  /** 覆盖表头行号（0-based；-1 表示无表头） */
  headerRow?: number;
}

export async function importRoute(opts: ImportOptions): Promise<ImportResult> {
  if (opts.buffer.length === 0) throw new ImportError('EMPTY_FILE', '文件为空');
  if (opts.buffer.length > config.maxImportBytes) {
    throw new ImportError('FILE_TOO_LARGE', `文件超过 ${(config.maxImportBytes / 1024 / 1024).toFixed(0)}MB 上限`);
  }

  const coordIn = opts.coordIn ?? 'wgs84';
  let sheets: { name: string; rows: unknown[][] }[];
  let isCsvFile = false;

  if (isCsv(opts.filename, opts.mimeType)) {
    isCsvFile = true;
    const text = opts.buffer.toString('utf8');
    if (text.includes('\u0000')) {
      throw new ImportError('NOT_TEXT', '这看起来是二进制文件（旧版 .xls？）。请另存为 .xlsx 或 .csv');
    }
    sheets = [{ name: 'CSV', rows: parseCsv(text) }];
  } else if (opts.filename.toLowerCase().endsWith('.xls')) {
    throw new ImportError(
      'LEGACY_XLS',
      '不支持旧版 .xls 格式。请在 Excel / WPS 中「另存为」.xlsx 或 .csv 后重新上传',
    );
  } else {
    try {
      const wb = await readWorkbook(opts.buffer, opts.filename);
      sheets = wb.sheets;
    } catch (err) {
      if (err instanceof ImportError) throw err;
      throw new ImportError('PARSE_FAILED', '无法解析该 Excel 文件，请确认是 .xlsx 格式', String(err));
    }
  }

  const sheet = opts.sheet ? sheets.find((s) => s.name === opts.sheet) : sheets[0];
  if (!sheet) throw new ImportError('SHEET_NOT_FOUND', `找不到工作表 ${opts.sheet}`);

  let rawRows = sheet.rows.filter((r) => Array.isArray(r) && r.length > 0);
  if (rawRows.length === 0) throw new ImportError('EMPTY_SHEET', `工作表 ${sheet.name} 没有任何数据行`);
  if (rawRows.length > config.maxImportRows + 5) {
    throw new ImportError('TOO_MANY_ROWS', `数据行数超过上限 ${config.maxImportRows}`);
  }

  let map: ColumnMap;
  let headerRow: number;
  if (opts.columns) {
    map = opts.columns;
    headerRow = opts.headerRow ?? -1;
  } else if (opts.headerRow !== undefined) {
    headerRow = opts.headerRow;
    const detected = headerRow >= 0 ? resolveColumns(rawRows[headerRow] ?? []) : null;
    map = detected ?? fallbackColumns(rawRows.slice(headerRow + 1, headerRow + 5));
  } else {
    const d = detectHeader(rawRows);
    map = d.map;
    headerRow = d.headerRow;
  }

  // 校验手工映射的列号合法
  for (const [role, idx] of Object.entries(map)) {
    if (typeof idx !== 'number') continue;
    if (idx < 0) throw new ImportError('BAD_COLUMN', `列「${role}」的下标 ${idx} 非法`);
  }

  const dataRows = headerRow >= 0 ? rawRows.slice(headerRow + 1) : rawRows;
  if (dataRows.length === 0) throw new ImportError('NO_DATA_ROWS', '表头之后没有数据行');

  const mapped = mapRows(dataRows, map, headerRow >= 0 ? headerRow + 1 : 0);
  if (mapped.rows.length === 0) {
    throw new ImportError('NO_VALID_ROWS', '所有数据行都无法解析', mapped.errors.slice(0, 20));
  }

  // 转换到 WGS-84 内部表示
  const points: RoutePoint[] = mapped.rows.map((r) => {
    const w = toWgs84(r.lat, r.lng, coordIn);
    const p: RoutePoint = { lat: w.lat, lng: w.lng };
    if (r.time !== undefined) p.time = r.time;
    if (r.speed !== undefined) p.speed = r.speed;
    if (r.alt !== undefined) p.alt = r.alt;
    if (r.dwellMs !== undefined) p.dwellMs = r.dwellMs;
    return p;
  });

  // 时间戳乱序：稳定排序（只在时间戳覆盖足够时才做，否则会打乱用户意图）
  const tsCoverage = points.filter((p) => typeof p.time === 'number').length / points.length;
  let warnings: RowError[] = mapped.errors.slice();
  if (tsCoverage > 0.8) {
    let disordered = 0;
    for (let i = 1; i < points.length; i++) {
      if ((points[i].time ?? 0) < (points[i - 1].time ?? 0)) disordered++;
    }
    if (disordered > 0) {
      points.sort((a, b) => (a.time ?? 0) - (b.time ?? 0));
      warnings.push({ row: 0, reason: `时间戳有 ${disordered} 处倒退，已按时间重新排序` });
    }
  } else if (mapped.timeOnly) {
    warnings.push({ row: 0, reason: '时间列只有时分秒、没有日期，已按相对时间处理' });
  }

  // 过滤相邻重复点（同一坐标连续出现）
  const dedup: RoutePoint[] = [];
  for (const p of points) {
    const last = dedup[dedup.length - 1];
    if (last && last.lat === p.lat && last.lng === p.lng) {
      // 保留驻留/时间信息
      if (p.time !== undefined) last.time = p.time;
      continue;
    }
    dedup.push(p);
  }

  const name = sheet.name !== 'CSV' && sheet.name !== 'Sheet1' ? `${opts.filename} · ${sheet.name}` : opts.filename;
  const route: RouteSource = {
    id: newRouteId(name),
    name,
    points: dedup,
    createdAt: Date.now(),
    coordIn,
    warnings: warnings.slice(0, 200),
    skipped: mapped.skipped,
  };

  return {
    route,
    mapping: map,
    headerRow,
    totalRows: rawRows.length,
    timeOnly: mapped.timeOnly,
    sheetNames: sheets.map((s) => s.name),
  };
}

/** 只做预览：返回前 N 行 + 自动推断的映射，不生成路线。 */
export async function previewFile(opts: {
  buffer: Buffer;
  filename: string;
  mimeType?: string;
  sheet?: string;
  headerRow?: number;
}): Promise<{
  sheetNames: string[];
  sheet: string;
  headerRow: number;
  mapping: ColumnMap | null;
  header: unknown[];
  rows: string[][];
  totalRows: number;
}> {
  if (opts.buffer.length > config.maxImportBytes) {
    throw new ImportError('FILE_TOO_LARGE', `文件超过 ${(config.maxImportBytes / 1024 / 1024).toFixed(0)}MB 上限`);
  }

  let sheets: { name: string; rows: unknown[][] }[];
  if (isCsv(opts.filename, opts.mimeType)) {
    sheets = [{ name: 'CSV', rows: parseCsv(opts.buffer.toString('utf8')) }];
  } else if (opts.filename.toLowerCase().endsWith('.xls')) {
    throw new ImportError('LEGACY_XLS', '不支持旧版 .xls，请另存为 .xlsx 或 .csv');
  } else {
    sheets = (await readWorkbook(opts.buffer, opts.filename)).sheets;
  }

  const sheet = (opts.sheet ? sheets.find((s) => s.name === opts.sheet) : sheets[0]) ?? sheets[0];
  const rawRows = sheet.rows.filter((r) => Array.isArray(r) && r.length > 0);

  let headerRow: number;
  let mapping: ColumnMap | null;
  if (opts.headerRow !== undefined) {
    headerRow = opts.headerRow;
    mapping = headerRow >= 0 ? resolveColumns(rawRows[headerRow] ?? []) : fallbackColumns(rawRows.slice(0, 5));
  } else {
    const d = detectHeader(rawRows);
    headerRow = d.headerRow;
    mapping = d.map;
  }

  const previewRows = rawRows.slice(headerRow >= 0 ? headerRow + 1 : 0, (headerRow >= 0 ? headerRow + 1 : 0) + 20);
  return {
    sheetNames: sheets.map((s) => s.name),
    sheet: sheet.name,
    headerRow,
    mapping,
    header: headerRow >= 0 ? (rawRows[headerRow] ?? []).map(toText) : [],
    rows: previewRows.map((r) => r.map(toText)),
    totalRows: rawRows.length,
  };
}
