# routing

道路網を地図タイルに分けた経路タイルと、それを読んで到達圏を計算するライブラリです。到達圏の計算はブラウザでも Cloudflare Workers などのサーバーレス環境でも同じコードで動きます。探索が届いたタイルだけを読むので、広い道路網を全部読み込まずに計算できます。

- `docs/spec.md`: 経路タイルの仕様（PMTiles v3、ズーム 12、節点と移動手段ごとの隣接リスト）
- `build/`: OpenStreetMap の抽出（`.osm.pbf`）から経路タイルを作る Python のスクリプト
- `js/`: 経路タイルを読んで到達圏を計算する TypeScript のライブラリ（npm `@queria-io/routing`）
- 直下: 日本の経路タイルを Queria のデータセット `routing` として公開するビルド（`main.py`・`models/`・`tabledoc.yml`）。毎月 `.github/workflows/sync.yml` が OpenStreetMap の日本の抽出から作り直す

## 使い方

```ts
import { isochrone, pmtilesNetwork } from "@queria-io/routing";

const network = pmtilesNetwork((name) => `https://example.com/tiles/${name}.pmtiles`, "walk");
const cells = await isochrone(network, { center: { lng: 139.3943, lat: 35.6795 }, minutes: 10, deg: 0.001 });
```

Queria のデータセット `routing` の経路タイルは、名前（`main.tiles` の `name`）からアセットを引いて読めます。

```ts
import { httpStore } from "@queria-io/fdl-js";
import { datasetNetworks, isochrone } from "@queria-io/routing";

const networks = datasetNetworks(httpStore("https://data.queria.io/datasets/queria/routing/"));
const walk = await networks("walk");
const car = await networks("car");
```

`datasetNetworks` はバージョンと一覧の表を 1 度だけ読み、節点のタイルを移動手段のあいだで共有します。読んだタイルはアーカイブごとに最大 512 個（`CACHED_TILES`、引数 `size` で変更できます）まで持ち、超えると最後に使ってから最も時間の経ったものを捨てます。読めなかったタイルは持たず、次の呼び出しで読み直します。

`cells` は到達圏に入るマス（経度・緯度を `deg` で割って切り捨てた整数の組）の配列です。既定では中心に `minutes` 分以内で着ける範囲（`direction: "in"`）を返し、`direction: "out"` で中心から `minutes` 分以内に行ける範囲を返します。

## 計算方法

1. 中心から最も近い道に中心を寄せ、その道の途中から所要時間を数えます。30 個の節点まで行けない孤立した道は使わず、次に近い道を使います
2. ダイクストラ法で探索します。隣のタイルの節点に着いたときに、そのタイルを読みます
3. 時間内に着いた道（時間切れの道は着ける位置まで）が通るマスを到達圏とします

## データセット

`main.py` が OpenStreetMap の日本の抽出（Geofabrik の `japan-latest.osm.pbf`）を取得し、`routing_build.osm` と `routing_build.build` で経路タイルを作って `data/assets/<sha256>` に置き、dbt で一覧の表 `main.tiles` を作ります。`scripts/build.sh` がこれを実行し、fdl で Queria に新しいバージョンとして公開します。手元の抽出で試すときは `OSM_PBF` にそのパスを渡します。

```bash
git clone https://github.com/queria-io/dataset-shared.git shared
uv sync
OSM_PBF=japan-latest.osm.pbf scripts/build.sh
```

## 開発

```bash
cd js
pnpm install
pnpm test
pnpm typecheck

cd build
uv run pytest
uv run python -m routing_build.osm EXTRACT.osm.pbf edges.parquet nodes.parquet
uv run python -m routing_build.build edges.parquet nodes.parquet OUT_DIR
```

`routing_build.osm` は道路（`highway`）の way を交差点で切り、形を 5m の許容差で間引いて、道路の区間（road_edge）と節点（road_node）の Parquet にします。徒歩・自転車・車で通れるかは `access`・`foot`・`bicycle`・`motor_vehicle` などのタグから決め、車の一方通行は `oneway`・`junction=roundabout` と高速道路（`highway=motorway`）から決めます。`routing_build.build` はその Parquet から経路タイルを作ります。

OpenStreetMap から作った経路タイルは ODbL のデータベースです。配布するときは © OpenStreetMap contributors を表示してください。

## リリース

`js/` を変える PR が main にマージされると、`.github/workflows/release.yml` が Conventional Commits からバージョンを決め（fix はパッチ、feat と破壊的変更はマイナー）、タグと GitHub Release を作って npm に stage します。公開はメンテナーが npmjs.com（または `npm stage approve`）で 2FA で承認したときに行われます。`js/package.json` の version は手で書き換えません。

## ライセンス

MIT License。`js/test/isochrone.test.ts` の一部の試験は Valhalla（MIT License）の `test/isochrone.cc` から、`build/tests/test_osm.py` の試験は OSRM（BSD-2-Clause）の `features/car/oneway.feature` から移しました。
