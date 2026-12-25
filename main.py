"""経路タイルのデータセットを作る。

1. OpenStreetMap の日本の抽出 (.osm.pbf) を取得する。OSM_PBF に手元のファイルを渡すと取得しない
2. 道路の区間と節点 (routing_build.osm) を作り、節点に Queria の elevation データセットの標高を付ける
   (routing_build.elevation)。経路タイル (routing_build.build) を作り、data/assets/<sha256> に置く
3. dbt でファイルの一覧 (tilesets.tilesets) を作る
"""

import csv
import hashlib
import logging
import os
import shutil
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

import duckdb
import numpy as np
import osmium
import pyarrow as pa
from dbt.cli.main import dbtRunner

from routing_build import build, elevation, osm
from shared.fetch import download

SOURCE_URL = "https://download.geofabrik.de/asia/japan-latest.osm.pbf"
DATA = Path("data")
ARCHIVES = ("nodes", "walk", "walk_flat", "car")
ELEVATION = "https://data.queria.io/datasets/queria/elevation"

logging.basicConfig(level=logging.INFO, format="%(message)s", force=True)
logger = logging.getLogger("routes")


def fetch() -> Path:
    local = os.environ.get("OSM_PBF")
    if local:
        return Path(local)
    path = DATA / "japan.osm.pbf"
    # 接続できないときは 15・30・60・120 秒待って取り直す
    download(SOURCE_URL, path, retries=4, backoff=15)
    return path


def timestamp(pbf: Path) -> str:
    """The time the extract holds the data of, from its header (UTC)."""
    header = osmium.io.Reader(str(pbf), osmium.osm.osm_entity_bits.NOTHING).header()
    value = header.get("osmosis_replication_timestamp")
    if not value:
        raise SystemExit(f"{pbf} has no replication timestamp")
    return datetime.fromisoformat(value.replace("Z", "+00:00")).astimezone(timezone.utc).isoformat()


def sha256(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def add_heights(nodes: Path) -> None:
    """Add elevation_m to the node file. The parts of the elevation archive (about 2 GB each)
    that hold a node are fetched one at a time and deleted after use."""
    con = duckdb.connect()
    con.sql(f"ATTACH 'ducklake:{ELEVATION}/metadata.db' AS elevation (READ_ONLY)")
    parts = con.sql(
        "SELECT sha256, first_tile_id, last_tile_id FROM elevation.main.tiles WHERE name = 'dem10b' ORDER BY part"
    ).fetchall()
    if not parts:
        raise SystemExit("elevation.main.tiles has no dem10b parts")
    lon, lat = con.sql(f"SELECT longitude, latitude FROM '{nodes}'").fetchnumpy().values()
    lookup = elevation.Lookup(lon, lat)
    path = DATA / "elevation.pmtiles"
    for digest, first, last in parts:
        if not ((lookup.tile_ids >= first) & (lookup.tile_ids <= last)).any():
            continue
        logger.info("標高 %s (%d〜%d)", digest[:12], first, last)
        # data.queria.io refuses urllib's default User-Agent
        req = urllib.request.Request(f"{ELEVATION}/assets/{digest}", headers={"User-Agent": "routing-build"})
        with urllib.request.urlopen(req) as res, open(path, "wb") as f:
            shutil.copyfileobj(res, f, 1 << 20)
        lookup.apply(str(path), first, last)
        path.unlink()
    con.register("h", pa.table({"elevation_m": lookup.height}))
    con.sql(f"""
        COPY (SELECT n.*, h.elevation_m FROM '{nodes}' n POSITIONAL JOIN h)
        TO '{nodes}.tmp' (FORMAT parquet)
    """)
    Path(f"{nodes}.tmp").replace(nodes)
    known = int(np.isfinite(lookup.height).sum())
    logger.info("標高のある節点 %d / %d", known, len(lookup.height))


def tiles(pbf: Path, at: str) -> None:
    edges, nodes, out = DATA / "road_edge.parquet", DATA / "road_node.parquet", DATA / "tiles"
    osm.main(str(pbf), str(edges), str(nodes))
    add_heights(nodes)
    build.main(str(edges), str(nodes), str(out))
    assets = DATA / "assets"
    assets.mkdir(exist_ok=True)
    with open(DATA / "tiles.csv", "w", newline="") as f:
        w = csv.writer(f)
        w.writerow(["name", "sha256", "bytes", "osm_timestamp", "source_url"])
        for name in ARCHIVES:
            path = out / f"{name}.pmtiles"
            digest = sha256(path)
            shutil.move(path, assets / digest)
            w.writerow([name, digest, (assets / digest).stat().st_size, at, SOURCE_URL])


def dbt_build() -> None:
    dbt = dbtRunner()
    for args in (["deps"], ["build"], ["docs", "generate"]):
        if not dbt.invoke(args).success:
            raise SystemExit(f"dbt {args[0]} failed")


def main() -> None:
    DATA.mkdir(exist_ok=True)
    logger.info("1/3: OpenStreetMap の日本の抽出")
    pbf = fetch()
    at = timestamp(pbf)
    logger.info("2/3: 経路タイル (%s 時点)", at)
    tiles(pbf, at)
    logger.info("3/3: dbt build")
    dbt_build()


if __name__ == "__main__":
    main()
