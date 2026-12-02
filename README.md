# routing

道路網を地図タイルに分けた経路タイルと、それを読んで到達圏を計算するライブラリです。到達圏の計算はブラウザでも Cloudflare Workers などのサーバーレス環境でも同じコードで動きます。探索が届いたタイルだけを読むので、広い道路網を全部読み込まずに計算できます。

- `docs/spec.md`: 経路タイルの仕様（PMTiles v3、ズーム 12、節点と移動手段ごとの隣接リスト）
- `build/`: OpenStreetMap の抽出（`.osm.pbf`）から経路タイルを作る Python のスクリプト
- `js/`: 経路タイルを読んで到達圏を計算する TypeScript のライブラリ（npm `@queria-io/routing`）
- `worker/`: 到達圏の API（`routing.queria.io/v1/isochrone`）。Cloudflare Workers で `js/` のライブラリを呼ぶ

## 使い方

```ts
import { isochrone, pmtilesNetwork } from "@queria-io/routing";

const network = pmtilesNetwork((name) => `https://example.com/tiles/${name}.pmtiles`, "walk");
const cells = await isochrone(network, { center: { lng: 139.3943, lat: 35.6795 }, minutes: 10, deg: 0.001 });
```

`cells` は到達圏に入るマス（経度・緯度を `deg` で割って切り捨てた整数の組）の配列です。既定では中心に `minutes` 分以内で着ける範囲（`direction: "in"`）を返し、`direction: "out"` で中心から `minutes` 分以内に行ける範囲を返します。

`cellsToPolygon(cells, deg)` は、マスを合わせた形を GeoJSON の MultiPolygon（外周は反時計回り、穴は時計回り）にします。

## API

`worker/` は同じ計算を HTTP で返します。API キーは [queria.io](https://queria.io/settings/developer-keys) で発行します。

```bash
curl "https://routing.queria.io/v1/isochrone?lng=139.3943&lat=35.6795&minutes=10&mode=walk&key=qa_..."
```

応答は GeoJSON の Feature で、`geometry` が到達圏の MultiPolygon、`properties` が条件、`source` が経路タイルのバージョンと出典です。仕様は `/docs` と `/openapi.json` にあります。経路タイルは Queria の `routing` データセットの `main.tiles` が指すアセットを読みます。

分数の上限は徒歩・自転車が 60 分、車が 30 分です。東京都心（新宿駅）で測った結果は次のとおりです（Node.js、手元のファイルから読んだ値）。

| 条件 | マス | 計算時間 | 読んだ量 | 計算中に持つメモリ |
|---|---|---|---|---|
| 徒歩 60 分 | 5,628 | 0.5 秒 | 4.7MB | 13MB |
| 自転車 60 分 | 49,861 | 0.7 秒 | 8.9MB | 26MB |
| 車 30 分 | 10,117 | 1.0 秒 | 21.4MB | 62MB |
| 車 45 分 | 24,246 | 1.7 秒 | 35.3MB | 104MB |

車 45 分は Workers の isolate のメモリ（128MB）に収まらないので受けません。isolate の中で同時に流す計算は、上の値に（分数 ÷ 上限）² を掛けた見積もりの合計を 96MB までにし、入らない計算は前の計算が終わるまで待ちます。

## 計算方法

1. 中心から最も近い道に中心を寄せ、その道の途中から所要時間を数えます。30 個の節点まで行けない孤立した道は使わず、次に近い道を使います
2. ダイクストラ法で探索します。隣のタイルの節点に着いたときに、そのタイルを読みます
3. 時間内に着いた道（時間切れの道は着ける位置まで）が通るマスを到達圏とします

## 開発

```bash
cd js
pnpm install
pnpm test
pnpm typecheck

cd worker
pnpm install
pnpm test
pnpm typecheck
pnpm check

cd build
uv run pytest
uv run python -m routing_build.osm EXTRACT.osm.pbf edges.parquet nodes.parquet
uv run python -m routing_build.build edges.parquet nodes.parquet OUT_DIR
```

`routing_build.osm` は道路（`highway`）の way を交差点で切り、形を 5m の許容差で間引いて、道路の区間（road_edge）と節点（road_node）の Parquet にします。徒歩・自転車・車で通れるかは `access`・`foot`・`bicycle`・`motor_vehicle` などのタグから決め、車の一方通行は `oneway`・`junction=roundabout` と高速道路（`highway=motorway`）から決めます。`routing_build.build` はその Parquet から経路タイルを作ります。

OpenStreetMap から作った経路タイルは ODbL のデータベースです。配布するときは © OpenStreetMap contributors を表示してください。

## ライセンス

MIT License。`js/test/isochrone.test.ts` の一部の試験は Valhalla（MIT License）の `test/isochrone.cc` から、`build/tests/test_osm.py` の試験は OSRM（BSD-2-Clause）の `features/car/oneway.feature` から移しました。
