// 道路網の索引。Queria の routes データセットの経路タイルを R2 のバケットに置き、使用中のバージョンを切り替える (pnpm index)。
// src/sdb.generated.ts を書き換えたときは、コミットして Worker もデプロイする
import assert from "node:assert/strict";

import { fdlSource } from "@queria-io/fdl-files/sdb";
import { describeSource } from "static-db-builder/build";
import { isochrone, matrix, pmtilesNetworks, polygonCells, route } from "@queria-io/routes";
import { defineConfig } from "static-db-builder/config";
import { pmtiles } from "static-db-builder/engine/pmtiles";
import { r2 } from "static-db-builder/host/r2";

import type { Database, Rows } from "./src/sdb.generated";

const fdl = fdlSource(describeSource);
const DATASET = "https://data.queria.io/datasets/queria/routes/";

const SHINJUKU = { lng: 139.7006, lat: 35.6896 };
const YOYOGI = { lng: 139.7021, lat: 35.6831 };
const NAHA = { lng: 127.6792, lat: 26.2124 };

const between = (value: number | null | undefined, min: number, max: number, what: string) =>
  assert(
    value != null && value >= min && value <= max,
    `${what}: ${value} is not in ${min}-${max}`,
  );

export default defineConfig<Rows, unknown>({
  source: fdl(DATASET, { schema: "tilesets" }),
  select: { tilesets: ["name", "sha256"] },
  indexes: {
    tilesets: {
      // アセットの名前は中身の sha256。metadata はタイルの形式 (docs/spec.md) で、違う形式のタイルを置かない・読まない
      archive: pmtiles("name", {
        file: "sha256",
        from: `${DATASET}assets/`,
        sha256: "sha256",
        metadata: { spec: "routing-tiles/1" },
      }),
    },
  },
  host: r2({
    accountId: process.env.CLOUDFLARE_ACCOUNT_ID ?? "",
    bucket: process.env.R2_INDEX_BUCKET ?? "routes-tiles",
  }),
  check: {
    // 作った索引と R2 に置いた索引で、API と同じ計算をする。どれかが外れたら使用中のバージョンを切り替えない
    async expect({ tilesets }: Database) {
      const network = pmtilesNetworks(tilesets.archive);
      const ends = { sources: [SHINJUKU], targets: [YOYOGI], maxMinutes: 30 };
      const [walk, flat, car, naha, legs] = await Promise.all([
        matrix(network("walk"), ends),
        matrix(network("walk_flat"), ends),
        matrix(network("car"), ends),
        isochrone(network("walk"), { center: NAHA, minutes: 10 }),
        route(network("car"), { points: [SHINJUKU, YOYOGI], maxMinutes: 30 }),
      ]);
      between(walk.minutes[0][0], 7, 20, "walk from Shinjuku to Yoyogi");
      between(flat.minutes[0][0], 7, 20, "walk_flat from Shinjuku to Yoyogi");
      between(car.minutes[0][0], 1, 10, "car from Shinjuku to Yoyogi");
      between(legs.legs[0]?.minutes, 1, 10, "route from Shinjuku to Yoyogi");
      // 0.001 度四方 (約 100m) のマスの数
      between(polygonCells(naha, 0.001).length, 40, 250, "10 minutes on foot from Naha");
    },
  },
});
