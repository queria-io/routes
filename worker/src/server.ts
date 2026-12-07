// Containers の中で動く API (src/container.ts が起こす)。Worker と同じ src/index.ts を Node.js で、
// isolate より大きいメモリに合わせた長い上限 (LONG) で動かす。API キーは Worker の入口で照合済み。
// Containers の中では data.queria.io を http で読み、コンテナの外で Worker が data-gateway に渡す。
// 手元では pnpm container で動く (上限は LONG、API キーの照合なし)
import { serve } from "@hono/node-server";
import type { HttpOptions } from "@queria-io/fdl-js";

import { type Env, LONG_MINUTES, makeApp, type Runtime } from "./index";
import { fromDataset, type RangeCache } from "./source";
import { fromMeshDataset } from "./stats";

/** 車 3 時間まで。standard-2 (6GiB) で、車 3 時間の経路 1 本が 1GB ほど */
export const LONG: Runtime = {
  minutes: LONG_MINUTES,
  budgetMb: 3000,
  isochroneTileBytes: 64e6,
  matrixTileBytes: 256e6,
  matrixScale: 6,
  readAhead: true,
};

/** 読んだ範囲をメモリに置く量。アセットは中身の sha256 を名前にしていて変わらないので、古いものから捨てるだけ */
const CACHE_BYTES = 1e9;

/** 読んだ範囲のメモリの置き場。Cache API の代わり (src/source.ts の assetSource) */
const memoryCache = (limit: number): RangeCache => {
  const kept = new Map<string, ArrayBuffer>();
  let bytes = 0;
  return {
    match: async (key) => {
      const url = String(key instanceof Request ? key.url : key);
      const hit = kept.get(url);
      if (!hit) return undefined;
      // 使ったものを後ろに回し、捨てる順を後にする
      kept.delete(url);
      kept.set(url, hit);
      return new Response(hit.slice(0));
    },
    put: async (key, response) => {
      const url = String(key instanceof Request ? key.url : key);
      const data = await response.arrayBuffer();
      if (kept.has(url)) return;
      kept.set(url, data);
      bytes += data.byteLength;
      for (const [k, v] of kept) {
        if (bytes <= limit) break;
        kept.delete(k);
        bytes -= v.byteLength;
      }
    },
  };
};

/**
 * Containers の中では、https の data.queria.io を http で読む (TLS はコンテナの外の data-gateway が持つ)。
 * 手元やほかの場所で動かすときは https の公開の URL をそのまま読む
 */
const viaWorker: HttpOptions =
  process.env.DATA_OVER_HTTP !== "1"
    ? {}
    : {
        fetch: (input, init) => {
          const toHttp = (url: string) =>
            url.replace(/^https:\/\/data\.queria\.io\//, "http://data.queria.io/");
          return input instanceof Request
            ? fetch(new Request(toHttp(input.url), input), init)
            : fetch(toHttp(String(input)), init);
        },
      };

const env: Env = {
  DATASET: process.env.DATASET ?? "queria/routes",
  STATS_DATASET: process.env.STATS_DATASET ?? "queria/area_profile",
};
const load = fromDataset(env.DATASET, { ...viaWorker, cache: memoryCache(CACHE_BYTES) });
const loadStats = fromMeshDataset(env.STATS_DATASET, viaWorker);
/**
 * Node.js には waitUntil が無いので、後ろで流すだけにする。渡さないと refs/heads/main を読み直さず、
 * コンテナが動き続けるあいだ最初に開いたバージョンを使い続ける
 */
const background = (p: Promise<unknown>) => void p.catch(console.error);
const app = makeApp(
  () => load(background),
  () => loadStats(background),
  LONG,
);

serve({
  port: Number(process.env.PORT ?? 8080),
  fetch: (request) =>
    new URL(request.url).pathname === "/health" ? new Response("ok") : app.fetch(request, env),
});
