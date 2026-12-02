import { MinHeap } from "./heap.js";
import type { Network } from "./source.js";
import type { ProfileTile, Section } from "./tiles.js";

/** A node as one number: tile ID × 2^24 + local number */
export const nodeKey = (tile: number, local: number) => tile * 2 ** 24 + local;
export const tileOf = (key: number) => Math.floor(key / 2 ** 24);
export const localOf = (key: number) => key % 2 ** 24;

/** `out`: from the origins outward. `in`: toward the origins (a catchment) */
export type Direction = "out" | "in";

export interface Reached {
  /** Minutes to (or from) each node of a tile, Infinity when not reached */
  minutes: Map<number, Float64Array>;
  graphs: Map<number, ProfileTile>;
  direction: Direction;
  limit: number;
}

/** Target of arc p of a section, as a node key */
export function headKey(g: ProfileTile, tile: number, s: Section, p: number): number {
  const h = s.head[p];
  return h < g.n ? nodeKey(tile, h) : nodeKey(g.extTile[h - g.n], g.extLocal[h - g.n]);
}

export interface SearchOptions {
  /** Stop after settling this many nodes */
  maxNodes?: number;
  /** Called with each node when its minutes are final, in increasing minutes. Returning true stops the search */
  onSettle?: (key: number, minutes: number) => boolean;
}

/**
 * Dijkstra over routing tiles, reading a tile when the search first needs it. Origins are
 * node keys with the minutes already spent when leaving them
 */
export async function search(
  network: Network,
  origins: ReadonlyMap<number, number>,
  limit: number,
  direction: Direction,
  { maxNodes = Infinity, onSettle }: SearchOptions = {},
): Promise<Reached> {
  const graphs = new Map<number, ProfileTile>();
  const minutes = new Map<number, Float64Array>();
  /** Best minutes of nodes whose tile is not read yet */
  const pending = new Map<number, number>();
  const heap = new MinHeap();
  const best = (key: number) => minutes.get(tileOf(key))?.[localOf(key)] ?? pending.get(key) ?? Infinity;
  const improve = (key: number, t: number) => {
    const m = minutes.get(tileOf(key));
    if (m) m[localOf(key)] = t;
    else {
      pending.set(key, t);
      // Start reading the tile now, so that it is there when the node is settled. A failed read
      // is reported when the node is settled and the tile is read again
      network.profile(tileOf(key)).catch(() => undefined);
    }
    heap.push(t, key);
  };
  const open = async (tile: number) => {
    const g = await network.profile(tile);
    if (!g) return undefined;
    if (!graphs.has(tile)) {
      graphs.set(tile, g);
      minutes.set(tile, new Float64Array(g.n).fill(Infinity));
      for (const [key, t] of pending) {
        if (tileOf(key) === tile) {
          minutes.get(tile)![localOf(key)] = t;
          pending.delete(key);
        }
      }
    }
    return g;
  };

  for (const [key, t] of origins) if (t <= limit && t < best(key)) improve(key, t);
  let settled = 0;
  for (let top = heap.pop(); top; top = heap.pop()) {
    const [t, key] = top;
    const tile = tileOf(key);
    const g = graphs.get(tile) ?? (await open(tile));
    if (!g || t > best(key)) continue;
    if (++settled >= maxNodes || onSettle?.(key, t)) break;
    const s = g[direction];
    const v = localOf(key);
    for (let p = s.first[v]; p < s.first[v + 1]; p++) {
      const next = t + s.time[p] / 600;
      if (next > limit) continue;
      const k = headKey(g, tile, s, p);
      if (next < best(k)) improve(k, next);
    }
  }
  return { minutes, graphs, direction, limit };
}

/** Number of reached nodes */
export const reachedCount = (r: Reached) =>
  [...r.minutes.values()].reduce((sum, m) => sum + m.filter((t) => t < Infinity && t <= r.limit).length, 0);
