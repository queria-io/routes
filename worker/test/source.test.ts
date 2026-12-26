import { type Manifest } from "static-db-builder/client";
import { describe, expect, it } from "vitest";

import { Unavailable } from "../src/api/errors";
import { search } from "../src/sdb.generated";
import { bucketFiles, fromBucket, versionName } from "../src/source";

const CONTRACT = search.destination.pin.current;
const FIRST = "a".repeat(64);
const SECOND = "b".repeat(64);
const LOGICAL = {
  name: { kind: "text", nullable: false },
  sha256: { kind: "text", nullable: false },
};

const manifestOf = (revision: string, version: string): Manifest => ({
  format: 6,
  sourceVersion: version,
  revision,
  sourceCreatedAt: "2026-12-03T05:00:00.000Z",
  engines: {
    pmtiles: {
      format: 1,
      metadata: {
        tilesets: {
          logical: LOGICAL,
          contract: { archive: { name: "name", metadata: { spec: "routing-tiles/1" } } },
          layout: { archive: {} },
        },
      },
    },
  },
});

/** 使用中のバージョンを切り替えられるバケット。読んだパスを覚える */
const memoryBucket = () => {
  const objects = new Map<string, Uint8Array>();
  const reads: string[] = [];
  const put = (path: string, value: unknown) =>
    objects.set(path, new TextEncoder().encode(JSON.stringify(value)));
  const bucket = {
    get: async (path: string, options?: { range: { offset: number; length: number } }) => {
      reads.push(path);
      const data = objects.get(path);
      if (!data) return null;
      const { offset = 0, length = data.length } = options?.range ?? {};
      return { arrayBuffer: async () => data.slice(offset, offset + length).buffer };
    },
  } as unknown as R2Bucket;
  const use = (revision: string, version: string) => {
    put(`builds/${revision}/data/manifest.json`, manifestOf(revision, version));
    put(`current/${CONTRACT}.json`, {
      format: 1,
      versions: [{ sourceVersion: version, revision, preload: {}, percent: 100 }],
    });
  };
  return { bucket, objects, reads, use };
};

const memoryCache = () => {
  const kept = new Map<string, Response>();
  return {
    kept,
    match: async (at: RequestInfo | URL) => kept.get(String(at))?.clone(),
    put: async (at: RequestInfo | URL, res: Response) => {
      kept.set(String(at), res.clone());
    },
  };
};

describe("bucketFiles", () => {
  it("書き換わらないファイルの範囲だけを拠点のキャッシュに置く", async () => {
    const { bucket, objects, reads } = memoryBucket();
    const cache = memoryCache();
    objects.set("builds/x/car.pmtiles", Uint8Array.of(1, 2, 3, 4));
    objects.set("current/x.json", Uint8Array.of(5));
    const { files, range } = bucketFiles(bucket, cache);
    for (const _ of [1, 2]) {
      expect([...new Uint8Array(await range("builds/x/car.pmtiles", 1, 2))]).toEqual([2, 3]);
      await files("current/x.json");
    }
    expect(reads).toEqual(["builds/x/car.pmtiles", "current/x.json", "current/x.json"]);
    expect([...cache.kept.keys()]).toEqual(["https://routes.invalid/builds/x/car.pmtiles?1-2"]);
  });

  it("later を渡すと、キャッシュへの書き込みを待たずに返す", async () => {
    const { bucket, objects } = memoryBucket();
    objects.set("builds/x/car.pmtiles", Uint8Array.of(1, 2, 3, 4));
    const cache = { match: async () => undefined, put: () => new Promise<void>(() => {}) };
    const writes: Promise<unknown>[] = [];
    const { range } = bucketFiles(bucket, cache, (p) => void writes.push(p));
    expect([...new Uint8Array(await range("builds/x/car.pmtiles", 0, 2))]).toEqual([1, 2]);
    expect(writes).toHaveLength(1);
  });

  it("途中で切れて置かれた中身は使わず、読み直して置き直す", async () => {
    const { bucket, objects, reads } = memoryBucket();
    objects.set("builds/x/car.pmtiles", Uint8Array.of(1, 2, 3, 4));
    const cache = memoryCache();
    const { range } = bucketFiles(bucket, cache);
    const read = async () => [...new Uint8Array(await range("builds/x/car.pmtiles", 0, 2))];
    await read();
    for (const [url, res] of cache.kept)
      cache.kept.set(url, new Response(new ArrayBuffer(0), { headers: res.headers }));
    expect([await read(), await read()]).toEqual([
      [1, 2],
      [1, 2],
    ]);
    expect(reads).toHaveLength(2);
  });

  it("足りない範囲と読めないファイルは Unavailable にする", async () => {
    const { bucket, objects } = memoryBucket();
    objects.set("builds/x/car.pmtiles", Uint8Array.of(1, 2));
    await expect(bucketFiles(bucket).range("builds/x/car.pmtiles", 1, 5)).rejects.toBeInstanceOf(
      Unavailable,
    );
    const broken = { get: async () => Promise.reject(new Error("503")) } as unknown as R2Bucket;
    await expect(bucketFiles(broken).files("current/x.json")).rejects.toBeInstanceOf(Unavailable);
  });
});

describe("fromBucket", () => {
  it("1 分ごとに使用中のバージョンを裏で確かめ、変わっていれば次から切り替える", async () => {
    const { bucket, reads, use } = memoryBucket();
    let time = 0;
    const load = fromBucket(bucket, undefined, () => time);
    const waits: Promise<unknown>[] = [];
    const versionNow = async () => (await load((p) => waits.push(p))).version;

    use(FIRST, "01a2a712-16d5");
    expect(await versionNow()).toBe("routes-20261203-01a2a712");
    use(SECOND, "02b3b823-27e6");
    expect(await versionNow()).toBe("routes-20261203-01a2a712");
    expect(reads).toHaveLength(2);

    time = 61_000;
    expect(await versionNow()).toBe("routes-20261203-01a2a712");
    await Promise.all(waits);
    expect(await versionNow()).toBe("routes-20261203-02b3b823");
    expect(waits).toHaveLength(1);
  });

  it("確かめ直せないときは今のバージョンを使い続ける。最初から読めないときは次の呼び出しで読み直す", async () => {
    const { bucket, objects, use } = memoryBucket();
    let time = 0;
    const load = fromBucket(bucket, undefined, () => time);
    await expect(load()).rejects.toThrow("missing");
    use(FIRST, "01a2a712-16d5");
    const first = await load();
    objects.clear();
    time = 61_000;
    const waits: Promise<unknown>[] = [];
    expect(await load((p) => waits.push(p))).toBe(first);
    await Promise.all(waits);
    expect(await load()).toBe(first);
  });
});

describe("versionName", () => {
  it("作った日が無ければ除く", () => {
    expect(versionName({ ...manifestOf(FIRST, "01a2a712-16d5"), sourceCreatedAt: null })).toBe(
      "routes-01a2a712",
    );
  });
});
