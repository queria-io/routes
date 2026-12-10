// 経路タイルの置き場。Queria の routes データセット (FDL のリポジトリ) の refs/heads/main が指すバージョンの
// tilesets.tilesets (アーカイブごとに name とアセットの sha256) を読み、PMTiles をアセットから HTTP の Range で読む。
// 経路タイルを作り直して main が進めば、デプロイなしで読む先が切り替わる
import {
  type HttpOptions,
  httpStore,
  openParquet,
  openRef,
  r2Store,
  readRows,
  type Ref,
  type Store,
  tableFiles,
  type Version,
} from "@queria-io/fdl";
import { type Network, type NetworkOptions, pmtilesNetwork } from "@queria-io/routes";
import type { Source } from "pmtiles";

export const TILES_TABLE = "tilesets.tilesets";

/** 経路タイルを読めなかった (502 internal で返す) */
export class Unavailable extends Error {}

/** 応答に載せるバージョン (データセット名-日付-ID の頭 8 桁) */
export const versionName = (v: Version, name = "routes"): string =>
  `${name}-${v.record.created_at.slice(0, 10).replaceAll("-", "")}-${v.record.id.slice(0, 8)}`;

/** 移動手段ごとの道路網。呼ぶたびに新しく作り、読んだタイルはその計算の間だけ持つ */
export type Loaded = {
  version: string;
  network: (mode: string, options?: NetworkOptions) => Network;
};

/** バージョンの tilesets.tilesets の行 (アーカイブの名前 → アセットの sha256) */
const archives = async (store: Store, v: Version): Promise<Map<string, string>> => {
  const files = tableFiles(v, TILES_TABLE);
  if (!files) throw new Unavailable(`${TILES_TABLE} is missing`);
  const rows = await Promise.all(
    files.map(async (f) =>
      readRows<{ name: string; sha256: string }>(await openParquet(store, f), {
        columns: ["name", "sha256"],
      }),
    ),
  );
  // 列が無いと readRows は黙って外すので、ここで断って次のリクエストで読み直す
  if (rows.flat().some((r) => !r.name || !r.sha256))
    throw new Unavailable(`${TILES_TABLE} has a row without name or sha256`);
  return new Map(rows.flat().map((r) => [r.name, r.sha256]));
};

/**
 * アセットの PMTiles を Range で読む Source。アセットは中身の sha256 を名前にしていて変わらないので、
 * 読んだ範囲を拠点のキャッシュ (cache) に置き、別のリクエストでも読み直さない
 */
export type RangeCache = Pick<Cache, "match" | "put">;

export const assetSource = (store: Store, sha256: string, cache?: RangeCache): Source => ({
  getKey: () => sha256,
  getBytes: async (offset, length) => {
    const url = `https://routes.invalid/assets/${sha256}/${offset}-${length}`;
    const hit = await cache?.match(url).catch(() => undefined);
    if (hit) return { data: await hit.arrayBuffer() };
    const data = await store.range(`assets/${sha256}`, offset, length);
    const put = cache?.put(
      url,
      new Response(data.slice(0), { headers: { "Cache-Control": "public, max-age=2592000" } }),
    );
    await put?.catch(() => {});
    return { data };
  },
});

/**
 * データセットの読み方。本番は data-gateway へのサービスバインディング (entrypoint は Internal) で読み、名乗らない。
 * 手元 (pnpm dev) はふつうの fetch で公開の URL (data.queria.io) を読む。
 * セルフホストは、写してある自分の R2 バケット (bucket、datasets/<dataset>/ の下) を読み、data.queria.io は読まない
 */
export type DataOptions = HttpOptions & { bucket?: R2Bucket };

export const dataOptionsOf = (env: {
  DATA?: R2Bucket;
  DATA_GATEWAY?: Fetcher;
  QUERIA_TOKEN?: string;
}): DataOptions => {
  const { DATA: bucket, DATA_GATEWAY: gateway, QUERIA_TOKEN: token } = env;
  if (bucket) return { bucket };
  return gateway
    ? { fetch: (input, init) => gateway.fetch(input, init) }
    : { headers: token ? { Authorization: `Bearer ${token}` } : {} };
};

/** データセット (handle/name) の置き場。bucket があればその datasets/<dataset>/ の下、無ければ data.queria.io */
export const datasetStore = (dataset: string, { bucket, ...http }: DataOptions): Store =>
  bucket
    ? r2Store(bucket, `datasets/${dataset}/`)
    : httpStore(`https://data.queria.io/datasets/${dataset}/`, http);

/**
 * 書いたあとは変わらないオブジェクトか。データファイル (Parquet)・アセット・バージョンのファイルは、別のキーに
 * 置かれる。refs・HEAD・fdl.json・expired.json は変わる
 */
export const immutable = (key: string): boolean =>
  key.endsWith(".parquet") ||
  key.startsWith("assets/") ||
  (key.startsWith("versions/") && !key.endsWith("/expired.json"));

/** 変わらないオブジェクトを拠点に置く期間。data.queria.io と同じ 1 日 (凍結・非公開化が届くまでの上限) */
const IMMUTABLE_TTL = 86_400;
/**
 * 変わるオブジェクト (refs など) を拠点に置く期間。data-gateway の判定のキャッシュと同じ 60 秒。
 * 経路タイルを作り直して main が進んでから読む先が切り替わるまで、最大でこれだけ遅れる
 */
const MUTABLE_TTL = 60;
/** 無いオブジェクトも置く (expired.json はふつう無い)。置いた印のヘッダー */
const MISSING = "x-fdl-missing";

/**
 * data.queria.io から読んだ refs・バージョンのファイル・Parquet の範囲を拠点の Cache API に置いて読む。
 * isolate をまたいで残るので、冷えた isolate でも data.queria.io まで取りに行かずに済む。
 * キャッシュは読みを省くだけで、match に失敗したら store から読み、put の失敗は無視する
 */
export const cachedStore = (store: Store, cache: RangeCache, base: string): Store => {
  const url = (kind: string, key: string, suffix = "") =>
    `${base}${kind}/${encodeURI(key)}${suffix}`;
  const match = (at: string) => cache.match(at).catch(() => undefined);
  const put = (at: string, ttl: number, body: string | ArrayBuffer | null) =>
    cache
      .put(
        at,
        new Response(body ?? "", {
          headers: {
            "cache-control": `public, max-age=${ttl}`,
            ...(body === null ? { [MISSING]: "1" } : {}),
          },
        }),
      )
      .catch(() => {});
  return {
    text: async (key) => {
      const at = url("text", key);
      const hit = await match(at);
      if (hit) return hit.headers.has(MISSING) ? null : hit.text();
      const text = await store.text(key);
      // 変わらないオブジェクトが無いのは、まだ書かれていないか読み違い。置かずに次も読みに行く
      if (immutable(key)) {
        if (text !== null) await put(at, IMMUTABLE_TTL, text);
      } else await put(at, MUTABLE_TTL, text);
      return text;
    },
    size: (key) => store.size(key),
    // アセットの PMTiles は assetSource が範囲ごとに置くので、ここでは Parquet の範囲だけを置く
    range: async (key, offset, length) => {
      if (!key.endsWith(".parquet")) return store.range(key, offset, length);
      const at = url("range", key, `?offset=${offset}&length=${length}`);
      const hit = await match(at);
      if (hit) return hit.arrayBuffer();
      const bytes = await store.range(key, offset, length);
      await put(at, IMMUTABLE_TTL, bytes);
      return bytes;
    },
  };
};

/**
 * データセット (handle/name) の main を開き、移動手段の道路網を返す関数を作る。開いたバージョンと
 * アーカイブの一覧は覚えておき、waitUntil で refs を読み直す
 */
export const fromDataset = (
  dataset: string,
  options: DataOptions & { cache?: RangeCache } = {},
): ((waitUntil?: (p: Promise<unknown>) => void) => Promise<Loaded>) => {
  const remote = datasetStore(dataset, options);
  // refs・バージョンのファイル・main.tiles を拠点に置く (冷えた isolate で data.queria.io への往復を順に待たない)
  const store = options.cache
    ? cachedStore(remote, options.cache, `https://routes.invalid/object/${encodeURI(dataset)}/`)
    : remote;
  const main: Ref = openRef(store, "refs/heads/main");
  let last: { id: string; loaded: Promise<Loaded> } | undefined;
  return async (waitUntil) => {
    const v = await main.current();
    waitUntil?.(main.refresh().catch(console.error));
    if (last?.id === v.record.id) return last.loaded;
    const loaded = archives(store, v).then((byName) => ({
      version: versionName(v),
      network: (mode: string, networkOptions?: NetworkOptions) =>
        pmtilesNetwork(
          (name) => {
            const sha = byName.get(name);
            if (!sha) throw new Unavailable(`no archive ${name}`);
            return assetSource(store, sha, options.cache);
          },
          mode,
          networkOptions,
        ),
    }));
    last = { id: v.record.id, loaded };
    // 同じ isolate のほかのリクエストもこの Promise を待つので、このリクエストが打ち切られても読み終える
    const settled = loaded.catch(() => {
      if (last?.loaded === loaded) last = undefined;
    });
    waitUntil?.(settled);
    return loaded;
  };
};
