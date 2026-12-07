// Workers の上限を超える計算を受ける Containers。中では src/server.ts が同じ API を長い上限で動かす。
// Worker の入口 (src/main.ts) は、有料プランのキーの呼び出しだけをここに回す。
// コンテナはインターネットに出さず、data.queria.io への読みだけを Worker が横取りして data-gateway に渡す
import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";

import type { Env } from "./index";

const PORT = 8080;
/** 最後の呼び出しからこの時間で止める。止まっている間は課金されない */
const IDLE_MS = 5 * 60 * 1000;
/** 1 vCPU・6GiB。車 3 時間の到達圏や経路をいくつか同時に計算できる */
const INSTANCE = "standard-2";
/** コンテナが読むデータの置き場。http で出させて、ここで https の data-gateway に渡す */
export const DATA_HOST = "data.queria.io";

/** コンテナから data.queria.io への読み。データセットの読みだけを data-gateway に渡す */
export class DataGateway extends WorkerEntrypoint<Env> {
  fetch(request: Request): Promise<Response> | Response {
    const url = new URL(request.url);
    if (
      url.hostname !== DATA_HOST ||
      !url.pathname.startsWith("/datasets/") ||
      !this.env.DATA_GATEWAY
    )
      return new Response("Forbidden", { status: 403 });
    url.protocol = "https:";
    // 圧縮を頼まない。コンテナの fetch が gzip として展開しようとして、Range の 206 や
    // すでに展開された本文で失敗する (Z_DATA_ERROR) ため
    const forwarded = new Request(url, request);
    forwarded.headers.set("accept-encoding", "identity");
    return this.env.DATA_GATEWAY.fetch(forwarded);
  }
}

/** コンテナ 1 つ。最初の呼び出しで起こし、応答できるまで待ってから渡す */
export class LongRoutes extends DurableObject<Env> {
  private starting: Promise<void> | undefined;

  async fetch(request: Request): Promise<Response> {
    this.starting ??= this.start().finally(() => {
      this.starting = undefined;
    });
    await this.starting;
    const url = new URL(request.url);
    url.protocol = "http:";
    url.host = "container";
    const forwarded = new Request(url, request);
    forwarded.headers.delete("host");
    return this.ctx.container!.getTcpPort(PORT).fetch(forwarded);
  }

  private async start(): Promise<void> {
    const container = this.ctx.container!;
    const startedAt = Date.now();
    const cold = !container.running;
    if (cold) {
      await container.interceptOutboundHttp(DATA_HOST, this.ctx.exports.DataGateway);
      container.start({
        image: container.images.base,
        instance: INSTANCE,
        enableInternet: false,
        env: {
          DATASET: this.env.DATASET,
          DATA_OVER_HTTP: "1",
        },
      });
      this.ctx.waitUntil(container.monitor().catch((e: unknown) => console.error("container", e)));
    }
    await container.setInactivityTimeout(IDLE_MS);
    // running は起こしたというだけで、サーバーが聞いているとは限らない
    const port = container.getTcpPort(PORT);
    for (let attempt = 0; attempt < 150; attempt++) {
      const ok = await port
        .fetch("http://container/health", { signal: AbortSignal.timeout(1000) })
        .then((r) => r.ok)
        .catch(() => false);
      if (ok) {
        // 起こすのにかかった時間を Workers Logs に残す (止まっていたときの待ちを測るため)
        if (cold) console.log(`container listening after ${Date.now() - startedAt}ms`);
        return;
      }
      await scheduler.wait(200);
    }
    throw new Error(`container did not listen on ${PORT}`);
  }
}
