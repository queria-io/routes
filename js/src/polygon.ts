import type { Cell } from "./isochrone";

/** A GeoJSON MultiPolygon: polygons of rings of [lng, lat], outer rings counterclockwise and holes clockwise */
export interface MultiPolygon {
  type: "MultiPolygon";
  coordinates: [number, number][][][];
}

type Point = readonly [x: number, y: number];
type Ring = Point[];

const key = (x: number, y: number) => `${x},${y}`;

/**
 * Sides of the cells that border no other cell, each directed so that its cell is on the left.
 * Edges are grouped by their start corner
 */
function boundary(cells: readonly Cell[]): Map<string, Point[]> {
  const has = new Set(cells.map(([x, y]) => key(x, y)));
  const out = new Map<string, Point[]>();
  const add = (from: Point, to: Point) => {
    const k = key(...from);
    out.set(k, [...(out.get(k) ?? []), to]);
  };
  for (const [x, y] of cells) {
    if (!has.has(key(x, y - 1))) add([x, y], [x + 1, y]);
    if (!has.has(key(x + 1, y))) add([x + 1, y], [x + 1, y + 1]);
    if (!has.has(key(x, y + 1))) add([x + 1, y + 1], [x, y + 1]);
    if (!has.has(key(x - 1, y))) add([x, y + 1], [x, y]);
  }
  return out;
}

/** Cross product of the incoming and outgoing directions: positive for a left turn */
const turn = (a: Point, b: Point, c: Point) => (b[0] - a[0]) * (c[1] - b[1]) - (b[1] - a[1]) * (c[0] - b[0]);

/**
 * Walks the boundary into closed rings. Where two cells touch only at a corner, the walk turns
 * left, so that the cells stay in separate rings
 */
function rings(edges: Map<string, Point[]>): Ring[] {
  const result: Ring[] = [];
  const take = (from: Point, prev: Point | undefined): Point | undefined => {
    const k = key(...from);
    const options = edges.get(k);
    if (!options?.length) return undefined;
    const i =
      prev && options.length > 1
        ? options.reduce((best, p, j) => (turn(prev, from, p) > turn(prev, from, options[best]) ? j : best), 0)
        : 0;
    const [next] = options.splice(i, 1);
    if (options.length === 0) edges.delete(k);
    return next;
  };
  while (edges.size > 0) {
    const [first] = edges.keys();
    const [sx, sy] = first.split(",").map(Number);
    const start: Point = [sx, sy];
    const ring: Ring = [start];
    let prev: Point | undefined;
    let at = start;
    for (;;) {
      const next = take(at, prev);
      if (!next || (next[0] === start[0] && next[1] === start[1])) break;
      ring.push(next);
      [prev, at] = [at, next];
    }
    result.push(ring);
  }
  return result;
}

/** Drops the corners where a ring goes straight on */
const simplify = (ring: Ring): Ring =>
  ring.filter((p, i) => turn(ring[(i + ring.length - 1) % ring.length], p, ring[(i + 1) % ring.length]) !== 0);

/** Twice the signed area: positive when the ring is counterclockwise */
const area2 = (ring: Ring) =>
  ring.reduce((s, [x, y], i) => {
    const [nx, ny] = ring[(i + 1) % ring.length];
    return s + x * ny - nx * y;
  }, 0);

/** Whether a point lies inside a ring (even-odd rule) */
const inside = ([px, py]: Point, ring: Ring) =>
  ring.reduce((odd, [x, y], i) => {
    const [nx, ny] = ring[(i + 1) % ring.length];
    return y > py !== ny > py && px < ((nx - x) * (py - y)) / (ny - y) + x ? !odd : odd;
  }, false);

/** A point a quarter cell to the left of a ring's first side: inside a cell that the ring bounds */
const besideFirst = ([a, b]: Ring): Point => {
  const [dx, dy] = [Math.sign(b[0] - a[0]), Math.sign(b[1] - a[1])];
  return [a[0] + dx * 0.5 - dy * 0.25, a[1] + dy * 0.5 + dx * 0.25];
};

/**
 * The outline of a set of cells (from `isochrone`) as a GeoJSON MultiPolygon. Cells that share a
 * side merge into one polygon; an area enclosed by cells becomes a hole
 */
export function cellsToPolygon(cells: readonly Cell[], deg: number): MultiPolygon {
  const all = rings(boundary(cells)).map(simplify);
  const outers = all.filter((r) => area2(r) > 0).sort((a, b) => area2(a) - area2(b));
  const holes = all.filter((r) => area2(r) < 0);
  const polygons = outers.map((outer) => ({ outer, holes: [] as Ring[] }));
  for (const hole of holes) {
    // The smallest outer ring around the cells that bound the hole
    const p = besideFirst(hole);
    polygons.find(({ outer }) => inside(p, outer))?.holes.push(hole);
  }
  const round = (v: number) => Math.round(v * deg * 1e7) / 1e7;
  const lngLat = (ring: Ring) => [...ring, ring[0]].map(([x, y]): [number, number] => [round(x), round(y)]);
  return {
    type: "MultiPolygon",
    coordinates: polygons.map(({ outer, holes }) => [outer, ...holes].map(lngLat)),
  };
}
