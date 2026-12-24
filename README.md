# routes

道路網を地図タイルに分けた経路タイルと、それを読んで到達圏を計算するライブラリです。到達圏の計算はブラウザでも Cloudflare Workers などのサーバーレス環境でも同じコードで動きます。探索が届いたタイルだけを読むので、広い道路網を全部読み込まずに計算できます。

- `docs/spec.md`: 経路タイルの仕様（PMTiles v3、ズーム 12、節点と移動手段ごとの隣接リスト）
- `docs/accuracy.md`: 到達圏の形と所要時間を Valhalla と比較した結果
- `build/`: OpenStreetMap の抽出（`.osm.pbf`）から経路タイルを作る Python のスクリプト
- `js/`: 経路タイルを読んで到達圏を計算する TypeScript のライブラリ（npm `@queria-io/routes`）
- `worker/`: 到達圏・所要時間・経路の API（`routes.queria.io/v1/isochrone`・`/v1/matrix`・`/v1/route`）。Cloudflare Workers で `js/` のライブラリを呼ぶ。自分の Cloudflare アカウントでも動かせる（[セルフホスト](#セルフホスト)）
- 直下: 日本の経路タイルを Queria のデータセット `routes` として公開するビルド（`main.py`・`models/`・`tabledoc.yml`）。毎月 `.github/workflows/sync.yml` が OpenStreetMap の日本の抽出から作り直す

## 使い方

```ts
import { isochrone, pmtilesNetwork } from "@queria-io/routes";

const network = pmtilesNetwork((name) => `https://example.com/tiles/${name}.pmtiles`, "walk");
const area = await isochrone(network, { center: { lng: 139.3943, lat: 35.6795 }, minutes: 10 });
```

Queria のデータセット `routes` の経路タイルは、名前（`tilesets.tilesets` の `name`）でアセットを取得して読めます。

```ts
import { httpStore } from "@queria-io/fdl";
import { datasetNetworks, isochrone } from "@queria-io/routes";

const networks = datasetNetworks(httpStore("https://data.queria.io/datasets/queria/routes/"));
const walk = await networks("walk");
const car = await networks("car");
```

`datasetNetworks` はバージョンと一覧のテーブルを 1 度だけ読み、節点のタイルを移動手段のあいだで共有します。読んだタイルはアーカイブごとに最大 512 個（`CACHED_TILES`、引数 `options.size` で変更できます。`options.maxBytes` でバイト数の上限も置けます）まで持ち、超えると最後に使ってから最も時間の経ったものを捨てます。読めなかったタイルは持たず、次の呼び出しで読み直します。`options.direction`（`"out"` か `"in"`）を渡すと、その向きの辺だけを持ちます。車のように一方通行のある移動手段ではメモリが半分になります。探索はその向きにしかできませんが、地点を道に寄せるのはどちらの向きでもできます。到達圏は `direction` と同じ向き、`route` は `"out"`、`matrix` は出発地と目的地の少ない側から探すので、出発地が少なければ `"out"`、目的地が少なければ `"in"` です。

計算のたびに `pmtilesNetwork` を作り直してタイルを手放すときは、`directoryCache()` の戻り値を `options.directories` に渡すと、アーカイブのヘッダーとディレクトリを使い回します。2 回目の計算からは、それらを読む往復がなくなります。

[static-db-builder](https://github.com/queria-io/static-db-builder)（SDB）を使うと、経路タイルを自分の R2 や S3 などに置き、バージョンを切り替えながら読めます。`sdb.config.ts` の検索に `networks` を指定します。

```ts
import { networks } from "@queria-io/routes/sdb";
import { s3 } from "static-db-builder/host/s3";
import { fdl } from "static-db-builder/source/fdl";

const dataset = "https://data.queria.io/datasets/queria/routes/";
export default {
  source: fdl(dataset),
  schema: "tilesets",
  select: { tilesets: ["name", "sha256"] },
  indexes: { tilesets: { network: networks({ assets: `${dataset}assets/` }) } },
  host: s3({ bucket: "my-bucket", region: "ap-northeast-1" }),
};
```

`sdb deploy` が、表の `name` と `sha256` のとおりにアーカイブを取得し、内容を `sha256` と照合してから置きます。`assets` には URL のほか、手元のフォルダも指定できます。アプリでは、生成された `search` を `createClient` に渡して道路網を開きます。

```ts
const db = await createClient(search, { files, range });
const area = await isochrone(db.tilesets.network("walk"), { center: { lng: 139.3943, lat: 35.6795 }, minutes: 10 });
```

`network(profile, options)` の `options` は `pmtilesNetwork` と同じです。アーカイブのヘッダーとディレクトリは SDB の目録（manifest）に入るので、最初の読みからタイルを取得します。

`area` は到達圏の GeoJSON の MultiPolygon（外周は反時計回り、穴は時計回り）です。既定では中心に `minutes` 分以内で着ける範囲（`direction: "in"`）を返し、`direction: "out"` で中心から `minutes` 分以内に行ける範囲を返します。輪郭は `spacing`（既定 30m）間隔の格子から引き、道から `offRoad`（既定 60m）までを徒歩で着ける範囲に含めます。輪郭を計算するときは、探索で読んだタイルを解放してから 1 枚ずつ置き場に読み直すので、置き場に `maxBytes` を置くと計算中のメモリを抑えられます。

`polygonCells(area, deg)` は、`deg` 度四方のマスのうち中心が範囲に入るものを `[floor(lng / deg), floor(lat / deg)]` の組で返します。店などの地点を範囲と突き合わせるときに、マスの番号の比較で済みます。

`isochroneLevels(network, options)` は `options.minutes` 分まで 1 回探索し、それ以下の分数の到達圏を計算する関数を返します。分数を変えて何度も輪郭を計算するとき（人口が目標に届く分数を探すなど）に、探索をやり直さずに済みます。格子は長い方の探索で届いた道の上に置くので、同じ分数の `isochrone` と輪郭が格子の間隔ほどずれることがあります。

`meshShares(area, 250)` は、範囲が重なる地域メッシュ（JIS X 0410、1km・500m・250m・125m）のコードと、メッシュのうち範囲が覆う面積の割合（0〜1）を返します。メッシュごとの統計に割合を掛けて合計すると、範囲の値になります（メッシュの中では一様に分布すると仮定します）。到達圏のほか、円や手で描いた範囲にも使えます。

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

地点は到達圏と同じく最も近い道に寄せます。探索は出発地と目的地の少ない側の地点ごとに 1 回ずつ行い（出発地からは `out`、目的地へは `in`）、反対側の地点がすべて決まったところで止めます。2 つの地点が同じ道の上にあるときは、その道に沿った時間も比較します。

`route` は、出発地から経由地を順に通って目的地までの、最も早く着く道のりを返します。

```ts
import { route } from "@queria-io/routes";

const { legs } = await route(network, {
  points: [{ lng: 139.3943, lat: 35.6795 }, { lng: 139.4007, lat: 35.6716 }],
  maxMinutes: 30,
});
// legs[i]: points[i] から points[i + 1] までの minutes・distance（m）・coordinates。maxMinutes までに着かない区間は undefined
```

区間ごとに出発地から 1 回探索し、目的地に着いたところで止めて、たどった節点を結んで線にします。地点の寄せ方と速さは `matrix` と同じなので、同じ 2 地点なら `minutes` も同じです。距離は線の長さを球面で測ります。

## API

`worker/` は同じ計算を HTTP で返します。API キーは [queria.io](https://queria.io/settings/developer-keys) で発行し、`Authorization: Bearer` で渡します（`key` のクエリで渡せるのは、Origin を登録したブラウザ用のキーだけです）。地点は `latitude`・`longitude` で渡します。

未定義のクエリパラメータや JSON のキー（入れ子の地点のキーを含む）を渡すと、400（`invalid_request`）を返します。

```bash
curl -H "Authorization: Bearer $QUERIA_API_KEY" \
  "https://routes.queria.io/v1/isochrone?latitude=35.6795&longitude=139.3943&minutes=10&mode=walk"
```

応答は GeoJSON の Feature で、`geometry` が到達圏の MultiPolygon、`properties` が条件、`source` が経路タイルのバージョンと出典です。`properties.spacing` は輪郭を引く格子の間隔（徒歩 30 メートル、車 50 メートル）です。仕様は `/docs` と `/openapi.json` にあります。経路タイルは、Queria の `routes` データセットから R2 に作った索引を読みます（[索引](#索引)）。

到達圏や円の中の人口・世帯・施設と、人口などが目標に届く範囲（限界値商圏）は、analytics.queria.io（[queria-io/analytics](https://github.com/queria-io/analytics)）の `/v1/stats`・`/v1/threshold` が返します。到達圏の応答の `geometry` を、そのまま `POST /v1/stats` の `area` に渡せます。

所要時間は `POST /v1/matrix` に出発地と目的地を JSON で渡します。

```bash
curl -X POST "https://routes.queria.io/v1/matrix" -H "Authorization: Bearer $QUERIA_API_KEY" -H "Content-Type: application/json" \
  -d '{"sources":[{"latitude":35.6795,"longitude":139.3943}],"targets":[{"latitude":35.6716,"longitude":139.4007}],"mode":"walk"}'
```

応答の `minutes[i][j]` が `sources[i]` から `targets[j]` までの分、`distance[i][j]` がその道のりの長さ（メートル）です。長さは道に寄せた地点から道に沿って球面で測ります。`max_minutes`（既定と上限は徒歩 60 分・車 45 分）までに着かない組は `null` です。徒歩では、`slope`（既定 `true`。`false` で坂を入れない）と `walk_speed`（平らな道の分速 m、既定 80、40〜120）を渡せます。到達圏の `slope`・`walk_speed` も同じです。たとえば不動産の広告の徒歩所要時間（道路距離 80m を 1 分とし、1 分未満は切り上げ）は、`"slope": false` で求めた `minutes` を切り上げます。`sources`・`targets` には道に寄せた位置と、渡した地点からの直線距離（`snap_distance`、メートル単位、所要時間には入りません）を返します。

経路は `POST /v1/route` に地点を順に渡します。

```bash
curl -X POST "https://routes.queria.io/v1/route" -H "Authorization: Bearer $QUERIA_API_KEY" -H "Content-Type: application/json" \
  -d '{"points":[{"latitude":35.6795,"longitude":139.3943},{"latitude":35.6716,"longitude":139.4007}],"mode":"walk"}'
```

応答は GeoJSON の Feature で、`geometry` が道に寄せた出発地から目的地までの LineString、`properties` に全体と区間ごと（`legs`）の `minutes`・`distance` と、道に寄せた地点（`points`）を返します。`distance` は道のりの長さ、`points[].snap_distance` は入力地点から道に寄せた地点までの直線距離で、どちらもメートル単位です。区間ごとに 1 回探索するため、出発地・経由地・目的地は合わせて 10 地点までです。区間ごとの所要時間は徒歩 60 分・車 45 分までです。経路と所要時間は道のりをたどるために探索した経路タイルを全部持つので、車 60 分では 110MB ほどになり isolate に収まりません（車 45 分で 70MB）。上限までに着かない区間と、1km 以内に道が無い地点は 404 を返します。`slope`・`walk_speed` は `/v1/matrix` と同じです。経路タイルに道路の名前は無いので、曲がる場所の案内は返しません。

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
- 輪郭を計算するときは、探索で読んだタイルを解放し、タイルを 1 枚ずつ読み直す。経路タイルの置き場が持つ量は、アーカイブごとに 8MB まで（`NetworkOptions.maxBytes`）。Worker では読み直しは拠点のキャッシュから読む

3 つを入れる前は、車 60 分で 100〜113MB でした。Workers の isolate のメモリ（128MB）のうち計算に使う 96MB に収まらなかったので、車は 30 分までにしていました。isolate の中で同時に流す計算は、上の値に（分数 ÷ 上限）² を掛けた見積もりの合計を 96MB までにし、入らない計算は前の計算が終わるまで待ちます。

所要時間の探索は、出発地と目的地の少ない側の地点ごとに 1 回で、1 回の手間は分数とともに増えます。そのため、徒歩は「少ない側の地点数 × `max_minutes` × `walk_speed` ÷ 80」を 6,000 まで、車は「少ない側の地点数 × `max_minutes`」を 300 までに制限します（車 30 分なら少ない側 10 地点、車 15 分なら 20 地点）。多い側は 1,000 地点までです。同じ条件で測った結果は次のとおりです。地点は正方形の中に格子状に置き、次の探索のために持っておく経路タイルは Worker と同じくアーカイブごとに 24MB までにしています。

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

routes.queria.io が受けるのは Workers の上限（到達圏は車 60 分、経路・所要時間は車 45 分、徒歩はどれも 60 分）までです。超える呼び出しは 400（`invalid_request`）を返します。これより長い計算は、npm の `@queria-io/routes` を手元やメモリの大きいサーバーで動かしてください。1 回の読みが遅い場所では、`NetworkOptions.readAhead` で隣のタイルを先に読むと、読みを待つ時間が減ります（車 90 分の到達圏で 120 秒から 28 秒）。

## 計算方法

1. 中心から最も近い道に中心を寄せ、その道の途中から所要時間を計算します。30 個の節点まで行けない孤立した道は使わず、次に近い道を使います。1km 以内に道が無い地点は寄せません
2. ダイクストラ法で探索します。隣のタイルの節点に着いたときに、そのタイルを読みます
3. 時間内に着いた道（時間切れの道は着ける位置まで）に沿って所要時間を格子の点に置き、道から `offRoad` までは徒歩（分速 80m）の時間を加算して隣の点へ広げます
4. 格子の点の時間から、マーチングスクエア法で `minutes` 分の輪郭を引きます。輪郭は点のあいだの時間を線形に補間した位置に置き、格子の間隔の 1/10 より細かい凹凸は Douglas–Peucker 法で間引きます

## データセット

`main.py` が OpenStreetMap の日本の抽出（Geofabrik の `japan-latest.osm.pbf`）を取得し、`routing_build.osm` で道路の区間と節点を作ります。節点には Queria のデータセット `elevation`（国土地理院の標高タイル DEM10B）から、節点を含む 10m のマスの標高を付けます（`routing_build.elevation`。2GB ずつのファイルを 1 つずつ取得し、使い終わったら消します）。`routing_build.build` で経路タイルを作って `data/assets/<sha256>` に置き、dbt で一覧のテーブル `tilesets.tilesets` を作ります。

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

自分の Cloudflare アカウントの Worker として、同じ API（`worker/`）を動かせます。API は、自分の R2 バケットに置いた経路タイルの索引を読みます。data.queria.io から取るのは索引を作るときだけで、API を呼ぶたびには取りません。Node.js 24 と pnpm を使います。

```bash
cd js
pnpm install
cd ../worker
pnpm install
pnpm exec cf auth login
pnpm exec cf r2 buckets create --name routes-index --location-hint apac
```

R2 の [API トークン](https://developers.cloudflare.com/r2/api/tokens/)（S3 互換、バケットの読み書き）を作り、環境変数に入れます。

```bash
export CLOUDFLARE_ACCOUNT_ID=…
export R2_ACCESS_KEY_ID=…
export R2_SECRET_ACCESS_KEY=…
```

索引を置いて、デプロイします。

```bash
pnpm run index
pnpm self-host
```

`https://routes.<アカウントのサブドメイン>.workers.dev` で API が動きます。設定は [`worker/cloudflare.config.ts`](worker/cloudflare.config.ts) の `self-host` にあります。

- `pnpm run index` は、経路タイル（約 1.3GB）を取得して索引を作り、R2 に置きます（[索引](#索引)）。バケット名を変えるときは `R2_INDEX_BUCKET` に入れ、`worker/cloudflare.config.ts` の `INDEX_BUCKET` も合わせます
- Queria のデータは更新されます。最新のデータにするのは必要なときだけで構いません。そのときは `pnpm run index` をもう一度実行します。Worker のデプロイは要りません
- データの更新は自分で行います。その代わり、API の呼び出しに Queria への依存も料金もありません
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

## デプロイ

Cloudflare の Workers Builds が、`production` ブランチへの push で本番（`queria-routes`、https://routes.queria.io）に、`main` への push で stg（`queria-routes-stg`、https://routes.stg.queria.io）にデプロイします。main に入った変更は、main → production の PR を「Create a merge commit」でマージすると本番に出ます。

stg は誰でも呼べますが、stg の Queria で発行した API キーが要ります。キーは stg の Queria で照合します。道路網は本番と同じ R2 の索引を読みます。手でデプロイするときは`worker/` で `pnpm run deploy`（本番）か `pnpm run deploy:stg`（stg）を実行します。

### 索引

API は、R2 のバケット `routes-index` に置いた経路タイルの索引を読みます。設定は [`worker/sdb.config.ts`](worker/sdb.config.ts) にあります。毎月データセットを作り直したあと、`.github/workflows/index.yml` が次のコマンドを実行します。手で実行するときは、GitHub Actions の「Index」を起動するか、`worker/` で環境変数 `CLOUDFLARE_ACCOUNT_ID`・`R2_ACCESS_KEY_ID`・`R2_SECRET_ACCESS_KEY` を設定して実行します。

```bash
pnpm run index
```

このコマンドは、公開中のデータセットから索引を作って R2 に置きます。置いた索引で徒歩と車の計算を試し、結果が範囲に収まれば使用中のバージョンを切り替えます。古い索引は、前のバージョンを残して消します。API は使用中のバージョンを 1 分ごとに確かめるので、Worker のデプロイは要りません。

- 前のバージョンに戻すときは、`pnpm exec sdb versions list` で ID を確かめ、`pnpm exec sdb versions deploy <ID>` を実行します
- `worker/sdb.config.ts` の検索や列を変えると、`worker/src/sdb.generated.ts` が書き換わり、使用中のバージョンも別になります。生成されたファイルをコミットし、索引を置いてから Worker をデプロイします

手元の開発（`pnpm dev`）も、自分の Cloudflare アカウントの `routes-index` を読みます。

## リリース

`js/` を変える PR が main にマージされると、`.github/workflows/release.yml` が Conventional Commits からバージョンを決め（fix はパッチ、feat と破壊的変更はマイナー）、タグと GitHub Release を作って npm に stage します。公開はメンテナーが npmjs.com（または `npm stage approve`）で 2FA で承認したときに行われます。`js/package.json` の version は手で書き換えません。

## ライセンス

ライセンスは [FSL-1.1-MIT](LICENSE.md) です。自分や自社のために使う・動かす・直すのは自由で、同じものを他社向けのサービスとして提供することだけを禁じます。各バージョンは公開から 2 年たつと MIT License になります。

`js/test/isochrone.test.ts` の一部の試験は Valhalla（MIT License）の `test/isochrone.cc` から、`build/tests/test_osm.py` の試験は OSRM（BSD-2-Clause）の `features/car/oneway.feature` から移しました。
