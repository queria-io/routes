// Standard grid squares of Japan (JIS X 0410 regional mesh), on which statistics such as the
// census population per 250 m mesh are published

import { area2, type MultiPolygon } from "./contour.js";

/** A cell of a grid: longitude and latitude divided by the cell size, rounded down */
export type Cell = readonly [cx: number, cy: number];

/** Size of a mesh in meters: the 3rd mesh (1 km) and its halves, quarters and eighths */
export type MeshSize = 1000 | 500 | 250 | 125;

/** Parts per side of the 3rd mesh */
const PARTS: Record<MeshSize, number> = { 1000: 1, 500: 2, 250: 4, 125: 8 };

/** A cell size in degrees */
export interface CellSize {
  lng: number;
  lat: number;
}

/** The cell size of a mesh: the 3rd mesh is 45 seconds of longitude by 30 seconds of latitude */
export const meshCell = (size: MeshSize): CellSize => ({
  lng: 1 / (80 * PARTS[size]),
  lat: 1 / (120 * PARTS[size]),
});

/**
 * The mesh code of a cell on the grid of `meshCell(size)`: 8 digits for the 3rd mesh, and one
 * more digit (1 SW, 2 SE, 3 NW, 4 NE) for each halving
 */
export function meshCode([cx, cy]: Cell, size: MeshSize): string {
  const parts = PARTS[size];
  const [x3, y3] = [Math.floor(cx / parts), Math.floor(cy / parts)];
  const first = `${Math.floor(y3 / 80)}${Math.floor(x3 / 80) - 100}`;
  const second = `${Math.floor((y3 % 80) / 10)}${Math.floor((x3 % 80) / 10)}`;
  const third = `${y3 % 10}${x3 % 10}`;
  const [sx, sy] = [cx - x3 * parts, cy - y3 * parts];
  const halves = Array.from({ length: Math.log2(parts) }, (_, i) => {
    const bit = parts >> (i + 1);
    return 1 + (sx & bit ? 1 : 0) + (sy & bit ? 2 : 0);
  });
  return first + second + third + halves.join("");
}

/** The share of a mesh that an area covers, from 0 to 1 */
export interface MeshShare {
  code: string;
  share: number;
}

type Point = [number, number];

/** The part of a ring on one side of the line `p[axis] = c` (Sutherland–Hodgman) */
function clip(ring: Point[], axis: 0 | 1, c: number, below: boolean): Point[] {
  const keep = (p: Point) => (below ? p[axis] <= c : p[axis] >= c);
  return ring.flatMap((a, i) => {
    const b = ring[(i + 1) % ring.length];
    if (keep(a) === keep(b)) return keep(a) ? [a] : [];
    const f = (c - a[axis]) / (b[axis] - a[axis]);
    const cut: Point = [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f];
    return keep(a) ? [a, cut] : [cut];
  });
}

const EPSILON = 1e-9;

/**
 * The meshes that an area overlaps and the share of each that it covers. Statistics per mesh
 * multiplied by the shares give the statistics of the area, on the assumption that they spread
 * evenly within each mesh. The area is cut in halves along mesh lines until each part lies in one mesh
 */
export function meshShares(area: MultiPolygon, size: MeshSize): MeshShare[] {
  const cell = meshCell(size);
  const all = area.coordinates.flat().map((ring) => ring.slice(0, -1).map(([x, y]): Point => [x / cell.lng, y / cell.lat]));
  if (all.length === 0) return [];
  const points = all.flat();
  const bound = (i: 0 | 1, pick: (a: number, b: number) => number) => points.reduce((m, p) => pick(m, p[i]), points[0][i]);
  const [ox, oy] = [Math.floor(bound(0, Math.min)), Math.floor(bound(1, Math.min))];
  const rings = all.map((ring) => ring.map(([x, y]): Point => [x - ox, y - oy]));
  const shares: MeshShare[] = [];
  const emit = (x: number, y: number, share: number) =>
    shares.push({ code: meshCode([x + ox, y + oy], size), share: Math.round(share * 1e6) / 1e6 });
  const split = (rings: Point[][], x0: number, y0: number, x1: number, y1: number) => {
    const covered = rings.reduce((s, r) => s + area2(r), 0) / 2;
    const cells = (x1 - x0) * (y1 - y0);
    if (covered <= EPSILON) return;
    if (covered >= cells * (1 - EPSILON)) {
      for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) emit(x, y, 1);
      return;
    }
    if (cells === 1) return emit(x0, y0, covered);
    const axis = x1 - x0 >= y1 - y0 ? 0 : 1;
    const m = axis === 0 ? Math.floor((x0 + x1) / 2) : Math.floor((y0 + y1) / 2);
    const side = (below: boolean) => rings.map((r) => clip(r, axis, m, below)).filter((r) => r.length >= 3);
    if (axis === 0) {
      split(side(true), x0, y0, m, y1);
      split(side(false), m, y0, x1, y1);
    } else {
      split(side(true), x0, y0, x1, m);
      split(side(false), x0, m, x1, y1);
    }
  };
  const max = (i: 0 | 1) => Math.ceil(bound(i, Math.max)) - (i === 0 ? ox : oy);
  split(rings, 0, 0, Math.max(1, max(0)), Math.max(1, max(1)));
  return shares.sort((a, b) => a.code.localeCompare(b.code));
}
