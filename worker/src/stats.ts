// 到達圏の中の人口 (stats)。Queria の area_profile データセットの profile.mesh_250m (国勢調査の 250m メッシュ
// ごとの人口と世帯) を、到達圏が重なる面積の割合 (@queria-io/routing の meshShares) で按分して合計する。
// メッシュの中では人が一様に住んでいると仮定する
import {
  cacheApiFooterCache,
  type DataFile,
  type HttpOptions,
  httpStore,
  openParquet,
  openRef,
  readWhere,
  type Store,
  tableFiles,
  type Version,
} from "@queria-io/fdl-js";
import type { MeshShare } from "@queria-io/routing";

import { Unavailable, versionName } from "./source";

export const MESH_TABLE = "profile.mesh_250m";

/** 按分して合計する列 */
export const CENSUS_COLUMNS = [
  "census_population",
  "census_households",
  "census_population_under_15",
  "census_population_15_64",
  "census_population_65_over",
  "census_population_75_over",
  "census_foreign_population",
] as const;

export type MeshRow = { mesh_code: string } & Partial<
  Record<(typeof CENSUS_COLUMNS)[number], number | bigint | null>
>;

/** メッシュの表。rows はメッシュコードの行を返す (行の無いメッシュは人口も世帯も 0) */
export type MeshTable = { version: string; rows: (codes: string[]) => Promise<MeshRow[]> };

export type LoadMeshes = (waitUntil?: (p: Promise<unknown>) => void) => Promise<MeshTable>;

export type Census = {
  population: number;
  households: number;
  population_under_15: number;
  population_15_64: number;
  population_65_over: number;
  population_75_over: number;
  foreign_population: number;
  meshes: number;
};

/** 重なる割合を掛けて合計し、人数は整数に丸める。秘匿で内訳が NULL のメッシュは 0 として数える */
export const censusOf = (shares: MeshShare[], rows: MeshRow[]): Census => {
  const byCode = new Map(rows.map((r) => [r.mesh_code, r]));
  const sum = (column: (typeof CENSUS_COLUMNS)[number]) =>
    Math.round(
      shares.reduce((s, { code, share }) => s + Number(byCode.get(code)?.[column] ?? 0) * share, 0),
    );
  return {
    population: sum("census_population"),
    households: sum("census_households"),
    population_under_15: sum("census_population_under_15"),
    population_15_64: sum("census_population_15_64"),
    population_65_over: sum("census_population_65_over"),
    population_75_over: sum("census_population_75_over"),
    foreign_population: sum("census_foreign_population"),
    meshes: shares.filter((s) => byCode.has(s.code)).length,
  };
};

/** 1 次メッシュ (上 4 桁) ごとに分けて書いたファイルの、その 1 次メッシュ。分けていなければ undefined */
const mesh1Of = (file: DataFile) => /mesh1_code=(\d{4})/.exec(file.key)?.[1];

const readRows = async (store: Store, files: DataFile[], codes: string[]): Promise<MeshRow[]> => {
  const cache = typeof caches === "undefined" ? undefined : cacheApiFooterCache(caches.default);
  const wanted = new Set(codes);
  const groups = Map.groupBy(codes, (c) => c.slice(0, 4));
  const read = async (file: DataFile, group: string[]) => {
    const sorted = group.toSorted();
    // ファイルは mesh_code の順に並ぶので、行グループの最小・最大で読む範囲を絞ってから、要るメッシュだけ残す
    const rows = await readWhere<MeshRow>(
      await openParquet(store, file, { cache }),
      "mesh_code",
      { gte: sorted[0], lte: sorted.at(-1)! },
      ["mesh_code", ...CENSUS_COLUMNS],
    );
    return rows.filter((r) => wanted.has(r.mesh_code));
  };
  const parts = files.every(mesh1Of)
    ? files.flatMap((f) => {
        const group = groups.get(mesh1Of(f)!);
        return group ? [read(f, group)] : [];
      })
    : files.map((f) => read(f, codes));
  return (await Promise.all(parts)).flat();
};

/** Queria のデータセットの refs/heads/main が指すバージョンの profile.mesh_250m を読む */
export const fromMeshDataset = (dataset: string, options: HttpOptions = {}): LoadMeshes => {
  const store = httpStore(`https://data.queria.io/datasets/${dataset}/`, options);
  const main = openRef(store, "refs/heads/main");
  return async (waitUntil) => {
    const v: Version = await main.current();
    waitUntil?.(main.refresh().catch(console.error));
    const files = tableFiles(v, MESH_TABLE);
    if (!files) throw new Unavailable(`${MESH_TABLE} is missing`);
    return {
      version: versionName(v, dataset.split("/").at(-1)!),
      rows: (codes) => (codes.length ? readRows(store, files, codes) : Promise.resolve([])),
    };
  };
};
