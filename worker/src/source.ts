// 経路タイルの置き場。Queria の routes データセット (FDL のリポジトリ) の refs/heads/main が指すバージョンの
// tilesets.tilesets (アーカイブごとに name とアセットの sha256) を読み、PMTiles をアセットから HTTP の Range で読む。
// 経路タイルを作り直して main が進めば、デプロイなしで読む先が切り替わる
import {
  assetSource,
  cachedStore,
  type DataOrigin,
  datasetStore,
  type RangeCache,
  versionName,
} from "./api/dataset";
import { Unavailable } from "./api/errors";
import {
  follow,
  openParquet,
  readRows,
  type Store,
  tableFiles,
  type Version,
} from "@queria-io/fdl";
import {
  directoryCache,
  type Network,
  type NetworkOptions,
  pmtilesNetwork,
} from "@queria-io/routes";

export const TILES_TABLE = "tilesets.tilesets";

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
 * データセット (handle/name) の main を開き、移動手段の道路網を返す関数を作る。開いたバージョンと
 * アーカイブの一覧は覚えておき、waitUntil で refs を読み直す
 */
export const fromDataset = (
  dataset: string,
  origin: DataOrigin,
  cache?: RangeCache,
): ((waitUntil?: (p: Promise<unknown>) => void) => Promise<Loaded>) => {
  const remote = datasetStore(dataset, origin);
  // refs・バージョンのファイル・main.tiles を拠点に置く (冷えた isolate で data.queria.io への往復を順に待たない)
  const store = cache
    ? cachedStore(remote, cache, `https://routes.invalid/object/${encodeURI(dataset)}/`)
    : remote;
  // tilesets.tilesets を読み終えたものだけを、同じ isolate のほかのリクエストと共有する
  const followed = follow(store, async (v): Promise<Loaded> => {
    const byName = await archives(store, v);
    // アーカイブの見出しと索引 (どのタイルがどこにあるか) は計算をまたいで持ち、2 回目から読み直さない
    const directories = directoryCache();
    return {
      version: versionName("routes", v),
      network: (mode: string, networkOptions?: NetworkOptions) =>
        pmtilesNetwork(
          (name) => {
            const sha = byName.get(name);
            if (!sha) throw new Unavailable(`no archive ${name}`);
            // アセットの範囲は assetSource だけが拠点に置く (store を通すと 2 か所に置く)
            return assetSource(remote, sha, cache, "https://routes.invalid/");
          },
          mode,
          { ...networkOptions, directories },
        ),
    };
  });
  return async (waitUntil) => (await followed(waitUntil)).value;
};
