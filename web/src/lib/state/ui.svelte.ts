/**
 * UI 响应式状态（低频）。
 * 热路径的位置更新在 lib/state/live.ts，不在这里。
 */

import type { RouteSummary, PreviewResult } from '../net/api.ts';
import type { MouseMode } from '../interaction/mouseLocate.ts';
import type { CoordSystem } from '../geo/transform.ts';
import { DEFAULT_PROVIDER_ID } from '../map/tileProviders.ts';

export interface ToastItem {
  id: number;
  kind: 'info' | 'ok' | 'warn' | 'err';
  text: string;
  /** 可选的操作按钮（如自动回退后的「撤销」） */
  action?: { label: string; run: () => void };
}

let toastSeq = 1;

class UiState {
  /** 显示/查询使用的坐标系 */
  coord = $state<CoordSystem>('wgs84');
  /** 地图瓦片源（默认源由 tileProviders.DEFAULT_PROVIDER_ID 单一来源决定） */
  tileId = $state(DEFAULT_PROVIDER_ID);
  tiandituKey = $state(localStorage.getItem('mgps.tiandituKey') ?? '');

  mouseMode = $state<MouseMode>('browse');
  follow = $state(true);

  /** 回放倍率（1 = 按 Excel 时间/基础速度原速） */
  multiplier = $state(1);

  /**
   * 录制/轨迹回放的播放模式。
   *
   * original = 按原始时间戳（录制是 20Hz 采样，快速拖拽会产生几千 km/h）
   * uniform  = 忽略时间戳，按 uniformSpeedKmh 匀速推进（推荐用于录制回放）
   */
  recordPlayMode = $state<'original' | 'uniform'>('uniform');
  /** 匀速播放的目标速度（km/h） */
  uniformSpeedKmh = $state(40);
  /** 匀速播放是否带起步/停车缓动 */
  uniformRamp = $state(true);
  /** 基础移动速度 m/s —— 只对没有时间戳的路线生效 */
  baseSpeedMps = $state(8.33);
  speedUnit = $state<'mps' | 'kmh'>('kmh');

  device = $state('default');
  devices = $state<{ id: string; name: string }[]>([{ id: 'default', name: '默认设备' }]);

  routes = $state<RouteSummary[]>([]);
  activeRouteId = $state<string | null>(null);

  // ── 导航（地址 → 规划路线）──────────────────────────────────────────────
  navFrom = $state('');
  navTo = $state('');
  navProfile = $state<'driving' | 'walking' | 'cycling'>('driving');
  navFromPoint = $state<{ lat: number; lng: number; name: string } | null>(null);
  navToPoint = $state<{ lat: number; lng: number; name: string } | null>(null);
  navRoutes = $state<
    {
      id: string;
      distanceM: number;
      durationSec: number;
      distanceText: string;
      durationText: string;
      summary: string;
      points: { lat: number; lng: number }[];
    }[]
  >([]);
  navSelected = $state(0);
  navBusy = $state(false);
  navError = $state<string | null>(null);

  connected = $state(false);
  /** 从 live 单例定期同步过来的只读读数 */
  readout = $state({ lat: 0, lng: 0, heading: 0, speedMps: 0, source: 'idle' as string });
  playback = $state({
    status: 'idle' as string,
    routeName: null as string | null,
    t: 0,
    progress: 0,
    totalDuration: 0,
    distance: 0,
    totalDistance: 0,
    loop: 'none' as string,
    multiplier: 1,
  });

  toasts = $state<ToastItem[]>([]);
  recording = $state(false);
  busy = $state(false);

  /** Excel 导入向导 */
  importOpen = $state(false);
  importFile = $state<File | null>(null);
  importPreview = $state<PreviewResult | null>(null);
  importColumns = $state<{ lat: number; lng: number; time?: number; speed?: number; alt?: number } | null>(null);
  importCoord = $state<CoordSystem>('wgs84');
  importHeaderRow = $state(-1);

  toast(kind: ToastItem['kind'], text: string, ttl = 4200, action?: ToastItem['action']): void {
    const id = toastSeq++;
    this.toasts = [...this.toasts, { id, kind, text, action }];
    window.setTimeout(() => {
      this.toasts = this.toasts.filter((t) => t.id !== id);
    }, ttl);
  }

  dismissToast(id: number): void {
    this.toasts = this.toasts.filter((t) => t.id !== id);
  }

  get speedDisplay(): number {
    return this.speedUnit === 'kmh' ? Math.round(this.baseSpeedMps * 3.6 * 10) / 10 : Math.round(this.baseSpeedMps * 100) / 100;
  }

  setSpeedDisplay(v: number): void {
    const mps = this.speedUnit === 'kmh' ? v / 3.6 : v;
    this.baseSpeedMps = Math.max(0.1, Math.min(90, mps));
  }
}

export const ui = new UiState();
