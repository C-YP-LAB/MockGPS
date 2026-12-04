/** MapController 的容器引用：组件之间共享同一个 Leaflet 实例。 */
import type { MapController } from '../map/mapController.ts';

export const mapRef: { current: MapController | null } = { current: null };
