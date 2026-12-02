import { open, openParquet, readRows, type Store, tableFiles } from "@queria-io/fdl-js";
import type { Source } from "pmtiles";
import { type Network, pmtilesNetwork } from "./source.js";

/** The table of a routing dataset that lists its archives (name, sha256 of the asset) */
export const TILES_TABLE = "main.tiles";

/**
 * The archives of a routing dataset published with FDL: archive name (`nodes`, `walk`...) to the
 * key of its asset in the store. `rev` is a version ID, a tag or a branch (default: HEAD)
 */
export async function datasetArchives(store: Store, rev = "HEAD"): Promise<Map<string, string>> {
  const version = await open(store, rev);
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
 * The network of one profile of a routing dataset, read through `store`
 * (httpStore in a browser, an R2 or service-binding store in a worker)
 */
export async function datasetNetwork(store: Store, profile: string, rev = "HEAD"): Promise<Network> {
  const archives = await datasetArchives(store, rev);
  return pmtilesNetwork((name) => {
    const key = archives.get(name);
    if (!key) throw new Error(`the dataset has no ${name} archive`);
    return storeSource(store, key);
  }, profile);
}
