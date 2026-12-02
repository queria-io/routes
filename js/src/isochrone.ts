import { type Direction, headKey, localOf, nodeKey, type Reached, reachedCount, search, tileOf } from "./search.js";
import { type Network, tileAt } from "./source.js";
import type { NodeTile } from "./tiles.js";

export interface LngLat {
  lng: number;
  lat: number;
}

export type Cell = readonly [cx: number, cy: number];

export interface IsochroneOptions {
  center: LngLat;
  minutes: number;
  /** Size of a cell in degrees */
  deg: number;
  /** `in` (default): the area from which the center is reached. `out`: the area reached from it */
  direction?: Direction;
}

/** A start must reach this many nodes, so that an isolated piece of road is not used */
const MIN_REACH_NODES = 30;
/** Nearest arcs tried as a start */
const START_CANDIDATES = 20;
/** Arcs are looked for within this distance of the center (m) */
const START_RADIUS_M = 1000;

const E7 = 1e-7;

/** Zoom-12 tiles of a box around a point */
function tilesAround({ lng, lat }: LngLat, radiusM: number): number[] {
  const dLat = radiusM / 110_574;
  const dLng = radiusM / (111_320 * Math.cos((lat * Math.PI) / 180));
  const corners = [-1, 1].flatMap((sy) => [-1, 1].map((sx) => tileAt(lng + sx * dLng, lat + sy * dLat)));
  return [...new Set(corners)];
}

/** A start: the snapped point, its origins, and the ends of its arcs that the search leaves from */
interface Start {
  origins: Map<number, number>;
  point: [lng: number, lat: number];
  /** End of an arc and the minutes between it and the point */
  ends: [lng: number, lat: number, minutes: number][];
}

/**
 * Starting points: the center snapped to each of the nearest arcs that allow a start. An arc
 * v → h of w minutes with the snapped point at fraction f is entered at h after (1 - f) w
 * going out, and left from v after f w coming in. The two arcs of a two-way road are one
 * candidate
 */
async function starts(network: Network, center: LngLat, direction: Direction): Promise<Start[]> {
  const tiles = tilesAround(center, START_RADIUS_M);
  const coords = new Map<number, NodeTile>();
  await Promise.all(
    tiles.map(async (t) => {
      const n = await network.nodes(t);
      if (n) coords.set(t, n);
    }),
  );
  const kx = 111_320 * Math.cos((center.lat * Math.PI) / 180);
  const ky = 110_574;
  const lngLat = (key: number): [number, number] | undefined => {
    const n = coords.get(tileOf(key));
    if (!n) return undefined;
    const i = localOf(key);
    return [n.lon[i] * E7, n.lat[i] * E7];
  };
  const xy = ([lng, lat]: [number, number]): [number, number] => [(lng - center.lng) * kx, (lat - center.lat) * ky];
  const found: { d: number; pair: string; v: number; h: number; w: number; f: number; a: [number, number]; b: [number, number] }[] = [];
  for (const tile of tiles) {
    const g = await network.profile(tile);
    if (!g) continue;
    const s = g.out;
    for (let v = 0; v < g.n; v++) {
      const kv = nodeKey(tile, v);
      const a = lngLat(kv);
      if (!a) continue;
      const [ax, ay] = xy(a);
      for (let p = s.first[v]; p < s.first[v + 1]; p++) {
        if (!(s.attr[p] & 1)) continue;
        const kh = headKey(g, tile, s, p);
        const b = lngLat(kh);
        if (!b) continue;
        const [bx, by] = xy(b);
        const [dx, dy] = [bx - ax, by - ay];
        const len2 = dx * dx + dy * dy;
        const f = len2 > 0 ? Math.min(1, Math.max(0, -(ax * dx + ay * dy) / len2)) : 0;
        const d = Math.hypot(ax + dx * f, ay + dy * f);
        found.push({ d, pair: kv < kh ? `${kv}:${kh}` : `${kh}:${kv}`, v: kv, h: kh, w: s.time[p] / 600, f, a, b });
      }
    }
  }
  found.sort((x, y) => x.d - y.d);
  const byPair = new Map<string, Start>();
  for (const { pair, v, h, w, f, a, b } of found) {
    if (!byPair.has(pair)) {
      if (byPair.size >= START_CANDIDATES) continue;
      byPair.set(pair, { origins: new Map(), point: [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f], ends: [] });
    }
    const start = byPair.get(pair)!;
    const [key, t, end] = direction === "out" ? [h, (1 - f) * w, b] : [v, f * w, a];
    if (t < (start.origins.get(key) ?? Infinity)) {
      start.origins.set(key, t);
      start.ends.push([end[0], end[1], t]);
    }
  }
  return [...byPair.values()];
}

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
  const candidates = await starts(network, center, direction);
  if (candidates.length === 0) return [];
  let start = candidates[0];
  for (const c of candidates) {
    if (reachedCount(await search(network, c.origins, Infinity, direction, MIN_REACH_NODES)) >= MIN_REACH_NODES) {
      start = c;
      break;
    }
  }
  return cells(network, await search(network, start.origins, minutes, direction), deg, start);
}
