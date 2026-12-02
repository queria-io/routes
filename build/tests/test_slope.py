import io

import numpy as np
from PIL import Image
from pmtiles.tile import Compression, TileType, zxy_to_tileid
from pmtiles.writer import Writer

from routing_build.build import arcs, grades, tobler
from routing_build.elevation import Lookup, heights, pixels


def test_tobler():
    assert np.isclose(tobler(np.array([-0.05]))[0], np.exp(3.5 * 0.05))
    flat, up, down, steep = tobler(np.array([0.0, 0.05, -0.05, -0.2]))
    assert flat == 1
    assert up < 1 < down
    assert steep < 1


def edges(height_to):
    e = {
        "length_m": np.array([100.0, 0.0]),
        "piece_length_m": np.array([100.0, 0.0]),
        "walk": np.array([True, True]),
        "bridge": np.array([False, False]),
        "tunnel": np.array([False, False]),
        "_from": np.array([0, 0]),
        "_to": np.array([1, 2]),
        "_piece_from": np.array([0, 0]),
        "_piece_to": np.array([1, 2]),
    }
    return e, np.array([10.0, 10.0 + height_to, np.nan])


def test_grades():
    e, h = edges(5)
    assert grades(e, h).tolist() == [0.05, 0.0]


def test_walk_is_slower_uphill():
    e, h = edges(5)
    tail, head, time, _ = arcs(e, "walk", h)
    up = time[(tail == 0) & (head == 1)][0]
    down = time[(tail == 1) & (head == 0)][0]
    assert down < 750 < up
    _, _, flat, _ = arcs(e, "walk_flat", h)
    assert flat[0] == flat[2] == 750


def test_heights():
    rgb = np.array([[[0, 0, 100], [128, 0, 0], [255, 255, 255]]], dtype=np.uint8)
    h = heights(rgb)
    assert h[0, 0] == 1.0 and np.isnan(h[0, 1]) and h[0, 2] == -0.01


def test_lookup(tmp_path):
    lon, lat = np.array([139.7671, 139.7672, 0.0]), np.array([35.6812, 35.6812, 0.0])
    px, py = pixels(lon, lat)
    x, y = int(px[0] // 256), int(py[0] // 256)
    rgb = np.zeros((256, 256, 3), dtype=np.uint8)
    rgb[py[0] % 256, px[0] % 256] = [0, 0x03, 0xE8]  # 10.00 m
    buf = io.BytesIO()
    Image.fromarray(rgb).save(buf, format="PNG")
    path = tmp_path / "part.pmtiles"
    with open(path, "wb") as f:
        w = Writer(f)
        w.write_tile(zxy_to_tileid(14, x, y), buf.getvalue())
        w.finalize({"tile_type": TileType.PNG, "tile_compression": Compression.NONE, "min_zoom": 14, "max_zoom": 14}, {})
    lookup = Lookup(lon, lat)
    lookup.apply(str(path), 0, 1 << 40)
    assert lookup.height[0] == 10.0
    assert lookup.height[1] in (0.0, 10.0)
    assert np.isnan(lookup.height[2])


def test_grade_is_of_the_piece_and_zero_on_bridges():
    e, h = edges(5)
    e["_piece_to"] = np.array([2, 2])  # a piece whose far end has no height
    assert grades(e, h).tolist() == [0.0, 0.0]
    e, h = edges(5)
    e["bridge"] = np.array([True, False])
    assert grades(e, h).tolist() == [0.0, 0.0]
