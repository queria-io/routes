"""Heights of the road nodes from the elevation dataset (Queria's `elevation`: GSI elevation PNG
tiles at zoom 14, about 10 m a pixel, in PMTiles files that each hold one range of tile IDs).

A node takes the height of the pixel it lies in, as published (no interpolation). Nodes outside
the data (the sea, abroad) get NaN.
"""

import io
import math

import numpy as np
from PIL import Image
from pmtiles.reader import MmapSource, Reader
from pmtiles.tile import zxy_to_tileid

ZOOM = 14
SIZE = 256
NO_DATA = 1 << 23


def heights(rgb: np.ndarray) -> np.ndarray:
    """Heights in meters (NaN where there is no data) from an (..., 3) array of 8-bit RGB."""
    x = (rgb[..., 0].astype(np.int64) << 16) | (rgb[..., 1].astype(np.int64) << 8) | rgb[..., 2]
    h = np.where(x < NO_DATA, x, x - (1 << 24)) * 0.01
    return np.where(x == NO_DATA, np.nan, h)


def decode(png: bytes) -> np.ndarray:
    """Heights of one tile, shape (256, 256), row 0 at the north."""
    with Image.open(io.BytesIO(png)) as im:
        return heights(np.asarray(im.convert("RGB")))


def pixels(lon: np.ndarray, lat: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    """Global pixel coordinates at zoom 14 of the pixels the points lie in."""
    n = SIZE << ZOOM
    s = np.sin(np.radians(lat))
    px = np.floor((lon + 180) / 360 * n).astype(np.int64)
    py = np.floor((0.5 - np.log((1 + s) / (1 - s)) / (4 * math.pi)) * n).astype(np.int64)
    return px, py


class Lookup:
    """Heights of points, filled in one archive part at a time."""

    def __init__(self, lon: np.ndarray, lat: np.ndarray):
        px, py = pixels(np.asarray(lon, dtype=np.float64), np.asarray(lat, dtype=np.float64))
        self.px, self.py = px % SIZE, py % SIZE
        tx, ty = px // SIZE, py // SIZE
        cells, inverse = np.unique(tx * (1 << ZOOM) + ty, return_inverse=True)
        self.tile_ids = np.array([zxy_to_tileid(ZOOM, int(c >> ZOOM), int(c & ((1 << ZOOM) - 1))) for c in cells], dtype=np.int64)
        self.tile_xy = [(int(c >> ZOOM), int(c & ((1 << ZOOM) - 1))) for c in cells]
        order = np.argsort(inverse, kind="stable")
        bounds = np.searchsorted(inverse[order], np.arange(len(cells) + 1))
        self.members = [order[a:b] for a, b in zip(bounds[:-1], bounds[1:])]
        self.height = np.full(len(px), np.nan)

    def apply(self, path: str, first: int, last: int) -> None:
        """Fill in the points whose tiles are in the part at `path` (tile IDs first..last)."""
        with open(path, "rb") as f:
            reader = Reader(MmapSource(f))
            for k in np.flatnonzero((self.tile_ids >= first) & (self.tile_ids <= last)):
                x, y = self.tile_xy[k]
                data = reader.get(ZOOM, x, y)
                if data:
                    rows = self.members[k]
                    self.height[rows] = decode(data)[self.py[rows], self.px[rows]]
