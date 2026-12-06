import { search } from "./search.js";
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
  sources: (SnappedPoint | undefined)[];
  targets: (SnappedPoint | undefined)[];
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
  for (const i of order) {
    const a = from[i];
    const est = to.map((b) => (a && b ? (forward ? sameRoad(a, b) : sameRoad(b, a)) : Infinity));
    rows[i] = est;
    if (!a) continue;
    // Stop once every point of the other side is reached and the search is past all of them.
    // `latest` is the largest estimate seen, never below the final minutes of any point
    let unreached = to.filter((b, j) => b && est[j] === Infinity).length;
    let latest = Math.max(0, ...est.filter((t) => t < Infinity));
    await search(network, a.origins, maxMinutes, forward ? "out" : "in", {
      onSettle: (key, t) => {
        for (const [j, add] of entries.get(key) ?? []) {
          if (est[j] === Infinity) unreached--;
          est[j] = Math.min(est[j], t + add);
          latest = Math.max(latest, est[j]);
        }
        return unreached === 0 && latest <= t;
      },
    });
  }
  const at = (i: number, j: number) => (forward ? rows[i][j] : rows[j][i]);
  return {
    minutes: S.map((_, i) => T.map((_, j) => (at(i, j) <= maxMinutes ? at(i, j) : null))),
    sources: S.map(snapped),
    targets: T.map(snapped),
  };
}
