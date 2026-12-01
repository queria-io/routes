"""Read the road network of an OpenStreetMap extract into road_edge / road_node Parquet files.

Ways are cut at junctions. Inside a piece, shape points are dropped while the line stays within
SHAPE_TOLERANCE_M of the road (Douglas-Peucker), and each edge keeps the length of the road it
replaces.

Usage: python -m routing_build.osm EXTRACT.osm.pbf EDGES_PARQUET NODES_PARQUET
"""

import math
import sys

import duckdb
import osmium
import pyarrow as pa

CAR = {
    "motorway", "trunk", "primary", "secondary", "tertiary", "unclassified", "residential",
    "living_street", "service", "road",
}
WALK_ONLY = {"footway", "pedestrian", "path", "steps", "track", "cycleway", "bridleway", "corridor"}
NO_ACCESS = {"no", "private"}
SHAPE_TOLERANCE_M = 5
YES = {"yes", "designated", "permissive", "destination", "customers", "delivery"}


def base_class(highway: str) -> str:
    return highway.removesuffix("_link")


def allowed(tags, keys: list[str], default: bool) -> bool:
    """The most specific of the access keys that is set decides, as in the OSM access hierarchy."""
    for key in keys:
        value = tags.get(key)
        if value in YES:
            return True
        if value in NO_ACCESS:
            return False
    return default


def car_direction(tags, cls: str) -> tuple[bool, bool]:
    oneway = tags.get("oneway")
    if oneway in ("-1", "reverse"):
        return False, True
    if oneway in ("yes", "1", "true"):
        return True, False
    if oneway == "no":
        return True, True
    implied = cls == "motorway" or tags.get("junction") in ("roundabout", "circular")
    return True, not implied


def speed_kmh(tags) -> float | None:
    value = tags.get("maxspeed", "").split(" ")[0]
    return float(value) if value.replace(".", "", 1).isdigit() else None


def meters(a, b) -> float:
    k = math.cos(math.radians((a[1] + b[1]) / 2))
    return math.hypot((b[0] - a[0]) * 111_320 * k, (b[1] - a[1]) * 110_574)


def offset(p, a, b) -> float:
    """Distance in meters from p to the segment a-b."""
    k = math.cos(math.radians(a[1]))
    ax, ay, bx, by = 0.0, 0.0, (b[0] - a[0]) * 111_320 * k, (b[1] - a[1]) * 110_574
    px, py = (p[0] - a[0]) * 111_320 * k, (p[1] - a[1]) * 110_574
    d2 = bx * bx + by * by
    f = 0.0 if d2 == 0 else min(1.0, max(0.0, (px * bx + py * by) / d2))
    return math.hypot(px - bx * f, py - by * f)


def keep(points, lo: int, hi: int, out: set[int]) -> None:
    """Douglas-Peucker: indices between lo and hi to keep."""
    if hi - lo < 2:
        return
    i, d = max(((i, offset(points[i], points[lo], points[hi])) for i in range(lo + 1, hi)), key=lambda x: x[1])
    if d > SHAPE_TOLERANCE_M:
        out.add(i)
        keep(points, lo, i, out)
        keep(points, i, hi, out)


class Roads(osmium.SimpleHandler):
    def __init__(self):
        super().__init__()
        self.edges = {k: [] for k in (
            "from_node", "to_node", "length_m", "walk", "bike", "car_forward", "car_backward",
            "class", "speed_limit_kmh",
        )}
        self.nodes: dict[int, tuple[float, float]] = {}
        self.ways: list = []
        self.uses: dict[int, int] = {}

    def way(self, w):
        tags = w.tags
        highway = tags.get("highway")
        if highway is None or tags.get("area") == "yes":
            return
        cls = base_class(highway)
        if cls not in CAR and cls not in WALK_ONLY:
            return
        general = allowed(tags, ["access"], True)
        car = cls in CAR and allowed(tags, ["motorcar", "motor_vehicle", "vehicle", "access"], True)
        # motorroad=yes marks roads for motor vehicles only (trunk roads built as expressways)
        fast = cls == "motorway" or tags.get("motorroad") == "yes"
        walk = not fast and allowed(tags, ["foot", "access"], general)
        bike = (
            not fast
            and cls != "steps"
            and allowed(tags, ["bicycle", "vehicle", "access"], cls not in ("footway", "pedestrian", "corridor"))
        )
        fwd, bwd = car_direction(tags, cls) if car else (False, False)
        if not (walk or bike or fwd or bwd):
            return
        refs = [(n.ref, (n.location.lon, n.location.lat)) for n in w.nodes if n.location.valid()]
        if len(refs) < 2:
            return
        for ref, _ in refs:
            self.uses[ref] = self.uses.get(ref, 0) + 1
        self.ways.append((refs, (walk, bike, fwd, bwd, cls, speed_kmh(tags))))

    def finish(self):
        """Cut the ways at junctions, simplify each piece and record its edges."""
        e = self.edges
        for refs, (walk, bike, fwd, bwd, cls, limit) in self.ways:
            cuts = [0] + [i for i in range(1, len(refs) - 1) if self.uses[refs[i][0]] > 1] + [len(refs) - 1]
            for lo, hi in zip(cuts, cuts[1:]):
                points = [p for _, p in refs]
                kept: set[int] = {lo, hi}
                keep(points, lo, hi, kept)
                idx = sorted(kept)
                for a, b in zip(idx, idx[1:]):
                    for i in (a, b):
                        self.nodes[refs[i][0]] = points[i]
                    e["from_node"].append(refs[a][0])
                    e["to_node"].append(refs[b][0])
                    e["length_m"].append(sum(meters(points[i], points[i + 1]) for i in range(a, b)))
                    e["walk"].append(walk)
                    e["bike"].append(bike)
                    e["car_forward"].append(fwd)
                    e["car_backward"].append(bwd)
                    e["class"].append(cls)
                    e["speed_limit_kmh"].append(limit)


def main(pbf: str, edges_path: str, nodes_path: str) -> None:
    roads = Roads()
    roads.apply_file(pbf, locations=True)
    roads.finish()
    edges = pa.table(roads.edges)
    ids = list(roads.nodes)
    nodes = pa.table({
        "node_id": ids,
        "longitude": [roads.nodes[i][0] for i in ids],
        "latitude": [roads.nodes[i][1] for i in ids],
    })
    con = duckdb.connect()
    con.register("edges", edges)
    con.register("nodes", nodes)
    con.sql(f"COPY edges TO '{edges_path}'")
    con.sql(f"COPY nodes TO '{nodes_path}'")
    print(f"{edges.num_rows} edges, {nodes.num_rows} nodes")


if __name__ == "__main__":
    main(*sys.argv[1:4])
