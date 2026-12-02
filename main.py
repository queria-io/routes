"""経路タイルのデータセットを作る。

1. OpenStreetMap の日本の抽出 (.osm.pbf) を取得する。OSM_PBF に手元のファイルを渡すと取得しない
2. 道路の区間と節点 (routing_build.osm) から経路タイル (routing_build.build) を作り、data/assets/<sha256> に置く
3. dbt でファイルの一覧 (main.tiles) を作る
"""

import csv
import hashlib
import logging
import os
import shutil
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

import osmium
from dbt.cli.main import dbtRunner

from routing_build import build, osm

SOURCE_URL = "https://download.geofabrik.de/asia/japan-latest.osm.pbf"
DATA = Path("data")
ARCHIVES = ("nodes", "walk", "bike", "car")

logging.basicConfig(level=logging.INFO, format="%(message)s", force=True)
logger = logging.getLogger("routing")


def fetch() -> Path:
    local = os.environ.get("OSM_PBF")
    if local:
        return Path(local)
    path = DATA / "japan.osm.pbf"
    with urllib.request.urlopen(SOURCE_URL) as res, open(path, "wb") as f:
        shutil.copyfileobj(res, f, 1 << 20)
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


def tiles(pbf: Path, at: str) -> None:
    edges, nodes, out = DATA / "road_edge.parquet", DATA / "road_node.parquet", DATA / "tiles"
    osm.main(str(pbf), str(edges), str(nodes))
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
