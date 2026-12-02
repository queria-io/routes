import { PMTiles, type Source, tileIdToZxy, zxyToTileId } from "pmtiles";
import { type NodeTile, type ProfileTile, parseNodeTile, parseProfileTile } from "./tiles.js";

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

/** Each tile is read once; later calls share the same promise */
const memo = <T>(read: (tile: number) => Promise<T>) => {
  const seen = new Map<number, Promise<T>>();
  return (tile: number) => seen.get(tile) ?? (seen.set(tile, read(tile)), seen.get(tile)!);
};

const fromArchive = <T>(archive: PMTiles, parse: (b: ArrayBuffer) => T) =>
  memo(async (tile) => {
    const [z, x, y] = tileIdToZxy(tile);
    const r = await archive.getZxy(z, x, y);
    return r ? parse(r.data) : undefined;
  });

/**
 * A network read from PMTiles archives. `source` turns an archive name (`nodes`, `walk`...)
 * into a URL or a pmtiles Source
 */
export function pmtilesNetwork(source: (name: string) => string | Source, profile: string): Network {
  return {
    nodes: fromArchive(new PMTiles(source("nodes")), parseNodeTile),
    profile: fromArchive(new PMTiles(source(profile)), parseProfileTile),
  };
}
