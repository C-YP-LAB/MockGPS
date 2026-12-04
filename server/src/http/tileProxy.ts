/**
 * 可选的服务端瓦片代理。
 *
 * 只在 `TILE_PROXY=1` 时由 app.ts 挂载。存在的理由：
 *  1. 同源（/api/v1/tiles/...），前端探测读像素不再受跨域限制；
 *  2. 服务端可以统一补 User-Agent / Referer；
 *  3. 上游故障/占位图逻辑集中一处，前端无需各自处理。
 *
 * ── 安全边界（避免变成开放代理） ───────────────────────────────────────
 *  - 上游只能来自 tileProviders.ts 的 PROVIDERS 白名单，路径里只允许 provider id；
 *  - z/x/y 全部做数值与范围校验，且必须能由白名单模板生成绝对 URL；
 *  - 不转发任何用户提供的 URL、Header 或查询参数；
 *  - 只允许 GET，且只回传 image/*；
 *  - 重定向一律不跟随（防止上游被用作 SSRF 跳板）。
 *
 * ── 合规提醒 ─────────────────────────────────────────────────────────────
 * 这个代理会把瓦片请求集中到本机出口，**放大对上游的请求量并可能违反其 ToS**。
 * 默认关闭即为此：请只在本地自用/离线调试时开启，不要据此对公网提供服务。
 * - Esri：ArcGIS Online 使用条款要求署名，代理会透传 attribution。
 * - 高德：非官方公开端点，仅个人本地调试。
 * - OSM：Tile Usage Policy 明确禁止批量抓取/代理分发。
 */

import type { FastifyInstance } from 'fastify';
import { config } from '../config.ts';
import {
  normalizeTileCoord,
  providerById,
  tileUrlAt,
  type TileProvider,
} from '../../../web/src/lib/map/tileProviders.ts';

const API = '/api/v1';
const USER_AGENT = 'MockGPS/1.0 (local tile cache; +https://localhost)';

interface CacheEntry {
  body: Buffer;
  contentType: string;
  at: number;
}

/**
 * 极简 LRU：Map 的插入顺序即访问顺序，命中时 delete+set 移到队尾。
 * 条目数由 config.tileCacheMax 控制（默认 200），足够覆盖一屏瓦片。
 */
class TileCache {
  private readonly map = new Map<string, CacheEntry>();
  private readonly max: number;
  private readonly ttlMs: number;

  constructor(max: number, ttlMs: number) {
    this.max = max;
    this.ttlMs = ttlMs;
  }

  get(key: string): CacheEntry | undefined {
    const e = this.map.get(key);
    if (!e) return undefined;
    if (Date.now() - e.at > this.ttlMs) {
      this.map.delete(key);
      return undefined;
    }
    // 触碰即刷新 LRU 顺序
    this.map.delete(key);
    this.map.set(key, e);
    return e;
  }

  set(key: string, entry: CacheEntry): void {
    if (this.max <= 0) return;
    if (this.map.has(key)) this.map.delete(key);
    this.map.set(key, entry);
    while (this.map.size > this.max) {
      const oldest = this.map.keys().next();
      if (oldest.done) break;
      this.map.delete(oldest.value);
    }
  }

  get size(): number {
    return this.map.size;
  }

  clear(): void {
    this.map.clear();
  }
}

/** 子域轮换：同一瓦片固定落在同一子域，避免缓存击穿。 */
function pickSubdomain(p: TileProvider, z: number, x: number, y: number): string | undefined {
  const subs = p.subdomains;
  if (!subs || subs.length === 0) return undefined;
  return subs[(z + x + y) % subs.length];
}

export interface TileProxyStats {
  hits: number;
  misses: number;
  errors: number;
}

export function registerTileProxy(app: FastifyInstance): TileProxyStats {
  const cache = new TileCache(config.tileCacheMax, config.tileCacheTtlMs);
  const stats: TileProxyStats = { hits: 0, misses: 0, errors: 0 };

  app.get<{ Params: { provider: string; z: string; x: string; y: string } }>(
    `${API}/tiles/:provider/:z/:x/:y.png`,
    async (req, reply) => {
      const { provider, z, x, y } = req.params;

      // ── 白名单校验 ────────────────────────────────────────────────────
      const p = providerById(provider);
      if (!p) {
        return reply.code(404).send({ error: { code: 'UNKNOWN_PROVIDER', message: `瓦片源 ${provider} 不存在` } });
      }
      if (p.needsKey) {
        // 代理不保管用户密钥，需要 key 的源请直连
        return reply.code(400).send({ error: { code: 'NEEDS_KEY', message: '需要 key 的瓦片源不支持代理' } });
      }

      const zi = Number(z);
      const xi = Number(x);
      const yi = Number(y);
      if (![zi, xi, yi].every((n) => Number.isInteger(n))) {
        return reply.code(400).send({ error: { code: 'BAD_TILE', message: 'z/x/y 必须为整数' } });
      }
      if (zi < 0 || zi > p.maxZoom) {
        return reply.code(404).send({ error: { code: 'ZOOM_RANGE', message: `缩放级别超出该源范围 0..${p.maxZoom}` } });
      }
      const n = 2 ** zi;
      if (xi < 0 || xi >= n || yi < 0 || yi >= n) {
        return reply.code(404).send({ error: { code: 'TILE_RANGE', message: '瓦片坐标超出该缩放级别范围' } });
      }

      const coord = normalizeTileCoord(zi, xi, yi);
      const cacheKey = `${p.id}/${coord.z}/${coord.x}/${coord.y}`;

      const hit = cache.get(cacheKey);
      if (hit) {
        stats.hits++;
        reply.header('content-type', hit.contentType);
        reply.header('cache-control', 'public, max-age=300');
        reply.header('x-tile-cache', 'hit');
        return reply.send(hit.body);
      }

      // ── 拉取上游 ──────────────────────────────────────────────────────
      stats.misses++;
      const url = tileUrlAt(p, coord.z, coord.x, coord.y, '', pickSubdomain(p, coord.z, coord.x, coord.y));

      // 只接受 https 的白名单模板产物（防模板被篡改成 file:// 等）
      if (!url.startsWith('https://')) {
        return reply.code(500).send({ error: { code: 'BAD_UPSTREAM', message: '上游地址非法' } });
      }

      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), config.tileFetchTimeoutMs);
      try {
        const upstream = await fetch(url, {
          method: 'GET',
          redirect: 'error', // 不跟随重定向，防 SSRF
          signal: ctrl.signal,
          headers: {
            'user-agent': USER_AGENT,
            accept: 'image/*',
          },
        });

        if (!upstream.ok) {
          stats.errors++;
          return reply.code(502).send({
            error: { code: 'UPSTREAM_STATUS', message: `上游返回 HTTP ${upstream.status}` },
          });
        }

        const contentType = upstream.headers.get('content-type') ?? 'application/octet-stream';
        if (!contentType.startsWith('image/')) {
          stats.errors++;
          return reply.code(502).send({
            error: { code: 'UPSTREAM_NOT_IMAGE', message: `上游返回非图片：${contentType}` },
          });
        }

        const body = Buffer.from(await upstream.arrayBuffer());
        cache.set(cacheKey, { body, contentType, at: Date.now() });

        reply.header('content-type', contentType);
        reply.header('cache-control', 'public, max-age=300');
        reply.header('x-tile-cache', 'miss');
        return reply.send(body);
      } catch (err) {
        stats.errors++;
        const aborted = err instanceof Error && err.name === 'AbortError';
        return reply.code(aborted ? 504 : 502).send({
          error: {
            code: aborted ? 'UPSTREAM_TIMEOUT' : 'UPSTREAM_ERROR',
            message: aborted ? '上游请求超时' : err instanceof Error ? err.message : String(err),
          },
        });
      } finally {
        clearTimeout(timer);
      }
    },
  );

  app.addHook('onClose', async () => {
    cache.clear();
  });

  app.log.info(
    `瓦片代理已开启 → ${API}/tiles/:provider/:z/:x/:y.png（缓存 ${config.tileCacheMax} 瓦片 / ${Math.round(config.tileCacheTtlMs / 60000)} 分钟）`,
  );

  return stats;
}
