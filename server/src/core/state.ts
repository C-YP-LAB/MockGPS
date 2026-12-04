/**
 * 权威位置状态与多设备注册表。
 *
 * 单写者规则：任何手动写入会立即抢占（暂停）正在进行的回放，
 * 因此 source 的取值只可能是 idle / manual / route 之一，不存在并发写。
 */

import { haversineM, type CoordSystem } from './coords.ts';
import type { LoopMode, PreparedRoute, RouteSample } from './route.ts';
import { easeTime, sampleRoute } from './route.ts';

export type LocationSource = 'idle' | 'manual' | 'route';
export type PlaybackStatus = 'idle' | 'playing' | 'paused' | 'ended';

export interface PlaybackState {
  status: PlaybackStatus;
  routeId: string | null;
  /** 轨迹时间轴位置（秒） */
  t: number;
  /** 1 正向，-1 反向（pingpong 用） */
  dir: 1 | -1;
  loop: LoopMode;
  multiplier: number;
}

export interface LocationSnapshot {
  deviceId: string;
  deviceName: string;
  lat: number;
  lng: number;
  alt: number;
  accuracy: number;
  speedMps: number;
  heading: number;
  source: LocationSource;
  routeId: string | null;
  ts: number;
  seq: number;
}

export interface PlaybackSnapshot extends PlaybackState {
  routeName: string | null;
  totalDuration: number;
  totalDistance: number;
  /** 已走距离（米） */
  distance: number;
  progress: number;
}

const MAX_MULTIPLIER_HARD = 200;
const SEQ_WRAP = 2 ** 31;

/** 速度观测窗口（秒）：取 t±0.4s 的位移，抵消用户 Excel 秒级时间戳的量化噪声 */
const SPEED_WINDOW_S = 0.4;

/**
 * 在"墙钟时间"上采样：配置了缓动时先经 easeTime 映射到轨迹时间。
 * 单点改在这里，映射关系就只存在于一条路径上（不会出现某处漏转）。
 */
function sampleAtWall(route: PreparedRoute, wallT: number): RouteSample {
  return sampleRoute(route, easeTime(route, wallT));
}

export class Device {
  id: string;
  name: string;
  lat = 39.908823;
  lng = 116.39747;
  alt = 45;
  accuracy = 5;
  speedMps = 0;
  heading = 0;
  source: LocationSource = 'idle';
  ts = Date.now();
  seq = 0;

  playback: PlaybackState = {
    status: 'idle',
    routeId: null,
    t: 0,
    dir: 1,
    loop: 'none',
    multiplier: 1,
  };

  /** 当前挂载的路线（同时只允许一条，简化语义） */
  route: PreparedRoute | null = null;

  constructor(id: string, name?: string) {
    this.id = id;
    this.name = name ?? id;
  }

  /** 单调递增的序号，客户端用它判断新旧 */
  private bump(): void {
    this.seq = (this.seq + 1) % SEQ_WRAP;
    this.ts = Date.now();
  }

  snapshot(): LocationSnapshot {
    return {
      deviceId: this.id,
      deviceName: this.name,
      lat: this.lat,
      lng: this.lng,
      alt: this.alt,
      accuracy: this.accuracy,
      speedMps: Math.round(this.speedMps * 1000) / 1000,
      heading: Math.round(this.heading * 10) / 10,
      source: this.source,
      routeId: this.playback.routeId,
      ts: this.ts,
      seq: this.seq,
    };
  }

  playbackSnapshot(): PlaybackSnapshot {
    const r = this.route;
    const sample = r && r.count > 0 ? sampleAtWall(r, this.playback.t) : null;
    return {
      ...this.playback,
      routeName: r?.name ?? null,
      totalDuration: r?.totalDuration ?? 0,
      totalDistance: r?.totalDistance ?? 0,
      distance: sample?.distance ?? 0,
      progress: r && r.totalDuration > 0 ? Math.min(1, this.playback.t / r.totalDuration) : 0,
    };
  }

  /**
   * 手动置位：抢占回放。返回是否发生了暂停（用于给前端提示）。
   */
  setManual(p: {
    lat: number;
    lng: number;
    alt?: number;
    accuracy?: number;
    speedMps?: number;
    heading?: number;
  }): boolean {
    const wasPlaying = this.playback.status === 'playing';
    if (wasPlaying) this.playback.status = 'paused';
    this.lat = p.lat;
    this.lng = p.lng;
    if (typeof p.alt === 'number') this.alt = p.alt;
    if (typeof p.accuracy === 'number') this.accuracy = Math.max(0.1, p.accuracy);
    this.speedMps = p.speedMps ?? 0;
    this.heading = p.heading ?? this.heading;
    this.source = 'manual';
    this.bump();
    return wasPlaying;
  }

  startRoute(route: PreparedRoute, opts: { loop?: LoopMode; multiplier?: number; startAt?: number }): void {
    this.route = route;
    const mult = clampMultiplier(opts.multiplier ?? this.playback.multiplier);
    const startAt = Math.max(0, Math.min(route.totalDuration, opts.startAt ?? 0));
    this.playback = {
      status: route.totalDuration > 0 ? 'playing' : 'ended',
      routeId: route.id,
      t: startAt,
      dir: 1,
      loop: opts.loop ?? 'none',
      multiplier: mult,
    };
    this.source = 'route';
    this.applySample(sampleAtWall(route, startAt), startAt, mult, route);
  }

  pause(): void {
    if (this.playback.status === 'playing') {
      this.playback.status = 'paused';
      this.speedMps = 0;
      this.bump();
    }
  }

  resume(): void {
    if (this.playback.status === 'paused') this.playback.status = 'playing';
    else if (this.playback.status === 'idle' && this.route) this.playback.status = 'playing';
  }

  stop(): void {
    this.playback = {
      status: 'idle',
      routeId: null,
      t: 0,
      dir: 1,
      loop: this.playback.loop,
      multiplier: this.playback.multiplier,
    };
    this.route = null;
    this.speedMps = 0;
    this.source = 'idle';
    this.bump();
  }

  seek(t: number): void {
    if (!this.route) return;
    this.playback.t = Math.max(0, Math.min(this.route.totalDuration, t));
    this.applySample(
      sampleAtWall(this.route, this.playback.t),
      this.playback.t,
      this.playback.multiplier,
      this.route,
    );
  }

  setMultiplier(m: number): number {
    this.playback.multiplier = clampMultiplier(m);
    if (this.route) {
      this.applySample(
        sampleAtWall(this.route, this.playback.t),
        this.playback.t,
        this.playback.multiplier,
        this.route,
      );
    }
    return this.playback.multiplier;
  }

  setLoop(loop: LoopMode): void {
    this.playback.loop = loop;
  }

  /**
   * 推进时间轴。返回位置是否发生可见变化。
   * @param dtSec 真实经过时间（秒）
   */
  advance(dtSec: number): boolean {
    const pb = this.playback;
    if (pb.status !== 'playing' || !this.route) return false;
    const route = this.route;
    const total = route.totalDuration;

    if (total <= 0) {
      pb.status = 'ended';
      return false;
    }

    let t: number;

    // 单次推进可能跨越多个完整周期（倍率 200 × 0.5s tick = 100s，20s 路线即 5 个来回）。
    // pingpong 用「相位」做闭式折返：相位沿锯齿波单调递增，与当前方向无关。
    if (pb.loop === 'pingpong') {
      const period = 2 * total;
      const phase0 = pb.dir === 1 ? pb.t : period - pb.t;
      const phase = (((phase0 + dtSec * pb.multiplier) % period) + period) % period;
      if (phase <= total) {
        t = phase;
        pb.dir = 1;
      } else {
        t = period - phase;
        pb.dir = -1;
      }
    } else if (pb.loop === 'loop') {
      t = (((pb.t + dtSec * pb.multiplier) % total) + total) % total;
      pb.dir = 1;
    } else {
      // none：到边界即停
      t = pb.t + dtSec * pb.multiplier;
      pb.dir = 1;
      if (t >= total) {
        t = total;
        pb.status = 'ended';
      } else if (t <= 0) {
        t = 0;
        pb.status = 'ended';
      }
    }

    pb.t = Math.max(0, Math.min(total, t));
    this.applySample(sampleAtWall(route, pb.t), pb.t, pb.multiplier, route);
    return true;
  }

  /**
   * 用滑动窗口观测速度，而不是「整段距离 ÷ 整段时长」。
   * 用户 Excel 的时间戳常常只有秒级精度，整段法会把量化噪声放大成 8~15% 误差；
   * 取轨迹时间轴上 ±0.4s 的位移即可得到稳定的瞬时速度。
   *
   * 窗口在墙钟时间上取：缓动就在墙钟轴上，这样窗口内位移自然反映"起步慢"。
   */
  private windowSpeed(route: PreparedRoute, wallT: number): number {
    const a = Math.max(0, wallT - SPEED_WINDOW_S);
    const b = Math.min(route.totalDuration, wallT + SPEED_WINDOW_S);
    const span = b - a;
    if (span < 1e-6) return 0;
    const pa = sampleAtWall(route, a);
    const pb = sampleAtWall(route, b);
    if (pa.distance === pb.distance) return 0;
    return haversineM(pa.lat, pa.lng, pb.lat, pb.lng) / span;
  }

  /**
   * @param wallT 墙钟时间（playback.t），用于速度窗口
   * @param displayMultiplier 回放倍率 —— 对外汇报的「当前移动速度」包含倍率，
   *   这样消费者看到的速度与地图标记的实际位移一致。
   */
  private applySample(s: RouteSample, wallT: number, displayMultiplier: number, route?: PreparedRoute): void {
    this.lat = s.lat;
    this.lng = s.lng;
    this.heading = s.heading;
    this.source = this.playback.status === 'idle' ? 'manual' : 'route';
    const base = route ? this.windowSpeed(route, wallT) : 0;
    this.speedMps = base * Math.abs(displayMultiplier);
    this.bump();
  }

  /** 是否有需要持续 tick 的工作 */
  isBusy(): boolean {
    return this.playback.status === 'playing';
  }
}

export function clampMultiplier(m: number): number {
  if (!Number.isFinite(m)) return 1;
  return Math.max(0.05, Math.min(MAX_MULTIPLIER_HARD, m));
}

const DEVICE_ID_RE = /^[a-zA-Z0-9_-]{1,32}$/;

export function isValidDeviceId(id: string): boolean {
  return DEVICE_ID_RE.test(id);
}

export class Registry {
  readonly devices = new Map<string, Device>();

  constructor(defaultCenter: { lat: number; lng: number } = { lat: 39.908823, lng: 116.39747 }) {
    const d = new Device('default', '默认设备');
    d.lat = defaultCenter.lat;
    d.lng = defaultCenter.lng;
    this.devices.set('default', d);
  }

  get(id: string): Device | undefined {
    return this.devices.get(id);
  }

  /** 取设备，不存在则创建（供便捷接口使用） */
  ensure(id: string, name?: string): Device {
    let d = this.devices.get(id);
    if (!d) {
      const base = this.get('default')!;
      d = new Device(id, name ?? `设备 ${id}`);
      d.lat = base.lat;
      d.lng = base.lng;
      d.alt = base.alt;
      this.devices.set(id, d);
    }
    return d;
  }

  all(): Device[] {
    return [...this.devices.values()];
  }

  remove(id: string): boolean {
    if (id === 'default') return false;
    return this.devices.delete(id);
  }

  anyBusy(): boolean {
    for (const d of this.devices.values()) if (d.isBusy()) return true;
    return false;
  }
}

export interface LocationView extends LocationSnapshot {
  coord: CoordSystem;
}
