/**
 * 地图选点的跨组件通道。
 *
 * 为什么用模块级单例而不是 Svelte context：
 *  - 触发方是 MapView（Leaflet 事件），消费方是 NavPanel（左侧面板），
 *    两者在组件树上是兄弟，走 context 需要共同的祖先中转。
 *  - 这只是一个低频的「用户点了一下地图」事件，不涉及热路径，
 *    用最简单的可订阅单例即可，不需要引入 store 库。
 */

export type PickTarget = 'from' | 'to';

type Listener = (target: PickTarget, lat: number, lng: number) => void;

const listeners = new Set<Listener>();

/** 当前是否处于「等待用户点地图」的状态；null = 不拦截地图点击 */
let pending: PickTarget | null = null;

export const mapPicker = {
  /** 请求用户在地图上点选一个端点 */
  request(target: PickTarget): void {
    pending = target;
    notifyState();
  },

  /** 取消等待（用户按 Esc 或再次点按钮） */
  cancel(): void {
    pending = null;
    notifyState();
  },

  /** MapView 在地图被点击时调用；返回 true 表示这次点击已被选点消费 */
  consume(lat: number, lng: number): boolean {
    if (!pending) return false;
    const target = pending;
    pending = null;
    notifyState();
    for (const l of listeners) l(target, lat, lng);
    return true;
  },

  /** 当前等待中的目标（供 UI 高亮对应按钮） */
  get target(): PickTarget | null {
    return pending;
  },

  /** 订阅「用户点选了地图」。返回取消订阅函数。 */
  onChange(fn: Listener): () => void {
    listeners.add(fn);
    return () => listeners.delete(fn);
  },

  // ── 供 UI 响应式显示「正在选点」的小订阅通道 ──────────────────────────
  _stateListeners: new Set<() => void>(),
};

function notifyState(): void {
  for (const fn of mapPicker._stateListeners) fn();
}

/** 让 Svelte 组件能感知 pending 变化（配合 $state 使用）。 */
export function subscribePickState(fn: () => void): () => void {
  mapPicker._stateListeners.add(fn);
  return () => mapPicker._stateListeners.delete(fn);
}
