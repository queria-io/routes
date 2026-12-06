// Worker の入口。公開の API (default) と、Queria の Worker が service binding で呼ぶ口 (Internal)
import { WorkerEntrypoint } from "cloudflare:workers";

import app, { type Env } from "./index";

export default app;

/**
 * Queria の Worker (プロファイルの範囲の統計など) が service binding (entrypoint: "Internal") で呼ぶ口。
 * 呼んだ側が自分の入口でキーを照合して数えているので、ここではキーを照合しない。
 * service binding は同じ Cloudflare のアカウントの Worker からしか呼べない
 */
export class Internal extends WorkerEntrypoint<Env> {
  override fetch(request: Request) {
    return app.fetch(request, { ...this.env, KEYS: undefined }, this.ctx);
  }
}
