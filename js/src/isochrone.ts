import { contour, type Grid } from "./contour.js";
import type { MultiPolygon } from "./contour.js";
import { type Direction, headKey, localOf, type Reached, search, tileOf } from "./search.js";
import { type LngLat, snap, type Start } from "./snap.js";
import type { Network } from "./source.js";
import { type NodeTile, sectionOf } from "./tiles.js";

export type { LngLat };

export interface IsochroneOptions {
  center: LngLat;
  minutes: number;
  /** `in` (default): the area from which the center is reached. `out`: the area reached from it */
  direction?: Direction;
  /** Spacing of the grid of times that the outline is drawn from (m). Default 30 */
  spacing?: number;
  /** How far from a road the area reaches, on foot at 80 m a minute (m). Default 60 */
  offRoad?: number;
}

const E7 = 1e-7;
/** Node tiles asked for ahead of the one whose roads are read. The search has read the profile tiles only */
const NODES_AHEAD = 4;
/** A failed read ahead is left to the read that needs the tile, which reads it again */
const ignore = () => {};
/** Walking speed off the road (m a minute), the same as the walk profile */
export const OFF_ROAD_SPEED = 80;

/** A piece of road a → b with the minutes at a and the minutes it takes to b */
type Visit = (ax: number, ay: number, bx: number, by: number, t: number, w: number) => void;

/**
 * Calls `visit` for each piece of the reached roads, in degrees, cut where the limit runs out. Goes
 * through the reached tiles one at a time, asking the network for each again, so that a network
 * holding few tiles (NetworkOptions.maxBytes) holds only the tiles of one place at once
 */
function roads(network: Network, r: Reached, start: Start): (visit: Visit) => Promise<void> {
  // In tile ID order, which follows a Hilbert curve, so that neighbors come one after another
  const reachedTiles = [...r.minutes]
    .filter(([, m]) => m.some((t) => t <= r.limit))
    .map(([t]) => t)
    .sort((a, b) => a - b);
  return async (visit) => {
    for (const [lng, lat, t] of start.ends) visit(...start.point, lng, lat, 0, t);
    for (const [i, tile] of reachedTiles.entries()) {
      for (const next of reachedTiles.slice(i + 1, i + 1 + NODES_AHEAD)) network.nodes(next).catch(ignore);
      const [g, n] = await Promise.all([network.profile(tile), network.nodes(tile)]);
      const m = r.minutes.get(tile);
      if (!g || !n || !m) continue;
      const coords = new Map<number, NodeTile>([[tile, n]]);
      // The neighbors' node tiles are read together, not one after another
      const others = [...new Set(g.extTile)];
      const read = await Promise.all(others.map((t) => network.nodes(t)));
      others.forEach((t, j) => {
        const nb = read[j];
        if (nb) coords.set(t, nb);
      });
      const s = sectionOf(g, r.direction);
      for (let v = 0; v < g.n; v++) {
        const t = m[v];
        if (!(t <= r.limit)) continue;
        const [ax, ay] = [n.lon[v] * E7, n.lat[v] * E7];
        for (let p = s.first[v]; p < s.first[v + 1]; p++) {
          const k = headKey(g, tile, s, p);
          const nb = coords.get(tileOf(k));
          if (nb) visit(ax, ay, nb.lon[localOf(k)] * E7, nb.lat[localOf(k)] * E7, t, s.time[p] / 600);
        }
      }
    }
  };
}

/**
 * Lays the minutes of the reached roads on a grid: each point of the grid takes the least minutes
 * of a road point near it plus the walk from there, up to about `offRoad` meters from the road
 */
async function timeGrid(forEach: (visit: Visit) => Promise<void>, limit: number, center: LngLat, spacing: number, offRoad: number): Promise<Grid> {
  const kx = 111_320 * Math.cos((center.lat * Math.PI) / 180);
  const ky = 110_574;
  /** The part of the road a → b reached within the limit */
  const reach = (t: number, wMin: number) => (wMin > 0 ? Math.min(1, (limit - t) / wMin) : 1);
  // The grid spans the reached parts only, not the far ends of the roads cut by the limit
  let [minX, minY, maxX, maxY] = [Infinity, Infinity, -Infinity, -Infinity];
  await forEach((ax, ay, bx, by, t, wMin) => {
    const ratio = reach(t, wMin);
    const [ex, ey] = [ax + (bx - ax) * ratio, ay + (by - ay) * ratio];
    minX = Math.min(minX, ax, ex);
    maxX = Math.max(maxX, ax, ex);
    minY = Math.min(minY, ay, ey);
    maxY = Math.max(maxY, ay, ey);
  });
  const margin = offRoad + 2 * spacing;
  const x0 = minX - margin / kx;
  const y0 = minY - margin / ky;
  const dx = spacing / kx;
  const dy = spacing / ky;
  const w = Math.ceil((maxX - x0) / dx + margin / spacing) + 1;
  const h = Math.ceil((maxY - y0) / dy + margin / spacing) + 1;
  let values = new Float32Array(w * h).fill(Infinity);
  // Each road point gives its minutes, plus the walk, to the nearest grid point
  await forEach((ax, ay, bx, by, t, wMin) => {
    // Only the part of the road reached within the limit
    const ratio = reach(t, wMin);
    const length = Math.hypot((bx - ax) * kx, (by - ay) * ky) * ratio;
    const steps = Math.max(1, Math.ceil(length / (spacing / 2)));
    for (let i = 0; i <= steps; i++) {
      const s = (ratio * i) / steps;
      const [fi, fj] = [(ax + (bx - ax) * s - x0) / dx, (ay + (by - ay) * s - y0) / dy];
      const [ci, cj] = [Math.round(fi), Math.round(fj)];
      const k = cj * w + ci;
      const v = t + wMin * s + (Math.hypot(ci - fi, cj - fj) * spacing) / OFF_ROAD_SPEED;
      if (v < values[k]) values[k] = v;
    }
  });
  // Then spreads to the neighbors on foot, one grid step at a time, as far as `offRoad`
  const [side, diagonal] = [spacing / OFF_ROAD_SPEED, (spacing * Math.SQRT2) / OFF_ROAD_SPEED];
  for (let n = 0; n < Math.round(offRoad / spacing); n++) {
    const prev = values;
    values = prev.slice();
    for (let j = 1; j < h - 1; j++) {
      for (let i = 1; i < w - 1; i++) {
        const k = j * w + i;
        const v = Math.min(
          prev[k - 1] + side,
          prev[k + 1] + side,
          prev[k - w] + side,
          prev[k + w] + side,
          prev[k - w - 1] + diagonal,
          prev[k - w + 1] + diagonal,
          prev[k + w - 1] + diagonal,
          prev[k + w + 1] + diagonal,
        );
        if (v < values[k]) values[k] = v;
      }
    }
  }
  return { x0, y0, dx, dy, w, h, values };
}

/**
 * Searches once up to `options.minutes` and returns a function that draws the area for any minutes
 * up to that. The areas drawn match `isochrone` with those minutes within a step of the grid (the
 * grid is laid over the roads reached in the longer search), and nest within each other, so a threshold (the minutes at which the area holds a given population, say) can be found
 * by trying minutes without searching again
 */
export async function isochroneLevels(network: Network, options: IsochroneOptions): Promise<(minutes: number) => MultiPolygon> {
  const { center, minutes, direction = "in", spacing = 30, offRoad = 60 } = options;
  const start = await snap(network, center, direction);
  if (!start) return () => ({ type: "MultiPolygon", coordinates: [] });
  const reached = await search(network, start.origins, minutes, direction);
  // The roads are read again tile by tile: let the search's tiles go
  reached.graphs.clear();
  const grid = await timeGrid(roads(network, reached, start), minutes, center, spacing, offRoad);
  // Grid points out of reach of any road count as a step beyond the limit, so the outline falls
  // between them and the last points reached
  return (limit) => contour(grid, Math.min(limit, minutes), Math.min(limit, minutes) + offRoad / OFF_ROAD_SPEED);
}

/** The area from which the center is reached within `minutes` (or reached from it) */
export async function isochrone(network: Network, options: IsochroneOptions): Promise<MultiPolygon> {
  return (await isochroneLevels(network, options))(options.minutes);
}
