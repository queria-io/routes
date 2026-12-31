import { open, openParquet, readRows, type Store, tableFiles } from "@queria-io/fdl-files";
export { httpStore, type Store } from "@queria-io/fdl-files";
import type { Source } from "pmtiles";
import { type Network, type NetworkOptions, pmtilesNetworks } from "./source.js";

/** The table of a routing dataset that lists its archives (name, sha256 of the asset) */
export const TILES_TABLE = "tilesets.tilesets";

/**
 * The archives of a routing dataset published with FDL v2: archive name (`nodes`, `walk`...) to the
 * key of its asset in the store. `rev` is a version number, a range such as "^2", or a commit ID (default: latest)
 */
export async function datasetArchives(store: Store, rev = "latest"): Promise<Map<string, string>> {
  const version = await open(store, rev, [TILES_TABLE]);
  const files = tableFiles(version, TILES_TABLE);
  if (!files) throw new Error(`the dataset has no ${TILES_TABLE} table`);
  const rows = await Promise.all(
    files.map(async (f) =>
      readRows<{ name: string; sha256: string }>(await openParquet(store, f), { columns: ["name", "sha256"] }),
    ),
  );
  return new Map(rows.flat().map((r) => [r.name, `assets/${r.sha256}`]));
}

/** A pmtiles Source reading one object of a store */
export const storeSource = (store: Store, key: string): Source => ({
  getKey: () => key,
  getBytes: async (offset, length) => ({ data: await store.range(key, offset, length) }),
});

/**
 * The networks of every profile of a routing dataset, read through `store` (httpStore in a
 * browser, an R2 or service-binding store in a worker). The version and its archives are looked
 * up once and the node tiles are shared by the profiles; a failed lookup is tried again on the
 * next call
 */
export function datasetNetworks(
  store: Store,
  rev = "latest",
  options?: NetworkOptions,
): (profile: string) => Promise<Network> {
  let opened: Promise<(profile: string) => Network> | undefined;
  const open = () => {
    const p = datasetArchives(store, rev).then((archives) =>
      pmtilesNetworks((name) => {
        const key = archives.get(name);
        if (!key) throw new Error(`the dataset has no ${name} archive`);
        return storeSource(store, key);
      }, options),
    );
    p.catch(() => opened === p && (opened = undefined));
    return p;
  };
  return async (profile) => (await (opened ??= open()))(profile);
}

/** The network of one profile of a routing dataset (see datasetNetworks) */
export const datasetNetwork = (store: Store, profile: string, rev = "latest"): Promise<Network> =>
  datasetNetworks(store, rev)(profile);
