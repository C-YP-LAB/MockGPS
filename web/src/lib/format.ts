/** 小工具：格式化秒数、距离、速度、坐标。 */

export function fmtDuration(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return '--:--';
  const s = Math.round(sec);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = s % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(ss).padStart(2, '0')}`;
  return `${String(m).padStart(2, '0')}:${String(ss).padStart(2, '0')}`;
}

export function fmtDistance(m: number): string {
  if (!Number.isFinite(m)) return '--';
  if (m < 1000) return `${m.toFixed(0)} m`;
  return `${(m / 1000).toFixed(m < 10000 ? 2 : 1)} km`;
}

export function fmtSpeed(mps: number, unit: 'mps' | 'kmh' = 'kmh'): string {
  if (!Number.isFinite(mps)) return '--';
  return unit === 'kmh' ? `${(mps * 3.6).toFixed(1)} km/h` : `${mps.toFixed(2)} m/s`;
}

export function fmtCoord(v: number, digits = 6): string {
  return Number.isFinite(v) ? v.toFixed(digits) : '--';
}

export function fmtAgo(ts: number): string {
  if (!ts) return '--';
  const d = Date.now() - ts;
  if (d < 900) return '刚刚';
  if (d < 60_000) return `${Math.floor(d / 1000)} 秒前`;
  if (d < 3_600_000) return `${Math.floor(d / 60_000)} 分钟前`;
  return new Date(ts).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
}

export function fmtBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}
