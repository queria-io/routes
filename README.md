# routing

道路網を地図タイルに分けた経路タイルと、それを読んで到達圏を計算するライブラリです。到達圏の計算はブラウザでも Cloudflare Workers などのサーバーレス環境でも同じコードで動きます。探索が届いたタイルだけを読むので、広い道路網を全部読み込まずに計算できます。

- `docs/spec.md`: 経路タイルの仕様（PMTiles v3、ズーム 12、節点と移動手段ごとの隣接リスト）
- `build/`: OpenStreetMap の抽出（`.osm.pbf`）から経路タイルを作る Python のスクリプト
- `js/`: 経路タイルを読んで到達圏を計算する TypeScript のライブラリ（npm `@queria-io/routing`）
- `worker/`: 到達圏と所要時間の API（`routing.queria.io/v1/isochrone`・`/v1/matrix`）。Cloudflare Workers で `js/` のライブラリを呼ぶ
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

`datasetNetworks` はバージョンと一覧の表を 1 度だけ読み、節点のタイルを移動手段のあいだで共有します。読んだタイルはアーカイブごとに最大 512 個（`CACHED_TILES`、引数 `options.size` で変更できます。`options.maxBytes` でバイト数の上限も置けます）まで持ち、超えると最後に使ってから最も時間の経ったものを捨てます。読めなかったタイルは持たず、次の呼び出しで読み直します。

`cells` は到達圏に入るマス（経度・緯度を `deg` で割って切り捨てた整数の組）の配列です。既定では中心に `minutes` 分以内で着ける範囲（`direction: "in"`）を返し、`direction: "out"` で中心から `minutes` 分以内に行ける範囲を返します。

`cellsToPolygon(cells, deg)` は、マスを合わせた形を GeoJSON の MultiPolygon（外周は反時計回り、穴は時計回り）にします。

`matrix` は、出発地から目的地への所要時間をすべての組について返します。

```ts
import { matrix } from "@queria-io/routing";

const { minutes } = await matrix(network, {
  sources: [{ lng: 139.3943, lat: 35.6795 }],
  targets: [{ lng: 139.4007, lat: 35.6716 }, { lng: 139.3876, lat: 35.6614 }],
  maxMinutes: 30,
});
// minutes[i][j]: sources[i] から targets[j] までの分。maxMinutes までに着かない組は null
```

地点は到達圏と同じく最も近い道に寄せます。探索は出発地と目的地の少ない側の地点ごとに 1 回ずつ行い（出発地からは `out`、目的地へは `in`）、反対側の地点がすべて決まったところで止めます。2 つの地点が同じ道の上にあるときは、その道に沿った時間も比べます。

## API

`worker/` は同じ計算を HTTP で返します。API キーは [queria.io](https://queria.io/settings/developer-keys) で発行します。

```bash
curl "https://routing.queria.io/v1/isochrone?lng=139.3943&lat=35.6795&minutes=10&mode=walk&key=qa_..."
```

応答は GeoJSON の Feature で、`geometry` が到達圏の MultiPolygon、`properties` が条件、`source` が経路タイルのバージョンと出典です。仕様は `/docs` と `/openapi.json` にあります。経路タイルは Queria の `routing` データセットの `main.tiles` が指すアセットを読みます。

所要時間は `POST /v1/matrix` に出発地と目的地を JSON で渡します。

```bash
curl -X POST "https://routing.queria.io/v1/matrix?key=qa_..." -H "Content-Type: application/json" \
  -d '{"sources":[{"lng":139.3943,"lat":35.6795}],"targets":[{"lng":139.4007,"lat":35.6716}],"mode":"walk"}'
```

応答の `minutes[i][j]` が `sources[i]` から `targets[j]` までの分です。`max_minutes`（既定は到達圏の上限と同じ）までに着かない組は `null` です。徒歩では、不動産の表示に関する公正競争規約の徒歩所要時間（道路距離 80m を 1 分とし、1 分未満は切り上げ）を `listing_minutes` で返します。経路タイルの徒歩は分速 80m なので、道路距離は所要時間から求めます。`sources`・`targets` には道に寄せた位置と、渡した地点からの直線距離（`distance_m`、所要時間には入りません）を返します。

分数の上限は徒歩・自転車が 60 分、車が 30 分です。東京都心（新宿駅）で測った結果は次のとおりです（Node.js、手元のファイルから読んだ値）。

| 条件 | マス | 計算時間 | 読んだ量 | 計算中に持つメモリ |
|---|---|---|---|---|
| 徒歩 60 分 | 5,628 | 0.5 秒 | 4.7MB | 13MB |
| 自転車 60 分 | 49,861 | 0.7 秒 | 8.9MB | 26MB |
| 車 30 分 | 10,117 | 1.0 秒 | 21.4MB | 62MB |
| 車 45 分 | 24,246 | 1.7 秒 | 35.3MB | 104MB |

車 45 分は Workers の isolate のメモリ（128MB）に収まらないので受けません。isolate の中で同時に流す計算は、上の値に（分数 ÷ 上限）² を掛けた見積もりの合計を 96MB までにし、入らない計算は前の計算が終わるまで待ちます。

所要時間の探索は、出発地と目的地の少ない側の地点ごとに 1 回で、1 回の手間は分数とともに増えます。そこで「少ない側の地点数 × `max_minutes`」に上限を置き、徒歩 6,000、自転車 3,000、車 300 までとしました（車 30 分なら少ない側 10 地点、車 15 分なら 20 地点）。多い側は 1,000 地点までです。同じ条件で測った結果は次のとおりです。地点は正方形の中に格子状に置き、次の探索のために持っておく経路タイルは Worker と同じくアーカイブごとに 24MB までにしています。

| 条件 | 地点を置いた範囲 | 計算時間 | 読んだ量 | 計算中に持つメモリ |
|---|---|---|---|---|
| 徒歩 30 分、1,000 × 100 | 6km 四方 | 2.9 秒 | 7.5MB | 33MB |
| 徒歩 60 分、100 × 100 | 15km 四方 | 3.6 秒 | 12.4MB | 43MB |
| 徒歩 60 分、100 × 100 | 60km 四方 | 6.6 秒 | 89.5MB | 78MB |
| 自転車 60 分、50 × 100 | 15km 四方 | 10.6 秒 | 14.5MB | 55MB |
| 車 30 分、10 × 100 | 10km・30km 四方 | 7.6 秒 | 159.3MB | 49MB |
| 車 15 分、20 × 1,000 | 15km 四方 | 3.1 秒 | 16.4MB | 48MB |

計算中に持つメモリは、計算の途中でガベージコレクションをかけたあとの値です。車 30 分は 1 回の探索で 24MB より多くの経路タイルを使うので、探索ごとに読み直します（Worker では拠点のキャッシュから読みます）。所要時間の計算は、どの移動手段も isolate の中で 1 つずつ行います。

測り方: 関東の OpenStreetMap（openstreetmap.fr の抽出）から経路タイルを作り、`js/bench/matrix.ts` で新宿駅の周りに地点を置いて流しました。

## 計算方法

1. 中心から最も近い道に中心を寄せ、その道の途中から所要時間を数えます。30 個の節点まで行けない孤立した道は使わず、次に近い道を使います。1km 以内に道が無い地点は寄せません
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

## リリース

`js/` を変える PR が main にマージされると、`.github/workflows/release.yml` が Conventional Commits からバージョンを決め（fix はパッチ、feat と破壊的変更はマイナー）、タグと GitHub Release を作って npm に stage します。公開はメンテナーが npmjs.com（または `npm stage approve`）で 2FA で承認したときに行われます。`js/package.json` の version は手で書き換えません。

## ライセンス

MIT License。`js/test/isochrone.test.ts` の一部の試験は Valhalla（MIT License）の `test/isochrone.cc` から、`build/tests/test_osm.py` の試験は OSRM（BSD-2-Clause）の `features/car/oneway.feature` から移しました。
