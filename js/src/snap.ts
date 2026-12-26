import { arcIndex, GRID } from "./arc-index.js";
import { type Direction, headKey, localOf, nodeKey, reachedCount, search, tileOf } from "./search.js";
import { type Network, tileAt } from "./source.js";
import { type NodeTile, type ProfileTile, sectionOf } from "./tiles.js";

export interface LngLat {
  lng: number;
  lat: number;
}

/** A start must reach this many nodes, so that an isolated piece of road is not used */
const MIN_REACH_NODES = 30;
/** Nearest arcs tried as a start */
const START_CANDIDATES = 20;
/** Arcs are looked for within this distance of the center (m) */
const START_RADIUS_M = 1000;
/** Distances looked at in turn, up to START_RADIUS_M */
const SEARCH_RADII_M = [150, START_RADIUS_M];

const E7 = 1e-7;

/** Zoom-12 tiles of a box around a point */
function tilesAround({ lng, lat }: LngLat, radiusM: number): number[] {
  const dLat = radiusM / 110_574;
  const dLng = radiusM / (111_320 * Math.cos((lat * Math.PI) / 180));
  const corners = [-1, 1].flatMap((sy) => [-1, 1].map((sx) => tileAt(lng + sx * dLng, lat + sy * dLat)));
  return [...new Set(corners)];
}

/** An arc v → h of w minutes, with the snapped point at fraction f of the way */
export interface SnappedArc {
  v: number;
  h: number;
  w: number;
  f: number;
}

/** A start: the snapped point, its origins, and the ends of its arcs that the search leaves from */
export interface Start {
  /** Node keys and the minutes between them and the point, in the direction of the search */
  origins: Map<number, number>;
  point: [lng: number, lat: number];
  /** Straight-line distance between the point given and the snapped point (m) */
  distance: number;
  /** End of an arc and the minutes between it and the point */
  ends: [lng: number, lat: number, minutes: number][];
  /** The arcs of the road the point is snapped to (both ways for a two-way road) */
  arcs: SnappedArc[];
}

/**
 * Starting points: the center snapped to each of the nearest arcs that allow a start. An arc
 * v → h of w minutes with the snapped point at fraction f is entered at h after (1 - f) w
 * going out, and left from v after f w coming in. A point at the very start (going out) or end
 * (coming in) of the arc is on that node too. The two arcs of a two-way road are one candidate
 */
async function starts(network: Network, center: LngLat, direction: Direction): Promise<Start[]> {
  const tiles = tilesAround(center, START_RADIUS_M);
  const coords = new Map<number, NodeTile>();
  const graphs = new Map<number, ProfileTile>();
  // The two archives are read together: waiting for the nodes first would take twice as long
  const read = async (t: number) => {
    const [n, g] = await Promise.all([network.nodes(t), network.profile(t)]);
    if (n) coords.set(t, n);
    if (g) graphs.set(t, g);
  };
  await Promise.all(tiles.map(read));
  const near = new Set(tiles);
  const kx = 111_320 * Math.cos((center.lat * Math.PI) / 180);
  const ky = 110_574;
  const lngLat = (key: number): [number, number] | undefined => {
    const n = coords.get(tileOf(key));
    if (!n) return undefined;
    const i = localOf(key);
    return [n.lon[i] * E7, n.lat[i] * E7];
  };
  type Found = { d: number; pair: string; v: number; h: number; w: number; f: number; a: [number, number]; b: [number, number] };
  let found: Found[] = [];
  // Look near the point first: when enough roads are that near, the nearest are among them
  for (const radius of SEARCH_RADII_M) {
    found = [];
    for (const tile of tiles) {
      const g = graphs.get(tile);
      const n = coords.get(tile);
      if (!g || !n) continue;
      // The out arcs v → h, or the in arcs read as h ← v when the tile was read without the out arcs
      const reversed = !g.out;
      const s = g.out ?? sectionOf(g, "in");
      const index = await arcIndex(network, tile, g);
      const [c0, c1, r0, r1] = index.cells(center.lng - radius / kx, center.lat - radius / ky, center.lng + radius / kx, center.lat + radius / ky);
      const seen = new Set<number>();
      for (let r = r0; r <= r1; r++) {
        for (let c = c0; c <= c1; c++) {
          const cell = r * GRID + c;
          for (let i = index.first[cell]; i < index.first[cell + 1]; i++) {
            const [v, p] = [index.v[i], index.p[i]];
            if (seen.has(p)) continue;
            seen.add(p);
            const ax = (n.lon[v] * E7 - center.lng) * kx;
            const ay = (n.lat[v] * E7 - center.lat) * ky;
            const kv = nodeKey(tile, v);
            const kh = headKey(g, tile, s, p);
            // A long road can end in a tile farther away. That tile holds the road's arc the other way
            if (near.has(tile) && !tiles.includes(tileOf(kh))) {
              tiles.push(tileOf(kh));
              await read(tileOf(kh));
            }
            // Of the tiles farther away, only the roads to the tiles near are read whole, both ways
            if (!near.has(tile) && !near.has(tileOf(kh))) continue;
            const b = lngLat(kh);
            if (!b) continue;
            const a: [number, number] = [n.lon[v] * E7, n.lat[v] * E7];
            const [bx, by] = [(b[0] - center.lng) * kx, (b[1] - center.lat) * ky];
            const [dx, dy] = [bx - ax, by - ay];
            const len2 = dx * dx + dy * dy;
            const f = len2 > 0 ? Math.min(1, Math.max(0, -(ax * dx + ay * dy) / len2)) : 0;
            const d = Math.hypot(ax + dx * f, ay + dy * f);
            if (d > radius) continue;
            const pair = kv < kh ? `${kv}:${kh}` : `${kh}:${kv}`;
            const w = s.time[p] / 600;
            found.push(reversed ? { d, pair, v: kh, h: kv, w, f: 1 - f, a: b, b: a } : { d, pair, v: kv, h: kh, w, f, a, b });
          }
        }
      }
    }
    if (new Set(found.map((x) => x.pair)).size >= START_CANDIDATES) break;
  }
  found.sort((x, y) => x.d - y.d);
  const byPair = new Map<string, Start>();
  for (const { d, pair, v, h, w, f, a, b } of found) {
    if (!byPair.has(pair)) {
      if (byPair.size >= START_CANDIDATES) continue;
      const point: [number, number] = [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f];
      byPair.set(pair, { origins: new Map(), point, distance: d, ends: [], arcs: [] });
    }
    const start = byPair.get(pair)!;
    start.arcs.push({ v, h, w, f });
    const out = direction === "out";
    const ways: [number, number, [number, number]][] = [out ? [h, (1 - f) * w, b] : [v, f * w, a]];
    // At the very end of a road the point is on the node, where the other roads can be taken too
    if (f === (out ? 0 : 1)) ways.push(out ? [v, 0, a] : [h, 0, b]);
    for (const [key, t, end] of ways) {
      if (t >= (start.origins.get(key) ?? Infinity)) continue;
      start.origins.set(key, t);
      start.ends.push([end[0], end[1], t]);
    }
  }
  return [...byPair.values()];
}

/**
 * The point snapped to the nearest road that is not an isolated piece: one from which (`out`)
 * or to which (`in`) a search reaches enough nodes. On a network keeping only the arcs of the other
 * direction, the reach is looked at that way. Undefined when there is no road near it
 */
export async function snap(network: Network, center: LngLat, direction: Direction): Promise<Start | undefined> {
  const candidates = await starts(network, center, direction);
  for (const c of candidates) {
    // A network keeping only the arcs of the other direction looks at the reach that way instead
    const [first] = c.origins.keys();
    const g = first === undefined ? undefined : await network.profile(tileOf(first));
    const way: Direction = !g || g[direction] ? direction : direction === "out" ? "in" : "out";
    const origins = way === direction ? c.origins : new Map(c.arcs.map((a) => [way === "out" ? a.h : a.v, 0]));
    if (reachedCount(await search(network, origins, Infinity, way, { maxNodes: MIN_REACH_NODES })) >= MIN_REACH_NODES) return c;
  }
  return candidates[0];
}
