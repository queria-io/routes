import { type SnappedPoint, sameRoad } from "./matrix.js";
import { localOf, search, tileOf } from "./search.js";
import { type LngLat, snap, type Start } from "./snap.js";
import type { Network } from "./source.js";

export interface RouteOptions {
  /** The origin, the stops in order, and the destination */
  points: readonly LngLat[];
  /** Each leg's search stops at this many minutes; a leg farther than that is not found */
  maxMinutes: number;
}

/** The fastest way between two consecutive points */
export interface Leg {
  minutes: number;
  /** Length along the road (m) */
  distance: number;
  /** The road from the snapped origin to the snapped destination of the leg */
  coordinates: [lng: number, lat: number][];
}

export interface Route {
  /** legs[i]: from points[i] to points[i + 1], undefined when not found within maxMinutes */
  legs: (Leg | undefined)[];
  /** The points snapped to the road, undefined when there is no road near one */
  points: (SnappedPoint | undefined)[];
}

const E7 = 1e-7;
const EARTH_RADIUS_M = 6_371_000;

/** Great-circle distance (m) */
const meters = ([x1, y1]: [number, number], [x2, y2]: [number, number]) => {
  const r = Math.PI / 180;
  const a = Math.sin(((y2 - y1) * r) / 2) ** 2 + Math.cos(y1 * r) * Math.cos(y2 * r) * Math.sin(((x2 - x1) * r) / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.sqrt(a));
};

const lengthOf = (line: [number, number][]) => line.slice(1).reduce((sum, p, i) => sum + meters(line[i], p), 0);

/** Drops a point that repeats the one before it, keeping at least two points so that it stays a line */
const dedupe = (line: [number, number][]) => {
  const kept = line.filter((p, i) => i === 0 || p[0] !== line[i - 1][0] || p[1] !== line[i - 1][1]);
  return kept.length === 1 ? [kept[0], kept[0]] : kept;
};

async function leg(network: Network, a: Start, b: Start, maxMinutes: number): Promise<Leg | undefined> {
  const along = sameRoad(a, b);
  // Where the search meets the destination's road: node key → minutes from there to the point
  const entries = b.origins;
  let best = along;
  let last: number | undefined;
  const reached = await search(network, a.origins, Math.min(maxMinutes, along), "out", {
    parents: true,
    onSettle: (key, t) => {
      const add = entries.get(key);
      if (add !== undefined && t + add < best) [best, last] = [t + add, key];
      return best <= t;
    },
  });
  if (best > maxMinutes) return undefined;
  if (last === undefined) {
    const coordinates = dedupe([a.point, b.point]);
    return { minutes: best, distance: lengthOf(coordinates), coordinates };
  }
  const keys: number[] = [];
  for (let k = last; !Number.isNaN(k); k = reached.parents?.get(tileOf(k))?.[localOf(k)] ?? NaN) keys.push(k);
  const nodes: [number, number][] = [];
  for (const k of keys.reverse()) {
    const tile = await network.nodes(tileOf(k));
    if (!tile) throw new Error(`node tile ${tileOf(k)} is missing`);
    nodes.push([tile.lon[localOf(k)] * E7, tile.lat[localOf(k)] * E7]);
  }
  const coordinates = dedupe([a.point, ...nodes, b.point]);
  return { minutes: best, distance: lengthOf(coordinates), coordinates };
}

/**
 * The fastest route through the points in order, one leg between each two consecutive points.
 * Points are snapped to the nearest road as for an isochrone, and each leg is one search from
 * its origin that stops when it reaches its destination
 */
export async function route(network: Network, { points, maxMinutes }: RouteOptions): Promise<Route> {
  // A stop is left on the road it is snapped to going out, and reached on the road it is snapped to coming in
  const out: (Start | undefined)[] = [];
  const into: (Start | undefined)[] = [];
  for (const [i, p] of points.entries()) {
    out.push(i < points.length - 1 ? await snap(network, p, "out") : undefined);
    into.push(i > 0 ? await snap(network, p, "in") : undefined);
  }
  const legs: (Leg | undefined)[] = [];
  for (let i = 0; i + 1 < points.length; i++) {
    const [a, b] = [out[i], into[i + 1]];
    legs.push(a && b ? await leg(network, a, b, maxMinutes) : undefined);
  }
  return {
    legs,
    points: points.map((_, i) => {
      const s = out[i] ?? into[i];
      return s && { lng: s.point[0], lat: s.point[1], distance: s.distance };
    }),
  };
}
