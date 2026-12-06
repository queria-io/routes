// Worker の入口。公開の API (default) と、Queria の Worker が service binding で呼ぶ口 (Internal)
import { WorkerEntrypoint } from "cloudflare:workers";

import app, { type Env, internalFetch } from "./index";

const internal = internalFetch(app);

export default app;

/**
 * Queria の Worker (プロファイルの範囲の統計など) が service binding (entrypoint: "Internal") で呼ぶ口。
 * 受ける道とキーの扱いは internalFetch (src/index.ts)。
 * service binding は同じ Cloudflare のアカウントの Worker からしか呼べない
 */
export class Internal extends WorkerEntrypoint<Env> {
  override fetch(request: Request) {
    return internal(request, this.env, this.ctx);
  }
}
