/**
 * 非响应式的实时状态单例。
 *
 * 10-20Hz 的位置更新绝不能进 Svelte 的 $state，否则每次广播都会 diff 组件树。
 * 这里用普通可变对象承载热路径，UI 只以低频（10Hz 读数 / 状态变化）订阅。
 */

export interface LiveLocation {
  deviceId: string;
  deviceName: string;
  lat: number;
  lng: number;
  alt: number;
  accuracy: number;
  speedMps: number;
  heading: number;
  source: 'idle' | 'manual' | 'route';
  routeId: string | null;
  ts: number;
  seq: number;
  coord: string;
}

export interface LivePlayback {
  status: 'idle' | 'playing' | 'paused' | 'ended';
  routeId: string | null;
  routeName: string | null;
  t: number;
  dir: 1 | -1;
  loop: 'none' | 'loop' | 'pingpong';
  multiplier: number;
  totalDuration: number;
  totalDistance: number;
  distance: number;
  progress: number;
}

export const live = {
  location: {
    lat: 39.908823,
    lng: 116.39747,
    heading: 0,
    speedMps: 0,
    seq: -1,
    ts: 0,
    source: 'idle' as LiveLocation['source'],
  },
  playback: {
    status: 'idle',
    routeId: null,
    routeName: null,
    t: 0,
    dir: 1,
    loop: 'none',
    multiplier: 1,
    totalDuration: 0,
    totalDistance: 0,
    distance: 0,
    progress: 0,
  } as LivePlayback,
  connected: false,
  /** 本地乐观写入的序号：高于它的服务端回显才覆盖显示 */
  optimisticSeq: -1,
};

export type LivePatch = Partial<typeof live.location>;
