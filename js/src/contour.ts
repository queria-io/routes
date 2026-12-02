/** A GeoJSON MultiPolygon: polygons of rings of [lng, lat], outer rings counterclockwise and holes clockwise */
export interface MultiPolygon {
  type: "MultiPolygon";
  coordinates: [number, number][][][];
}

/** Values on the points of a grid: point (i, j) is at (x0 + i dx, y0 + j dy), row by row */
export interface Grid {
  x0: number;
  y0: number;
  dx: number;
  dy: number;
  w: number;
  h: number;
  values: Float32Array;
}

type Ring = [number, number][];

/** Twice the signed area: positive when the ring is counterclockwise */
export const area2 = (ring: readonly (readonly [number, number])[]) =>
  ring.reduce((s, [x, y], i) => {
    const [nx, ny] = ring[(i + 1) % ring.length];
    return s + x * ny - nx * y;
  }, 0);

/** Whether a point lies inside a ring (even-odd rule) */
const inside = ([px, py]: readonly [number, number], ring: Ring) =>
  ring.reduce((odd, [x, y], i) => {
    const [nx, ny] = ring[(i + 1) % ring.length];
    return y > py !== ny > py && px < ((nx - x) * (py - y)) / (ny - y) + x ? !odd : odd;
  }, false);

/**
 * The outline of the points with values up to `limit`, by marching squares. Where the outline
 * crosses between two points, it is placed by linear interpolation, with values above `cap`
 * taken as `cap`. The points on the edge of the grid must be above the limit
 */
export function contour(grid: Grid, limit: number, cap: number): MultiPolygon {
  const { x0, y0, dx, dy, w, h, values } = grid;
  // A cap at or below the limit would put the outside points on the limit itself
  const top = cap > limit ? cap : limit + 1;
  const value = (i: number, j: number) => Math.min(values[j * w + i], top);
  const isIn = new Uint8Array(values.length);
  for (let k = 0; k < values.length; k++) isIn[k] = values[k] <= limit ? 1 : 0;
  // Edges: 2 k for the edge from point k to its right, 2 k + 1 for the edge from point k up
  const point = (edge: number): [number, number] => {
    const k = edge >> 1;
    const [i, j] = [k % w, Math.floor(k / w)];
    const [i2, j2] = edge & 1 ? [i, j + 1] : [i + 1, j];
    const [a, b] = [value(i, j), value(i2, j2)];
    const f = (limit - a) / (b - a);
    return [x0 + (i + (i2 - i) * f) * dx, y0 + (j + (j2 - j) * f) * dy];
  };
  // Each crossing leads to the next crossing along the outline, with the inside on the left
  const next = new Map<number, number>();
  for (let j = 0; j < h - 1; j++) {
    for (let i = 0; i < w - 1; i++) {
      const k = j * w + i;
      const bits = isIn[k] | (isIn[k + 1] << 1) | (isIn[k + w + 1] << 2) | (isIn[k + w] << 3);
      if (bits === 0 || bits === 15) continue;
      // Corners and sides counterclockwise from the lower left; side s runs from corner s to s + 1
      const corners = [0, 1, 2, 3].map((c) => (bits >> c) & 1);
      const sides = [2 * k, 2 * (k + 1) + 1, 2 * (k + w), 2 * k + 1];
      const leaves = [0, 1, 2, 3].filter((s) => corners[s] && !corners[(s + 1) % 4]);
      const enters = [0, 1, 2, 3].filter((s) => !corners[s] && corners[(s + 1) % 4]);
      if (leaves.length === 1) {
        next.set(sides[leaves[0]], sides[enters[0]]);
        continue;
      }
      // A saddle: the two inside corners join through the middle when its value is inside
      const middle = (value(i, j) + value(i + 1, j) + value(i + 1, j + 1) + value(i, j + 1)) / 4;
      for (const s of leaves) next.set(sides[s], sides[(s + (middle <= limit ? 1 : 3)) % 4]);
    }
  }
  const rings: Ring[] = [];
  for (const first of next.keys()) {
    const ring: Ring = [];
    for (let e: number | undefined = first; e !== undefined && next.has(e); ) {
      ring.push(point(e));
      const n: number = next.get(e)!;
      next.delete(e);
      e = n;
    }
    const simple = simplify(ring, dx * TOLERANCE, dy * TOLERANCE);
    if (simple.length >= 3) rings.push(simple);
  }
  return nest(rings);
}

/** How far the simplified outline may stray from the traced one, in grid steps */
const TOLERANCE = 0.1;

/** Douglas–Peucker on a closed ring, with the tolerance given per axis */
function simplify(ring: Ring, tx: number, ty: number): Ring {
  const at = ([x, y]: [number, number]): [number, number] => [x / tx, y / ty];
  const pts = ring.map(at);
  const keep = new Uint8Array(ring.length);
  const far = pts.reduce((best, [x, y], i) => {
    const [x0, y0] = pts[0];
    const [bx, by] = pts[best];
    return Math.hypot(x - x0, y - y0) > Math.hypot(bx - x0, by - y0) ? i : best;
  }, 0);
  keep[0] = keep[far] = 1;
  const stack: [number, number][] = [
    [0, far],
    [far, ring.length],
  ];
  while (stack.length > 0) {
    const [a, b] = stack.pop()!;
    const [ax, ay] = pts[a];
    const [bx, by] = pts[b % ring.length];
    const len = Math.hypot(bx - ax, by - ay);
    let [worst, dmax] = [-1, 1];
    for (let i = a + 1; i < b; i++) {
      const [px, py] = pts[i];
      const d = len > 0 ? Math.abs((bx - ax) * (ay - py) - (ax - px) * (by - ay)) / len : Math.hypot(px - ax, py - ay);
      if (d > dmax) [worst, dmax] = [i, d];
    }
    if (worst < 0) continue;
    keep[worst] = 1;
    stack.push([a, worst], [worst, b]);
  }
  return ring.filter((_, i) => keep[i]);
}

/** Puts each hole (clockwise ring) into the smallest outer ring around it */
function nest(rings: Ring[]): MultiPolygon {
  const bbox = (ring: Ring) =>
    ring.reduce(
      ([a, b, c, d], [x, y]) => [Math.min(a, x), Math.min(b, y), Math.max(c, x), Math.max(d, y)],
      [Infinity, Infinity, -Infinity, -Infinity],
    );
  const outers = rings
    .filter((r) => area2(r) > 0)
    .sort((a, b) => area2(a) - area2(b))
    .map((outer) => ({ outer, box: bbox(outer), holes: [] as Ring[] }));
  for (const hole of rings.filter((r) => area2(r) < 0)) {
    const [px, py] = hole[0];
    const polygon = outers.find(
      ({ outer, box: [a, b, c, d] }) => px >= a && px <= c && py >= b && py <= d && inside([px, py], outer),
    );
    polygon?.holes.push(hole);
  }
  const round = (v: number) => Math.round(v * 1e6) / 1e6;
  const close = (ring: Ring) => [...ring, ring[0]].map(([x, y]): [number, number] => [round(x), round(y)]);
  return {
    type: "MultiPolygon",
    coordinates: outers.map(({ outer, holes }) => [outer, ...holes].map(close)),
  };
}

/**
 * The cells of a grid of `deg` degrees whose centers lie in the area, as [cx, cy] with
 * cx = floor(lng / deg) and cy = floor(lat / deg). Points can then be matched to the area by
 * comparing their cell numbers. Each row is filled between the crossings of the rings (even-odd)
 */
export function polygonCells(area: MultiPolygon, deg: number): [number, number][] {
  const edges = area.coordinates.flat().flatMap((ring) => ring.slice(1).map((b, i) => [ring[i], b] as const));
  if (edges.length === 0) return [];
  const ys = edges.flatMap(([a, b]) => [a[1], b[1]]);
  const [y0, y1] = [ys.reduce((a, b) => Math.min(a, b)), ys.reduce((a, b) => Math.max(a, b))].map((y) =>
    Math.floor(y / deg),
  );
  const rows = new Map<number, number[]>();
  for (const [[ax, ay], [bx, by]] of edges) {
    // Rows whose center line y = (cy + 0.5) deg the edge crosses, counting its lower end only. The
    // first row is found with the same product as the test, since lo / deg can round past it
    const [lo, hi] = ay < by ? [ay, by] : [by, ay];
    for (let cy = Math.floor(lo / deg - 0.5); (cy + 0.5) * deg < hi; cy++) {
      const y = (cy + 0.5) * deg;
      if (y < lo) continue;
      const x = ax + ((y - ay) * (bx - ax)) / (by - ay);
      const xs = rows.get(cy);
      if (xs) xs.push(x);
      else rows.set(cy, [x]);
    }
  }
  const cells: [number, number][] = [];
  for (let cy = y0; cy <= y1; cy++) {
    const xs = (rows.get(cy) ?? []).sort((a, b) => a - b);
    for (let i = 0; i + 1 < xs.length; i += 2) {
      // `+ 0` turns -0 from Math.floor into 0
      for (let cx = Math.floor(xs[i] / deg - 0.5) + 0; (cx + 0.5) * deg < xs[i + 1]; cx++) {
        if ((cx + 0.5) * deg >= xs[i]) cells.push([cx, cy]);
      }
    }
  }
  return cells;
}
