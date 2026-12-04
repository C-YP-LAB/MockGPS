/**
 * 「匀速播放」参数的统一解析。
 *
 * 三个入口都要接受这组参数，但来源形态不同：
 *  - `POST /routes/import`（multipart）：字段全是字符串（"true"/"36"）；
 *  - `POST /routes/import`（JSON）、`POST /recordings/:id/to-route`、`POST /nav/import-route`：原生类型。
 *
 * 集中一处解析的理由：`uniformSpeed: "false"` 是 truthy 字符串，分散实现必然会
 * 有人写成 `if (fields.uniformSpeed)` 从而把「关闭」当成「开启」。也避免三处各写
 * 一遍 km/h → m/s 的换算与上限钳制，出现细微不一致。
 */

/** 匀速未显式给速度时的默认值：30 km/h（≈8.33 m/s，与 config 的默认速度一致） */
export const UNIFORM_DEFAULT_KMH = 30;

/** rampSeconds 的合理上限：再长用户会以为卡住了（10 分钟） */
export const RAMP_MAX_SECONDS = 600;

export interface PlaybackOpts {
  /** undefined = 调用方没提这个参数，应继承既有设置 */
  uniformSpeed?: boolean;
  /** 已钳制到 (0, 600]，且只在显式给正数时存在 */
  rampSeconds?: number;
  /** 已换算成 m/s 的基础速度，只在显式给正数时存在 */
  baseSpeedMps?: number;
}

export function parsePlaybackOpts(raw: Record<string, unknown>): PlaybackOpts {
  const out: PlaybackOpts = {};

  const us = raw.uniformSpeed;
  if (us !== undefined && us !== null && us !== '') {
    out.uniformSpeed = us === true || us === '1' || us === 'true' || us === 'yes';
  }

  const ramp = Number(raw.rampSeconds);
  if (Number.isFinite(ramp) && ramp > 0) out.rampSeconds = Math.min(ramp, RAMP_MAX_SECONDS);

  // 前端只传 speedKmh；speedMps 是给脚本/第三方留的直通口
  const kmh = Number(raw.speedKmh);
  if (Number.isFinite(kmh) && kmh > 0) out.baseSpeedMps = kmh / 3.6;
  else {
    const mps = Number(raw.speedMps);
    if (Number.isFinite(mps) && mps > 0) out.baseSpeedMps = mps;
  }

  return out;
}

/** 严格布尔解析（仅用于 uniformSpeed 之外需要真假的场景）。 */
export function parseBoolFlag(v: unknown): boolean {
  return v === true || v === '1' || v === 'true' || v === 'yes';
}

/**
 * 决定这条路线要不要把预处理参数「钉死」在自己身上。
 *
 * 只在调用方显式指定时才钉：否则 `PUT /settings` 修改全局默认速度后，
 * 所有历史路线都失去了响应能力，而用户并没有为它们做任何选择。
 */
export function shouldPinPrep(o: PlaybackOpts): boolean {
  return o.uniformSpeed === true || o.baseSpeedMps !== undefined || o.rampSeconds !== undefined;
}

/**
 * 把解析结果转成 RouteSource.prepare 的载荷。
 * @param fallbackSpeedMps 未显式给速度时使用的基础速度（通常是全局默认）
 */
export function toPrepareMeta(
  o: PlaybackOpts,
  fallbackSpeedMps: number,
): { baseSpeedMps: number; uniformSpeed?: boolean; rampSeconds?: number } {
  return {
    baseSpeedMps: o.baseSpeedMps ?? (o.uniformSpeed ? UNIFORM_DEFAULT_KMH / 3.6 : fallbackSpeedMps),
    ...(o.uniformSpeed === true ? { uniformSpeed: true } : {}),
    ...(o.rampSeconds !== undefined ? { rampSeconds: o.rampSeconds } : {}),
  };
}
