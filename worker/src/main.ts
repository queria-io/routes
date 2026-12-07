// 本番 (routes.queria.io) の入口。API (src/index.ts) に、Workers の上限を超える有料プランの呼び出しを
// Containers (src/container.ts) に回す口を足す。セルフホストは src/index.ts をそのまま使う
import { fromQueria, makeApp, statsFromQueria, WORKER } from "./index";
import { Unavailable } from "./source";

export { DataGateway, LongRoutes } from "./container";

/** コンテナの数。呼び出しごとにどれかへ回す */
const POOL = 3;

export default makeApp(fromQueria, statsFromQueria, {
  ...WORKER,
  forward: (env, request) => {
    if (!env.LONG) throw new Unavailable("長い計算の置き場がありません");
    // コンテナを起こせないときは、ほかの読めないときと同じく 502 で理由を返す
    return env.LONG.getByName(`long-${Math.floor(Math.random() * POOL)}`)
      .fetch(request)
      .catch((e: unknown) => {
        throw new Unavailable("長い計算の置き場に届きません", { cause: e });
      });
  },
});
