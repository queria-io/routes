// A grid over a tile of the arcs a search may start on, so that snapping a point looks only at the
// arcs near it. Built once for each profile tile that is read.
import { tileIdToZxy } from "pmtiles";
import { headKey, localOf, tileOf } from "./search.js";
import type { Network } from "./source.js";
import { type NodeTile, type ProfileTile, sectionOf } from "./tiles.js";

/** Cells along each side of a tile (about 300 m at zoom 12 in Japan) */
export const GRID = 32;
const E7 = 1e-7;

export interface ArcIndex {
  /**
   * Arcs of cell c are items first[c] .. first[c + 1] - 1: node v[i] of the tile and arc p[i] of
   * the out section, or of the in section when the tile was read without the out arcs (see sectionOf)
   */
  first: Uint32Array;
  v: Uint32Array;
  p: Uint32Array;
  /** Cells covering a box in degrees, as [col0, col1, row0, row1] inclusive */
  cells(west: number, south: number, east: number, north: number): [number, number, number, number];
}

const latOf = (y: number, n: number) => (Math.atan(Math.sinh(Math.PI * (1 - (2 * y) / n))) * 180) / Math.PI;

async function build(network: Network, tile: number, g: ProfileTile): Promise<ArcIndex> {
  const [z, x, y] = tileIdToZxy(tile);
  const n = 2 ** z;
  const west = (x / n) * 360 - 180;
  const cw = 360 / n / GRID;
  const top = latOf(y, n);
  const ch = (top - latOf(y + 1, n)) / GRID;
  const clamp = (i: number) => Math.min(GRID - 1, Math.max(0, Math.floor(i)));
  const cells: ArcIndex["cells"] = (w, s, e, nth) => [
    clamp((w - west) / cw),
    clamp((e - west) / cw),
    clamp((top - nth) / ch),
    clamp((top - s) / ch),
  ];
  const nodes = new Map<number, NodeTile>();
  const tiles = [tile, ...new Set(g.extTile)];
  await Promise.all(
    tiles.map(async (t) => {
      const nt = await network.nodes(t);
      if (nt) nodes.set(t, nt);
    }),
  );
  const own = nodes.get(tile);
  const s = g.out ?? sectionOf(g, "in");
  /** Calls each (cell, v, p) of the startable arcs */
  const each = (visit: (c: number, v: number, p: number) => void) => {
    if (!own) return;
    for (let v = 0; v < g.n; v++) {
      const [alon, alat] = [own.lon[v] * E7, own.lat[v] * E7];
      for (let p = s.first[v]; p < s.first[v + 1]; p++) {
        if (!(s.attr[p] & 1)) continue;
        const k = headKey(g, tile, s, p);
        const nb = nodes.get(tileOf(k));
        if (!nb) continue;
        const [blon, blat] = [nb.lon[localOf(k)] * E7, nb.lat[localOf(k)] * E7];
        const [c0, c1, r0, r1] = cells(Math.min(alon, blon), Math.min(alat, blat), Math.max(alon, blon), Math.max(alat, blat));
        for (let r = r0; r <= r1; r++) for (let c = c0; c <= c1; c++) visit(r * GRID + c, v, p);
      }
    }
  };
  const first = new Uint32Array(GRID * GRID + 1);
  each((c) => first[c + 1]++);
  for (let c = 0; c < GRID * GRID; c++) first[c + 1] += first[c];
  const at = first.slice(0, GRID * GRID);
  const vs = new Uint32Array(first[GRID * GRID]);
  const ps = new Uint32Array(first[GRID * GRID]);
  each((c, v, p) => {
    vs[at[c]] = v;
    ps[at[c]++] = p;
  });
  return { first, v: vs, p: ps, cells };
}

const built = new WeakMap<ProfileTile, Promise<ArcIndex>>();

/** The index of a profile tile, built on first use and kept as long as the tile is */
export function arcIndex(network: Network, tile: number, g: ProfileTile): Promise<ArcIndex> {
  const hit = built.get(g);
  if (hit) return hit;
  const index = build(network, tile, g);
  built.set(g, index);
  // A build that fails (a node tile could not be read) is built again on the next use
  index.catch(() => {
    if (built.get(g) === index) built.delete(g);
  });
  return index;
}
