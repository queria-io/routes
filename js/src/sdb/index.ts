// The static-db-builder plugin that puts routing tiles in an index: networks() goes in sdb.config.ts
import {
  callOf,
  type EnginePlugin,
  type PluginInput,
  type PluginOutput,
  type SearchSetting,
} from "static-db-builder/plugin";
import { write } from "./build.js";
import { routes } from "./client.js";

const COLUMNS = ["name", "sha256"];

export type NetworksOptions = {
  /** Where the archives are, by sha256: a URL such as `https://data.queria.io/datasets/queria/routes/assets/`, or a folder */
  assets: string;
};
type NetworksSetting = SearchSetting & NetworksOptions;

const compile = async ({ tables, use }: PluginInput): Promise<PluginOutput> => {
  const client = use("@queria-io/routes/sdb/client", "routes");
  const declared = Object.entries(tables).map(([table, { schema, searches }]) => {
    const [[search, setting], ...others] = Object.entries(searches as Record<string, NetworksSetting>);
    if (others.length) throw new Error(`indexes.${table}: declare networks() once`);
    for (const column of COLUMNS)
      if (schema[column]?.kind !== "text") throw new Error(`indexes.${table}: needs the text column ${column}`);
    return {
      table,
      index: {
        ...routes(schema, search),
        write: (context: Parameters<typeof write>[0]) => write(context, setting.assets),
      },
      code: `${client}(${JSON.stringify(schema)}, ${JSON.stringify(search)})`,
    };
  });
  return {
    indexes: Object.fromEntries(declared.map(({ table, index }) => [table, index])),
    code: { indexes: Object.fromEntries(declared.map(({ table, code }) => [table, code])) },
  };
};

const plugin: EnginePlugin = { name: "routes", compile };

/**
 * The road networks of a table that lists PMTiles archives (`name` and `sha256`), such as
 * tilesets.tilesets of a routing dataset. The app opens one with `db.<table>.<search>("walk")`
 */
export const networks = ({ assets }: NetworksOptions): NetworksSetting => ({
  plugin,
  code: callOf("@queria-io/routes/sdb", "networks", { assets }),
  assets,
});
