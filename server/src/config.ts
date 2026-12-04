import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { parseEnv } from 'node:util';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(here, '..', '..');

/**
 * 加载 .env。
 *
 * 三个要点：
 *  - 仓库根的 .env 优先于 server/.env，只读第一个存在的文件。
 *  - 已存在的真实环境变量永远不被覆盖（`PORT=9000 npm start` 必须赢）。
 *  - 必须自己剥掉 UTF-8 BOM：Windows 记事本 / PowerShell 的 Set-Content -Encoding UTF8
 *    都会写 BOM，而 Node 的 loadEnvFile **不会**剥它，导致第一个键变成 "\uFEFFPORT"
 *    而被静默忽略。这里改用 util.parseEnv（Node 20.12+）先读文本再解析。
 */
function loadDotEnv(): void {
  if (process.env.MOCKGPS_NO_ENV === '1') return;
  const candidates = [path.join(ROOT, '.env'), path.join(ROOT, 'server', '.env')];

  for (const file of candidates) {
    if (!existsSync(file)) continue;
    try {
      let text = readFileSync(file, 'utf8');
      if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
      const parsed = parseEnv(text);
      for (const [key, value] of Object.entries(parsed)) {
        if (process.env[key] === undefined) process.env[key] = value;
      }
    } catch (err) {
      console.error(`[config] 读取 ${file} 失败：${(err as Error).message}`);
    }
    break; // 只读第一个存在的
  }
}

loadDotEnv();

function envInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const n = Number(raw);
  return Number.isFinite(n) ? n : fallback;
}

function envBool(name: string, fallback: boolean): boolean {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  return raw === '1' || raw.toLowerCase() === 'true' || raw.toLowerCase() === 'yes';
}

export const config = {
  host: process.env.HOST ?? '127.0.0.1',
  port: envInt('PORT', 8787),

  /** 引擎推进频率（Hz）。位置状态在此频率上求解。 */
  tickHz: Math.max(1, Math.min(60, envInt('TICK_HZ', 20))),
  /** 对外广播频率（Hz）。低于 tickHz，客户端用 rAF 插值补平。 */
  broadcastHz: Math.max(1, Math.min(60, envInt('BROADCAST_HZ', 10))),

  /** 默认移动速度 m/s（8.33 ≈ 30 km/h） */
  defaultSpeedMps: Number(process.env.DEFAULT_SPEED_MPS ?? 8.33),
  /** 速度倍率上限，防止误操作把回放拉到失控 */
  maxMultiplier: envInt('MAX_MULTIPLIER', 50),

  /** 导入限制 */
  maxImportBytes: envInt('MAX_IMPORT_BYTES', 10 * 1024 * 1024),
  maxImportRows: envInt('MAX_IMPORT_ROWS', 200_000),

  dataDir: process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(ROOT, 'data'),
  webDist: path.join(ROOT, 'web', 'dist'),

  /** 仅当绑定到 0.0.0.0 时才需要，逗号分隔；留空表示允许任意来源（无 credentials）。 */
  corsOrigins: (process.env.CORS_ORIGINS ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean),

  logLevel: process.env.LOG_LEVEL ?? 'info',
  persist: envBool('PERSIST', true),

  /**
   * 瓦片代理（默认关闭，需显式 TILE_PROXY=1 开启）。
   *
   * 开启后 GET /api/v1/tiles/:provider/:z/:x/:y.png 由服务端转发上游瓦片：
   *  - 同源，前端探测可稳定读取像素；
   *  - 统一加 User-Agent / Referer，规避部分 CDN 对无 UA 请求的降级；
   *  - 一处集中做上游故障回退与占位图识别。
   * 关闭时不注册该路由，保持「不做与己无关的转发」的最小暴露面。
   */
  tileProxy: envBool('TILE_PROXY', false),
  /** 代理内存缓存条目上限与 TTL */
  tileCacheMax: envInt('TILE_CACHE_MAX', 200),
  tileCacheTtlMs: envInt('TILE_CACHE_TTL_MS', 5 * 60 * 1000),
  /** 单次上游请求超时 */
  tileFetchTimeoutMs: envInt('TILE_FETCH_TIMEOUT_MS', 10_000),
};

export function ensureDataDirs(): void {
  for (const dir of [config.dataDir, path.join(config.dataDir, 'routes'), path.join(config.dataDir, 'recordings')]) {
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  }
}

/** 绑定 0.0.0.0 时可从局域网其余设备访问，此时给出可复制的地址。 */
export function lanHint(): string {
  if (config.host !== '0.0.0.0' && config.host !== '::') return '';
  return ' (已绑定所有网卡，局域网内可用本机 IP 访问)';
}
