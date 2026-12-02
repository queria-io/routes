"""到達圏 API の形と所要時間を Valhalla と比べる。引数: valhalla.json、run.mts の出力、結果の JSON"""
import sys, json, math, statistics as st
import valhalla
from shapely.geometry import shape
from shapely.ops import unary_union, transform

cfg, ours_path, res_path = sys.argv[1:4]
actor = valhalla.Actor(cfg)
COST = {
    "walk": ("pedestrian", {"walking_speed": 4.8, "walkway_factor": 1, "sidewalk_factor": 1, "alley_factor": 1,
                            "driveway_factor": 1, "step_penalty": 0, "use_ferry": 0, "use_living_streets": 1}),
    "bike": ("bicycle", {"cycling_speed": 15, "use_roads": 1, "use_hills": 1, "use_ferry": 0, "use_living_streets": 1}),
    "car": ("auto", {"use_ferry": 0}),
}

def proj(c):
    k = math.cos(math.radians(c["lat"]))
    return lambda x, y, z=None: ((x - c["lng"]) * 111320 * k, (y - c["lat"]) * 110574)

out = []
for s in json.load(open(ours_path)):
    c, mode, minutes = s["center"], s["mode"], s["minutes"]
    costing, opts = COST[mode]
    P = proj(c)
    q = transform(P, shape(s["area"]).buffer(0))
    iso = json.loads(actor.isochrone(json.dumps({"locations": [{"lon": c["lng"], "lat": c["lat"]}], "costing": costing,
        "costing_options": {costing: opts}, "contours": [{"time": minutes}], "polygons": True,
        "denoise": 0, "generalize": 0, "reverse": True})))
    v = transform(P, unary_union([shape(f["geometry"]) for f in iso["features"]
                                  if f["geometry"]["type"] in ("Polygon", "MultiPolygon")]).buffer(0))
    inter = q.intersection(v).area
    mat = json.loads(actor.matrix(json.dumps({"targets": [{"lon": c["lng"], "lat": c["lat"]}],
        "sources": [{"lon": p["lng"], "lat": p["lat"]} for p in s["sources"]], "costing": costing,
        "costing_options": {costing: opts}})))
    vt = [row[0].get("time") for row in mat["sources_to_targets"]]
    pairs = [(a, b / 60) for a, b in zip(s["minutesTo"], vt) if a is not None and b is not None]
    near = [(a, b) for a, b in pairs if min(a, b) <= minutes * 1.5]
    d = [a - b for a, b in near]
    out.append({
        "name": s["name"], "mode": mode, "minutes": minutes,
        "area_q": q.area / 1e6, "area_v": v.area / 1e6,
        "outside": (q.area - inter) / q.area, "missing": (v.area - inter) / v.area,
        "n": len(near), "median_abs": st.median(abs(x) for x in d), "mean": st.mean(d),
        "ratio": st.median(a / b for a, b in near if b > 0.5),
        "agree": sum((a <= minutes) == (b <= minutes) for a, b in near) / len(near),
    })
    r = out[-1]
    print(f"{r['name']} {mode}{minutes}: Q {r['area_q']:.2f} V {r['area_v']:.2f} 外{r['outside']:.0%} 欠{r['missing']:.0%} "
          f"n{r['n']} |d|中央{r['median_abs']:.2f} 平均{r['mean']:+.2f} 比{r['ratio']:.2f} 一致{r['agree']:.0%}", flush=True)
json.dump(out, open(res_path, "w"), ensure_ascii=False, indent=1)
