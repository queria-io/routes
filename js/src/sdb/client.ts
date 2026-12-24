import type { Source } from "pmtiles";
import { type LogicalSchema, type SeparateIndex, separate } from "static-db-builder/plugin";
import { directoryCache, type Network, type NetworkOptions, pmtilesNetworks } from "../source.js";

type Files = Parameters<SeparateIndex["bind"]>[0];

/** What the build writes into the manifest (see build.ts) */
export type Layout = {
  /**
   * By archive name (`nodes`, `walk`...): everything before the tiles in its PMTiles file (header and
   * directories) in base64. With it in the manifest, the first read of an archive is already a tile
   */
  archives: Record<string, string>;
};

export const fileOf = (archive: string) => `${archive}.pmtiles`;

const engine = separate("routes");

const fromBase64 = (text: string) => Uint8Array.from(atob(text), (c) => c.charCodeAt(0)).buffer;

/** Opens the network of a profile (`walk`, `car`...). Each call keeps its own tiles */
export type OpenNetwork = (profile: string, options?: NetworkOptions) => Network;

const open = ({ layout, range }: Files): OpenNetwork => {
  if (!range) throw new Error("The routes engine reads parts of files. Pass range to createClient");
  const archives = new Map(
    Object.entries((layout as Layout).archives).map(([name, head]) => [name, fromBase64(head)]),
  );
  const directories = directoryCache();
  const source = (name: string): Source => {
    const head = archives.get(name);
    if (!head) throw new Error(`The index has no ${name} archive`);
    return {
      getKey: () => name,
      getBytes: async (offset, length) => ({
        data:
          offset < head.byteLength
            ? head.slice(offset, offset + length)
            : await range(fileOf(name), offset, length),
      }),
    };
  };
  return (profile, options) => pmtilesNetworks(source, { directories, ...options })(profile);
};

/** The road networks of one table. sdb build generates this from networks() in the config */
export const routes = <const K extends string>(logical: LogicalSchema, search: K) => ({
  engine,
  logical,
  contract: { search },
  bind: (files: Files) => ({ [search]: open(files) }) as Record<K, OpenNetwork>,
});
