import { localOf, type Reached, search, tileOf } from "./search.js";
import { type LngLat, snap, type Start } from "./snap.js";
import { type Network, tileAt } from "./source.js";

export interface MatrixOptions {
  sources: readonly LngLat[];
  targets: readonly LngLat[];
  /** Searches stop at this many minutes; a pair farther apart is not reached */
  maxMinutes: number;
}

/** A point snapped to the road, or undefined when there is no road near it */
export interface SnappedPoint {
  lng: number;
  lat: number;
  /** Straight-line distance between the point given and the snapped point (m) */
  distance: number;
}

export interface Matrix {
  /** minutes[i][j]: from source i to target j, null when not reached within maxMinutes */
  minutes: (number | null)[][];
  /** distances[i][j]: length along the road of the fastest way (m), null where minutes is null */
  distances: (number | null)[][];
  sources: (SnappedPoint | undefined)[];
  targets: (SnappedPoint | undefined)[];
}

const E7 = 1e-7;
const EARTH_RADIUS_M = 6_371_000;

/** Great-circle distance (m) */
export const meters = ([x1, y1]: [number, number], [x2, y2]: [number, number]) => {
  const r = Math.PI / 180;
  const a = Math.sin(((y2 - y1) * r) / 2) ** 2 + Math.cos(y1 * r) * Math.cos(y2 * r) * Math.sin(((x2 - x1) * r) / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.sqrt(a));
};

/**
 * Length along the road (m) from the start of a search to each node it reached, following the
 * parents back. Lengths found are kept, so that the paths to many points share the work
 */
function lengths(network: Network, r: Reached, start: Start) {
  const known = new Map<number, number>();
  const coords = (k: number) => nodeAt(network, k);
  return async (key: number): Promise<number> => {
    const path: number[] = [];
    let k = key;
    while (!known.has(k)) {
      path.push(k);
      const parent = r.parents?.get(tileOf(k))?.[localOf(k)] ?? NaN;
      if (Number.isNaN(parent)) break;
      k = parent;
    }
    // The first node of the path is an origin: the length from the point snapped
    let [at, sum] = known.has(k) ? [await coords(k), known.get(k) ?? 0] : [start.point, 0];
    for (const p of path.reverse()) {
      const c = await coords(p);
      sum += meters(at, c);
      known.set(p, sum);
      at = c;
    }
    return known.get(key) ?? sum;
  };
}

/** Coordinates of a node */
async function nodeAt(network: Network, k: number): Promise<[number, number]> {
  const tile = await network.nodes(tileOf(k));
  if (!tile) throw new Error(`could not read the nodes of tile ${tileOf(k)}`);
  return [tile.lon[localOf(k)] * E7, tile.lat[localOf(k)] * E7];
}

const snapped = (s: Start | undefined): SnappedPoint | undefined =>
  s && { lng: s.point[0], lat: s.point[1], distance: s.distance };

/** Minutes along the road when both points are on the same road and the source is before the target */
export function sameRoad(from: Start, to: Start): number {
  let best = Infinity;
  for (const a of from.arcs)
    for (const b of to.arcs)
      if (a.v === b.v && a.h === b.h && b.f >= a.f) best = Math.min(best, (b.f - a.f) * a.w);
  return best;
}

/**
 * Travel minutes from each source to each target. Both are snapped to the nearest road, as for
 * an isochrone. One search runs from each point of the smaller side (out of a source, or into a
 * target), one at a time, and stops when every point of the other side is settled
 */
export async function matrix(network: Network, { sources, targets, maxMinutes }: MatrixOptions): Promise<Matrix> {
  // One point at a time: snapping looks at every arc of the tiles around the point
  const S: (Start | undefined)[] = [];
  for (const p of sources) S.push(await snap(network, p, "out"));
  const T: (Start | undefined)[] = [];
  for (const p of targets) T.push(await snap(network, p, "in"));
  const forward = S.length <= T.length;
  const [from, to] = forward ? [S, T] : [T, S];
  // Where the search meets a point of the other side: node key → [point, minutes between them]
  const entries = new Map<number, [number, number][]>();
  to.forEach((p, j) => {
    for (const [key, t] of p?.origins ?? []) entries.set(key, [...(entries.get(key) ?? []), [j, t]]);
  });
  // Neighboring points one after another (tile IDs follow a Hilbert curve), so that they share the tiles kept
  const order = from.map((_, i) => i);
  const tileOfPoint = from.map((a) => (a ? tileAt(...a.point) : -1));
  order.sort((x, y) => tileOfPoint[x] - tileOfPoint[y]);
  const rows: number[][] = Array.from({ length: from.length });
  const lengthRows: number[][] = Array.from({ length: from.length });
  for (const i of order) {
    const a = from[i];
    const est = to.map((b) => (a && b ? (forward ? sameRoad(a, b) : sameRoad(b, a)) : Infinity));
    rows[i] = est;
    // Two points on the same road: the length between them along it
    lengthRows[i] = to.map((b, j) => (a && b && est[j] < Infinity ? meters(a.point, b.point) : Infinity));
    if (!a) continue;
    /** The node where the search met each point of the other side, when it was the fastest way */
    const via = to.map((): number | undefined => undefined);
    // Stop once every point of the other side is reached and the search is past all of them.
    // `latest` is the largest estimate seen, never below the final minutes of any point
    let unreached = to.filter((b, j) => b && est[j] === Infinity).length;
    let latest = Math.max(0, ...est.filter((t) => t < Infinity));
    const reached = await search(network, a.origins, maxMinutes, forward ? "out" : "in", {
      parents: true,
      onSettle: (key, t) => {
        for (const [j, add] of entries.get(key) ?? []) {
          if (est[j] === Infinity) unreached--;
          if (t + add < est[j]) [est[j], via[j]] = [t + add, key];
          latest = Math.max(latest, est[j]);
        }
        return unreached === 0 && latest <= t;
      },
    });
    const lengthTo = lengths(network, reached, a);
    for (const [j, key] of via.entries()) {
      const b = to[j];
      if (key === undefined || !b || est[j] > maxMinutes) continue;
      lengthRows[i][j] = (await lengthTo(key)) + meters(await nodeAt(network, key), b.point);
    }
  }
  const at = (i: number, j: number) => (forward ? rows[i][j] : rows[j][i]);
  const found = (i: number, j: number) => at(i, j) <= maxMinutes && at(i, j) < Infinity;
  const lengthAt = (i: number, j: number) => (forward ? lengthRows[i][j] : lengthRows[j][i]);
  return {
    minutes: S.map((_, i) => T.map((_, j) => (found(i, j) ? at(i, j) : null))),
    distances: S.map((_, i) => T.map((_, j) => (found(i, j) ? lengthAt(i, j) : null))),
    sources: S.map(snapped),
    targets: T.map(snapped),
  };
}
