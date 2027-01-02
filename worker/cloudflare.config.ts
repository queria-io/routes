// Worker の設定。--mode で出し先を選ぶ
// - 指定なし (cf deploy・cf build は production、vitest は test): 本番 (routes.queria.io)
// - stg: stg (routes.stg.queria.io)。pnpm run deploy:stg
// - development: 手元の開発 (pnpm dev)。cf dev の既定
// - self-host: 自分の Cloudflare アカウントへのデプロイ (pnpm self-host)
// ../js のソースを直接読む alias は vite.config.mts にある
import { bindings, defineConfig, exports } from "cf/config";

const compatibilityDate = "2025-12-01";
const entrypoint = "src/index.ts";
// 道路網の索引を置いた R2 のバケット (sdb.config.ts)。pnpm index が置く。本番と stg は同じバケットを読む
const INDEX_BUCKET = "routes-tiles";
const INDEX = bindings.r2({ name: INDEX_BUCKET });
// 呼び出しのログ (URL に地点が入る) は残さない
const observability = {
  enabled: true,
  headSamplingRate: 1,
  redactQueryString: true,
  logs: { invocationLogs: false },
  issues: { enabled: true },
};
// 長い計算の Containers (LongRoutes) はやめた。本番の名前空間を消す (stg には作っていない)
const deletedExports = { LongRoutes: exports.durableObject({ state: "deleted" }) };

export default defineConfig(({ mode }) => {
  switch (mode) {
    // stg のキーの照合は queria-api-keys-stg。
    // workers.dev と preview URL は出さない（入口は stg のドメインだけ）
    case "stg":
      return {
        worker: {
          name: "queria-routes-stg",
          compatibilityDate,
          entrypoint,
          workersDev: false,
          previewUrls: false,
          observability,
          domains: ["routes.stg.queria.io"],
          env: {
            INDEX,
            KEYS: bindings.worker({ worker: "queria-api-keys-stg" }),
          },
        },
      };
    // 索引は自分の Cloudflare アカウントのバケットから読む (手元に 1.3GB の写しを作らない)。API キーの照合 (KEYS) は置かない
    case "development":
      return {
        worker: {
          name: "routes",
          compatibilityDate,
          entrypoint,
          workersDev: true,
          env: { INDEX: bindings.r2({ name: INDEX_BUCKET, dev: { remote: true } }) },
        },
      };
    // 索引は pnpm index で自分のバケットに置く。API キーの照合 (KEYS) は置かない
    case "self-host":
      return {
        worker: {
          name: "routes",
          compatibilityDate,
          entrypoint,
          workersDev: true,
          env: { INDEX },
        },
      };
    case undefined:
    case "production":
    case "test":
      return {
        worker: {
          name: "queria-routes",
          compatibilityDate,
          entrypoint,
          // routes.queria.io で出す。workers.dev は計測用に残す
          workersDev: true,
          previewUrls: true,
          observability,
          domains: ["routes.queria.io"],
          env: {
            INDEX,
            // API キーの照合と回数の上限 (src/api)。queria.io の queria-api-keys
            KEYS: bindings.worker({ worker: "queria-api-keys" }),
          },
          exports: deletedExports,
        },
      };
    // 知らない mode (打ち間違い) で本番の Worker を出さない
    default:
      throw new Error(`Unknown mode: ${mode}`);
  }
});
