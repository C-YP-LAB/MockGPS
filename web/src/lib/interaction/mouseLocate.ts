/**
 * 鼠标定位状态机。
 *
 * 为什么需要它：需求是"鼠标移动改变定位"，但裸的 mousemove 会把服务端刷爆
 * （每秒数百次 PATCH）。这里把交互收敛成三种模式，并对写入做 rAF 节流 + 尾部防抖。
 *
 *  browse — 单击瞬移（默认，不抖动）
 *  hover  — 悬停跟随（移动即定位，但 write 走 120ms trailing debounce）
 *  drag   — 按住左键拖动（实时跟手；mouseup 立刻 flush）
 */

import type { MapController } from '../map/mapController.ts';
import { gcj02ToWgs84, type LatLng } from '../geo/transform.ts';

export type MouseMode = 'browse' | 'hover' | 'drag';

export interface MouseLocateOptions {
  map: MapController;
  /** 需要写回后端的坐标（内部已是 WGS-84 真值） */
  onCommit: (p: LatLng) => void;
  /** 每一帧的预览位置（仅本地 marker，不写后端） */
  onPreview?: (p: LatLng) => void;
  /** 读取当前模式 */
  getMode: () => MouseMode;
  /** 是否允许写入（例如回放中禁止） */
  getEnabled?: () => boolean;
}

const WRITE_DEBOUNCE_MS = 130;

export class MouseLocator {
  private map: MapController;
  private container: HTMLElement;
  private opts: MouseLocateOptions;

  private dragging = false;
  private hoverRaf = 0;
  private pendingWrite: LatLng | null = null;
  private writeTimer: number | null = null;
  private lastHoverWrite = 0;

  private readonly boundDown: (e: PointerEvent) => void;
  private readonly boundMove: (e: PointerEvent) => void;
  private readonly boundUp: (e: PointerEvent) => void;
  private readonly boundLeave: () => void;

  constructor(container: HTMLElement, opts: MouseLocateOptions) {
    this.container = container;
    this.map = opts.map;
    this.opts = opts;

    this.boundDown = (e) => this.onPointerDown(e);
    this.boundMove = (e) => this.onPointerMove(e);
    this.boundUp = (e) => this.onPointerUp(e);
    this.boundLeave = () => this.cancelPending();

    container.addEventListener('pointerdown', this.boundDown);
    container.addEventListener('pointermove', this.boundMove);
    container.addEventListener('pointerup', this.boundUp);
    container.addEventListener('pointercancel', this.boundUp);
    container.addEventListener('pointerleave', this.boundLeave);
  }

  /** 模式变化时同步 Leaflet 的拖拽与光标语义 */
  applyMode(mode: MouseMode): void {
    const map = this.map.map;
    const el = map.getContainer();
    if (mode === 'browse') {
      map.dragging.enable();
      el.style.cursor = 'crosshair';
    } else if (mode === 'hover') {
      // 悬停模式下拖拽平移会与"移动即定位"打架，交给中键/空格平移
      map.dragging.disable();
      el.style.cursor = 'crosshair';
    } else {
      map.dragging.disable();
      el.style.cursor = 'grab';
    }
  }

  private enabled(): boolean {
    return this.opts.getEnabled ? this.opts.getEnabled() : true;
  }

  private localPoint(e: PointerEvent): LatLng {
    const rect = this.container.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;
    const display = this.map.containerPointToLatLng(x, y);
    // 高德瓦片是 GCJ-02，需要反投影回真值
    return this.map.unproject(display.lat, display.lng);
  }

  private onPointerDown(e: PointerEvent): void {
    if (!this.enabled()) return;
    if (e.button !== 0) return;
    const mode = this.opts.getMode();
    if (mode === 'browse') {
      // 单击瞬移 —— 在 pointerup 里处理，避免与地图拖拽冲突
      return;
    }
    this.dragging = true;
    this.container.setPointerCapture(e.pointerId);
    const p = this.localPoint(e);
    this.opts.map.snapTo(p.lat, p.lng);
    this.queueWrite(p, true);
  }

  private onPointerMove(e: PointerEvent): void {
    if (!this.enabled()) return;
    const mode = this.opts.getMode();

    if (mode === 'browse') return;

    if (this.dragging) {
      const p = this.localPoint(e);
      this.opts.map.snapTo(p.lat, p.lng);
      this.queueWrite(p, false);
      return;
    }

    if (mode !== 'hover') return;
    if (e.pointerType !== 'mouse') return; // 触摸设备不跟随
    if (e.buttons !== 0) return;

    // rAF 节流：预览每帧最多一次，写入另有 130ms 防抖
    if (this.hoverRaf) return;
    this.hoverRaf = requestAnimationFrame(() => {
      this.hoverRaf = 0;
      const p = this.localPoint(e);
      this.opts.map.snapTo(p.lat, p.lng);
      this.queueWrite(p, false);
    });
  }

  private onPointerUp(e: PointerEvent): void {
    if (!this.enabled()) return;
    const mode = this.opts.getMode();

    if (this.dragging) {
      this.dragging = false;
      try {
        this.container.releasePointerCapture(e.pointerId);
      } catch {
        /* ignore */
      }
      this.flush();
      return;
    }

    if (mode === 'browse' && e.button === 0) {
      const p = this.localPoint(e);
      this.opts.map.snapTo(p.lat, p.lng);
      this.opts.onCommit(p);
    }
  }

  private queueWrite(p: LatLng, immediate: boolean): void {
    this.pendingWrite = p;
    this.opts.onPreview?.(p);
    if (immediate) {
      this.flush();
      return;
    }
    if (this.writeTimer !== null) return;
    this.writeTimer = window.setTimeout(() => {
      this.writeTimer = null;
      this.flush();
    }, WRITE_DEBOUNCE_MS);
  }

  private flush(): void {
    if (this.writeTimer !== null) {
      window.clearTimeout(this.writeTimer);
      this.writeTimer = null;
    }
    const p = this.pendingWrite;
    if (!p) return;
    this.pendingWrite = null;
    const now = performance.now();
    if (now - this.lastHoverWrite < 40) return;
    this.lastHoverWrite = now;
    this.opts.onCommit(p);
  }

  private cancelPending(): void {
    if (this.writeTimer !== null) {
      window.clearTimeout(this.writeTimer);
      this.writeTimer = null;
    }
    this.pendingWrite = null;
  }

  destroy(): void {
    this.container.removeEventListener('pointerdown', this.boundDown);
    this.container.removeEventListener('pointermove', this.boundMove);
    this.container.removeEventListener('pointerup', this.boundUp);
    this.container.removeEventListener('pointercancel', this.boundUp);
    this.container.removeEventListener('pointerleave', this.boundLeave);
    this.cancelPending();
    if (this.hoverRaf) cancelAnimationFrame(this.hoverRaf);
  }
}

/** 供 mapController.unproject 复用的坐标反投影（避免循环导入）。 */
export function unprojectToWgs84(displayCrs: string, lat: number, lng: number): LatLng {
  return displayCrs === 'gcj02' ? gcj02ToWgs84(lat, lng) : { lat, lng };
}
