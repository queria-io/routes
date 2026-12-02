"""到達圏の人口を 3 つの按分で比べる。
- メッシュ: API の stats=census (250m メッシュを重なる面積の割合で按分)。run.mts の shares から計算し直す
- 町丁目: trade_area_population と同じ (町丁目を重なる面積の割合で按分)
- 両方: 町丁目の人口を、町丁目の中の 250m メッシュの人口の分布で到達圏の内外に配る
引数: run.mts の出力、export_census.py の出力のディレクトリ、結果の JSON。
4 つ目以降に「地点名 手段 分」を渡すと、その到達圏で差の大きい町丁目を表示する"""
import sys, json
import duckdb
from shapely import wkb
from shapely.geometry import shape
from shapely.strtree import STRtree
from meshbox import mesh_box

ours_path, data, res_path = sys.argv[1:4]
pick = sys.argv[4:7]
KEYS = ["population", "households", "under_15", "15_64", "65_over"]
db = duckdb.connect()
areas = db.sql(f"""
  SELECT s.city_name || s.area_name, COALESCE(s.jinko, 0), COALESCE(s.setai, 0), a.u15, a.w, a.o65, s.wkb
  FROM '{data}/small_area.parquet' s LEFT JOIN (
    SELECT area, sum(value) FILTER (WHERE cat01 = '0170') u15, sum(value) FILTER (WHERE cat01 = '0180') w,
      sum(value) FILTER (WHERE cat01 = '0190') o65
    FROM '{data}/small_area_age.parquet' GROUP BY area) a ON a.area = s.key_code""").fetchall()
geoms = [wkb.loads(bytes(r[6])) for r in areas]
tree = STRtree(geoms)
mesh = {r[0]: r[1:] for r in db.sql(f"SELECT * FROM '{data}/mesh_250m.parquet' WHERE census_population IS NOT NULL").fetchall()}
populated = [(mesh_box(c), r[0]) for c, r in mesh.items() if r[0]]
mtree = STRtree([b for b, _ in populated])

def mesh_population(g, region=None):
    """g の中の 250m メッシュの人口 (メッシュの中は一様とする)。region を渡すと g∩region の分"""
    total = 0.0
    for j in mtree.query(g, predicate="intersects"):
        b, p = populated[j]
        part = g.intersection(b)
        if region is not None:
            part = part.intersection(region)
        total += p * part.area / b.area
    return total

# 面積は経度方向の縮みを掛けずに比だけを使う (同じ緯度の図形どうしの比なので打ち消す)
out = []
for s in json.load(open(ours_path)):
    P = shape(s["area"]).buffer(0)
    m = dict.fromkeys(KEYS, 0.0)
    suppressed = 0.0
    for sh in s["shares"]:
        row = mesh.get(sh["code"])
        if row:
            for k, v in zip(KEYS, row[:5]):
                m[k] += (v or 0) * sh["share"]
            suppressed += row[0] * sh["share"] if row[5] else 0
    t = dict.fromkeys(KEYS, 0.0)
    both = 0.0
    detail = []
    for i in tree.query(P, predicate="intersects"):
        g = geoms[i]
        share = g.intersection(P).area / g.area
        if share <= 0:
            continue
        for k, v in zip(KEYS, areas[i][1:6]):
            t[k] += (v or 0) * share
        whole = mesh_population(g)
        by_mesh = mesh_population(g, P) / whole if whole else share
        both += areas[i][1] * by_mesh
        detail.append((areas[i][0], areas[i][1], share, by_mesh))
    r = {"name": s["name"], "mode": s["mode"], "minutes": s["minutes"], "mesh": m, "small_area": t, "both": both,
         "api_population": s["census"]["population"], "suppressed_population": suppressed}
    out.append(r)
    pct = lambda a, b: f"{(a - b) / b:+.1%}"
    print(f"{s['name']} {s['mode']}{s['minutes']}: メッシュ {m['population']:.0f} (API {r['api_population']}) "
          f"町丁目 {t['population']:.0f} 両方 {both:.0f} | メッシュ−町丁目 "
          + " ".join(f"{k} {pct(m[k], t[k])}" for k in KEYS)
          + f" | メッシュ−両方 {pct(m['population'], both)} 町丁目−両方 {pct(t['population'], both)}", flush=True)
    if [s["name"], s["mode"], str(s["minutes"])] == pick:
        for n, pop, sa, sm in sorted(detail, key=lambda d: -abs(d[1] * (d[3] - d[2])))[:6]:
            print(f"    {n} 人口 {pop} 面積の割合 {sa:.2f} メッシュの人口の割合 {sm:.2f} 差 {pop * (sm - sa):+.0f}")
json.dump(out, open(res_path, "w"), ensure_ascii=False, indent=1)
