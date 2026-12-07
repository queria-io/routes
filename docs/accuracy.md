# 精度

到達圏 API（`/v1/isochrone`）の到達圏の形と所要時間を、OSS の経路エンジン Valhalla と比較した結果です。到達圏の中の人口の按分は analytics.queria.io（[queria-io/analytics](https://github.com/queria-io/analytics)）が受けるので、ここでは扱いません。

地点は東京都日野市の 6 か所（`worker/bench/accuracy/sites.json`）で、条件は徒歩 10 分・徒歩 15 分・車 10 分の 3 つです。浅川北岸・浅川南岸の 2 地点は、一番橋と新井橋のあいだ（橋の間隔は約 1.3km）の川沿いに置きました。

使ったデータは、経路タイルが `routing-20261202-01a235b0` です。到達圏は API と同じ格子の間隔（徒歩 30m、車 50m）で計算しました。

## 到達圏の形と所要時間

### 比較方法

- 基準: Valhalla 3.9.3（PyPI の pyvalhalla）。OpenStreetMap の関東の抽出（openstreetmap.fr）を東京西部（経度 139.20〜139.60、緯度 35.55〜35.82）で切り、経路タイルを作りました。経路タイルと同じ OpenStreetMap から作っているので、道路網の違いは収録時期の差だけです
- 速度: 徒歩は両方とも分速 80m（4.8km/h）です。Valhalla の歩道・路地・私道の係数は 1、階段の加算は 0 にしました。車は Valhalla の既定の速度です
- 向き: 両方とも中心に着く向き（API の既定の `direction=in`、Valhalla の `reverse: true`）です
- 評価指標
  - 面積: API の到達圏と、Valhalla の到達圏（`denoise: 0`・`generalize: 0`）の面積
  - Valhalla の外: API の到達圏のうち、Valhalla の到達圏に入らない面積の割合
  - Valhalla に無い: Valhalla の到達圏のうち、API の到達圏に入らない面積の割合
  - 所要時間の差: 到達圏の外接矩形を各辺 15% 広げた範囲に 200 地点を置き、各地点から中心までの所要時間を API の `matrix` と Valhalla の matrix で求めた差（API − Valhalla）。どちらかが分数の 1.5 倍以内の地点だけを数えます
  - 内外の一致: 上の地点のうち、分数の内か外かの判定が両方で同じ地点の割合

### 結果

徒歩は、面積の差が 0〜7%、所要時間の差の中央値が 0.04〜0.14 分で、内外の判定は 95〜100% の地点で一致しました。

| 地点 | 条件 | API | Valhalla | Valhalla の外 | Valhalla に無い | 所要時間の差の中央値 | 内外の一致 |
|---|---|---|---|---|---|---|---|
| 日野駅 | 徒歩 10 分 | 1.43km² | 1.48km² | 2% | 5% | 0.09 分 | 99% |
| 浅川北岸 | 徒歩 10 分 | 0.89km² | 0.86km² | 8% | 5% | 0.05 分 | 98% |
| 浅川南岸 | 徒歩 10 分 | 0.64km² | 0.62km² | 9% | 7% | 0.04 分 | 95% |
| 高幡不動駅 | 徒歩 10 分 | 1.16km² | 1.21km² | 1% | 6% | 0.08 分 | 99% |
| 南平駅 | 徒歩 10 分 | 0.99km² | 0.97km² | 7% | 5% | 0.04 分 | 98% |
| 豊田駅 | 徒歩 10 分 | 1.39km² | 1.48km² | 1% | 7% | 0.07 分 | 100% |
| 日野駅 | 徒歩 15 分 | 3.01km² | 3.07km² | 2% | 4% | 0.11 分 | 97% |
| 浅川北岸 | 徒歩 15 分 | 2.12km² | 2.12km² | 4% | 4% | 0.14 分 | 99% |
| 浅川南岸 | 徒歩 15 分 | 1.58km² | 1.64km² | 3% | 6% | 0.10 分 | 97% |
| 高幡不動駅 | 徒歩 15 分 | 2.82km² | 2.86km² | 2% | 4% | 0.14 分 | 98% |
| 南平駅 | 徒歩 15 分 | 2.13km² | 2.13km² | 3% | 3% | 0.09 分 | 99% |
| 豊田駅 | 徒歩 15 分 | 3.14km² | 3.15km² | 3% | 3% | 0.11 分 | 99% |

川沿いの 2 地点と南平駅で「Valhalla の外」が 7〜9% とやや大きいのは、道から 60m までを徒歩で着ける範囲に含めるためです。川や線路の手前の道の際から 60m が、対岸側にはみ出します。

車は API の到達圏が Valhalla の 0.36〜0.42 倍の面積で、所要時間は Valhalla の 1.38〜1.48 倍（3.0〜3.5 分長い）でした。API の到達圏が Valhalla の外に出る面積は 1% です。

| 地点 | API | Valhalla | Valhalla に無い | 所要時間の差の中央値 | 所要時間の比（API ÷ Valhalla） | 内外の一致 |
|---|---|---|---|---|---|---|
| 日野駅 | 30.6km² | 83.9km² | 64% | 3.33 分 | 1.48 | 53% |
| 浅川北岸 | 30.7km² | 73.1km² | 58% | 3.08 分 | 1.40 | 63% |
| 浅川南岸 | 22.8km² | 60.2km² | 62% | 3.07 分 | 1.38 | 63% |
| 高幡不動駅 | 32.0km² | 76.2km² | 58% | 2.99 分 | 1.39 | 62% |
| 南平駅 | 25.7km² | 67.8km² | 63% | 3.00 分 | 1.40 | 62% |
| 豊田駅 | 26.8km² | 76.4km² | 65% | 3.51 分 | 1.46 | 59% |

この差は速度の置き方の違いです。API の車の速度は道路の種類ごとの値（`build/routing_build/build.py` の `CAR_KMH`。幹線 35km/h、主要道路 30km/h、その他 18km/h など。制限速度が分かればそれ以下）で、信号や混雑の分を見込んで低めに置いています。Valhalla の既定の速度は信号や混雑を見ない値です。どちらが実際の所要時間に近いかは、この比較では判定できません。参考として、令和 3 年度の道路交通センサスでは、東京都の人口集中地区の混雑時旅行速度の中央値が一般国道 22.9km/h、主要地方道 17.6km/h、一般都道府県道 17.5km/h で、API の値より遅い値です。

## 再現手順

`worker/bench/accuracy/` に使ったスクリプトがあります。

```bash
cd worker
pnpm install
pip install pyvalhalla==3.9.3 osmium duckdb shapely queria

# 本番と同じデータで到達圏・所要時間を計算する
tsx bench/accuracy/run.mts bench/accuracy/sites.json ours.json

# Valhalla と比べる
python bench/accuracy/crop.py kanto.osm.pbf hino.osm.pbf 139.20,35.55,139.60,35.82
python -c "import valhalla, json; json.dump(valhalla.get_config(tile_extract='', tile_dir='tiles'), open('valhalla.json', 'w'))"
python -m valhalla valhalla_build_tiles -c valhalla.json hino.osm.pbf
python bench/accuracy/compare_shape.py valhalla.json ours.json shape.json
```

`valhalla.json` の作成では `tiles` ディレクトリを先に作っておきます。OpenStreetMap のデータ（ODbL）は手元で使うだけで、このリポジトリには置いていません。
