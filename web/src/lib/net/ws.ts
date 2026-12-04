/**
 * WebSocket 客户端：带指数退避重连 + 心跳。
 * 消息只写入 live 单例（或回调），不进入组件状态。
 */

import { live } from '../state/live.ts';

export interface WsMessage {
  type: 'hello' | 'location' | 'playback' | 'devices' | 'pong' | 'error';
  data?: unknown;
  ts?: number;
}

type Handler = (msg: WsMessage) => void;

const HEARTBEAT_MS = 20_000;

export class LiveSocket {
  private ws: WebSocket | null = null;
  private coord: string;
  private device: string;
  private retry = 0;
  private timer: number | null = null;
  private heartbeat: number | null = null;
  private closedByUser = false;
  private handlers = new Set<Handler>();
  onStatus?: (connected: boolean) => void;

  constructor(coord = 'wgs84', device = 'default') {
    this.coord = coord;
    this.device = device;
  }

  connect(): void {
    this.closedByUser = false;
    this.open();
  }

  private open(): void {
    if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) return;

    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const url = `${proto}//${location.host}/api/v1/ws?coord=${this.coord}&device=${encodeURIComponent(this.device)}`;

    let ws: WebSocket;
    try {
      ws = new WebSocket(url);
    } catch {
      this.scheduleReconnect();
      return;
    }
    this.ws = ws;

    ws.onopen = () => {
      this.retry = 0;
      live.connected = true;
      this.onStatus?.(true);
      this.startHeartbeat();
    };

    ws.onmessage = (ev) => {
      let msg: WsMessage;
      try {
        msg = JSON.parse(ev.data as string) as WsMessage;
      } catch {
        return;
      }
      this.applyMessage(msg);
      for (const h of this.handlers) h(msg);
    };

    ws.onclose = () => {
      live.connected = false;
      this.onStatus?.(false);
      this.stopHeartbeat();
      this.ws = null;
      if (!this.closedByUser) this.scheduleReconnect();
    };

    ws.onerror = () => {
      /* onclose 会跟进处理 */
    };
  }

  /** 把最新帧写进 live 单例（热路径，不进响应式系统）。 */
  private applyMessage(msg: WsMessage): void {
    if (msg.type === 'location' || msg.type === 'hello') {
      const raw = msg.data as Record<string, unknown> | Record<string, unknown>[] | null;
      if (!raw) return;
      const item = Array.isArray(raw) ? (raw.find((r) => r.deviceId === this.device) ?? raw[0]) : raw;
      if (!item) return;
      this.writeLocation(item);
      return;
    }
    if (msg.type === 'playback') {
      const p = msg.data as Record<string, unknown>;
      if (!p) return;
      live.playback.status = (p.status as typeof live.playback.status) ?? 'idle';
      live.playback.routeId = (p.routeId as string | null) ?? null;
      live.playback.routeName = (p.routeName as string | null) ?? null;
      live.playback.t = Number(p.t ?? 0);
      live.playback.dir = (p.dir as 1 | -1) ?? 1;
      live.playback.loop = (p.loop as typeof live.playback.loop) ?? 'none';
      live.playback.multiplier = Number(p.multiplier ?? 1);
      live.playback.totalDuration = Number(p.totalDuration ?? 0);
      live.playback.totalDistance = Number(p.totalDistance ?? 0);
      live.playback.distance = Number(p.distance ?? 0);
      live.playback.progress = Number(p.progress ?? 0);
    }
  }

  private writeLocation(item: Record<string, unknown>): void {
    const seq = Number(item.seq ?? -1);
    // 乐观更新：本地已写入更高 seq 时忽略服务端旧帧
    if (seq >= 0 && seq < live.optimisticSeq && live.location.source === 'manual') return;
    live.location.lat = Number(item.lat);
    live.location.lng = Number(item.lng);
    live.location.heading = Number(item.heading ?? 0);
    live.location.speedMps = Number(item.speedMps ?? 0);
    live.location.seq = seq;
    live.location.ts = Number(item.ts ?? Date.now());
    live.location.source = (item.source as typeof live.location.source) ?? 'idle';
  }

  /** 本地乐观写入：立即生效（地图跟手），同时递增乐观序号。 */
  sendLocal(lat: number, lng: number, coord = this.coord): void {
    live.optimisticSeq = live.location.seq;
    live.location.lat = lat;
    live.location.lng = lng;
    live.location.source = 'manual';
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({ type: 'location', data: { lat, lng, coord } }));
    }
  }

  on(handler: Handler): () => void {
    this.handlers.add(handler);
    return () => this.handlers.delete(handler);
  }

  reconnectWith(coord: string, device: string): void {
    if (this.coord === coord && this.device === device) return;
    this.coord = coord;
    this.device = device;
    this.close();
    this.closedByUser = false;
    this.open();
  }

  private startHeartbeat(): void {
    this.stopHeartbeat();
    this.heartbeat = window.setInterval(() => {
      if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify({ type: 'ping' }));
    }, HEARTBEAT_MS);
  }

  private stopHeartbeat(): void {
    if (this.heartbeat !== null) window.clearInterval(this.heartbeat);
    this.heartbeat = null;
  }

  private scheduleReconnect(): void {
    if (this.timer !== null) return;
    const delay = Math.min(8000, 400 * 1.7 ** this.retry);
    this.retry++;
    this.timer = window.setTimeout(() => {
      this.timer = null;
      this.open();
    }, delay);
  }

  close(): void {
    this.closedByUser = true;
    if (this.timer !== null) {
      window.clearTimeout(this.timer);
      this.timer = null;
    }
    this.stopHeartbeat();
    this.ws?.close();
    this.ws = null;
  }
}
