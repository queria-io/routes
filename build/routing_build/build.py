"""Build routing tiles (docs/spec.md) from road_edge / road_node Parquet files (see osm.py).

Usage: python -m routing_build.build EDGES_PARQUET NODES_PARQUET OUT_DIR
"""

import gzip
import math
import sys
from pathlib import Path

import duckdb
import numpy as np
from pmtiles.tile import Compression, TileType, zxy_to_tileid
from pmtiles.writer import Writer

ZOOM = 12
MAX_TIME = 65535  # tenths of a second

# Speeds of each profile. Walking and cycling are fixed; driving uses a speed per road
# class, capped by the speed limit when it is known.
WALK_M_PER_MIN = 80
BIKE_M_PER_MIN = 250
CAR_KMH = {"motorway": 70, "trunk": 35, "primary": 30, "secondary": 27, "tertiary": 25, "service": 10}
CAR_KMH_OTHER = 18


def tile_of(lon: np.ndarray, lat: np.ndarray) -> np.ndarray:
    n = 2**ZOOM
    x = np.floor((lon + 180) / 360 * n).astype(np.int64)
    r = np.radians(lat)
    y = np.floor((1 - np.log(np.tan(r) + 1 / np.cos(r)) / math.pi) / 2 * n).astype(np.int64)
    cells, inverse = np.unique(x * n + y, return_inverse=True)
    ids = np.array([zxy_to_tileid(ZOOM, int(c // n), int(c % n)) for c in cells], dtype=np.int64)
    return ids[inverse]


def read(edges_path: str, nodes_path: str):
    con = duckdb.connect()
    nodes = con.sql(f"SELECT node_id, longitude, latitude FROM '{nodes_path}'").fetchnumpy()
    speed = " ".join(f"WHEN '{k}' THEN {v}" for k, v in CAR_KMH.items())
    edges = con.sql(f"""
        SELECT from_node, to_node, length_m, walk, bike, car_forward, car_backward,
          COALESCE(class <> 'motorway', TRUE) AS car_startable,
          LEAST(COALESCE(NULLIF(speed_limit_kmh, 0), 1000),
                CASE class {speed} ELSE {CAR_KMH_OTHER} END) AS car_kmh
        FROM '{edges_path}'
        WHERE from_node IN (SELECT node_id FROM '{nodes_path}')
          AND to_node IN (SELECT node_id FROM '{nodes_path}')
    """).fetchnumpy()
    return nodes, edges


def number_nodes(nodes):
    """Give every node its tile and a local number, in spatial order inside the tile."""
    lon, lat = nodes["longitude"], nodes["latitude"]
    tile = tile_of(lon, lat)
    order = np.lexsort((lon, lat, tile))
    local = np.empty(len(order), dtype=np.int32)
    starts = np.r_[0, np.flatnonzero(np.diff(tile[order])) + 1]
    ends = np.r_[starts[1:], len(order)]
    local[order] = np.arange(len(order)) - np.repeat(starts, ends - starts)
    return tile, local, order, starts


def rows_of(node_id: np.ndarray, ids) -> np.ndarray:
    """Row numbers of node IDs in the node table."""
    by_id = np.argsort(node_id, kind="stable")
    return by_id[np.searchsorted(node_id, np.asarray(ids), sorter=by_id)].astype(np.int32)


def arcs(edges, profile: str):
    """(tail, head, time, startable) for the arcs a profile can travel, as node row numbers."""
    length = np.asarray(edges["length_m"], dtype=np.float64)
    if profile == "car":
        fwd, bwd = np.asarray(edges["car_forward"]), np.asarray(edges["car_backward"])
        seconds = length * 3.6 / np.asarray(edges["car_kmh"], dtype=np.float64)
        start = np.asarray(edges["car_startable"])
    else:
        ok = np.asarray(edges[profile])
        fwd = bwd = ok
        seconds = length * 60 / (WALK_M_PER_MIN if profile == "walk" else BIKE_M_PER_MIN)
        start = np.ones(len(length), dtype=bool)
    time = np.minimum(np.round(seconds * 10), MAX_TIME).astype(np.uint16)
    a, b = edges["_from"], edges["_to"]
    tail = np.r_[a[fwd], b[bwd]]
    head = np.r_[b[fwd], a[bwd]]
    return tail, head, np.r_[time[fwd], time[bwd]], np.r_[start[fwd], start[bwd]]


def section(n, tail_local, head_ref, time, start):
    # Every field is a key, so the order does not depend on the order the edges were read in
    order = np.lexsort((start, time, head_ref, tail_local))
    first = np.searchsorted(tail_local[order], np.arange(n + 1), side="left").astype("<u4")
    return b"".join([
        np.uint32(len(order)).tobytes(),
        first.tobytes(),
        head_ref[order].astype("<u4").tobytes(),
        time[order].astype("<u2").tobytes(),
        start[order].astype("u1").tobytes(),
    ])


def groups(keys: np.ndarray):
    """For each distinct key, the positions holding it."""
    order = np.argsort(keys, kind="stable")
    sorted_keys = keys[order]
    starts = np.r_[0, np.flatnonzero(np.diff(sorted_keys)) + 1]
    ends = np.r_[starts[1:], len(order)]
    return {int(sorted_keys[s]): order[s:e] for s, e in zip(starts, ends)}


def profile_tiles(profile, tile, local, counts, tail, head, time, start, symmetric):
    """Bytes of each profile tile, by tile ID."""
    out = {}
    empty = np.zeros(0, dtype=np.int64)
    leaving = groups(tile[tail])
    entering = groups(tile[head])
    for t, n in counts.items():
        # out: arcs whose tail is in t. in: arcs whose head is in t, reversed
        o = leaving.get(t, empty)
        i = entering.get(t, empty)
        # External nodes in (tile, local) order, so the tile does not depend on the order of the input
        ext_sorted = np.unique(np.r_[head[o][tile[head[o]] != t], tail[i][tile[tail[i]] != t]])
        by_tile = np.lexsort((local[ext_sorted], tile[ext_sorted]))
        ext_rows = ext_sorted[by_tile]
        rank = np.empty(len(by_tile), dtype=np.int64)
        rank[by_tile] = np.arange(len(by_tile))

        def ref(rows):
            inside = tile[rows] == t
            at = np.minimum(np.searchsorted(ext_sorted, rows), max(len(ext_sorted) - 1, 0))
            return np.where(inside, local[rows], n + (rank[at] if len(rank) else 0)).astype(np.int64)

        parts = [
            b"QRP1",
            np.uint32(1 if symmetric else 0).tobytes(),
            np.uint32(n).tobytes(),
            np.uint32(len(ext_rows)).tobytes(),
            tile[ext_rows].astype("<u4").tobytes(),
            local[ext_rows].astype("<u4").tobytes(),
            section(n, local[tail[o]], ref(head[o]), time[o], start[o]),
        ]
        if not symmetric:
            parts.append(section(n, local[head[i]], ref(tail[i]), time[i], start[i]))
        out[t] = b"".join(parts)
    return out


def write(path: Path, tiles: dict[int, bytes], bounds):
    with open(path, "wb") as f:
        w = Writer(f)
        for t in sorted(tiles):
            w.write_tile(t, gzip.compress(tiles[t], mtime=0))
        w.finalize(
            {
                "tile_type": TileType.UNKNOWN,
                "tile_compression": Compression.GZIP,
                "min_zoom": ZOOM,
                "max_zoom": ZOOM,
                "min_lon_e7": int(bounds[0] * 1e7),
                "min_lat_e7": int(bounds[1] * 1e7),
                "max_lon_e7": int(bounds[2] * 1e7),
                "max_lat_e7": int(bounds[3] * 1e7),
                "center_zoom": ZOOM,
                "center_lon_e7": int((bounds[0] + bounds[2]) / 2 * 1e7),
                "center_lat_e7": int((bounds[1] + bounds[3]) / 2 * 1e7),
            },
            {"spec": "routing-tiles/1"},
        )


def main(edges_path: str, nodes_path: str, out_dir: str) -> None:
    out = Path(out_dir)
    out.mkdir(parents=True, exist_ok=True)
    nodes, edges = read(edges_path, nodes_path)
    tile, local, order, starts = number_nodes(nodes)
    edges["_from"] = rows_of(nodes["node_id"], edges["from_node"])
    edges["_to"] = rows_of(nodes["node_id"], edges["to_node"])
    ids, n = np.unique(tile, return_counts=True)
    counts = dict(zip(ids.tolist(), n.tolist()))
    lon, lat = nodes["longitude"], nodes["latitude"]
    bounds = (float(lon.min()), float(lat.min()), float(lon.max()), float(lat.max()))

    node_tiles = {}
    for s, e in zip(starts, np.r_[starts[1:], len(order)]):
        rows = order[s:e]
        node_tiles[int(tile[rows[0]])] = b"".join([
            b"QRN1",
            np.uint32(len(rows)).tobytes(),
            np.round(lon[rows] * 1e7).astype("<i4").tobytes(),
            np.round(lat[rows] * 1e7).astype("<i4").tobytes(),
        ])
    write(out / "nodes.pmtiles", node_tiles, bounds)
    for profile in ("walk", "bike", "car"):
        tiles = profile_tiles(profile, tile, local, counts, *arcs(edges, profile), symmetric=profile != "car")
        write(out / f"{profile}.pmtiles", tiles, bounds)
    for p in sorted(out.glob("*.pmtiles")):
        print(p.name, p.stat().st_size)


if __name__ == "__main__":
    main(*sys.argv[1:4])
