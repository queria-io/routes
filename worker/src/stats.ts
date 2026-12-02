// 到達圏の中の人口・世帯・施設 (stats)。Queria の area_profile データセットの profile.mesh_250m (国勢調査の 250m メッシュ
// ごとの人口と世帯、施設の件数) を、到達圏が重なる面積の割合 (@queria-io/routing の meshShares) で按分して合計する。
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

/**
 * 按分して合計する国勢調査の列。応答では census_ を外した名前で返す。年齢は 0〜14・15〜64・65 以上・75 以上・
 * 85 以上・95 以上 (以上の区分は上の区分を含む) で、それぞれ男女別の列がある
 */
export const CENSUS_COLUMNS = [
  "census_population",
  "census_population_male",
  "census_population_female",
  "census_population_under_15",
  "census_population_under_15_male",
  "census_population_under_15_female",
  "census_population_15_64",
  "census_population_15_64_male",
  "census_population_15_64_female",
  "census_population_65_over",
  "census_population_65_over_male",
  "census_population_65_over_female",
  "census_population_75_over",
  "census_population_75_over_male",
  "census_population_75_over_female",
  "census_population_85_over",
  "census_population_85_over_male",
  "census_population_85_over_female",
  "census_population_95_over",
  "census_population_95_over_male",
  "census_population_95_over_female",
  "census_foreign_population",
  "census_households",
  "census_general_households",
  "census_households_1_person",
  "census_households_2_person",
  "census_households_3_person",
  "census_households_4_person",
  "census_households_5_person",
  "census_households_6_person",
  "census_households_7_over_person",
  "census_nuclear_family_households",
  "census_households_with_under_6",
  "census_households_with_65_over",
  "census_elderly_single_households",
  "census_elderly_couple_households",
] as const;

/** 按分して合計する施設の件数の列 (overturemaps の place を 250m メッシュで数えたもの) */
export const FACILITY_COLUMNS = [
  "facility_count",
  "food_count",
  "grocery_count",
  "shopping_count",
  "medical_count",
  "education_count",
] as const;

type Column = (typeof CENSUS_COLUMNS)[number] | (typeof FACILITY_COLUMNS)[number];

export type MeshRow = { mesh_code: string } & Partial<Record<Column, number | bigint | null>>;

/** メッシュの表。rows はメッシュコードの行を返す (行の無いメッシュは人口も施設も 0) */
export type MeshTable = { version: string; rows: (codes: string[]) => Promise<MeshRow[]> };

export type LoadMeshes = (waitUntil?: (p: Promise<unknown>) => void) => Promise<MeshTable>;

/** 合計と、値のあるメッシュの数 */
export type Sums = Record<string, number> & { meshes: number };

const sumOf = (
  shares: MeshShare[],
  byCode: Map<string, MeshRow>,
  columns: readonly Column[],
  rename: (column: Column) => string,
): Sums => {
  const sum = (column: Column) =>
    Math.round(
      shares.reduce((s, { code, share }) => s + Number(byCode.get(code)?.[column] ?? 0) * share, 0),
    );
  const meshes = shares.filter((s) => byCode.get(s.code)?.[columns[0]] != null).length;
  return { ...Object.fromEntries(columns.map((c) => [rename(c), sum(c)])), meshes };
};

const byCodeOf = (rows: MeshRow[]) => new Map(rows.map((r) => [r.mesh_code, r]));

/**
 * 国勢調査の値に重なる割合を掛けて合計し、人数は整数に丸める。秘匿で内訳が NULL のメッシュは 0 として数える。
 * meshes は人口の行がある (施設だけのメッシュを除く) メッシュの数
 */
export const censusOf = (shares: MeshShare[], rows: MeshRow[]): Sums =>
  sumOf(shares, byCodeOf(rows), CENSUS_COLUMNS, (c) => c.replace(/^census_/, ""));

/**
 * 施設の件数に重なる割合を掛けて合計し、整数に丸める。メッシュの中で施設が一様にあると仮定するので、
 * 端のメッシュの分は概数になる。meshes は施設の件数の行があるメッシュの数
 */
export const facilitiesOf = (shares: MeshShare[], rows: MeshRow[]): Sums =>
  sumOf(shares, byCodeOf(rows), FACILITY_COLUMNS, (c) => c);

/** 地図に塗るための、メッシュごとの重なる割合と値 (按分する前の値) */
export type MeshValue = {
  mesh_code: string;
  share: number;
  population: number | null;
  households: number | null;
  facilities: number | null;
};

const num = (v: number | bigint | null | undefined) => (v == null ? null : Number(v));

/** 重なる割合は小数 4 桁に丸める。行の無いメッシュは値を null にする */
export const meshValuesOf = (shares: MeshShare[], rows: MeshRow[]): MeshValue[] => {
  const byCode = byCodeOf(rows);
  return shares.map(({ code, share }) => {
    const row = byCode.get(code);
    return {
      mesh_code: code,
      share: Math.round(share * 1e4) / 1e4,
      population: num(row?.census_population),
      households: num(row?.census_households),
      facilities: num(row?.facility_count),
    };
  });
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
      ["mesh_code", ...CENSUS_COLUMNS, ...FACILITY_COLUMNS],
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
