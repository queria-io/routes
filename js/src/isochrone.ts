import { type Direction, headKey, localOf, type Reached, search, tileOf } from "./search.js";
import { type LngLat, snap, type Start } from "./snap.js";
import type { Network } from "./source.js";
import type { NodeTile } from "./tiles.js";

export type { LngLat };

export type Cell = readonly [cx: number, cy: number];

export interface IsochroneOptions {
  center: LngLat;
  minutes: number;
  /** Size of a cell in degrees */
  deg: number;
  /** `in` (default): the area from which the center is reached. `out`: the area reached from it */
  direction?: Direction;
}

const E7 = 1e-7;

/** Cells that the reached roads pass through, including the reached part of roads cut by the limit */
async function cells(network: Network, r: Reached, deg: number, start: Start): Promise<Cell[]> {
  const reachedTiles = [...r.minutes].filter(([, m]) => m.some((t) => t <= r.limit)).map(([t]) => t);
  const coords = new Map<number, NodeTile>();
  const need = async (tile: number) => {
    if (coords.has(tile)) return;
    const n = await network.nodes(tile);
    if (n) coords.set(tile, n);
  };
  await Promise.all(reachedTiles.map(need));
  const keys = new Set<number>();
  const mark = (lon: number, lat: number) => keys.add(Math.floor(lon / deg) * 1_000_000 + Math.floor(lat / deg));
  const step = deg / 4;
  /** Mark the cells along a → b, up to the given fraction of the way */
  const line = (ax: number, ay: number, bx: number, by: number, ratio: number) => {
    const [dx, dy] = [(bx - ax) * ratio, (by - ay) * ratio];
    const steps = Math.ceil(Math.hypot(dx, dy) / step);
    for (let i = 1; i <= steps; i++) mark(ax + (dx * i) / steps, ay + (dy * i) / steps);
  };
  // The road between the snapped point and the ends of its arcs, as far as the limit reaches
  mark(...start.point);
  for (const [lng, lat, t] of start.ends) line(...start.point, lng, lat, t > 0 ? Math.min(1, r.limit / t) : 1);
  for (const tile of reachedTiles) {
    const g = r.graphs.get(tile)!;
    const m = r.minutes.get(tile)!;
    const s = g[r.direction];
    const n = coords.get(tile);
    if (!n) continue;
    for (let v = 0; v < g.n; v++) {
      const t = m[v];
      if (!(t <= r.limit)) continue;
      const [ax, ay] = [n.lon[v] * E7, n.lat[v] * E7];
      mark(ax, ay);
      for (let p = s.first[v]; p < s.first[v + 1]; p++) {
        const k = headKey(g, tile, s, p);
        if (!coords.has(tileOf(k))) await need(tileOf(k));
        const nb = coords.get(tileOf(k));
        if (!nb) continue;
        const w = s.time[p] / 600;
        line(ax, ay, nb.lon[localOf(k)] * E7, nb.lat[localOf(k)] * E7, w > 0 ? Math.min(1, (r.limit - t) / w) : 1);
      }
    }
  }
  return [...keys].map((key): Cell => {
    const cx = Math.round(key / 1_000_000);
    return [cx, key - cx * 1_000_000];
  });
}

/** The area from which the center is reached within `minutes` (or reached from it), as cells */
export async function isochrone(network: Network, options: IsochroneOptions): Promise<Cell[]> {
  const { center, minutes, deg, direction = "in" } = options;
  const start = await snap(network, center, direction);
  if (!start) return [];
  return cells(network, await search(network, start.origins, minutes, direction), deg, start);
}
