import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildProject } from "static-db-builder/build";
import { objectStorage } from "static-db-builder/host/object-storage";
import { csv } from "static-db-builder/source/csv";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { matrix } from "../src/matrix";
import { networks } from "../src/sdb";
import type { OpenNetwork } from "../src/sdb/client";
import { tileAt } from "../src/source";
import { encodeNodeTile, encodeProfileTile, memoryNetwork, twoWay } from "./fixture";

const varint = (x: number): number[] => (x < 128 ? [x] : [(x % 128) + 128, ...varint(Math.floor(x / 128))]);

/** A PMTiles archive (spec v3) of one uncompressed zoom-12 tile */
const archiveOf = (tile: number, data: ArrayBuffer) => {
  const directory = Uint8Array.from([1, tile, 1, data.byteLength, 1].flatMap(varint));
  const tiles = 127 + directory.length;
  const header = new DataView(new ArrayBuffer(127));
  new Uint8Array(header.buffer).set(new TextEncoder().encode("PMTiles"));
  header.setUint8(7, 3);
  for (const [at, value] of [[8, 127], [16, directory.length], [24, tiles], [40, tiles], [56, tiles], [64, data.byteLength]])
    header.setBigUint64(at, BigInt(value), true);
  for (const [at, value] of [[97, 1], [98, 1], [100, 12], [101, 12]]) header.setUint8(at, value);
  return Buffer.concat([new Uint8Array(header.buffer), directory, new Uint8Array(data)]);
};

const lon = [139.4385, 139.4395, 139.4405];
const lat = lon.map(() => 35.7108);
const arcs = twoWay([[0, 1, 75], [1, 2, 75]]);

describe("networks", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "routes-sdb-"));
    await mkdir(join(dir, "assets"));
  });
  afterEach(() => rm(dir, { recursive: true, force: true }));

  /** Writes the archives as assets with the table that lists them, and builds the index */
  const build = async (
    archives: Record<string, Buffer>,
    check: (db: { tilesets: { network: OpenNetwork } }) => unknown,
    shaOf = (data: Buffer) => createHash("sha256").update(data).digest("hex"),
  ) => {
    const rows = Object.entries(archives).map(([name, data]) => ({ name, data, sha256: shaOf(data) }));
    await Promise.all(rows.map(({ sha256, data }) => writeFile(join(dir, "assets", sha256), data)));
    const table = join(dir, "tilesets.csv");
    await writeFile(table, ["name,sha256", ...rows.map((r) => `${r.name},${r.sha256}`)].join("\n"));
    await buildProject({
      source: csv({ tilesets: table }),
      indexes: { tilesets: { network: networks({ assets: join(dir, "assets") }) } },
      host: { ...objectStorage(), directory: join(dir, "out", "data") },
      output: join(dir, "generated.ts"),
      check: { expect: check },
    });
  };
  const tile = tileAt(lon[0], lat[0]);
  const nodes = archiveOf(tile, encodeNodeTile(lon, lat));
  const walk = archiveOf(tile, encodeProfileTile(lon.length, arcs));

  it("gives the same answers as the network it was built from", async () => {
    const ends = { sources: [{ lng: lon[0], lat: lat[0] }], targets: [{ lng: lon[2], lat: lat[2] }], maxMinutes: 10 };
    const expected = await matrix(memoryNetwork(lon, lat, arcs).network, ends);
    let answer: unknown;
    await build({ nodes, walk }, async (db) => {
      answer = await matrix(db.tilesets.network("walk"), ends);
      expect(() => db.tilesets.network("bicycle")).toThrow("no bicycle archive");
    });

    expect(expected.minutes[0][0]).toBeCloseTo(2.5);
    expect(answer).toEqual(expected);
    expect((await readdir(dir, { recursive: true })).filter((f) => f.endsWith(".pmtiles"))).toHaveLength(2);
  });

  it("stops when an asset does not match its name", async () => {
    const wrong = (data: Buffer) => createHash("sha256").update(data).update("x").digest("hex");
    await expect(build({ nodes, walk }, () => {}, wrong)).rejects.toThrow("does not match its name");
  });

  it("stops without the nodes", async () => {
    await expect(build({ walk }, () => {})).rejects.toThrow("no nodes archive");
  });
});
