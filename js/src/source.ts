import { PMTiles, type Source, tileIdToZxy, zxyToTileId } from "pmtiles";
import { type NodeTile, type ProfileTile, parseNodeTile, parseProfileTile } from "./tiles";

export const ZOOM = 12;

/** Where the tiles of one network and one profile come from */
export interface Network {
  nodes(tile: number): Promise<NodeTile | undefined>;
  profile(tile: number): Promise<ProfileTile | undefined>;
}

/** Tile ID of the zoom-12 tile holding a point */
export function tileAt(lon: number, lat: number): number {
  const n = 2 ** ZOOM;
  const r = (lat * Math.PI) / 180;
  const x = Math.floor(((lon + 180) / 360) * n);
  const y = Math.floor(((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2) * n);
  return zxyToTileId(ZOOM, x, y);
}

/**
 * Each tile is read once; later calls share the same promise. When the tiles kept pass
 * `maxBytes`, the least recently asked for are let go (a search keeps the tiles it uses itself).
 * A read that fails is not kept, so that the next call reads the tile again
 */
const memo = <T>(read: (tile: number) => Promise<[T, number] | undefined>, maxBytes: number) => {
  const seen = new Map<number, Promise<T | undefined>>();
  const sizes = new Map<number, number>();
  let total = 0;
  const evict = () => {
    for (const [tile] of seen) {
      if (total <= maxBytes) return;
      const size = sizes.get(tile);
      if (size === undefined) continue;
      seen.delete(tile);
      sizes.delete(tile);
      total -= size;
    }
  };
  return (tile: number): Promise<T | undefined> => {
    const hit = seen.get(tile);
    if (hit) {
      // Most recently asked for last
      seen.delete(tile);
      seen.set(tile, hit);
      return hit;
    }
    const got = read(tile);
    const value = got.then((r) => r?.[0]);
    seen.set(tile, value);
    void got.then((r) => {
      if (seen.get(tile) !== value || !r) return;
      sizes.set(tile, r[1]);
      total += r[1];
      evict();
    }, () => {
      if (seen.get(tile) === value) seen.delete(tile);
    });
    return value;
  };
};

const fromArchive = <T>(archive: PMTiles, parse: (b: ArrayBuffer) => T, maxBytes: number) =>
  memo(async (tile): Promise<[T, number] | undefined> => {
    const [z, x, y] = tileIdToZxy(tile);
    const r = await archive.getZxy(z, x, y);
    return r ? [parse(r.data), r.data.byteLength] : undefined;
  }, maxBytes);

export interface NetworkOptions {
  /** Bytes of tiles kept for later searches, per archive. Unlimited by default */
  maxBytes?: number;
}

/**
 * A network read from PMTiles archives. `source` turns an archive name (`nodes`, `walk`...)
 * into a URL or a pmtiles Source
 */
export function pmtilesNetwork(source: (name: string) => string | Source, profile: string, { maxBytes = Infinity }: NetworkOptions = {}): Network {
  return {
    nodes: fromArchive(new PMTiles(source("nodes")), parseNodeTile, maxBytes),
    profile: fromArchive(new PMTiles(source(profile)), parseProfileTile, maxBytes),
  };
}
