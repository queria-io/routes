// Worker の設定。--mode で出し先を選ぶ
// - 指定なし (cf deploy・cf build は production、vitest は test): 本番 (routes.queria.io)
// - stg: stg (routes.stg.queria.io)。pnpm run deploy:stg
// - development: 手元の開発 (pnpm dev)。cf dev の既定
// - self-host: 自分の Cloudflare アカウントへのデプロイ (pnpm self-host)
// ../js のソースを直接読む alias は vite.config.mts にある
import { bindings, defineConfig, exports } from "cf/config";

const compatibilityDate = "2025-12-01";
const entrypoint = "src/index.ts";
// 経路タイルのデータセット。data.queria.io/datasets/queria/routes/ の refs/heads/main が指すバージョンを読む (src/source.ts)
const DATASET = bindings.text("queria/routes");
// data.queria.io は同じゾーンの Worker route なので、fetch ではなくサービスバインディングで呼ぶ。
// entrypoint の Internal は Queria の API の Worker 用の入口で、トークンなしで公開データを読める
const DATA_GATEWAY = bindings.worker({ worker: "queria-data-gateway", exportName: "Internal" });
// 呼び出しのログ (URL に地点が入る) は残さない
const observability = {
  enabled: true,
  headSamplingRate: 1,
  logs: { invocationLogs: false },
  issues: { enabled: true },
};
// 長い計算の Containers (LongRoutes) はやめた。本番の名前空間を消す (stg には作っていない)
const deletedExports = { LongRoutes: exports.durableObject({ state: "deleted" }) };

export default defineConfig(({ mode }) => {
  switch (mode) {
    // stg のキーの照合は queria-api-keys-stg。
    // データは本番と同じ data.queria.io の公開データセットを読むだけ (stg のバケットに経路タイルは無い)。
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
            DATASET,
            DATA_GATEWAY,
            KEYS: bindings.worker({ worker: "queria-api-keys-stg" }),
          },
        },
      };
    // 経路タイルと 250m メッシュの表は data.queria.io を公開の URL から HTTP の Range で読む。開発では写しを作らずに済ませるため。
    // 読むのは試した範囲に要る分だけで、上限 (IP ごとに 1 分 300 回のファイルの読み) に当たらない。API キーの照合 (KEYS) は置かない
    case "development":
      return {
        worker: {
          name: "routes",
          compatibilityDate,
          entrypoint,
          workersDev: true,
          env: { DATASET },
        },
      };
    // 経路タイルと 250m メッシュの表は、自分の R2 バケット routes-data の datasets/<データセット>/ を読む。
    // pnpm mirror で data.queria.io から写す。API キーの照合 (KEYS) は置かない
    case "self-host":
      return {
        worker: {
          name: "routes",
          compatibilityDate,
          entrypoint,
          workersDev: true,
          env: { DATA: bindings.r2({ name: "routes-data" }), DATASET },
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
            DATASET,
            DATA_GATEWAY,
            // API キーの照合と回数の上限 (@queria-io/api-kit)。queria.io の queria-api-keys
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
