/**
 * 应用装配：Fastify + HTTP 路由 + WS/SSE + tick 循环。
 *
 * AppContext 是唯一持有可变状态的地方：HTTP 处理器与广播都通过它读写，
 * 由此保证 core/state.ts 里的"单写者"语义成立。
 */

import { createReadStream, existsSync, promises as fs } from 'node:fs';
import path from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import multipart from '@fastify/multipart';
import { WebSocketServer } from 'ws';
import { config, ensureDataDirs, lanHint } from './config.ts';
import { type CoordSystem, fromWgs84, haversineM, isCoordSystem, toWgs84 } from './core/coords.ts';
import { Ticker } from './core/engine.ts';
import {
  prepareRoute,
  type LoopMode,
  type PreparedRoute,
  type RoutePoint,
  type RouteSource,
  type RoutePrepareMeta,
} from './core/route.ts';
import { Device, isValidDeviceId, Registry, type PlaybackSnapshot } from './core/state.ts';
import { Hub } from './realtime/hub.ts';
import { ImportError, importRoute, previewFile } from './importer/xlsx.ts';
import { flushAll, queueWrite, readJson, removeFile } from './persist/store.ts';
import { registerTileProxy } from './http/tileProxy.ts';
import { registerNavRoutes } from './http/nav.ts';
import {
  parsePlaybackOpts,
  shouldPinPrep,
  toPrepareMeta,
} from './http/playbackOpts.ts';

const API = '/api/v1';
const LOOP_MODES: LoopMode[] = ['none', 'loop', 'pingpong'];

interface Coordinate {
  lat: number;
  lng: number;
}

interface Recording {
  lat: number;
  lng: number;
  ts: number;
  speedMps: number;
  heading: number;
  alt: number;
}

export interface AppContext {
  registry: Registry;
  hub: Hub;
  ticker: Ticker;
  routes: Map<string, RouteSource>;
  prepared: Map<string, PreparedRoute>;
  recordings: Map<string, Recording[]>;
  recordingOn: Set<string>;
  settings: { defaultCoord: CoordSystem; defaultSpeedMps: number };
  startedAt: number;
  lastBroadcastSeq: Map<string, number>;
}

function coordFromQuery(q: Record<string, unknown>, fallback: CoordSystem): CoordSystem {
  const raw = q.coord ?? q.crs ?? q.system;
  return isCoordSystem(raw) ? raw : fallback;
}

function round(v: number, digits: number): number {
  const f = 10 ** digits;
  return Math.round(v * f) / f;
}

function locationView(dev: Device, coord: CoordSystem) {
  const s = dev.snapshot();
  const p = fromWgs84(s.lat, s.lng, coord);
  return { ...s, lat: round(p.lat, 7), lng: round(p.lng, 7), coord };
}

function deviceIdOf(body: unknown): string | undefined {
  const b = (body ?? {}) as Record<string, unknown>;
  return typeof b.device === 'string' ? b.device : undefined;
}

interface MultipartPayload {
  buffer: Buffer;
  filename: string;
  mimetype: string;
  fields: Record<string, string>;
}

/**
 * 顺序无关地读取 multipart。
 *
 * 不能用 `file.fields`：它只包含出现在文件**之前**的字段，
 * 而浏览器 FormData/Busboy 并不保证字段顺序。这里全量遍历 parts。
 */
async function readMultipart(req: import('fastify').FastifyRequest): Promise<MultipartPayload> {
  const fields: Record<string, string> = {};
  let buffer: Buffer = Buffer.alloc(0);
  let filename = 'upload.xlsx';
  let mimetype = 'application/octet-stream';
  let seenFile = false;

  for await (const part of req.parts()) {
    if (part.type === 'file') {
      if (seenFile) {
        // 只接受第一个文件，其余排空避免流不结束
        await part.toBuffer();
        continue;
      }
      seenFile = true;
      filename = part.filename || filename;
      mimetype = part.mimetype || mimetype;
      buffer = await part.toBuffer();
    } else if (!seenFile || Object.keys(fields).length < 20) {
      fields[part.fieldname] = String((part as { value: unknown }).value ?? '');
    }
  }

  if (!seenFile) throw new ImportError('NO_FILE', '请上传文件（字段名 file）');
  return { buffer, filename, mimetype, fields };
}

function staticMime(ext: string): string {
  switch (ext) {
    case '.html':
      return 'text/html; charset=utf-8';
    case '.js':
    case '.mjs':
      return 'text/javascript; charset=utf-8';
    case '.css':
      return 'text/css; charset=utf-8';
    case '.json':
    case '.map':
      return 'application/json; charset=utf-8';
    case '.svg':
      return 'image/svg+xml';
    case '.png':
      return 'image/png';
    case '.jpg':
    case '.jpeg':
      return 'image/jpeg';
    case '.ico':
      return 'image/x-icon';
    case '.woff2':
      return 'font/woff2';
    case '.txt':
    case '.csv':
      return 'text/plain; charset=utf-8';
    default:
      return 'application/octet-stream';
  }
}

export async function buildApp(): Promise<{ app: FastifyInstance; ctx: AppContext }> {
  ensureDataDirs();

  // 本机工具：请求日志纯噪音。用官方推荐方式 —— 传入一个真正被
  // createLogController 识别的 LogController 实例（对象字面量会被拒绝）。
  const LogController = (Fastify as unknown as { LogController: new (o: object) => unknown }).LogController;

  const app = Fastify({
    logger: config.logLevel === 'silent' ? false : { level: config.logLevel },
    bodyLimit: config.maxImportBytes,
    logController: new (LogController as new (o: object) => never)({ disableRequestLogging: true }),
  });

  const defaultCenter = await readJson<Coordinate>('center.json', { lat: 39.908823, lng: 116.39747 });
  const registry = new Registry(defaultCenter);

  const ctx: AppContext = {
    registry,
    hub: new Hub(),
    ticker: new Ticker(() => false),
    routes: new Map(),
    prepared: new Map(),
    recordings: new Map(),
    recordingOn: new Set(),
    settings: { defaultCoord: 'wgs84', defaultSpeedMps: config.defaultSpeedMps },
    startedAt: Date.now(),
    lastBroadcastSeq: new Map(),
  };

  // ── CORS ────────────────────────────────────────────────────────────────
  const allowAll = config.corsOrigins.length === 0;
  const corsHeaders = (origin?: string): Record<string, string> => {
    if (!origin) return {};
    if (!allowAll && !config.corsOrigins.includes(origin)) return {};
    return { 'access-control-allow-origin': allowAll ? '*' : origin, vary: 'Origin' };
  };

  app.addHook('onRequest', async (req, reply) => {
    if (!req.headers.origin) return;
    const h = corsHeaders(req.headers.origin);
    if (Object.keys(h).length === 0) return;
    reply.headers(h);
    reply.header('access-control-allow-methods', 'GET,POST,PUT,DELETE,OPTIONS');
    reply.header('access-control-allow-headers', 'content-type,accept');
    reply.header('access-control-max-age', '600');
    if (req.method === 'OPTIONS') reply.code(204).send();
  });

  app.setErrorHandler((err, req, reply) => {
    if (err instanceof ImportError) {
      let status = 400;
      if (err.code === 'FILE_TOO_LARGE') status = 413;
      else if (err.code.startsWith('NO_VALID')) status = 422;
      // 导航相关的业务码需要各自的 HTTP 语义，前端依赖状态码做重试/提示分叉
      else if (err.code === 'NAV_NO_ROUTE') status = 404;
      else if (err.code === 'NAV_TIMEOUT') status = 504;
      else if (err.code === 'NAV_BAD_RESPONSE') status = 502;
      else if (err.code === 'NAV_DISABLED') status = 503;
      else if (err.code === 'GEOCODE_FAILED') status = 502;
      return reply.code(status).send({ error: { code: err.code, message: err.message, details: err.details } });
    }
    const status = (err as { statusCode?: number }).statusCode ?? 500;
    if (status >= 500) req.log.error({ err }, 'unhandled');
    return reply.code(status).send({
      error: { code: status >= 500 ? 'INTERNAL' : 'BAD_REQUEST', message: err instanceof Error ? err.message : String(err) },
    });
  });

  await app.register(multipart, {
    limits: { fileSize: config.maxImportBytes, files: 1, fields: 20, fieldSize: 1024 * 1024 },
  });

  // ═══ tick：推进所有设备 + 广播 ═════════════════════════════════════════
  const broadcastIntervalMs = 1000 / config.broadcastHz;
  let lastBroadcast = 0;
  const wasPlaying = new Set<string>();

  function step(dtSec: number): boolean {
    let busy = false;
    let anyChanged = false;
    const now = Date.now();

    for (const dev of ctx.registry.all()) {
      if (dev.isBusy()) {
        busy = true;
        if (dev.advance(dtSec)) anyChanged = true;
      }
    }

    // 录制：跟随位置，最多保留 20 万个采样点
    if (ctx.recordingOn.size > 0) {
      busy = true;
      for (const id of ctx.recordingOn) {
        const dev = ctx.registry.get(id);
        if (!dev) continue;
        let rec = ctx.recordings.get(id);
        if (!rec) {
          rec = [];
          ctx.recordings.set(id, rec);
        }
        rec.push({ lat: dev.lat, lng: dev.lng, ts: dev.ts, speedMps: dev.speedMps, heading: dev.heading, alt: dev.alt });
        if (rec.length > 200_000) rec.shift();
      }
    }

    // 回放开始/结束是低频事件，立刻推送，避免前端轮询
    for (const dev of ctx.registry.all()) {
      const playing = dev.playback.status === 'playing';
      const was = wasPlaying.has(dev.id);
      if (playing !== was) {
        if (playing) wasPlaying.add(dev.id);
        else wasPlaying.delete(dev.id);
        ctx.hub.broadcast(JSON.stringify({ type: 'playback', data: dev.playbackSnapshot() }), 'playback');
      }
    }

    if (ctx.hub.total === 0) return busy;
    // 广播严格按 broadcastHz 节流：位置变化来自 20Hz 的 tick，
    // 若让 anyChanged 绕过节流，实际广播频率会退化成 tickHz（流量翻倍）。
    if (now - lastBroadcast < broadcastIntervalMs) return busy || true;

    const changed: unknown[] = [];
    for (const dev of ctx.registry.all()) {
      const prev = ctx.lastBroadcastSeq.get(dev.id);
      if (prev !== dev.seq || prev === undefined) {
        ctx.lastBroadcastSeq.set(dev.id, dev.seq);
        changed.push(locationView(dev, ctx.settings.defaultCoord));
      }
    }
    if (changed.length > 0) {
      ctx.hub.broadcast(JSON.stringify({ type: 'location', data: changed.length === 1 ? changed[0] : changed }));
    }
    lastBroadcast = now;
    return true;
  }

  ctx.ticker = new Ticker((dt) => step(dt), config.tickHz);

  // ═══ 设备解析 ══════════════════════════════════════════════════════════
  function getDevice(id?: string): Device {
    const devId = id ?? 'default';
    if (!isValidDeviceId(devId)) throw new ImportError('BAD_DEVICE_ID', `设备 ID「${devId}」非法（仅字母/数字/_/-）`);
    return registry.ensure(devId);
  }

  function startPlayback(
    dev: Device,
    routeId: string,
    opts: { loop?: LoopMode; multiplier?: number; startAt?: number },
  ): PlaybackSnapshot {
    const route = ctx.prepared.get(routeId);
    if (!route) throw new ImportError('ROUTE_NOT_FOUND', `路线 ${routeId} 不存在`);
    const loop = opts.loop && LOOP_MODES.includes(opts.loop) ? opts.loop : 'none';
    dev.startRoute(route, {
      loop,
      multiplier: opts.multiplier ?? dev.playback.multiplier,
      startAt: opts.startAt ?? 0,
    });
    ctx.ticker.wake();
    return dev.playbackSnapshot();
  }

  // ═══ 健康 / 状态 ═══════════════════════════════════════════════════════
  app.get(`${API}/health`, async () => ({
    ok: true,
    uptimeSec: Math.round((Date.now() - ctx.startedAt) / 1000),
    devices: registry.devices.size,
    subscribers: { ws: ctx.hub.wsCount, sse: ctx.hub.sseCount },
    tickHz: config.tickHz,
    broadcastHz: config.broadcastHz,
    engineActive: ctx.ticker.active,
  }));

  app.get(`${API}/state`, async (req) => {
    const q = req.query as Record<string, unknown>;
    const dev = getDevice(typeof q.device === 'string' ? q.device : undefined);
    return {
      settings: ctx.settings,
      tickHz: config.tickHz,
      broadcastHz: config.broadcastHz,
      subscribers: { ws: ctx.hub.wsCount, sse: ctx.hub.sseCount },
      routes: [...ctx.routes.values()].map((r) => ({
        id: r.id,
        name: r.name,
        points: r.points.length,
        createdAt: r.createdAt,
      })),
      devices: registry.all().map((d) => ({
        id: d.id,
        name: d.name,
        playback: d.playbackSnapshot(),
        location: locationView(d, ctx.settings.defaultCoord),
      })),
      device: { id: dev.id, playback: dev.playbackSnapshot(), location: locationView(dev, ctx.settings.defaultCoord) },
    };
  });

  app.put(`${API}/settings`, async (req) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    if (isCoordSystem(body.defaultCoord)) ctx.settings.defaultCoord = body.defaultCoord;
    const sp = Number(body.defaultSpeedMps);
    if (Number.isFinite(sp) && sp > 0) {
      ctx.settings.defaultSpeedMps = sp;
      // 只重算没有自带参数（src.prepare）的路线，避免覆盖录制转路线时用户选定的匀速/缓动
      for (const [id, src] of ctx.routes) ctx.prepared.set(id, prepareFromSrc(src));
    }
    queueWrite('state.json', { settings: ctx.settings });
    return { ok: true, settings: ctx.settings };
  });

  // ═══ 位置 ══════════════════════════════════════════════════════════════
  app.get(`${API}/location`, async (req) => {
    const q = req.query as Record<string, unknown>;
    const coord = coordFromQuery(q, ctx.settings.defaultCoord);
    return locationView(getDevice(typeof q.device === 'string' ? q.device : undefined), coord);
  });

  app.put(`${API}/location`, async (req) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const lat = Number(body.lat ?? body.latitude);
    const lng = Number(body.lng ?? body.lon ?? body.longitude);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) throw new ImportError('BAD_COORD', 'lat/lng 必须是数字');
    if (lat < -90 || lat > 90) throw new ImportError('BAD_COORD', `纬度 ${lat} 超出 [-90, 90]`);
    if (lng < -180 || lng > 180) throw new ImportError('BAD_COORD', `经度 ${lng} 超出 [-180, 180]`);

    const from = isCoordSystem(body.coord) ? body.coord : ctx.settings.defaultCoord;
    const w = toWgs84(lat, lng, from);
    const dev = getDevice(typeof body.device === 'string' ? body.device : undefined);
    const pausedPlayback = dev.setManual({
      lat: w.lat,
      lng: w.lng,
      alt: Number.isFinite(Number(body.alt)) ? Number(body.alt) : undefined,
      accuracy: Number.isFinite(Number(body.accuracy)) ? Number(body.accuracy) : undefined,
      speedMps: 0,
      heading: Number.isFinite(Number(body.heading)) ? Number(body.heading) : undefined,
    });
    ctx.ticker.wake();
    return { ...locationView(dev, ctx.settings.defaultCoord), pausedPlayback };
  });

  // ═══ 虚拟设备 ══════════════════════════════════════════════════════════
  app.get(`${API}/devices`, async () =>
    registry.all().map((d) => ({
      id: d.id,
      name: d.name,
      location: locationView(d, ctx.settings.defaultCoord),
      playback: d.playbackSnapshot(),
    })),
  );

  app.post(`${API}/devices`, async (req) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const id = typeof body.id === 'string' && body.id ? body.id : `dev_${Math.random().toString(36).slice(2, 8)}`;
    if (!isValidDeviceId(id)) throw new ImportError('BAD_DEVICE_ID', '设备 ID 只能包含字母、数字、_ 和 -');
    if (registry.get(id)) throw new ImportError('DEVICE_EXISTS', `设备 ${id} 已存在`);
    const dev = registry.ensure(id, typeof body.name === 'string' ? body.name : undefined);
    if (Number.isFinite(Number(body.lat)) && Number.isFinite(Number(body.lng))) {
      const from = isCoordSystem(body.coord) ? body.coord : ctx.settings.defaultCoord;
      const w = toWgs84(Number(body.lat), Number(body.lng), from);
      dev.setManual({ lat: w.lat, lng: w.lng });
    }
    ctx.ticker.wake();
    return { ok: true, ...locationView(dev, ctx.settings.defaultCoord) };
  });

  app.delete(`${API}/devices/:id`, async (req, reply) => {
    const { id } = req.params as { id: string };
    if (id === 'default') return reply.code(400).send({ error: { code: 'BAD_REQUEST', message: 'default 设备不可删除' } });
    if (!registry.remove(id)) return reply.code(404).send({ error: { code: 'NOT_FOUND', message: '设备不存在' } });
    ctx.lastBroadcastSeq.delete(id);
    ctx.recordingOn.delete(id);
    ctx.recordings.delete(id);
    return { ok: true };
  });

  // ═══ 路线导入 ══════════════════════════════════════════════════════════
  /**
   * 预处理参数来源优先级：路线自带（src.prepare）> 本次调用显式传入 > 全局默认速度。
   *
   * 落盘在 src.prepare 上的意义：录制转路线时用户已经把"匀速 30km/h + 3 秒缓动"
   * 定死在这条路线上，之后改全局默认速度不应该把它悄悄改回原始时间戳。
   */
  function prepareFromSrc(src: RouteSource, override?: RoutePrepareMeta): PreparedRoute {
    const meta = src.prepare ?? override;
    const baseSpeedMps = meta?.baseSpeedMps ?? ctx.settings.defaultSpeedMps;
    return prepareRoute(src, {
      baseSpeedMps,
      ...(meta?.uniformSpeed ? { uniformSpeed: true } : {}),
      ...(meta?.rampSeconds && meta.rampSeconds > 0 ? { rampSeconds: meta.rampSeconds } : {}),
    });
  }

  function registerRoute(src: RouteSource, prep?: RoutePrepareMeta): PreparedRoute {
    if (prep) src.prepare = prep;
    const prepared = prepareFromSrc(src);
    ctx.routes.set(src.id, src);
    ctx.prepared.set(src.id, prepared);
    queueWrite(`routes/${src.id}.json`, src);
    return prepared;
  }

  app.post(`${API}/routes/preview`, async (req) => {
    if (!req.isMultipart()) throw new ImportError('NO_FILE', '请以 multipart/form-data 上传文件');
    const { buffer, filename, mimetype, fields } = await readMultipart(req);
    const headerRaw = fields.headerRow;
    const headerRow = headerRaw !== undefined && headerRaw !== '' ? Number(headerRaw) : undefined;
    return previewFile({
      buffer,
      filename,
      mimeType: mimetype,
      sheet: fields.sheet || undefined,
      headerRow: Number.isFinite(headerRow) ? headerRow : undefined,
    });
  });

  app.post(`${API}/routes/import`, async (req, reply) => {
    if (req.isMultipart()) {
      const { buffer, filename, mimetype, fields } = await readMultipart(req);

      const coordRaw = fields.coord;
      const coordIn: CoordSystem = isCoordSystem(coordRaw) ? coordRaw : 'wgs84';
      const headerRaw = fields.headerRow;
      const headerRow = headerRaw !== undefined && headerRaw !== '' ? Number(headerRaw) : undefined;
      const colsRaw = fields.columns;

      let columns: { lat: number; lng: number; time?: number; speed?: number; alt?: number; dwell?: number } | undefined;
      if (colsRaw) {
        try {
          columns = JSON.parse(colsRaw) as typeof columns;
        } catch {
          throw new ImportError('BAD_COLUMNS', 'columns 必须是 JSON，例如 {"lat":0,"lng":1}');
        }
      }

      const result = await importRoute({
        buffer,
        filename,
        mimeType: mimetype,
        coordIn,
        columns,
        sheet: fields.sheet || undefined,
        headerRow: Number.isFinite(headerRow) ? headerRow : undefined,
      });
      // multipart 字段是字符串；与 JSON 分支共用同一套解析
      const pb = parsePlaybackOpts(fields);
      const prep: RoutePrepareMeta | undefined = shouldPinPrep(pb)
        ? toPrepareMeta(pb, ctx.settings.defaultSpeedMps)
        : undefined;
      const prepared = registerRoute(result.route, prep);
      return {
        routeId: result.route.id,
        name: result.route.name,
        points: result.route.points.length,
        skipped: result.route.skipped,
        errors: result.route.warnings.slice(0, 100),
        duration: round(prepared.totalDuration, 2),
        distanceM: round(prepared.totalDistance, 1),
        coordIn: result.route.coordIn,
        hasTimestamps: prepared.hasTimestamps,
        uniformSpeed: prep?.uniformSpeed === true,
        rampSeconds: prep?.rampSeconds ?? 0,
        mapping: result.mapping,
        headerRow: result.headerRow,
        sheetNames: result.sheetNames,
        totalRows: result.totalRows,
      };
    }

    const body = (req.body ?? {}) as Record<string, unknown>;
    const rawPoints = Array.isArray(body.points) ? body.points : null;
    if (!rawPoints || rawPoints.length === 0) {
      return reply.code(400).send({
        error: { code: 'NO_FILE', message: '请上传文件（multipart），或在 JSON body 中提供 points 数组' },
      });
    }
    if (rawPoints.length > config.maxImportRows) {
      throw new ImportError('TOO_MANY_ROWS', `点数超过上限 ${config.maxImportRows}`);
    }

    const coordIn: CoordSystem = isCoordSystem(body.coord) ? body.coord : 'wgs84';
    const points = rawPoints.map((p, i) => {
      const rec = p as Record<string, unknown>;
      const lat = Number(rec.lat ?? rec.latitude);
      const lng = Number(rec.lng ?? rec.lon ?? rec.longitude);
      if (!Number.isFinite(lat) || !Number.isFinite(lng)) throw new ImportError('BAD_POINT', `第 ${i + 1} 个点缺少有效经纬度`);
      if (lat < -90 || lat > 90 || lng < -180 || lng > 180) throw new ImportError('BAD_POINT', `第 ${i + 1} 个点坐标越界`);
      const w = toWgs84(lat, lng, coordIn);
      const out: RouteSource['points'][number] = { lat: w.lat, lng: w.lng };
      const t = Number(rec.time ?? rec.timestamp);
      if (Number.isFinite(t)) out.time = t > 1e12 ? t : t > 1e9 ? t * 1000 : t;
      const sp = Number(rec.speed);
      if (Number.isFinite(sp) && sp > 0) out.speed = sp;
      const alt = Number(rec.alt);
      if (Number.isFinite(alt)) out.alt = alt;
      return out;
    });

    const src: RouteSource = {
      id: 'r_' + Math.random().toString(36).slice(2, 12),
      name: typeof body.name === 'string' ? body.name : `json-${new Date().toISOString().slice(0, 19)}`,
      points,
      createdAt: Date.now(),
      coordIn,
      warnings: [],
      skipped: 0,
    };
    // uniformSpeed 时点上的 time 会被 prepareRoute 完全忽略；这里无需预先剥掉，
    // 但保留字段会让 GET /routes/:id 的输出更透明（用户能看到原始时间）。
    const pb = parsePlaybackOpts(body);
    const prep: RoutePrepareMeta | undefined = shouldPinPrep(pb)
      ? toPrepareMeta(pb, ctx.settings.defaultSpeedMps)
      : undefined;
    const prepared = registerRoute(src, prep);
    return {
      routeId: src.id,
      name: src.name,
      points: points.length,
      duration: round(prepared.totalDuration, 2),
      distanceM: round(prepared.totalDistance, 1),
      hasTimestamps: prepared.hasTimestamps,
      uniformSpeed: prep?.uniformSpeed === true,
      rampSeconds: prep?.rampSeconds ?? 0,
    };
  });

  app.get(`${API}/routes`, async () => ({
    routes: [...ctx.routes.values()].map((r) => {
      const p = ctx.prepared.get(r.id);
      return {
        id: r.id,
        name: r.name,
        points: r.points.length,
        createdAt: r.createdAt,
        duration: p ? round(p.totalDuration, 2) : 0,
        distanceM: p ? round(p.totalDistance, 1) : 0,
        hasTimestamps: p?.hasTimestamps ?? false,
        uniformSpeed: r.prepare?.uniformSpeed === true,
        rampSeconds: r.prepare?.rampSeconds ?? 0,
      };
    }),
  }));

  app.get(`${API}/routes/:id`, async (req, reply) => {
    const { id } = req.params as { id: string };
    const route = ctx.routes.get(id);
    if (!route) return reply.code(404).send({ error: { code: 'NOT_FOUND', message: '路线不存在' } });
    const q = req.query as Record<string, unknown>;
    const coord = coordFromQuery(q, ctx.settings.defaultCoord);
    const offset = Math.max(0, Number(q.offset ?? 0) || 0);
    const limit = Math.min(config.maxImportRows, Math.max(1, Number(q.limit ?? 20000) || 20000));
    const points = route.points.slice(offset, offset + limit).map((p) => {
      const c = fromWgs84(p.lat, p.lng, coord);
      const out: Record<string, unknown> = { lat: round(c.lat, 7), lng: round(c.lng, 7) };
      if (p.time !== undefined) out.time = p.time;
      if (p.speed !== undefined) out.speed = p.speed;
      if (p.alt !== undefined) out.alt = p.alt;
      return out;
    });
    const prepared = ctx.prepared.get(id);
    return {
      id: route.id,
      name: route.name,
      total: route.points.length,
      offset,
      limit,
      coord,
      duration: prepared ? round(prepared.totalDuration, 2) : 0,
      distanceM: prepared ? round(prepared.totalDistance, 1) : 0,
      warnings: route.warnings,
      points,
    };
  });

  app.delete(`${API}/routes/:id`, async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!ctx.routes.delete(id)) return reply.code(404).send({ error: { code: 'NOT_FOUND', message: '路线不存在' } });
    ctx.prepared.delete(id);
    for (const dev of registry.all()) if (dev.playback.routeId === id) dev.stop();
    await removeFile(`routes/${id}.json`);
    return { ok: true };
  });

  // ═══ 回放控制 ══════════════════════════════════════════════════════════
  app.post(`${API}/playback/start`, async (req) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const routeId = String(body.routeId ?? '');
    if (!routeId) throw new ImportError('BAD_REQUEST', '缺少 routeId');
    const dev = getDevice(deviceIdOf(body));
    const playback = startPlayback(dev, routeId, {
      loop: body.loop as LoopMode | undefined,
      multiplier: Number.isFinite(Number(body.multiplier)) ? Number(body.multiplier) : undefined,
      startAt: Number.isFinite(Number(body.startAt)) ? Number(body.startAt) : undefined,
    });
    return { ok: true, playback, location: locationView(dev, ctx.settings.defaultCoord) };
  });

  app.post(`${API}/playback/pause`, async (req) => {
    const dev = getDevice(deviceIdOf(req.body));
    dev.pause();
    return { ok: true, playback: dev.playbackSnapshot() };
  });

  app.post(`${API}/playback/resume`, async (req) => {
    const dev = getDevice(deviceIdOf(req.body));
    dev.resume();
    ctx.ticker.wake();
    return { ok: true, playback: dev.playbackSnapshot() };
  });

  app.post(`${API}/playback/stop`, async (req) => {
    const dev = getDevice(deviceIdOf(req.body));
    dev.stop();
    return { ok: true, playback: dev.playbackSnapshot(), location: locationView(dev, ctx.settings.defaultCoord) };
  });

  app.put(`${API}/playback/seek`, async (req) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const dev = getDevice(deviceIdOf(body));
    if (!dev.route) throw new ImportError('NO_ROUTE', '当前没有加载路线');
    const t = Number(body.t ?? body.time);
    if (!Number.isFinite(t)) throw new ImportError('BAD_REQUEST', 't 必须是秒数');
    dev.seek(t);
    ctx.ticker.wake();
    return { ok: true, playback: dev.playbackSnapshot(), location: locationView(dev, ctx.settings.defaultCoord) };
  });

  app.put(`${API}/playback/speed`, async (req) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const dev = getDevice(deviceIdOf(body));
    if (!Number.isFinite(Number(body.multiplier))) {
      throw new ImportError('BAD_REQUEST', 'multiplier 必须是数字（0.05 – 200）');
    }
    const applied = dev.setMultiplier(Number(body.multiplier));
    return { ok: true, multiplier: applied, playback: dev.playbackSnapshot() };
  });

  app.put(`${API}/playback/loop`, async (req) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const dev = getDevice(deviceIdOf(body));
    const loop = body.loop as LoopMode;
    if (!LOOP_MODES.includes(loop)) throw new ImportError('BAD_REQUEST', `loop 只能是 ${LOOP_MODES.join(' | ')}`);
    dev.setLoop(loop);
    return { ok: true, playback: dev.playbackSnapshot() };
  });

  // ═══ 设备化输出（供第三方项目接入） ════════════════════════════════════
  app.get(`${API}/device/nmea`, async (req, reply) => {
    const q = req.query as Record<string, unknown>;
    const coord = coordFromQuery(q, 'wgs84');
    const dev = getDevice(typeof q.device === 'string' ? q.device : undefined);
    const s = dev.snapshot();
    const p = fromWgs84(s.lat, s.lng, coord);
    reply.header('content-type', 'text/plain; charset=utf-8');
    return nmeaGga(p.lat, p.lng, s.alt);
  });

  app.get(`${API}/device/plain`, async (req, reply) => {
    const q = req.query as Record<string, unknown>;
    const coord = coordFromQuery(q, 'wgs84');
    const dev = getDevice(typeof q.device === 'string' ? q.device : undefined);
    const p = fromWgs84(dev.lat, dev.lng, coord);
    const fmt = String(q.fmt ?? 'latlng');
    if (fmt === 'json') return locationView(dev, coord);
    reply.header('content-type', 'text/plain; charset=utf-8');
    if (fmt === 'csv') {
      const s = dev.snapshot();
      return `${p.lat},${p.lng},${s.alt},${s.speedMps},${s.heading},${s.ts}`;
    }
    return `${p.lat},${p.lng}`;
  });

  // ═══ 坐标批量转换 ══════════════════════════════════════════════════════
  app.post(`${API}/coords/convert`, async (req) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const from = isCoordSystem(body.from) ? body.from : 'wgs84';
    const to = isCoordSystem(body.to) ? body.to : 'gcj02';
    const points = Array.isArray(body.points) ? body.points : null;

    if (points) {
      if (points.length > 100_000) throw new ImportError('TOO_MANY_ROWS', '一次最多 100000 个点');
      return {
        from,
        to,
        points: points.map((p, i) => {
          const rec = p as Record<string, unknown>;
          const lat = Number(rec.lat);
          const lng = Number(rec.lng);
          if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
            throw new ImportError('BAD_POINT', `第 ${i + 1} 个点坐标非法`);
          }
          const w = toWgs84(lat, lng, from);
          const c = fromWgs84(w.lat, w.lng, to);
          return { lat: round(c.lat, 7), lng: round(c.lng, 7) };
        }),
      };
    }

    const lat = Number(body.lat);
    const lng = Number(body.lng);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) throw new ImportError('BAD_POINT', '提供 lat/lng 或 points 数组');
    const w = toWgs84(lat, lng, from);
    const c = fromWgs84(w.lat, w.lng, to);
    return { from, to, lat: round(c.lat, 7), lng: round(c.lng, 7) };
  });

  // ═══ 录制 ══════════════════════════════════════════════════════════════
  app.post(`${API}/recordings/start`, async (req) => {
    const dev = getDevice(deviceIdOf(req.body));
    ctx.recordings.set(dev.id, []);
    ctx.recordingOn.add(dev.id);
    ctx.ticker.wake();
    return { ok: true, device: dev.id };
  });

  app.post(`${API}/recordings/stop`, async (req) => {
    const dev = getDevice(deviceIdOf(req.body));
    ctx.recordingOn.delete(dev.id);
    return { ok: true, device: dev.id, count: ctx.recordings.get(dev.id)?.length ?? 0 };
  });

  app.get(`${API}/recordings/:device/export`, async (req, reply) => {
    const { device } = req.params as { device: string };
    const list = ctx.recordings.get(device) ?? [];
    if (list.length === 0) return reply.code(404).send({ error: { code: 'EMPTY', message: '没有录制数据' } });
    const q = req.query as Record<string, unknown>;
    const coord = coordFromQuery(q, 'wgs84');
    const lines = ['lat,lng,alt,speed,heading,time'];
    for (const r of list) {
      const p = fromWgs84(r.lat, r.lng, coord);
      lines.push(`${p.lat},${p.lng},${r.alt},${r.speedMps},${r.heading},${new Date(r.ts).toISOString()}`);
    }
    reply.header('content-type', 'text/csv; charset=utf-8');
    reply.header('content-disposition', `attachment; filename="recording-${device}.csv"`);
    return lines.join('\n');
  });

  /**
   * 录制摘要：UI 用它判断「有没有可回放的数据」并给出合理的默认速度。
   *
   * 平均速度按几何距离 / 时间跨度算（而不是采样点 speedMps 的均值）：
   * 录制点里的 speedMps 已经乘过回放倍率，用它算平均会把倍率带进来，误导用户。
   */
  app.get(`${API}/recordings/:device/summary`, async (req) => {
    const { device } = req.params as { device: string };
    const list = ctx.recordings.get(device) ?? [];
    if (list.length === 0) {
      // 404 会让前端「录制后刷新」的流程进入 catch；这里返回空摘要更友好
      return {
        device,
        points: 0,
        durationSec: 0,
        distanceM: 0,
        avgSpeedKmh: 0,
        maxSpeedKmh: 0,
        startedAt: null,
        endedAt: null,
        active: ctx.recordingOn.has(device),
      };
    }

    let distanceM = 0;
    for (let i = 1; i < list.length; i++) {
      distanceM += haversineM(list[i - 1].lat, list[i - 1].lng, list[i].lat, list[i].lng);
    }
    const startedAt = list[0].ts;
    const endedAt = list[list.length - 1].ts;
    const durationSec = Math.max(0, (endedAt - startedAt) / 1000);

    let maxMps = 0;
    for (const r of list) if (r.speedMps > maxMps) maxMps = r.speedMps;

    return {
      device,
      points: list.length,
      durationSec: Math.round(durationSec * 100) / 100,
      distanceM: Math.round(distanceM * 10) / 10,
      avgSpeedKmh: durationSec > 0 ? Math.round((distanceM / durationSec) * 3.6 * 10) / 10 : 0,
      maxSpeedKmh: Math.round(maxMps * 3.6 * 10) / 10,
      startedAt,
      endedAt,
      active: ctx.recordingOn.has(device),
    };
  });

  /**
   * 录制 → 可回放路线。
   *
   * 核心诉求：录制是 20Hz 采样，快速拖拽几百米只需 1 秒，按原始时间戳回放
   * 会得到几千 km/h。uniformSpeed 在建路线时就把时间轴换成「距离 / 设定速度」，
   * 而不是播放时再打补丁 —— 路线的时间轴在 prepare 阶段就已固化。
   */
  app.post(`${API}/recordings/:device/to-route`, async (req) => {
    const { device } = req.params as { device: string };
    const list = ctx.recordings.get(device) ?? [];
    if (list.length < 2) throw new ImportError('EMPTY', '录制数据不足（至少需要 2 个采样点），请先录制一段轨迹');

    const body = (req.body ?? {}) as Record<string, unknown>;
    const coordOut: CoordSystem = isCoordSystem(body.coord) ? body.coord : 'wgs84';
    const pb = parsePlaybackOpts(body);
    const uniform = pb.uniformSpeed === true;

    // 录制点已经是 WGS-84（内部权威表示）。RouteSource.points 必须恒为 WGS-84，
    // coordOut 只作为「用户声明」记录到 coordIn（与 importRoute 的语义一致）。
    const points: RoutePoint[] = [];
    for (const r of list) {
      const p: RoutePoint = { lat: r.lat, lng: r.lng };
      // 匀速模式下原始时间戳是无意义的采样间隔，直接不带（GET /routes 也不会误导用户）
      if (!uniform) p.time = r.ts;
      if (Number.isFinite(r.alt)) p.alt = r.alt;
      points.push(p);
    }

    // 相邻重复点会让采样出现零长度段且被 chatty 记录放大，去掉
    const dedup: RoutePoint[] = [];
    for (const p of points) {
      const last = dedup[dedup.length - 1];
      if (last && Math.abs(last.lat - p.lat) < 1e-9 && Math.abs(last.lng - p.lng) < 1e-9) {
        if (p.time !== undefined) last.time = p.time;
        continue;
      }
      dedup.push(p);
    }
    if (dedup.length < 2) throw new ImportError('EMPTY', '录制点几乎没有位移，无法生成路线');

    const name =
      typeof body.name === 'string' && body.name.trim()
        ? body.name.trim()
        : `录制回放 ${new Date().toLocaleString('zh-CN', { hour12: false })}`;

    const src: RouteSource = {
      id: 'r_' + Math.random().toString(36).slice(2, 12),
      name,
      points: dedup,
      createdAt: Date.now(),
      coordIn: coordOut,
      warnings: [],
      skipped: 0,
    };

    // 只有在用户显式改变播放参数时才把 prep 固定到路线上；否则沿用全局默认速度，
    // 这样 PUT /settings 的改动仍能作用到普通录制。
    const prep: RoutePrepareMeta | undefined = shouldPinPrep(pb)
      ? toPrepareMeta(pb, ctx.settings.defaultSpeedMps)
      : undefined;
    const prepared = registerRoute(src, prep);

    return {
      routeId: src.id,
      name: src.name,
      points: dedup.length,
      duration: round(prepared.totalDuration, 2),
      distanceM: round(prepared.totalDistance, 1),
      hasTimestamps: prepared.hasTimestamps,
      uniformSpeed: uniform,
      rampSeconds: prep?.rampSeconds ?? 0,
      speedKmh: Math.round((prep?.baseSpeedMps ?? ctx.settings.defaultSpeedMps) * 3.6 * 100) / 100,
      coord: coordOut,
    };
  });

  // ═══ SSE ═══════════════════════════════════════════════════════════════
  app.get(`${API}/stream`, async (req, reply) => {
    const q = req.query as Record<string, unknown>;
    const coord = coordFromQuery(q, ctx.settings.defaultCoord);
    const dev = getDevice(typeof q.device === 'string' ? q.device : undefined);

    reply.hijack();
    const raw = reply.raw;
    raw.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
      ...corsHeaders(req.headers.origin),
    });
    raw.write('retry: 3000\n\n');
    ctx.hub.addSse(raw);
    ctx.ticker.wake();

    raw.write(`event: location\ndata: ${JSON.stringify({ type: 'location', data: locationView(dev, coord) })}\n\n`);
    if (dev.route) {
      raw.write(`event: playback\ndata: ${JSON.stringify({ type: 'playback', data: dev.playbackSnapshot() })}\n\n`);
    }

    const heartbeat = setInterval(() => {
      if (raw.writableEnded || raw.destroyed) return;
      raw.write(': ping\n\n');
    }, 25_000);
    heartbeat.unref?.();
    raw.on('close', () => clearInterval(heartbeat));
  });

  // ═══ WebSocket ═════════════════════════════════════════════════════════
  const wss = new WebSocketServer({ noServer: true });
  app.server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
    if (url.pathname !== `${API}/ws`) {
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
  });

  wss.on('connection', (ws, req) => {
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
    const coordParam = url.searchParams.get('coord');
    const coord: CoordSystem = isCoordSystem(coordParam) ? coordParam : ctx.settings.defaultCoord;
    const deviceId = url.searchParams.get('device') ?? 'default';

    ctx.hub.addWs(ws);
    ctx.ticker.wake();

    let dev: Device;
    try {
      dev = getDevice(deviceId);
    } catch {
      dev = getDevice();
    }

    ws.send(JSON.stringify({ type: 'hello', data: locationView(dev, coord) }));
    ws.send(JSON.stringify({ type: 'devices', data: registry.all().map((d) => ({ id: d.id, name: d.name })) }));
    if (dev.route) ws.send(JSON.stringify({ type: 'playback', data: dev.playbackSnapshot() }));

    ws.on('message', (raw) => {
      try {
        const msg = JSON.parse(raw.toString()) as { type?: string; data?: Record<string, unknown> };
        if (msg.type === 'ping') {
          ws.send(JSON.stringify({ type: 'pong', ts: Date.now() }));
          return;
        }
        if (msg.type !== 'location' || !msg.data) return;
        const lat = Number(msg.data.lat);
        const lng = Number(msg.data.lng);
        if (!Number.isFinite(lat) || !Number.isFinite(lng)) return;
        if (lat < -90 || lat > 90 || lng < -180 || lng > 180) return;
        const from = isCoordSystem(msg.data.coord) ? msg.data.coord : coord;
        const w = toWgs84(lat, lng, from);
        dev.setManual({ lat: w.lat, lng: w.lng });
        ctx.ticker.wake();
      } catch {
        /* 忽略格式错误的消息，不切断连接 */
      }
    });
  });

  // ═══ 恢复持久化数据 ════════════════════════════════════════════════════
  const saved = await readJson<{ settings?: AppContext['settings'] }>('state.json', {});
  if (saved.settings) {
    if (isCoordSystem(saved.settings.defaultCoord)) ctx.settings.defaultCoord = saved.settings.defaultCoord;
    if (Number.isFinite(saved.settings.defaultSpeedMps)) ctx.settings.defaultSpeedMps = saved.settings.defaultSpeedMps;
  }
  const routeFiles = await fs.readdir(path.join(config.dataDir, 'routes')).catch(() => [] as string[]);
  for (const f of routeFiles) {
    if (!f.endsWith('.json')) continue;
    const src = await readJson<RouteSource | null>(`routes/${f}`, null);
    if (!src || !Array.isArray(src.points) || src.points.length === 0 || !src.id) continue;
    ctx.routes.set(src.id, src);
    // 重启后按路线自带的 prepare 参数重建时间轴（保持匀速/缓动选择）
    ctx.prepared.set(src.id, prepareFromSrc(src));
  }

  // ═══ 可选：瓦片代理（TILE_PROXY=1） ═══════════════════════════════════
  // 必须在 setNotFoundHandler 之前注册，否则会被 SPA 兜底吞掉。
  if (config.tileProxy) registerTileProxy(app);

  // ═══ 导航（零 key：Nominatim + OSRM/FOSSGIS） ═════════════════════════
  // 同样必须在 setNotFoundHandler 之前注册。
  registerNavRoutes(app, { registerRoute, settings: ctx.settings, log: (m) => app.log.debug(m) });

  // ═══ 静态前端（npm run build 产物） ═══════════════════════════════════
  const hasWeb = existsSync(path.join(config.webDist, 'index.html'));

  app.setNotFoundHandler(async (req, reply) => {
    if (req.url.startsWith(API)) {
      return reply.code(404).send({ error: { code: 'NOT_FOUND', message: '接口不存在' } });
    }
    if (hasWeb) {
      const rel = decodeURIComponent(req.url.split('?')[0]).replace(/^\/+/, '');
      if (rel) {
        const target = path.join(config.webDist, rel);
        if (!target.startsWith(config.webDist)) return reply.code(403).send();
        const stat = await fs.stat(target).catch(() => null);
        if (stat?.isFile()) {
          reply.header('content-type', staticMime(path.extname(target).toLowerCase()));
          reply.header('cache-control', rel.startsWith('assets/') ? 'public, max-age=31536000, immutable' : 'no-cache');
          return reply.send(createReadStream(target));
        }
      }
      reply.header('content-type', 'text/html; charset=utf-8');
      return reply.send(createReadStream(path.join(config.webDist, 'index.html')));
    }
    return reply.code(404).send({
      error: { code: 'NOT_FOUND', message: '未找到该路径（前端尚未构建：先在 web/ 运行 npm run build）' },
    });
  });

  ctx.ticker.wake();

  app.addHook('onClose', async () => {
    ctx.ticker.stop();
    ctx.hub.closeAll();
    wss.close();
    await flushAll();
  });

  app.log.info(
    `MockGPS 就绪 → http://${config.host === '0.0.0.0' ? '127.0.0.1' : config.host}:${config.port}${lanHint()} | ` +
      `路线 ${ctx.routes.size} 条 | tick ${config.tickHz}Hz / 广播 ${config.broadcastHz}Hz`,
  );

  return { app, ctx };
}

/**
 * NMEA 0183 $GPGGA 语句（含异或校验和）。
 * 让第三方"只认硬件接收机"的项目可以零改造接入。
 */
export function nmeaGga(lat: number, lng: number, alt: number): string {
  const now = new Date();
  const t =
    String(now.getUTCHours()).padStart(2, '0') +
    String(now.getUTCMinutes()).padStart(2, '0') +
    String(now.getUTCSeconds()).padStart(2, '0') +
    '.00';

  const dm = (v: number, degWidth: number): string => {
    const abs = Math.abs(v);
    const deg = Math.floor(abs);
    const min = (abs - deg) * 60;
    return `${String(deg).padStart(degWidth, '0')}${min.toFixed(4).padStart(7, '0')}`;
  };

  const body =
    `GPGGA,${t},${dm(lat, 2)},${lat >= 0 ? 'N' : 'S'},${dm(lng, 3)},${lng >= 0 ? 'E' : 'W'},` +
    `1,08,1.0,${alt.toFixed(1)},M,0.0,M,,`;

  let sum = 0;
  for (let i = 0; i < body.length; i++) sum ^= body.charCodeAt(i);
  return `$${body}*${sum.toString(16).toUpperCase().padStart(2, '0')}\r\n`;
}
