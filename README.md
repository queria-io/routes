# routes

道路網を地図タイルに分けた経路タイルと、それを読んで到達圏を計算するライブラリです。到達圏の計算はブラウザでも Cloudflare Workers などのサーバーレス環境でも同じコードで動きます。探索が届いたタイルだけを読むので、広い道路網を全部読み込まずに計算できます。

- `docs/spec.md`: 経路タイルの仕様（PMTiles v3、ズーム 12、節点と移動手段ごとの隣接リスト）
- `docs/accuracy.md`: 到達圏の形と所要時間を Valhalla と、`stats=census` の人口を町丁目の按分と比較した結果
- `build/`: OpenStreetMap の抽出（`.osm.pbf`）から経路タイルを作る Python のスクリプト
- `js/`: 経路タイルを読んで到達圏を計算する TypeScript のライブラリ（npm `@queria-io/routes`）
- `worker/`: 到達圏・所要時間・経路・範囲の中の統計の API（`routes.queria.io/v1/isochrone`・`/v1/matrix`・`/v1/route`・`/v1/stats`・`/v1/threshold`）。Cloudflare Workers で `js/` のライブラリを呼ぶ。自分の Cloudflare アカウントでも動かせる（[セルフホスト](#セルフホスト)）
- 直下: 日本の経路タイルを Queria のデータセット `routes` として公開するビルド（`main.py`・`models/`・`tabledoc.yml`）。毎月 `.github/workflows/sync.yml` が OpenStreetMap の日本の抽出から作り直す

## 使い方

```ts
import { isochrone, pmtilesNetwork } from "@queria-io/routes";

const network = pmtilesNetwork((name) => `https://example.com/tiles/${name}.pmtiles`, "walk");
const area = await isochrone(network, { center: { lng: 139.3943, lat: 35.6795 }, minutes: 10 });
```

Queria のデータセット `routes` の経路タイルは、名前（`main.tiles` の `name`）からアセットを引いて読めます。

```ts
import { httpStore } from "@queria-io/fdl-js";
import { datasetNetworks, isochrone } from "@queria-io/routes";

const networks = datasetNetworks(httpStore("https://data.queria.io/datasets/queria/routes/"));
const walk = await networks("walk");
const car = await networks("car");
```

`datasetNetworks` はバージョンと一覧の表を 1 度だけ読み、節点のタイルを移動手段のあいだで共有します。読んだタイルはアーカイブごとに最大 512 個（`CACHED_TILES`、引数 `options.size` で変更できます。`options.maxBytes` でバイト数の上限も置けます）まで持ち、超えると最後に使ってから最も時間の経ったものを捨てます。読めなかったタイルは持たず、次の呼び出しで読み直します。`options.direction`（`"out"` か `"in"`）を渡すと、その向きの辺だけを持ちます。車のように一方通行のある移動手段ではメモリが半分になります。探索はその向きにしかできませんが、地点を道に寄せるのはどちらの向きでもできます。到達圏は `direction` と同じ向き、`route` は `"out"`、`matrix` は出発地と目的地の少ない側から探すので、出発地が少なければ `"out"`、目的地が少なければ `"in"` です。

`area` は到達圏の GeoJSON の MultiPolygon（外周は反時計回り、穴は時計回り）です。既定では中心に `minutes` 分以内で着ける範囲（`direction: "in"`）を返し、`direction: "out"` で中心から `minutes` 分以内に行ける範囲を返します。輪郭は `spacing`（既定 30m）間隔の格子から引き、道から `offRoad`（既定 60m）までを徒歩で着ける範囲に含めます。輪郭を引くときは、探索で読んだタイルを手放してから 1 枚ずつ置き場に読み直すので、置き場に `maxBytes` を置くと計算中のメモリを抑えられます。

`polygonCells(area, deg)` は、`deg` 度四方のマスのうち中心が範囲に入るものを `[floor(lng / deg), floor(lat / deg)]` の組で返します。店などの地点を範囲と突き合わせるときに、マスの番号の比較で済みます。

`isochroneLevels(network, options)` は `options.minutes` 分まで 1 回探索し、それ以下の分数の到達圏を引く関数を返します。分数を変えて何度も輪郭を引くとき（人口が目標に届く分数を探すなど）に、探索をやり直さずに済みます。格子は長い方の探索で届いた道の上に置くので、同じ分数の `isochrone` と輪郭が格子の間隔ほどずれることがあります。

`meshShares(area, 250)` は、範囲が重なる地域メッシュ（JIS X 0410、1km・500m・250m・125m）のコードと、メッシュのうち範囲が覆う面積の割合（0〜1）を返します。メッシュごとの統計に割合を掛けて足すと、範囲の値になります（メッシュの中では一様に分布すると仮定します）。到達圏のほか、円や手で描いた範囲にも使えます。

```ts
import { meshShares } from "@queria-io/routes";

const shares = meshShares(area, 250);
// [{ code: "5339452612", share: 1 }, { code: "5339452621", share: 0.43 }, ...]
```

`matrix` は、出発地から目的地への所要時間をすべての組について返します。

```ts
import { matrix } from "@queria-io/routes";

const { minutes } = await matrix(network, {
  sources: [{ lng: 139.3943, lat: 35.6795 }],
  targets: [{ lng: 139.4007, lat: 35.6716 }, { lng: 139.3876, lat: 35.6614 }],
  maxMinutes: 30,
});
// minutes[i][j]: sources[i] から targets[j] までの分、distances[i][j]: その道のりの長さ (m)。maxMinutes までに着かない組は null
```

地点は到達圏と同じく最も近い道に寄せます。探索は出発地と目的地の少ない側の地点ごとに 1 回ずつ行い（出発地からは `out`、目的地へは `in`）、反対側の地点がすべて決まったところで止めます。2 つの地点が同じ道の上にあるときは、その道に沿った時間も比べます。

`route` は、出発地から経由地を順に通って目的地までの、最も早く着く道のりを返します。

```ts
import { route } from "@queria-io/routes";

const { legs } = await route(network, {
  points: [{ lng: 139.3943, lat: 35.6795 }, { lng: 139.4007, lat: 35.6716 }],
  maxMinutes: 30,
});
// legs[i]: points[i] から points[i + 1] までの minutes・distance（m）・coordinates。maxMinutes までに着かない区間は undefined
```

区間ごとに出発地から 1 回探索し、目的地に着いたところで止めて、たどった節点をつないで線にします。地点の寄せ方と速さは `matrix` と同じなので、同じ 2 地点なら `minutes` も同じです。距離は線の長さを球面で測ります。

## API

`worker/` は同じ計算を HTTP で返します。API キーは [queria.io](https://queria.io/settings/developer-keys) で発行します。

```bash
curl "https://routes.queria.io/v1/isochrone?lng=139.3943&lat=35.6795&minutes=10&mode=walk&key=qa_..."
```

応答は GeoJSON の Feature で、`geometry` が到達圏の MultiPolygon、`properties` が条件、`source` が経路タイルのバージョンと出典です。仕様は `/docs` と `/openapi.json` にあります。経路タイルは Queria の `routes` データセットの `main.tiles` が指すアセットを読みます。

`stats` を付けると、到達圏の中の値を `properties.stats` に返します。カンマ区切りで複数指定でき（例: `stats=census,facilities,meshes`）、付けても 1 回と数えます。人口と世帯は Queria の `area_profile` データセットの `profile.mesh_250m`（250m メッシュごとに 1 行）を、到達圏が重なる面積の割合（`meshShares`）で按分して合計します。メッシュの中では人が一様に住んでいると仮定しています。

- `census`: 令和2年国勢調査の 250m メッシュ統計の人口・男女・年齢区分（15 歳未満・15〜64 歳・65 歳以上・75 歳以上・85 歳以上・95 歳以上、それぞれ男女別）・外国人人口・世帯数・世帯人員（1 人〜7 人以上）・核家族世帯・高齢単身世帯・高齢夫婦世帯・6 歳未満や 65 歳以上の世帯員のいる世帯。秘匿のメッシュは年齢や世帯の種類の内訳が無いので、内訳の合計が `population`・`households` に届かないことがあります
- `facilities`: 到達圏の中の Overture Maps の施設の件数（全体・飲食・食料品・買い物・医療・教育）。到達圏に丸ごと入るメッシュは `profile.mesh_250m` の件数を足し、端のメッシュは `profile.mesh_250m_facility` の施設の位置が到達圏に入るかで数えます。按分はしません
- `meshes`: 重なる 250m メッシュごとのコード・割合と、按分する前のメッシュの人口・世帯・施設の件数、人口・高齢化率・施設の件数の全国・同じ都道府県・同じ市区町村の 250m メッシュの中のパーセンタイル（`percentile`）。地図にメッシュを塗るときに使います

円や手で描いた範囲の中の値は `/v1/stats` で返します。中身は到達圏の `stats` と同じで、`stats` を省くと `census` を返します。

```bash
# 中心から半径 1km の円
curl "https://routes.queria.io/v1/stats?lng=139.3952&lat=35.6713&radius_m=1000&stats=census,facilities&key=qa_..."
# GeoJSON の Polygon か MultiPolygon（Feature に包んでもよい）
curl -X POST "https://routes.queria.io/v1/stats?key=qa_..." -H "Content-Type: application/json" \
  -d '{"area":{"type":"Polygon","coordinates":[[[139.38,35.66],[139.40,35.66],[139.40,35.68],[139.38,35.68],[139.38,35.66]]]},"stats":["census","meshes"]}'
```

円は球面上で中心から 64 方位に半径だけ進んだ点を結んだ多角形で、queria.io の SQL の関数 `trade_area_*` の円と同じ頂点です。半径は 10km まで、多角形は外接矩形が 250m メッシュ 20,000 個（約 1,250km²）・頂点 20,000 個までです。多角形の各環の向きは問いません（最初の環を外周、残りを穴とします）。人口の按分と施設の数え方が食い違わないように、辺が交わる多角形、多角形どうしの重なり、外周の外の穴は 400 で断ります。

人口などが目標の値に届く範囲（限界値商圏）は `/v1/threshold` で返します。`target` は `census` の値の名前（既定 `population`）、`value` が目標の値で、`mode` が `walk`・`car` なら到達圏の分数（1 分刻み）、`circle` なら円の半径（50m 刻み）のうち、値が `value` 以上になる最小のものを返します。

```bash
curl "https://routes.queria.io/v1/threshold?lng=139.3952&lat=35.6713&target=population&value=30000&mode=walk&key=qa_..."
```

応答の `properties` に `minutes` か `radius_m`、上限（徒歩 60 分・車 60 分・半径 10km）までに届いたか（`reached`）、その範囲の `stats` を返します。範囲は広げても値が減らないので、1・2・4・8… と倍にして届く段を見つけ、その間を二分探索します。到達圏は上限の 1/4 の分数まで 1 回探索して輪郭だけ引き直し（`isochroneLevels`）、届かなければ上限まで探索し直します。そのため同じ分数の `/v1/isochrone` と輪郭が格子の間隔ほどずれることがあります。日野駅付近（139.3952, 35.6713）では、人口 3 万人に届く円は半径 1,050m、人口 1 万人に届く徒歩は 10 分でした。

候補地を比べるときは、`POST /v1/stats` に `points`（20 地点まで）と、円の `radius_m` か到達圏の `isochrone` を渡します。どの地点にも同じ形の円か到達圏を取り、その中の `stats`（`census`・`facilities`）を地点ごとに返します。値は `/v1/stats` と同じです。候補地の点数付け（どの値をどれだけ重く見るか）は使う側で決めます。

```bash
curl -X POST "https://routes.queria.io/v1/stats?key=qa_..." -H "Content-Type: application/json" \
  -d '{"points":[{"id":"日野駅","lng":139.3943,"lat":35.6795},{"id":"豊田駅","lng":139.3815,"lat":35.6578}],"isochrone":{"mode":"walk","minutes":10},"stats":["census","facilities"]}'
```

円は `"radius_m":1000`、到達圏は `"isochrone":{"mode":"walk","minutes":10}` のように渡し、到達圏は `direction`・`slope`・`walk_speed` も `/v1/isochrone` と同じく渡せます。`points` のときは `meshes` を指定できません。応答は GeoJSON の FeatureCollection で、`features` が `points` と同じ順に並び、`properties` に `id`・`center`・`stats` を返します。`"geometry": true` を渡すと各地点の範囲を `geometry` に入れます（既定は `null`）。道に寄せられない地点は到達圏が空で、値は 0 です。

到達圏は地点ごとに 1 回ずつ計算するので、地点ごとの（分数 ÷ 分数の上限）² の合計を徒歩 20、車 1 までにしています（徒歩は 60 分でも 20 地点、車は 60 分で 1 地点・30 分で 4 地点・15 分で 16 地点）。地点は 1 つずつ数え、到達圏の格子と読んだメッシュの行は地点ごとに手放します。手元の `wrangler dev` から data.queria.io を公開の URL で読んで測った結果（`census,facilities`、2 回目）は次のとおりです。地点は新宿の周りに 1km おきに置きました。

| 条件 | 応答時間 |
|---|---|
| 円 3km、20 地点 | 6.9 秒 |
| 円 10km、20 地点 | 15.3 秒 |
| 徒歩 60 分、20 地点 | 13.9 秒 |
| 車 15 分、20 地点 | 19.6 秒 |
| 車 30 分、5 地点 | 13.2 秒 |

所要時間は `POST /v1/matrix` に出発地と目的地を JSON で渡します。

```bash
curl -X POST "https://routes.queria.io/v1/matrix?key=qa_..." -H "Content-Type: application/json" \
  -d '{"sources":[{"lng":139.3943,"lat":35.6795}],"targets":[{"lng":139.4007,"lat":35.6716}],"mode":"walk"}'
```

応答の `minutes[i][j]` が `sources[i]` から `targets[j]` までの分、`distance_m[i][j]` がその道のりの長さ（m）です。長さは道に寄せた地点から道に沿って球面で測ります。`max_minutes`（既定と上限は徒歩 60 分・車 45 分）までに着かない組は `null` です。徒歩では、`slope`（既定 `true`。`false` で坂を入れない）と `walk_speed`（平らな道の分速 m、既定 80、40〜120）を渡せます。到達圏の `slope`・`walk_speed` も同じです。たとえば不動産の広告の徒歩所要時間（道路距離 80m を 1 分とし、1 分未満は切り上げ）は、`"slope": false` で求めた `minutes` を切り上げます。`sources`・`targets` には道に寄せた位置と、渡した地点からの直線距離（`snap_distance_m`、所要時間には入りません）を返します。

経路は `POST /v1/route` に地点を順に渡します。

```bash
curl -X POST "https://routes.queria.io/v1/route?key=qa_..." -H "Content-Type: application/json" \
  -d '{"points":[{"lng":139.3943,"lat":35.6795},{"lng":139.4007,"lat":35.6716}],"mode":"walk"}'
```

応答は GeoJSON の Feature で、`geometry` が道に寄せた出発地から目的地までの LineString、`properties` に全体と区間ごと（`legs`）の `minutes`・`distance_m` と、道に寄せた地点（`points`）を返します。地点は出発地・経由地・目的地を合わせて 10 地点まで、区間ごとの所要時間は徒歩 60 分・車 45 分までです。経路と所要時間は道のりをたどるために探索した経路タイルを全部持つので、車 60 分では 110MB ほどになり isolate に収まりません（車 45 分で 70MB）。上限までに着かない区間と、1km 以内に道が無い地点は 404 を返します。`slope`・`walk_speed` は `/v1/matrix` と同じです。経路タイルに道路の名前は無いので、曲がる場所の案内は返しません。

分数の上限は徒歩も車も 60 分です。東京都心（新宿駅）で、data.queria.io の `routes` の経路タイルを Worker と同じ設定で読んで測った結果は次のとおりです（Node.js、`HOLD_MB=8 js/bench/memory.ts`）。

| 条件 | 格子の間隔 | 輪郭の頂点 | 応答 | 計算時間 | 計算中に持つメモリ |
|---|---|---|---|---|---|
| 徒歩 60 分 | 30m | 733 | 17KB | 1.9 秒 | 18MB |
| 車 30 分 | 50m | 14,742 | 337KB | 3.8 秒 | 28MB |
| 車 45 分 | 50m | 32,567 | 746KB | 7.3 秒 | 44MB |
| 車 60 分 | 50m | 72,045 | 1,651KB | 10.9 秒 | 59MB |

計算時間は経路タイルの取得を除き、展開と読み込みを含む値です。計算中に持つメモリは読んだ経路タイルを含めて、20 ミリ秒ごとにガベージコレクションをかけて測った最大値です。Worker は次の 3 つでメモリを抑えます。

- 探索する向きの辺だけを読む（`NetworkOptions.direction`）。車では辺のメモリが半分になる
- 到達した分を単精度で持つ
- 輪郭を引くときは、探索で読んだタイルを手放し、タイルを 1 枚ずつ読み直す。経路タイルの置き場が持つ量は、アーカイブごとに 8MB まで（`NetworkOptions.maxBytes`）。Worker では読み直しは拠点のキャッシュから読む

3 つを入れる前は、車 60 分で 100〜113MB でした。Workers の isolate のメモリ（128MB）のうち計算に使う 96MB に収まらなかったので、車は 30 分までにしていました。isolate の中で同時に流す計算は、上の値に（分数 ÷ 上限）² を掛けた見積もりの合計を 96MB までにし、入らない計算は前の計算が終わるまで待ちます。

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

### 長い計算

Workers の上限（到達圏は車 60 分、経路・所要時間は車 45 分、徒歩はどれも 60 分）を超える呼び出しは、有料プランの API キーなら Cloudflare Containers で計算して返します。呼び出し方も応答の形も同じで、どちらで計算するかを指定する必要はありません。無料のキーでは 403（`plan_required`）を返します。

- 到達圏は、`minutes` が上限を超えるときに Containers で計算します
- 経路と所要時間は、直線距離を経路タイルで最も速い速さ（車 70km/h、徒歩は分速 96m）で割った分数が上限を超える組があれば、最初から Containers で計算します。Workers で計算して上限までに着かない区間や組があったときも、Containers で計算し直します。所要時間で `max_minutes` を渡したときは、その分数までの答えを返します
- Containers の上限は徒歩・車とも 180 分です。中では同じ API（[`worker/src/server.ts`](worker/src/server.ts)）を Node.js で動かし、経路タイルは Worker を通して data.queria.io から読みます
- Containers の中では、探索がタイルに着く前に、隣のタイルと節点のタイルを読み始めます（`NetworkOptions.readAhead`）。1 回の読みが遅いので、読みを待つ時間を減らすためです。読むタイルは探索が届く範囲より 1〜2 周り増えます（車 90 分で 1 割ほど）。止まっているコンテナを起こすときは、さらに 1 分ほどかかります

新宿駅を出発地にして測った結果は次のとおりです。到達圏は `HOLD_MB=8 js/bench/memory.ts`、経路は `pnpm container` に 2 回送った 2 回目です（経路タイルの取得を除く）。

| 条件 | 計算時間 | 計算中に持つメモリ | 応答の大きさ |
|---|---|---|---|
| 車 120 分の到達圏 | 31.5 秒 | 69MB | 9.3MB |
| 車 180 分の到達圏 | 53.9 秒 | 94MB | 16.0MB |
| 車の経路、新宿から静岡（160 分、173km） | 5.6 秒 | 390MB（プロセス全体） | |

経路タイルの取得を含めた時間（`pnpm container` で data.queria.io から読み、1 回目）は、先読みで次のように変わりました。

| 条件 | 先読みなし | 先読みあり |
|---|---|---|
| 車 90 分の到達圏 | 120 秒 | 28 秒 |
| 車の経路、新宿から静岡 | 108 秒 | 19 秒 |

手元で同じ API を Containers の上限で動かすときは、`cd worker && pnpm container` を使います（`http://localhost:8080`、API キーの照合なし）。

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

## セルフホスト

自分の Cloudflare アカウントの Worker として、同じ API（`worker/`）を動かせます。経路タイルと 250m メッシュの表は自分の R2 バケットに写して読みます。写すのは更新のときだけで、API を呼ぶたびに data.queria.io を読むことはありません。Node.js・pnpm・[uv](https://docs.astral.sh/uv/) を使います。

```bash
cd js
pnpm install
cd ../worker
pnpm install
npx wrangler login
npx wrangler r2 bucket create routes-data
```

R2 の [API トークン](https://developers.cloudflare.com/r2/api/tokens/)（S3 互換）を作り、環境変数に入れます。

```bash
export AWS_ENDPOINT_URL=https://<アカウント ID>.r2.cloudflarestorage.com
export AWS_ACCESS_KEY_ID=…
export AWS_SECRET_ACCESS_KEY=…
```

データを写して、デプロイします。

```bash
pnpm mirror
pnpm self-host
```

`https://routes.<アカウントのサブドメイン>.workers.dev` で API が動きます。設定は [`worker/wrangler.self-host.jsonc`](worker/wrangler.self-host.jsonc) にあります。

- `pnpm mirror` は [`fdl mirror`](https://fdl.queria.io/reference/cli#fdl-mirror) で、経路タイル（`queria/routes`）と、250m メッシュの表（`queria/area_profile`）の今のバージョンを `s3://routes-data/datasets/<データセット>/` に写します。data.queria.io への要求は 1 分に 200 回までに間引くので、トークンなしの上限（IP アドレスごとに 1 分 300 回）の中で写せます。バケット名を変えるときは `R2_BUCKET` に入れ、`wrangler.self-host.jsonc` の `bucket_name` も合わせます
- Queria のデータは更新されます。追従するのは必要なときだけで構いません。追従するときは `pnpm mirror` をもう一度実行します。写してあるファイルは飛ばすので、新しいファイルだけが写ります。`pnpm mirror --prune` で、今のバージョンが使わない古いファイルをバケットから消せます
- データの更新を引き受ける代わりに、API の呼び出しに Queria への依存も料金もありません
- API キーの照合と回数の上限は付けていません。外に公開するときは、Cloudflare の WAF のレート制限などで上限をかけます
- 入力の座標は Queria に送られません。API の呼び出しで Queria に届く通信はありません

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
