// 到達圏の中の人口・世帯・施設 (stats)。Queria の area_profile データセットの profile.mesh_250m (国勢調査の 250m メッシュ
// ごとの人口と世帯、施設の件数) を、到達圏が重なる面積の割合 (@queria-io/routing の meshShares) で按分して合計する。
// メッシュの中では人が一様に住んでいると仮定する。施設は按分せず、到達圏の端のメッシュだけ profile.mesh_250m_facility の
// 点が到達圏に入るかで数える
import {
  cacheApiFooterCache,
  type DataFile,
  type HttpOptions,
  httpStore,
  openParquet,
  readWhere,
  openRef,
  readRows as readParquetRows,
  type RowRange,
  rowRangesFor,
  type Store,
  tableFiles,
  type Version,
} from "@queria-io/fdl-js";
import type { MeshShare, MultiPolygon } from "@queria-io/routing";

import { Unavailable, versionName } from "./source";

export const MESH_TABLE = "profile.mesh_250m";
export const FACILITY_TABLE = "profile.mesh_250m_facility";
export const CITY_TABLE = "profile.mesh_250m_city";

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

/** 按分して合計する施設の件数の列 (Queria の poi の閉店を除いた店舗・施設を 250m メッシュで数えたもの) */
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

/** 店舗・施設 1 件。category は food・grocery・shopping・medical・education か、どれでもなければ null */
export type FacilityPoint = {
  mesh_code: string;
  longitude: number;
  latitude: number;
  category: string | null;
};

/**
 * メッシュの表。rows はメッシュコードの行を返す (行の無いメッシュは人口も施設も 0)。
 * points はメッシュコードの店舗・施設の点を返す
 */
export type MeshTable = {
  version: string;
  rows: (codes: string[]) => Promise<MeshRow[]>;
  points: (codes: string[]) => Promise<FacilityPoint[]>;
  /** 市区町村コードの 250m メッシュ (profile.mesh_250m_city)。テストの表では省いてよい */
  cityMeshes?: (cityCode: string) => Promise<string[]>;
};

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

/** 点が多角形の中にあるか (偶奇の規則。MultiPolygon の多角形は重ならないので、穴も含めて全部の環で数える) */
export const insideArea = (area: MultiPolygon, [px, py]: readonly [number, number]): boolean =>
  area.coordinates.flat().reduce(
    (odd, ring) =>
      ring.reduce((o, [x, y], i) => {
        const [nx, ny] = ring[(i + 1) % ring.length];
        return y > py !== ny > py && px < ((nx - x) * (py - y)) / (ny - y) + x ? !o : o;
      }, odd),
    false,
  );

/** 到達圏の端 (一部だけ重なる) のメッシュ。施設はこのメッシュの点だけを読む */
export const edgeMeshes = (shares: MeshShare[]): string[] =>
  shares.filter((s) => s.share < 1).map((s) => s.code);

/**
 * 施設の件数。到達圏に丸ごと入るメッシュは profile.mesh_250m の件数を足し、端のメッシュは点 (points) のうち
 * 到達圏に入るものを数える。meshes は施設の件数の行があるメッシュの数
 */
export const facilitiesOf = (
  shares: MeshShare[],
  rows: MeshRow[],
  points: FacilityPoint[],
  area: MultiPolygon,
): Sums => {
  const byCode = byCodeOf(rows);
  const inner = sumOf(
    shares.filter((s) => s.share >= 1),
    byCode,
    FACILITY_COLUMNS,
    (c) => c,
  );
  const edge = new Set(edgeMeshes(shares));
  const counted = points
    .filter((p) => edge.has(p.mesh_code) && insideArea(area, [p.longitude, p.latitude]))
    .flatMap((p) => ["facility_count", ...(p.category ? [`${p.category}_count`] : [])]);
  const count = (c: string) => inner[c] + counted.filter((k) => k === c).length;
  const meshes = shares.filter((s) => byCode.get(s.code)?.facility_count != null).length;
  return { ...Object.fromEntries(FACILITY_COLUMNS.map((c) => [c, count(c)])), meshes };
};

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

/** Parquet のフッターを置く拠点のキャッシュ。Workers の外 (テスト) では使わない */
const footerCache = () =>
  typeof caches === "undefined" ? undefined : cacheApiFooterCache(caches.default);

/** 1 次メッシュ (上 4 桁) ごとに分けて書いたファイルの、その 1 次メッシュ。分けていなければ undefined */
const mesh1Of = (file: DataFile) => /mesh1_code=(\d{4})/.exec(file.key)?.[1];

/** 1 次メッシュごとに分けて mesh_code の順に並べた表から、メッシュコードの行を読む */
export const readRows = async <T extends { mesh_code: string }>(
  store: Store,
  files: DataFile[],
  codes: string[],
  columns: string[],
  keep: (row: T) => boolean = () => true,
): Promise<T[]> => {
  const cache = footerCache();
  const wanted = new Set(codes);
  const groups = Map.groupBy(codes, (c) => c.slice(0, 4));
  // ファイルは mesh_code の順に並ぶ。1 次メッシュの中では 2 次メッシュの行・列、3 次メッシュの行の順なので、
  // 上 7 桁 (東西 10km・南北 1km の帯) ごとに最小・最大で行グループを絞り、要るメッシュだけ残す。
  // まとめて最小・最大で読むと、南北に長い範囲では 1 次メッシュの東西いっぱいの行まで読む。
  // 1 つの行グループに帯がいくつも入るので、帯ごとの行グループを重ねてから 1 回ずつ読む
  const read = async (file: DataFile, group: string[]) => {
    const parquet = await openParquet(store, file, { cache });
    const column = parquet.columns?.find((c) => c.name === "mesh_code")?.physical ?? "mesh_code";
    const ranges = [...Map.groupBy(group.toSorted(), (c) => c.slice(0, 7)).values()]
      .flatMap((strip) =>
        rowRangesFor(parquet.metadata, column, { gte: strip[0], lte: strip[strip.length - 1] }),
      )
      .toSorted((a, b) => a.rowStart - b.rowStart)
      .reduce<RowRange[]>((out, r) => {
        const last = out.at(-1);
        if (last && r.rowStart <= last.rowEnd) last.rowEnd = Math.max(last.rowEnd, r.rowEnd);
        else out.push({ ...r });
        return out;
      }, []);
    const rows = await Promise.all(
      ranges.map((range) => readParquetRows<T>(parquet, { ...range, columns })),
    );
    return rows.flat().filter((r) => wanted.has(r.mesh_code) && keep(r));
  };
  const parts = files.every(mesh1Of)
    ? files.flatMap((f) => {
        const group = groups.get(mesh1Of(f)!);
        return group ? [read(f, group)] : [];
      })
    : files.map((f) => read(f, codes));
  return (await Promise.all(parts)).flat();
};

/** Queria のデータセットの refs/heads/main が指すバージョンの profile.mesh_250m と profile.mesh_250m_facility を読む */
export const fromMeshDataset = (dataset: string, options: HttpOptions = {}): LoadMeshes => {
  const store = httpStore(`https://data.queria.io/datasets/${dataset}/`, options);
  const main = openRef(store, "refs/heads/main");
  return async (waitUntil) => {
    const v: Version = await main.current();
    waitUntil?.(main.refresh().catch(console.error));
    const meshFiles = tableFiles(v, MESH_TABLE);
    if (!meshFiles) throw new Unavailable(`${MESH_TABLE} is missing`);
    // 施設の点の表は facilities を求められたときだけ読む。無いバージョンでも census と meshes は返す
    const pointFiles = tableFiles(v, FACILITY_TABLE);
    const meshColumns = ["mesh_code", ...CENSUS_COLUMNS, ...FACILITY_COLUMNS];
    const pointColumns = ["mesh_code", "longitude", "latitude", "category"];
    return {
      version: versionName(v, dataset.split("/").at(-1)!),
      rows: async (codes) =>
        codes.length ? readRows<MeshRow>(store, meshFiles, codes, meshColumns) : [],
      points: async (codes) => {
        if (!codes.length) return [];
        if (!pointFiles) throw new Unavailable(`${FACILITY_TABLE} is missing`);
        return readRows<FacilityPoint>(store, pointFiles, codes, pointColumns);
      },
      cityMeshes: async (cityCode) => {
        const files = tableFiles(v, CITY_TABLE);
        if (!files) throw new Unavailable(`${CITY_TABLE} is missing`);
        // city_code の順に並べた表なので、行グループの最小・最大で読む範囲を絞る
        const rows = await Promise.all(
          files.map(async (f) =>
            readWhere<{ mesh_code: string }>(
              await openParquet(store, f, { cache: footerCache() }),
              "city_code",
              cityCode,
              ["mesh_code"],
            ),
          ),
        );
        return rows.flat().map((r) => r.mesh_code);
      },
    };
  };
};
