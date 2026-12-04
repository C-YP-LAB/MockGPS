/**
 * 实时广播中枢：WebSocket + SSE。
 *
 * 两者共用同一个帧（快照语义），保证不同客户端读到完全一致的数据。
 * 背压策略：帧是幂等快照，发新即弃旧 —— 缓冲超阈值时直接跳过本帧，
 * 绝不排队，因此一个慢客户端不会拖慢其他订阅者。
 */

import type { ServerResponse } from 'node:http';
import type { WebSocket } from 'ws';

const MAX_BUFFERED = 256 * 1024;
const WS_PING_MS = 30_000;

type AliveSocket = WebSocket & { __alive?: boolean };

export class Hub {
  private readonly wsSubs = new Set<AliveSocket>();
  private readonly sseSubs = new Set<ServerResponse>();
  private pingTimer: NodeJS.Timeout | null = null;

  get wsCount(): number {
    return this.wsSubs.size;
  }
  get sseCount(): number {
    return this.sseSubs.size;
  }
  get total(): number {
    return this.wsSubs.size + this.sseSubs.size;
  }

  addWs(ws: WebSocket): void {
    const s = ws as AliveSocket;
    s.__alive = true;
    this.wsSubs.add(s);
    this.ensurePing();

    ws.on('close', () => this.dropWs(s));
    ws.on('error', () => this.dropWs(s));
    ws.on('pong', () => {
      s.__alive = true;
    });
  }

  private dropWs(s: AliveSocket): void {
    this.wsSubs.delete(s);
    this.maybeStopPing();
  }

  addSse(res: ServerResponse): void {
    this.sseSubs.add(res);
    const cleanup = (): void => {
      this.sseSubs.delete(res);
    };
    res.on('close', cleanup);
    res.on('error', cleanup);
  }

  /** 广播一帧完整 JSON 文本（`{type,data}`）。返回成功送达的订阅者数。 */
  broadcast(frame: string, event = 'location'): number {
    let sent = 0;

    for (const ws of this.wsSubs) {
      if (ws.readyState !== ws.OPEN) {
        this.dropWs(ws);
        continue;
      }
      if (ws.bufferedAmount > MAX_BUFFERED) continue;
      try {
        ws.send(frame);
        sent++;
      } catch {
        this.dropWs(ws);
      }
    }

    const sseFrame = `event: ${event}\ndata: ${frame}\n\n`;
    for (const res of this.sseSubs) {
      if (res.writableEnded || res.destroyed) {
        this.sseSubs.delete(res);
        continue;
      }
      if (res.writableLength > MAX_BUFFERED) continue;
      try {
        res.write(sseFrame);
        sent++;
      } catch {
        this.sseSubs.delete(res);
      }
    }

    return sent;
  }

  private ensurePing(): void {
    if (this.pingTimer) return;
    this.pingTimer = setInterval(() => {
      for (const ws of this.wsSubs) {
        if (ws.__alive === false) {
          try {
            ws.terminate();
          } catch {
            /* ignore */
          }
          this.dropWs(ws);
          continue;
        }
        ws.__alive = false;
        try {
          ws.ping();
        } catch {
          this.dropWs(ws);
        }
      }
      this.maybeStopPing();
    }, WS_PING_MS);
    this.pingTimer.unref?.();
  }

  private maybeStopPing(): void {
    if (this.wsSubs.size === 0 && this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
  }

  closeAll(): void {
    for (const ws of this.wsSubs) {
      try {
        ws.close(1001, 'server shutting down');
      } catch {
        /* ignore */
      }
    }
    this.wsSubs.clear();
    for (const res of this.sseSubs) {
      try {
        res.end();
      } catch {
        /* ignore */
      }
    }
    this.sseSubs.clear();
    this.maybeStopPing();
  }
}
