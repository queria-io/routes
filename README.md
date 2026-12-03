# routing

道路網を地図タイルに分けた経路タイルと、それを読んで到達圏を計算するライブラリです。到達圏の計算はブラウザでも Cloudflare Workers などのサーバーレス環境でも同じコードで動きます。探索が届いたタイルだけを読むので、広い道路網を全部読み込まずに計算できます。

- `docs/spec.md`: 経路タイルの仕様（PMTiles v3、ズーム 12、節点と移動手段ごとの隣接リスト）
- `docs/accuracy.md`: 到達圏の形と所要時間を Valhalla と、`stats=census` の人口を町丁目の按分と比較した結果
- `build/`: OpenStreetMap の抽出（`.osm.pbf`）から経路タイルを作る Python のスクリプト
- `js/`: 経路タイルを読んで到達圏を計算する TypeScript のライブラリ（npm `@queria-io/routing`）
- `worker/`: 到達圏・所要時間・範囲の中の統計・需要に対して店が少ない地域の API（`routing.queria.io/v1/isochrone`・`/v1/matrix`・`/v1/stats`・`/v1/threshold`・`/v1/saturation`）。Cloudflare Workers で `js/` のライブラリを呼ぶ
- 直下: 日本の経路タイルを Queria のデータセット `routing` として公開するビルド（`main.py`・`models/`・`tabledoc.yml`）。毎月 `.github/workflows/sync.yml` が OpenStreetMap の日本の抽出から作り直す

## 使い方

```ts
import { isochrone, pmtilesNetwork } from "@queria-io/routing";

const network = pmtilesNetwork((name) => `https://example.com/tiles/${name}.pmtiles`, "walk");
const area = await isochrone(network, { center: { lng: 139.3943, lat: 35.6795 }, minutes: 10 });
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

`area` は到達圏の GeoJSON の MultiPolygon（外周は反時計回り、穴は時計回り）です。既定では中心に `minutes` 分以内で着ける範囲（`direction: "in"`）を返し、`direction: "out"` で中心から `minutes` 分以内に行ける範囲を返します。輪郭は `spacing`（既定 30m）間隔の格子から引き、道から `offRoad`（既定 60m）までを徒歩で着ける範囲に含めます。

`polygonCells(area, deg)` は、`deg` 度四方のマスのうち中心が範囲に入るものを `[floor(lng / deg), floor(lat / deg)]` の組で返します。店などの地点を範囲と突き合わせるときに、マスの番号の比較で済みます。

`isochroneLevels(network, options)` は `options.minutes` 分まで 1 回探索し、それ以下の分数の到達圏を引く関数を返します。分数を変えて何度も輪郭を引くとき（人口が目標に届く分数を探すなど）に、探索をやり直さずに済みます。格子は長い方の探索で届いた道の上に置くので、同じ分数の `isochrone` と輪郭が格子の間隔ほどずれることがあります。

`meshShares(area, 250)` は、範囲が重なる地域メッシュ（JIS X 0410、1km・500m・250m・125m）のコードと、メッシュのうち範囲が覆う面積の割合（0〜1）を返します。メッシュごとの統計に割合を掛けて足すと、範囲の値になります（メッシュの中では一様に分布すると仮定します）。到達圏のほか、円や手で描いた範囲にも使えます。

```ts
import { meshShares } from "@queria-io/routing";

const shares = meshShares(area, 250);
// [{ code: "5339452612", share: 1 }, { code: "5339452621", share: 0.43 }, ...]
```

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

`stats` を付けると、到達圏の中の値を `properties.stats` に返します。カンマ区切りで複数指定でき（例: `stats=census,facilities,meshes`）、付けても 1 回と数えます。人口と世帯は Queria の `area_profile` データセットの `profile.mesh_250m`（250m メッシュごとに 1 行）を、到達圏が重なる面積の割合（`meshShares`）で按分して合計します。メッシュの中では人が一様に住んでいると仮定しています。

- `census`: 令和2年国勢調査の 250m メッシュ統計の人口・男女・年齢区分（15 歳未満・15〜64 歳・65 歳以上・75 歳以上・85 歳以上・95 歳以上、それぞれ男女別）・外国人人口・世帯数・世帯人員（1 人〜7 人以上）・核家族世帯・高齢単身世帯・高齢夫婦世帯・6 歳未満や 65 歳以上の世帯員のいる世帯。秘匿のメッシュは年齢や世帯の種類の内訳が無いので、内訳の合計が `population`・`households` に届かないことがあります
- `facilities`: 到達圏の中の閉店を除いた店舗・施設の件数（Queria の poi。自治体の台帳・公的な施設一覧・公式の店舗一覧・Overture Maps を突き合わせて重複を除いたもの）（全体・飲食・食料品・買い物・医療・教育）。到達圏に丸ごと入るメッシュは `profile.mesh_250m` の件数を足し、端のメッシュは `profile.mesh_250m_facility` の施設の位置が到達圏に入るかで数えます。按分はしません
- `meshes`: 重なる 250m メッシュごとのコード・割合と、按分する前のメッシュの人口・世帯・施設の件数。地図にメッシュを塗るときに使います

円や手で描いた範囲の中の値は `/v1/stats` で返します。中身は到達圏の `stats` と同じで、`stats` を省くと `census` を返します。

```bash
# 中心から半径 1km の円
curl "https://routing.queria.io/v1/stats?lng=139.3952&lat=35.6713&radius_m=1000&stats=census,facilities&key=qa_..."
# GeoJSON の Polygon か MultiPolygon（Feature に包んでもよい）
curl -X POST "https://routing.queria.io/v1/stats?key=qa_..." -H "Content-Type: application/json" \
  -d '{"area":{"type":"Polygon","coordinates":[[[139.38,35.66],[139.40,35.66],[139.40,35.68],[139.38,35.68],[139.38,35.66]]]},"stats":["census","meshes"]}'
```

円は球面上で中心から 64 方位に半径だけ進んだ点を結んだ多角形で、queria.io の SQL の関数 `trade_area_*` の円と同じ頂点です。半径は 10km まで、多角形は外接矩形が 250m メッシュ 20,000 個（約 1,250km²）・頂点 20,000 個までです。多角形の各環の向きは問いません（最初の環を外周、残りを穴とします）。

`POST /v1/stats` には、多角形の代わりに `center` と `radius_m` の円か、`city_code`（5 桁の市区町村コード）を渡せます。市区町村は、中心がその市区町村の町丁目に入る 250m メッシュ（`profile.mesh_250m_city`）を按分せずに丸ごと数えるので、人口は公表値と 1% ほど違うことがあります（日野市は 189,561 人、公表値は 190,435 人）。政令指定都市と特別区部（13100）は区のメッシュを合わせた範囲です。

人口などが目標の値に届く範囲（限界値商圏）は `/v1/threshold` で返します。`target` は `census` の値の名前（既定 `population`）、`value` が目標の値で、`mode` が `walk`・`car` なら到達圏の分数（1 分刻み）、`circle` なら円の半径（50m 刻み）のうち、値が `value` 以上になる最小のものを返します。

```bash
curl "https://routing.queria.io/v1/threshold?lng=139.3952&lat=35.6713&target=population&value=30000&mode=walk&key=qa_..."
```

応答の `properties` に `minutes` か `radius_m`、上限（徒歩 60 分・車 30 分・半径 10km）までに届いたか（`reached`）、その範囲の `stats` を返します。範囲は広げても値が減らないので、1・2・4・8… と倍にして届く段を見つけ、その間を二分探索します。到達圏は上限の 1/4 の分数まで 1 回探索して輪郭だけ引き直し（`isochroneLevels`）、届かなければ上限まで探索し直します。そのため同じ分数の `/v1/isochrone` と輪郭が格子の間隔ほどずれることがあります。日野駅付近（139.3952, 35.6713）では、人口 3 万人に届く円は半径 1,050m、人口 1 万人に届く徒歩は 10 分でした。

所要時間は `POST /v1/matrix` に出発地と目的地を JSON で渡します。

```bash
curl -X POST "https://routing.queria.io/v1/matrix?key=qa_..." -H "Content-Type: application/json" \
  -d '{"sources":[{"lng":139.3943,"lat":35.6795}],"targets":[{"lng":139.4007,"lat":35.6716}],"mode":"walk"}'
```

応答の `minutes[i][j]` が `sources[i]` から `targets[j]` までの分です。`max_minutes`（既定は到達圏の上限と同じ）までに着かない組は `null` です。徒歩では、`slope`（既定 `true`。`false` で坂を入れない）と `walk_speed`（平らな道の分速 m、既定 80、40〜120）を渡せます。到達圏の `slope`・`walk_speed` も同じです。たとえば不動産の広告の徒歩所要時間（道路距離 80m を 1 分とし、1 分未満は切り上げ）は、`"slope": false` で求めた `minutes` を切り上げます。`sources`・`targets` には道に寄せた位置と、渡した地点からの直線距離（`distance_m`、所要時間には入りません）を返します。

分数の上限は徒歩が 60 分、車が 30 分です。東京都心（新宿駅）で測った結果は次のとおりです（Node.js、手元のファイルから読んだ値）。

| 条件 | 格子の間隔 | 輪郭の頂点 | 応答 | 計算時間 | 読んだ量 | 計算中に持つメモリ |
|---|---|---|---|---|---|---|
| 徒歩 60 分 | 30m | 744 | 17KB | 0.4 秒 | 5.2MB | 23MB |
| 車 30 分 | 50m | 15,927 | 365KB | 1.9 秒 | 21.4MB | 81MB |
| 車 45 分 | 50m | 33,006 | 756KB | 3.5 秒 | 35.3MB | 128MB |

計算中に持つメモリは、20 ミリ秒ごとにガベージコレクションをかけて測った最大値です（`js/bench/run.ts`）。車 45 分は Workers の isolate のメモリ（128MB）に収まらないので受けません。isolate の中で同時に流す計算は、上の値に（分数 ÷ 上限）² を掛けた見積もりの合計を 96MB までにし、入らない計算は前の計算が終わるまで待ちます。

所要時間の探索は、出発地と目的地の少ない側の地点ごとに 1 回で、1 回の手間は分数とともに増えます。そこで「少ない側の地点数 × `max_minutes`」に上限を置き、徒歩 6,000、車 300 までとしました（車 30 分なら少ない側 10 地点、車 15 分なら 20 地点）。多い側は 1,000 地点までです。同じ条件で測った結果は次のとおりです。地点は正方形の中に格子状に置き、次の探索のために持っておく経路タイルは Worker と同じくアーカイブごとに 24MB までにしています。

| 条件 | 地点を置いた範囲 | 計算時間 | 読んだ量 | 計算中に持つメモリ |
|---|---|---|---|---|
| 徒歩 30 分、1,000 × 100 | 6km 四方 | 2.9 秒 | 7.5MB | 33MB |
| 徒歩 60 分、100 × 100 | 15km 四方 | 3.6 秒 | 12.4MB | 43MB |
| 徒歩 60 分、100 × 100 | 60km 四方 | 6.6 秒 | 89.5MB | 78MB |
| 車 30 分、10 × 100 | 10km・30km 四方 | 7.6 秒 | 159.3MB | 49MB |
| 車 15 分、20 × 1,000 | 15km 四方 | 3.1 秒 | 16.4MB | 48MB |

計算中に持つメモリは、計算の途中でガベージコレクションをかけたあとの値です。車 30 分は 1 回の探索で 24MB より多くの経路タイルを使うので、探索ごとに読み直します（Worker では拠点のキャッシュから読みます）。所要時間の計算は、どの移動手段も isolate の中で 1 つずつ行います。

測り方: 関東の OpenStreetMap（openstreetmap.fr の抽出）から経路タイルを作り、`js/bench/matrix.ts` で新宿駅の周りに地点を置いて流しました。

需要に対して店が少ない地域は `GET /v1/saturation` で返します。業種は小売に限らず、飲食・医療・介護・教育などの施設も選べます。並べる値は 1 店あたりの需要で、大きいほど需要に対して店や施設が足りない（飽和度が低い）地域です。

```bash
curl "https://routing.queria.io/v1/saturation?lng=139.3952&lat=35.6713&industry=58&radius_m=3000&catchment_m=1000&key=qa_..."
```

地点から `radius_m`（既定 2,000、5,000 まで）の円の中に中心がある 250m メッシュごとに、メッシュの中心から `catchment_m`（既定 1,000、3,000 まで）以内の需要と、業種 `industry`（日本標準産業分類の中分類 2 桁か細分類 4 桁。喫茶店は 7671）の店の数を数えます。`industry` はカンマ区切りで 10 個まで渡せ（例: カフェの競合を喫茶店・ハンバーガー店・食堂, レストランとして数えるなら `7671,7691,7611`）、複数の業種の店は合わせて 1 つの競合として数えます。中分類とその中の細分類（`58,5891` など）は店を 2 回数えるので一緒には渡せません。もう 1 店出したときの 1 店あたりの需要（需要 ÷ (店の数 + 1)）の大きい順に、`limit` 件（既定 50）を返します。

- 需要は `demand` で選びます。`population`（既定）・`population_under_15`・`population_15_64`・`population_65_over`・`households` で、中心が `catchment_m` 以内にある 250m メッシュの令和2年国勢調査の値の合計です。住む人だけを数えるので、通勤・通学の人や駅の乗降客は入りません
- 店は `profile.mesh_250m_facility` の点のうち、位置が `catchment_m` 以内にあるものを数えます。細分類は店名や台帳の業種から決まった店だけに付くので、細分類で数えると中分類より少なくなります
- 客も店も市区町村の境を越えて数えます。範囲の端のメッシュも、範囲の外の人と店を含めて数えます
- 並べるのは `profile.mesh_250m` に行のある（人か店のある）メッシュだけで、需要が `min_demand`（既定 500）未満のものは外します
- `national` は同じ表・同じ数え方で全国を数えた値（`profile.industry`。複数の業種は店の数を足します）です。`national_ratio` は各メッシュの値を全国の 1 店あたりの需要で割った倍率です

範囲を多角形や市区町村で渡すときは `POST /v1/saturation` で呼びます。範囲は `POST /v1/stats` と同じく、`area`（GeoJSON の Polygon・MultiPolygon。到達圏の応答もそのまま渡せます）、`center` と `radius_m` の円、`city_code`（5 桁の市区町村コード）のどれか 1 つで渡します。ほかの値は GET と同じ名前で JSON に入れます。並べるメッシュは 4,000 個（約 250km²）までです。

```bash
curl -X POST "https://routing.queria.io/v1/saturation?key=qa_..." -H "Content-Type: application/json" \
  -d '{"city_code":"13212","industry":"7671","catchment_m":500}'
```

市区町村は、中心がその市区町村の町丁目に入る 250m メッシュ（`profile.mesh_250m_city`）を並べます。商圏はここでも市区町村の境を越えて数えます。

東京都心（新宿駅、飲食店）で `radius_m=5000&catchment_m=3000` のとき、読むメッシュは 3,090、店は 75,426 件で、data.queria.io から読んで 5.2 秒、ヒープ 48MB に収まりました。

## 計算方法

1. 中心から最も近い道に中心を寄せ、その道の途中から所要時間を数えます。30 個の節点まで行けない孤立した道は使わず、次に近い道を使います。1km 以内に道が無い地点は寄せません
2. ダイクストラ法で探索します。隣のタイルの節点に着いたときに、そのタイルを読みます
3. 時間内に着いた道（時間切れの道は着ける位置まで）に沿って所要時間を格子の点に置き、道から `offRoad` までは徒歩（分速 80m）の時間を足して隣の点へ広げます
4. 格子の点の時間から、マーチングスクエア法で `minutes` 分の輪郭を引きます。輪郭は点のあいだの時間を線形に補間した位置に置き、格子の間隔の 1/10 より細かい凹凸は Douglas–Peucker 法で間引きます

## データセット

`main.py` が OpenStreetMap の日本の抽出（Geofabrik の `japan-latest.osm.pbf`）を取得し、`routing_build.osm` で道路の区間と節点を作ります。節点には Queria のデータセット `elevation`（国土地理院の標高タイル DEM10B）から、節点を含む 10m のマスの標高を付けます（`routing_build.elevation`。2GB ずつのファイルを 1 つずつ取得し、使い終わったら消します）。`routing_build.build` で経路タイルを作って `data/assets/<sha256>` に置き、dbt で一覧の表 `main.tiles` を作ります。

移動手段ごとの所要時間は次のとおりです。

- `walk`: 平らな道を分速 80m とし、Tobler のハイキング関数（速さ 6·exp(−3.5·|勾配 + 0.05|) km/h）の平らな道との比で上りと急な下りを遅くします。勾配は、区間を含む交差点から交差点までの道の両端の標高の差を道のりで割った値です。10m のマスの標高は道の脇の斜面を含むことがあり、数十 m の区間で測ると勾配が大きくずれるためです。橋とトンネル、標高の無い節点（海の上など）の区間は平らとして扱います。行きと帰りで時間が違うので、in と out の両方の隣接リストを持ちます
- `walk_flat`: 坂を入れない徒歩（分速 80m）。API の `slope=false` で使います。時間に 80 を掛けると道路距離（m）になります
- `car`: 道路の種類ごとの速さ（制限速度が分かればそれを上限）`scripts/build.sh` がこれを実行し、fdl で Queria に新しいバージョンとして公開します。手元の抽出で試すときは `OSM_PBF` にそのパスを渡します。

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

`routing_build.osm` は道路（`highway`）の way を交差点で切り、形を 5m の許容差で間引いて、道路の区間（road_edge）と節点（road_node）の Parquet にします。徒歩・車で通れるかは `access`・`foot`・`motor_vehicle` などのタグから決め、車の一方通行は `oneway`・`junction=roundabout` と高速道路（`highway=motorway`）から決めます。`routing_build.build` はその Parquet から経路タイルを作ります。

OpenStreetMap から作った経路タイルは ODbL のデータベースです。配布するときは © OpenStreetMap contributors を表示してください。

## リリース

`js/` を変える PR が main にマージされると、`.github/workflows/release.yml` が Conventional Commits からバージョンを決め（fix はパッチ、feat と破壊的変更はマイナー）、タグと GitHub Release を作って npm に stage します。公開はメンテナーが npmjs.com（または `npm stage approve`）で 2FA で承認したときに行われます。`js/package.json` の version は手で書き換えません。

## ライセンス

MIT License。`js/test/isochrone.test.ts` の一部の試験は Valhalla（MIT License）の `test/isochrone.cc` から、`build/tests/test_osm.py` の試験は OSRM（BSD-2-Clause）の `features/car/oneway.feature` から移しました。
