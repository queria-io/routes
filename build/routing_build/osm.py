"""Read the road network of an OpenStreetMap extract into road_edge / road_node Parquet files.

Ways are cut at junctions. Inside a piece, shape points are dropped while the line stays within
SHAPE_TOLERANCE_M of the road (Douglas-Peucker), and each edge keeps the length of the road it
replaces.

The ways are held in flat arrays (one entry per node reference), so a whole country fits in a
few gigabytes. Node locations are indexed in a file next to the output (sparse_file_array), so
the extract may hold every node of the country; filtering it to highway ways first
(`osmium tags-filter EXTRACT w/highway`) makes the read faster.

Usage: python -m routing_build.osm EXTRACT.osm.pbf EDGES_PARQUET NODES_PARQUET
"""

import math
import sys
import tempfile
from array import array

import duckdb
import numpy as np
import osmium
import pyarrow as pa

CAR = {
    "motorway", "trunk", "primary", "secondary", "tertiary", "unclassified", "residential",
    "living_street", "service", "road",
}
WALK_ONLY = {"footway", "pedestrian", "path", "steps", "track", "cycleway", "bridleway", "corridor"}
CLASSES = sorted(CAR | WALK_ONLY)
CLASS_CODE = {c: i for i, c in enumerate(CLASSES)}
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


def keep(lon: list[float], lat: list[float], lo: int, hi: int, out: list[int]) -> None:
    """Douglas-Peucker: indices between lo and hi to keep. Distances are measured in meters on a
    plane around the start of each segment."""
    stack = [(lo, hi)]
    while stack:
        lo, hi = stack.pop()
        if hi - lo < 2:
            continue
        kx = math.cos(math.radians(lat[lo])) * 111_320
        ax, ay = lon[lo], lat[lo]
        bx, by = (lon[hi] - ax) * kx, (lat[hi] - ay) * 110_574
        d2 = bx * bx + by * by
        best, at = -1.0, lo
        for i in range(lo + 1, hi):
            px, py = (lon[i] - ax) * kx, (lat[i] - ay) * 110_574
            f = 0.0 if d2 == 0 else min(1.0, max(0.0, (px * bx + py * by) / d2))
            d = math.hypot(px - bx * f, py - by * f)
            if d > best:
                best, at = d, i
        if best > SHAPE_TOLERANCE_M:
            out.append(at)
            stack.append((lo, at))
            stack.append((at, hi))


class Roads(osmium.SimpleHandler):
    """The ways a profile can use, as flat arrays of their node references."""

    def __init__(self):
        super().__init__()
        self.ref = array("q")
        self.lon = array("d")
        self.lat = array("d")
        self.start = array("q", [0])
        # walk, car forward, car backward, bridge, tunnel as bits 0..4
        self.mode = array("B")
        self.cls = array("B")
        self.limit = array("f")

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
        fwd, bwd = car_direction(tags, cls) if car else (False, False)
        if not (walk or fwd or bwd):
            return
        n = 0
        for node in w.nodes:
            if node.location.valid():
                self.ref.append(node.ref)
                self.lon.append(node.location.lon)
                self.lat.append(node.location.lat)
                n += 1
        if n < 2:
            del self.ref[len(self.ref) - n :]
            del self.lon[len(self.lon) - n :]
            del self.lat[len(self.lat) - n :]
            return
        self.start.append(len(self.ref))
        bridge = tags.get("bridge", "no") != "no"
        tunnel = tags.get("tunnel", "no") != "no"
        self.mode.append(walk | fwd << 1 | bwd << 2 | bridge << 3 | tunnel << 4)
        self.cls.append(CLASS_CODE[cls])
        limit = speed_kmh(tags)
        self.limit.append(math.nan if limit is None else limit)


def edges_of(roads: Roads):
    """Cut the ways at junctions and simplify each piece: the edges, and the pieces they belong to,
    as positions in the refs."""
    ref = np.frombuffer(roads.ref, dtype=np.int64)
    lon = np.frombuffer(roads.lon, dtype=np.float64)
    lat = np.frombuffer(roads.lat, dtype=np.float64)
    start = np.frombuffer(roads.start, dtype=np.int64)
    # A node used more than once (by two ways, or twice by one) is a junction
    _, inverse, counts = np.unique(ref, return_inverse=True, return_counts=True)
    junction = counts[inverse] > 1
    del inverse, counts
    # The length along the ways up to each point (the cosine is taken at the middle of each step)
    k = np.cos(np.radians((lat[:-1] + lat[1:]) / 2)) * 111_320
    step = np.hypot(np.diff(lon) * k, np.diff(lat) * 110_574)
    along = np.r_[0.0, np.cumsum(step)]
    # Positions in the refs and way numbers fit in 32 bits (a country has a few hundred million refs)
    tails = array("i")
    heads = array("i")
    ways = array("i")
    firsts = array("i")
    lasts = array("i")
    for w in range(len(start) - 1):
        lo, hi = int(start[w]), int(start[w + 1]) - 1
        cuts = [lo, *(lo + 1 + np.flatnonzero(junction[lo + 1 : hi])).tolist(), hi]
        xs = lon[lo : hi + 1].tolist()
        ys = lat[lo : hi + 1].tolist()
        for a, b in zip(cuts, cuts[1:]):
            kept = [a - lo, b - lo]
            keep(xs, ys, a - lo, b - lo, kept)
            kept.sort()
            for i, j in zip(kept, kept[1:]):
                tails.append(lo + i)
                heads.append(lo + j)
                ways.append(w)
                firsts.append(a)
                lasts.append(b)
    tail = np.frombuffer(tails, dtype=np.int32)
    head = np.frombuffer(heads, dtype=np.int32)
    way = np.frombuffer(ways, dtype=np.int32)
    first = np.frombuffer(firsts, dtype=np.int32)
    last = np.frombuffer(lasts, dtype=np.int32)
    return ref, lon, lat, tail, head, way, along[head] - along[tail], first, last, along[last] - along[first]


def main(pbf: str, edges_path: str, nodes_path: str) -> None:
    roads = Roads()
    with tempfile.NamedTemporaryFile(suffix=".locations") as index:
        roads.apply_file(pbf, locations=True, idx=f"sparse_file_array,{index.name}")
    ref, lon, lat, tail, head, way, length, piece_first, piece_last, piece_length = edges_of(roads)
    mode = np.frombuffer(roads.mode, dtype=np.uint8)[way]
    # Dictionary-encoded: a string per edge would take gigabytes for a whole country
    cls = pa.DictionaryArray.from_arrays(np.frombuffer(roads.cls, dtype=np.uint8)[way], pa.array(CLASSES))
    limit = np.frombuffer(roads.limit, dtype=np.float32)[way]
    edges = pa.table({
        "from_node": ref[tail],
        "to_node": ref[head],
        "length_m": length,
        # The piece of road between two junctions that the edge is part of (the same as the edge
        # when the piece was not simplified into several edges)
        "piece_from_node": ref[piece_first],
        "piece_to_node": ref[piece_last],
        "piece_length_m": piece_length,
        "walk": (mode & 1).astype(bool),
        "car_forward": (mode & 2).astype(bool),
        "car_backward": (mode & 4).astype(bool),
        "bridge": (mode & 8).astype(bool),
        "tunnel": (mode & 16).astype(bool),
        "class": cls,
        "speed_limit_kmh": pa.array(limit.astype(np.float64), mask=np.isnan(limit)),
    })
    used = np.r_[tail, head]
    ids, first = np.unique(ref[used], return_index=True)
    nodes = pa.table({"node_id": ids, "longitude": lon[used[first]], "latitude": lat[used[first]]})
    con = duckdb.connect()
    con.register("edges", edges)
    con.register("nodes", nodes)
    con.sql(f"COPY edges TO '{edges_path}'")
    con.sql(f"COPY nodes TO '{nodes_path}'")
    print(f"{edges.num_rows} edges, {nodes.num_rows} nodes")


if __name__ == "__main__":
    main(*sys.argv[1:4])
