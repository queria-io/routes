import { PMTiles, ResolvedValueCache, type Source, tileIdToZxy, zxyToTileId } from "pmtiles";
import { type NodeTile, type ProfileTile, parseNodeTile, parseProfileTile } from "./tiles.js";

export const ZOOM = 12;

/** Tiles kept per archive. A 30-minute drive reaches about 100 tiles in a city */
export const CACHED_TILES = 512;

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
 * Each tile is read once and later calls share the same promise. The least recently used tile is
 * dropped past `size` tiles, and a read that fails is dropped so that the next call reads again
 */
export const cached = <T>(read: (tile: number) => Promise<T>, size = CACHED_TILES) => {
  const seen = new Map<number, Promise<T>>();
  return (tile: number): Promise<T> => {
    const known = seen.get(tile);
    if (known) {
      seen.delete(tile);
      seen.set(tile, known);
      return known;
    }
    const p = read(tile);
    seen.set(tile, p);
    p.catch(() => seen.get(tile) === p && seen.delete(tile));
    if (seen.size > size) seen.delete(seen.keys().next().value ?? tile);
    return p;
  };
};

/** Header and directories are kept only once read, so a failed read is tried again */
const archive = (source: string | Source) => new PMTiles(source, new ResolvedValueCache());

const fromArchive = <T>(archive: PMTiles, parse: (b: ArrayBuffer) => T, size?: number) =>
  cached(async (tile) => {
    const [z, x, y] = tileIdToZxy(tile);
    const r = await archive.getZxy(z, x, y);
    return r ? parse(r.data) : undefined;
  }, size);

/**
 * The networks of every profile of PMTiles archives, sharing the node tiles. `source` turns an
 * archive name (`nodes`, `walk`...) into a URL or a pmtiles Source. Each profile is opened once
 */
export function pmtilesNetworks(
  source: (name: string) => string | Source,
  size?: number,
): (profile: string) => Network {
  const nodes = fromArchive(archive(source("nodes")), parseNodeTile, size);
  const profiles = new Map<string, Network["profile"]>();
  return (profile) => {
    const known = profiles.get(profile);
    const read = known ?? fromArchive(archive(source(profile)), parseProfileTile, size);
    if (!known) profiles.set(profile, read);
    return { nodes, profile: read };
  };
}

/** The network of one profile of PMTiles archives (see pmtilesNetworks) */
export const pmtilesNetwork = (source: (name: string) => string | Source, profile: string, size?: number): Network =>
  pmtilesNetworks(source, size)(profile);
