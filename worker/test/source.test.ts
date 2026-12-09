import type { Store } from "@queria-io/fdl-js";
import { describe, expect, it } from "vitest";
import {
  assetSource,
  cachedStore,
  dataOptionsOf,
  datasetStore,
  type RangeCache,
} from "../src/source";

const bytes = new Uint8Array(Array.from({ length: 100 }, (_, i) => i)).buffer;

/** 読んだ回数を数える置き場 */
const countingStore = () => {
  const reads: string[] = [];
  const store: Store = {
    text: async () => null,
    size: async () => bytes.byteLength,
    range: async (key, offset, length) => {
      reads.push(`${key}:${offset}+${length}`);
      return bytes.slice(offset, offset + length);
    },
  };
  return { store, reads };
};

/** Cache API の match と put だけを持つ偽物 */
const memoryCache = (): RangeCache => {
  const kept = new Map<string, ArrayBuffer>();
  return {
    match: async (url) => {
      const hit = kept.get(String(url));
      return hit ? new Response(hit) : undefined;
    },
    put: async (url, res) => {
      kept.set(String(url), await res.arrayBuffer());
    },
  };
};

describe("assetSource", () => {
  it("reads a range of the asset by its sha256", async () => {
    const { store, reads } = countingStore();
    const { data } = await assetSource(store, "ab".repeat(32)).getBytes(10, 5);

    expect([...new Uint8Array(data)]).toEqual([10, 11, 12, 13, 14]);
    expect(reads).toEqual([`assets/${"ab".repeat(32)}:10+5`]);
  });

  it("reads a range once and then from the cache", async () => {
    const { store, reads } = countingStore();
    const source = assetSource(store, "cd".repeat(32), memoryCache());
    await source.getBytes(0, 4);
    const { data } = await source.getBytes(0, 4);

    expect([...new Uint8Array(data)]).toEqual([0, 1, 2, 3]);
    expect(reads).toHaveLength(1);
  });
});

describe("dataOptionsOf", () => {
  it("サービスバインディングで読むときは名乗らず、公開の URL を読むときだけトークンで名乗る", () => {
    const gateway = { fetch: async () => new Response("ok") } as unknown as Fetcher;
    const through = dataOptionsOf({ DATA_GATEWAY: gateway, QUERIA_TOKEN: "qk_x" });
    expect(through.headers).toBeUndefined();
    expect(through.fetch).toBeTypeOf("function");
    expect(dataOptionsOf({ QUERIA_TOKEN: "qk_x" }).headers).toEqual({
      Authorization: "Bearer qk_x",
    });
    expect(dataOptionsOf({}).headers).toEqual({});
  });

  it("自分の R2 バケットがあれば、それだけを読む", () => {
    const bucket = {} as R2Bucket;
    const gateway = { fetch: async () => new Response("ok") } as unknown as Fetcher;
    expect(dataOptionsOf({ DATA: bucket, DATA_GATEWAY: gateway, QUERIA_TOKEN: "qk_x" })).toEqual({
      bucket,
    });
  });
});

describe("datasetStore", () => {
  it("バケットは datasets/<データセット>/ の下を読み、data.queria.io は読まない", async () => {
    const keys: string[] = [];
    const bucket = {
      head: async () => null,
      get: async (key: string) => {
        keys.push(key);
        return { text: async () => "01a22a7f" };
      },
    } as unknown as R2Bucket;
    expect(await datasetStore("queria/routes", { bucket }).text("refs/heads/main")).toBe(
      "01a22a7f",
    );
    expect(keys).toEqual(["datasets/queria/routes/refs/heads/main"]);
  });
});

describe("cachedStore", () => {
  /** 読んだキーを数える store と、ヘッダーも残す Cache API の偽物 */
  const setup = (objects: Record<string, string>) => {
    const reads: string[] = [];
    const store: Store = {
      text: async (key) => (reads.push(key), objects[key] ?? null),
      size: async () => null,
      range: async (key, offset) => (
        reads.push(`${key}@${offset}`),
        bytes.slice(offset, offset + 2)
      ),
    };
    const kept = new Map<string, Response>();
    const cache: RangeCache = {
      match: async (url) => kept.get(String(url))?.clone(),
      put: async (url, res) => void kept.set(String(url), res),
    };
    return { reads, kept, s: cachedStore(store, cache, "https://t.invalid/") };
  };

  it("refs は 60 秒、バージョンのファイルは 1 日置き、2 回目からは読まない", async () => {
    const { reads, kept, s } = setup({ "refs/heads/main": "v1", "versions/v1/tables.json": "{}" });
    for (let i = 0; i < 2; i++) {
      expect(await s.text("refs/heads/main")).toBe("v1");
      expect(await s.text("versions/v1/tables.json")).toBe("{}");
    }
    expect(reads).toEqual(["refs/heads/main", "versions/v1/tables.json"]);
    const ttl = (key: string) =>
      kept.get(`https://t.invalid/text/${key}`)?.headers.get("cache-control");
    expect(ttl("refs/heads/main")).toBe("public, max-age=60");
    expect(ttl("versions/v1/tables.json")).toBe("public, max-age=86400");
  });

  it("無い expired.json は無いまま置き、無いバージョンのファイルは置かない", async () => {
    const { reads, s } = setup({});
    for (let i = 0; i < 2; i++) {
      expect(await s.text("versions/v1/expired.json")).toBeNull();
      expect(await s.text("versions/v1/version.json")).toBeNull();
    }
    expect(reads).toEqual([
      "versions/v1/expired.json",
      "versions/v1/version.json",
      "versions/v1/version.json",
    ]);
  });

  it("Parquet の範囲は置き、アセットの範囲は assetSource に任せる", async () => {
    const { reads, s } = setup({});
    for (let i = 0; i < 2; i++) {
      await s.range("data/t.parquet", 4, 2);
      await s.range("assets/ab", 4, 2);
    }
    expect(reads).toEqual(["data/t.parquet@4", "assets/ab@4", "assets/ab@4"]);
  });
});
