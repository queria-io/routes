import { MinHeap } from "./heap.js";
import type { Network } from "./source.js";
import { type ProfileTile, type Section, sectionOf } from "./tiles.js";

/** A node as one number: tile ID × 2^24 + local number */
export const nodeKey = (tile: number, local: number) => tile * 2 ** 24 + local;
export const tileOf = (key: number) => Math.floor(key / 2 ** 24);
export const localOf = (key: number) => key % 2 ** 24;

/** `out`: from the origins outward. `in`: toward the origins (a catchment) */
export type Direction = "out" | "in";

export interface Reached {
  /** Minutes to (or from) each node of a tile, Infinity when not reached. Single precision, to halve the memory */
  minutes: Map<number, Float32Array>;
  graphs: Map<number, ProfileTile>;
  direction: Direction;
  limit: number;
  /** With `parents`: the node each node was reached from (as a node key), NaN for an origin */
  parents?: Map<number, Float64Array>;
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
  /** Keep the node each node was reached from, to trace a route back (see Reached.parents) */
  parents?: boolean;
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
  { maxNodes = Infinity, onSettle, parents: keepParents = false }: SearchOptions = {},
): Promise<Reached> {
  const graphs = new Map<number, ProfileTile>();
  const minutes = new Map<number, Float32Array>();
  /** Best minutes of nodes whose tile is not read yet */
  const pending = new Map<number, number>();
  const parents = keepParents ? new Map<number, Float64Array>() : undefined;
  const pendingParents = new Map<number, number>();
  /** Tiles asked for ahead, once each: a network holding few tiles would otherwise read them again and again */
  const asked = new Set<number>();
  const heap = new MinHeap();
  const best = (key: number) => minutes.get(tileOf(key))?.[localOf(key)] ?? pending.get(key) ?? Infinity;
  const improve = (key: number, t: number, from = NaN) => {
    const m = minutes.get(tileOf(key));
    if (m) {
      m[localOf(key)] = t;
      const p = parents?.get(tileOf(key));
      if (p) p[localOf(key)] = from;
    } else {
      pending.set(key, t);
      if (parents) pendingParents.set(key, from);
      // Start reading the tile now, so that it is there when the node is settled. A failed read
      // is reported when the node is settled and the tile is read again
      if (!asked.has(tileOf(key))) {
        asked.add(tileOf(key));
        network.profile(tileOf(key)).catch(() => asked.delete(tileOf(key)));
      }
    }
    heap.push(t, key);
  };
  const open = async (tile: number) => {
    const g = await network.profile(tile);
    if (!g) return undefined;
    if (!graphs.has(tile)) {
      graphs.set(tile, g);
      const m = new Float32Array(g.n).fill(Infinity);
      const from = parents && new Float64Array(g.n).fill(NaN);
      minutes.set(tile, m);
      if (from) parents?.set(tile, from);
      for (const [key, t] of pending) {
        if (tileOf(key) === tile) {
          m[localOf(key)] = t;
          if (from) from[localOf(key)] = pendingParents.get(key) ?? NaN;
          pending.delete(key);
          pendingParents.delete(key);
        }
      }
    }
    return g;
  };

  // Minutes are kept in single precision, and so are the minutes in the heap, so that a node popped
  // with its stored minutes is not taken for a stale entry
  for (const [key, t0] of origins) {
    const t = Math.fround(t0);
    if (t <= limit && t < best(key)) improve(key, t);
  }
  let settled = 0;
  for (let top = heap.pop(); top; top = heap.pop()) {
    const [t, key] = top;
    const tile = tileOf(key);
    const g = graphs.get(tile) ?? (await open(tile));
    if (!g || t > best(key)) continue;
    if (++settled >= maxNodes || onSettle?.(key, t)) break;
    const s = sectionOf(g, direction);
    const v = localOf(key);
    for (let p = s.first[v]; p < s.first[v + 1]; p++) {
      const next = Math.fround(t + s.time[p] / 600);
      if (next > limit) continue;
      const k = headKey(g, tile, s, p);
      if (next < best(k)) improve(k, next, key);
    }
  }
  return { minutes, graphs, direction, limit, ...(parents && { parents }) };
}

/** Number of reached nodes */
export const reachedCount = (r: Reached) =>
  [...r.minutes.values()].reduce((sum, m) => sum + m.filter((t) => t < Infinity && t <= r.limit).length, 0);
