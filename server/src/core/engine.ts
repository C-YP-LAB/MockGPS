/**
 * 自调度 tick 循环。
 *
 * 为什么不用 setInterval：setInterval 在高负载下会堆积回调，且无法补偿漂移。
 * 这里每次用 process.hrtime.bigint() 算真实 dt，再自调度下一次 setTimeout，
 * 从而时间轴推进严格等于真实流逝时间；空闲时可 unref 让进程自由退出。
 */

import { config } from '../config.ts';

type TickFn = (dtSec: number, nowMs: number) => boolean;

export class Ticker {
  private timer: NodeJS.Timeout | null = null;
  private last = 0n;
  private readonly intervalMs: number;
  private readonly fn: TickFn;
  private running = false;
  /** 空闲自停阈值：连续这么久无事可做就停表 */
  private idleSince = 0;
  private readonly idleStopMs = 30_000;

  constructor(fn: TickFn, hz: number = config.tickHz) {
    this.fn = fn;
    this.intervalMs = 1000 / Math.max(1, Math.min(60, hz));
  }

  get active(): boolean {
    return this.running;
  }

  /** 唤醒循环（幂等）。外部有新的写入/订阅时调用。 */
  wake(): void {
    this.idleSince = 0;
    if (this.running) return;
    this.running = true;
    this.last = process.hrtime.bigint();
    this.schedule();
  }

  private schedule(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => this.run(), this.intervalMs);
    // 不阻止进程退出
    this.timer.unref?.();
  }

  private run(): void {
    if (!this.running) return;
    const now = process.hrtime.bigint();
    const dtSec = Number(now - this.last) / 1e9;
    this.last = now;

    // dt 异常（如系统挂起）时钳制，避免轨迹瞬间跳到底
    const safeDt = Math.min(Math.max(dtSec, 0), 0.5);

    let busy = false;
    try {
      busy = this.fn(safeDt, Date.now());
    } catch (err) {
      console.error('[ticker] tick 抛出异常', err);
    }

    if (busy) {
      this.idleSince = 0;
    } else {
      if (this.idleSince === 0) this.idleSince = Date.now();
      else if (Date.now() - this.idleSince > this.idleStopMs) {
        this.running = false;
        if (this.timer) clearTimeout(this.timer);
        this.timer = null;
        return;
      }
    }
    this.schedule();
  }

  stop(): void {
    this.running = false;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }
}
