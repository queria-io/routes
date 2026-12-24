import { type Cache, PMTiles, ResolvedValueCache, type Source, tileIdToZxy, zxyToTileId } from "pmtiles";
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
 * Each tile is read once and later calls share the same promise. The least recently used tiles are
 * dropped past `size` tiles or past `maxBytes` bytes (as `bytesOf` counts them), and a read that
 * fails is dropped so that the next call reads again. A search keeps the tiles it uses itself
 */
export const cached = <T>(
  read: (tile: number) => Promise<T>,
  size = CACHED_TILES,
  maxBytes = Infinity,
  bytesOf: (value: T) => number = () => 0,
) => {
  const seen = new Map<number, Promise<T>>();
  const bytes = new Map<number, number>();
  let total = 0;
  const drop = (tile: number) => {
    seen.delete(tile);
    total -= bytes.get(tile) ?? 0;
    bytes.delete(tile);
  };
  const evict = (keep: number) => {
    for (const tile of seen.keys()) {
      if (seen.size <= size && total <= maxBytes) return;
      if (tile !== keep) drop(tile);
    }
  };
  return (tile: number): Promise<T> => {
    const known = seen.get(tile);
    if (known) {
      seen.delete(tile);
      seen.set(tile, known);
      return known;
    }
    const p = read(tile);
    seen.set(tile, p);
    p.then(
      (value) => {
        if (seen.get(tile) !== p) return;
        const b = bytesOf(value);
        bytes.set(tile, b);
        total += b;
        evict(tile);
      },
      () => seen.get(tile) === p && drop(tile),
    );
    evict(tile);
    return p;
  };
};

export interface NetworkOptions {
  /** Tiles kept per archive. Default CACHED_TILES */
  size?: number;
  /** Bytes of tiles kept per archive. Unlimited by default */
  maxBytes?: number;
  /**
   * Keep only the arcs of this direction (see parseProfileTile): halves the memory of a profile
   * that is not symmetric. Searches can then go only this way; snapping works either way
   */
  direction?: "out" | "in";
  /**
   * Read ahead: when a profile tile is asked for, also start reading the profile tiles it links to
   * and the node tiles of all of them, so that a search finds its next tiles read. Faster where each
   * read takes long. A search also asks for a tile as soon as it reaches a node of it, so this reads
   * one or two rings of tiles more than the search reaches (about 12% more tiles for a 90-minute drive)
   */
  readAhead?: boolean;
  /**
   * Where the headers and directories of the archives are kept (see directoryCache). Pass the same one
   * to networks opened again and again on the same archives, so that only the first reads them.
   * By default each archive opened keeps its own
   */
  directories?: Cache;
}

/** A place for headers and directories. They are kept only once read, so a failed read is tried again */
export const directoryCache = (): Cache => new ResolvedValueCache();

const archive = (source: string | Source, { directories = directoryCache() }: NetworkOptions) =>
  new PMTiles(source, directories);

const fromArchive = <T>(archive: PMTiles, parse: (b: ArrayBuffer) => T, { size, maxBytes }: NetworkOptions) => {
  const read = cached(
    async (tile): Promise<[T, number] | undefined> => {
      const [z, x, y] = tileIdToZxy(tile);
      const r = await archive.getZxy(z, x, y);
      return r ? [parse(r.data), r.data.byteLength] : undefined;
    },
    size,
    maxBytes,
    (r) => r?.[1] ?? 0,
  );
  return async (tile: number): Promise<T | undefined> => (await read(tile))?.[0];
};

/** A failed read ahead is left to the read that needs the tile, which reads it again */
const ignore = () => {};

/** Profile tiles that, once read, start reading their neighbors and the node tiles (see NetworkOptions.readAhead) */
export const readingAhead =
  (profile: Network["profile"], nodes: Network["nodes"]): Network["profile"] =>
  (tile) => {
    nodes(tile).catch(ignore);
    const p = profile(tile);
    p.then((g) => {
      for (const t of new Set(g?.extTile)) {
        profile(t).catch(ignore);
        nodes(t).catch(ignore);
      }
    }, ignore);
    return p;
  };

/**
 * The networks of every profile of PMTiles archives, sharing the node tiles. `source` turns an
 * archive name (`nodes`, `walk`...) into a URL or a pmtiles Source. Each profile is opened once
 */
export function pmtilesNetworks(
  source: (name: string) => string | Source,
  options: NetworkOptions = {},
): (profile: string) => Network {
  const nodes = fromArchive(archive(source("nodes"), options), parseNodeTile, options);
  const profiles = new Map<string, Network["profile"]>();
  return (profile) => {
    const known = profiles.get(profile);
    const read = known ?? fromArchive(archive(source(profile), options), (b) => parseProfileTile(b, options.direction), options);
    if (!known) profiles.set(profile, read);
    return { nodes, profile: options.readAhead ? readingAhead(read, nodes) : read };
  };
}

/** The network of one profile of PMTiles archives (see pmtilesNetworks) */
export const pmtilesNetwork = (
  source: (name: string) => string | Source,
  profile: string,
  options?: NetworkOptions,
): Network => pmtilesNetworks(source, options)(profile);
