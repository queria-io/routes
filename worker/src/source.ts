// 道路網の置き場。R2 のバケットに pnpm index (sdb deploy) が置いた索引 (sdb.config.ts) から、経路タイルを Range で読む。
// 索引を作り直して使用中のバージョンが進めば、デプロイなしで読む先が切り替わる
import {
  directoryCache,
  type Network,
  type NetworkOptions,
  pmtilesNetwork,
} from "@queria-io/routes";
import { createClient, loadManifest, type Manifest } from "static-db-builder/client";

import { Unavailable } from "./api/errors";
import { search } from "./sdb.generated";

/** 移動手段ごとの道路網。呼ぶたびに新しく作り、読んだタイルはその計算の間だけ持つ */
export type Loaded = {
  version: string;
  network: (mode: string, options?: NetworkOptions) => Network;
};

/** 拠点の Cache API のうち使う部分 */
export type RangeCache = Pick<Cache, "match" | "put">;
type WaitUntil = (p: Promise<unknown>) => void;

/** builds/ の下は中身の sha256 がパスに入り、書き換わらない。拠点に 30 日置く */
const immutable = (path: string) => path.startsWith("builds/");
const CACHE_CONTROL = "public, max-age=2592000";

/** 置いた中身のバイト数。書き込みの途中で切れたものを、読むときに見分ける */
const SIZE = "x-size";

/** 拠点のキャッシュから中身を読む。無いか、途中で切れていれば undefined */
const hitOf = async (
  cache: Pick<Cache, "match">,
  url: string,
): Promise<ArrayBuffer | undefined> => {
  const hit = await cache.match(url).catch(() => undefined);
  const data = await hit?.arrayBuffer().catch(() => undefined);
  return data && hit?.headers.get(SIZE) === String(data.byteLength) ? data : undefined;
};

/** 使用中のバージョンをこの間隔で確かめる */
const MAX_AGE = 60_000;

/** バケットのファイルを読む。書き換わらないものは拠点のキャッシュに置き、ほかの isolate が読み直さないようにする */
export const bucketFiles = (
  bucket: R2Bucket,
  cache?: RangeCache,
  /** キャッシュに書く処理を渡す。返した Promise は読み取りが待つので、応答を待たせないときは何も返さない */
  later: (p: Promise<unknown>) => unknown = (p) => p,
) => {
  const get = async (path: string, range?: { offset: number; length: number }) => {
    const found = await bucket.get(path, range && { range }).catch((cause: unknown) => {
      throw new Unavailable(`cannot read ${path}`, { cause });
    });
    return found ? found.arrayBuffer() : null;
  };
  const read = async (path: string, range?: { offset: number; length: number }) => {
    if (!cache || !immutable(path)) return get(path, range);
    const url = `https://routes.invalid/${path}${range ? `?${range.offset}-${range.length}` : ""}`;
    const hit = await hitOf(cache, url);
    if (hit) return hit;
    const data = await get(path, range);
    if (data) {
      const headers = { "Cache-Control": CACHE_CONTROL, [SIZE]: String(data.byteLength) };
      await later(cache.put(url, new Response(data.slice(0), { headers })).catch(() => {}));
    }
    return data;
  };
  return {
    files: (path: string) => read(path),
    range: async (path: string, offset: number, length: number) => {
      const data = await read(path, { offset, length });
      if (data?.byteLength !== length) throw new Unavailable(`cannot read ${path}`);
      return data;
    },
  };
};

/** 応答の source.version: routes-<作った日>-<データセットのバージョンの先頭 8 文字> */
export const versionName = ({ sourceVersion, sourceCreatedAt }: Manifest): string =>
  ["routes", sourceCreatedAt?.slice(0, 10).replaceAll("-", ""), sourceVersion.slice(0, 8)]
    .filter(Boolean)
    .join("-");

/**
 * バケットの使用中のバージョンを開く。開いたものは isolate の中で使い回し、MAX_AGE を過ぎたら今のものを返しながら
 * 裏で確かめ直す。読み終えたものだけを共有する (Workers では、ほかのリクエストの読み込みを待てない)
 */
export const fromBucket = (
  bucket: R2Bucket,
  cache?: RangeCache,
  now: () => number = Date.now,
  later?: (p: Promise<unknown>) => unknown,
): ((waitUntil?: WaitUntil) => Promise<Loaded>) => {
  const io = bucketFiles(bucket, cache, later);
  // アーカイブのヘッダーと索引 (どのタイルがどこにあるか) は計算をまたいで持ち、2 回目から読み直さない
  const directories = directoryCache();
  const open = async (manifest: Manifest): Promise<Loaded> => {
    const { archive } = (await createClient(search, { ...io, manifest })).tilesets;
    return {
      version: versionName(manifest),
      network: (mode, options) => pmtilesNetwork(archive, mode, { ...options, directories }),
    };
  };
  let kept: { revision?: string; loaded: Loaded; at: number } | undefined;
  const refresh = async (): Promise<Loaded> => {
    const manifest = await loadManifest(search.destination, io.files);
    const loaded = kept && kept.revision === manifest.revision ? kept.loaded : await open(manifest);
    kept = { revision: manifest.revision, loaded, at: now() };
    return loaded;
  };
  return async (waitUntil) => {
    if (!kept) return refresh();
    if (now() - kept.at > MAX_AGE) {
      // 確かめ直すのは 1 つのリクエストだけ。読めなければ今のものを使い続け、次の MAX_AGE の後にまた確かめる
      kept = { ...kept, at: now() };
      const checked = refresh().catch(() => {});
      waitUntil?.(checked);
    }
    return kept.loaded;
  };
};
