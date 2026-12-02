// 到達圏 API。地点から徒歩・自転車・車で何分で行けるか (来られるか) の範囲を GeoJSON で返す (README.md)。
// 計算は @queria-io/routing で、ブラウザで計算するときと同じコード。この Worker は入口として、キーの照合と
// 経路タイルの読み先だけを持つ。応答は Queria の API で共通の形 (snake_case・source・{"error":{"code","message"}})
import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import { cellsToPolygon, isochrone } from "@queria-io/routing";
import type { Context } from "hono";
import { cors } from "hono/cors";

import { memoryBudget } from "./budget";
import { checkKey, type KeyService } from "./keys";
import { fromDataset, type Loaded, Unavailable } from "./source";

export type Env = {
  /** 経路タイルのデータセット (handle/name)。data.queria.io/datasets/<DATASET>/ から読む */
  DATASET: string;
  /** data.queria.io (Queria の data-gateway)。無ければふつうの fetch で読む */
  DATA_GATEWAY?: Fetcher;
  /** API キーの照合と回数の上限 (src/keys.ts)。無ければ照合しない (テスト・手元) */
  KEYS?: KeyService;
};

const API_VERSION = "0.1.0";
const RATE_LIMIT =
  "無料のキーは 1 分に 300 回・1 日 5 万回、Pro のキーは 1 分に 3,000 回、キーなしは IP アドレスごとに 1 分に 10 回・1 日 100 回まで";
const ATTRIBUTION = ["© OpenStreetMap contributors"];

/**
 * 移動手段ごとの分数の上限と、到達圏を塗るマスの大きさ (度)。車は範囲が広いのでマスを粗くする。
 * mb は上限の分数で計算するときに持つ経路タイルのメモリ。東京都心 (新宿駅) で測った値 (README.md の「負荷」)
 */
export const MODES = {
  walk: { maxMinutes: 60, deg: 0.001, mb: 15 },
  bike: { maxMinutes: 60, deg: 0.001, mb: 30 },
  car: { maxMinutes: 30, deg: 0.003, mb: 65 },
} as const;

/**
 * isolate のメモリ (128MB) のうち計算に使う枠。読む範囲の面積は分数の 2 乗に比例するので、計算のメモリも
 * 上限の分数での値に (分数 / 上限)² を掛けて見積もる。枠に入らない計算は、前の計算が終わるまで待つ
 */
const BUDGET_MB = 96;
const budget = memoryBudget(BUDGET_MB);
export const memoryOf = (mode: keyof typeof MODES, minutes: number): number =>
  Math.max(1, MODES[mode].mb * (minutes / MODES[mode].maxMinutes) ** 2);

type ErrorCode =
  | "invalid_request"
  | "invalid_key"
  | "key_suspended"
  | "origin_not_allowed"
  | "not_found"
  | "method_not_allowed"
  | "rate_limited"
  | "internal";

const STATUS: Record<ErrorCode, 400 | 401 | 403 | 404 | 405 | 429 | 502> = {
  invalid_request: 400,
  invalid_key: 401,
  key_suspended: 403,
  origin_not_allowed: 403,
  not_found: 404,
  method_not_allowed: 405,
  rate_limited: 429,
  internal: 502,
};

const fail = (c: Context, code: ErrorCode, message: string) =>
  c.json({ error: { code, message } }, STATUS[code], { "Cache-Control": "no-store" });

/** 経路タイルを読む。テストでは手元の道路網を渡す */
export type Load = (env: Env, waitUntil?: (p: Promise<unknown>) => void) => Promise<Loaded>;

/** データセットごとに開いたものを isolate の中で使い回す */
const opened = new Map<string, ReturnType<typeof fromDataset>>();
const fromQueria: Load = ({ DATASET, DATA_GATEWAY: gateway }, waitUntil) => {
  const open =
    opened.get(DATASET) ??
    fromDataset(DATASET, {
      fetch: gateway ? (input, init) => gateway.fetch(input, init) : fetch,
      cache: caches.default,
    });
  opened.set(DATASET, open);
  return open(waitUntil);
};

export const makeApp = (load: Load) => {
  const waitUntilOf = (c: Context) => {
    try {
      const ctx = c.executionCtx;
      return (p: Promise<unknown>) => ctx.waitUntil(p);
    } catch {
      return undefined;
    }
  };
  const app = new OpenAPIHono<{ Bindings: Env }>({
    defaultHook: (result, c) => {
      if (result.success) return undefined;
      const issue = result.error.issues[0];
      return fail(c, "invalid_request", `${issue?.path.join(".") ?? ""}: ${issue?.message ?? ""}`);
    },
  });

  app.onError((err, c) => {
    console.error(err);
    if (err instanceof Unavailable || err.cause instanceof Unavailable)
      return fail(c, "internal", "経路タイルを読めません");
    return fail(c, "internal", "サーバーで問題が起きました");
  });

  app.use("*", cors({ origin: "*", allowMethods: ["GET"] }));

  // API キーと Origin を照合し、回数の上限を数える (src/keys.ts)。経路タイルを読む前に断る。
  // GET 以外は 405 で返すので、照合せず回数にも数えない
  app.use("/v1/*", async (c, next) => {
    if (c.req.method !== "GET" && c.req.method !== "HEAD") return next();
    const checked = await checkKey(c.env.KEYS, "routing", c.req.raw);
    if (!checked.ok) return fail(c, checked.code, checked.message);
    return next();
  });

  const ErrorSchema = z
    .object({ error: z.object({ code: z.string(), message: z.string() }) })
    .openapi("Error");

  const Source = z
    .object({
      dataset: z.string(),
      version: z.string().openapi({ description: "答えに使った経路タイルのバージョン" }),
      attribution: z
        .array(z.string())
        .openapi({ description: "出典の表示。結果を公開するときは一緒に表示する" }),
    })
    .openapi("Source");

  const Isochrone = z
    .object({
      type: z.literal("Feature"),
      geometry: z
        .object({
          type: z.literal("MultiPolygon"),
          coordinates: z.array(z.array(z.array(z.tuple([z.number(), z.number()])))),
        })
        .openapi({
          description:
            "到達圏。cell_deg 四方のマスのうち、時間内に着ける道が通るマスを合わせた形。外周は反時計回り、穴は時計回り (RFC 7946)。道が無く届かないときは空の MultiPolygon",
        }),
      properties: z.object({
        mode: z.enum(["walk", "bike", "car"]),
        minutes: z.number(),
        direction: z.enum(["in", "out"]),
        cell_deg: z.number().openapi({ description: "到達圏を塗るマスの大きさ (度)" }),
        cells: z.number().int().openapi({ description: "到達圏に入るマスの数" }),
      }),
      source: Source,
    })
    .openapi("Isochrone");

  const error = (description: string) => ({
    content: { "application/json": { schema: ErrorSchema } },
    description,
  });

  const isochroneRoute = createRoute({
    method: "get",
    path: "/v1/isochrone",
    summary: "到達圏",
    description: [
      "地点から道のりで何分で行けるか (来られるか) の範囲を返す。地点は最も近い道に寄せ、その道の途中から数える。",
      `分数の上限は徒歩・自転車が ${MODES.walk.maxMinutes} 分、車が ${MODES.car.maxMinutes} 分。`,
      "速さは徒歩が分速 80m、自転車が分速 250m、車は道路の種類ごとの控えめな走行速度。信号待ち・坂・混雑の時間帯は見ない。",
    ].join(""),
    request: {
      query: z.object({
        lng: z.coerce.number().min(122).max(154).openapi({ example: 139.3943 }),
        lat: z.coerce.number().min(20).max(46).openapi({ example: 35.6795 }),
        minutes: z.coerce.number().positive().openapi({ example: 10 }),
        mode: z.enum(["walk", "bike", "car"]).default("walk"),
        direction: z.enum(["in", "out"]).default("in").openapi({
          description:
            "in: その地点に minutes 分以内で着ける範囲 (商圏)。out: その地点から minutes 分以内で行ける範囲。車の一方通行で違いが出る",
        }),
      }),
    },
    responses: {
      200: {
        content: { "application/geo+json": { schema: Isochrone } },
        description: "到達圏",
      },
      400: error("問い合わせの誤り"),
      401: error("API キーが無効"),
      403: error("Origin が登録されていない、またはキーが停止している"),
      429: error("回数の上限を超えた"),
      502: error("経路タイルを読めない"),
    },
  });

  app.openapi(isochroneRoute, async (c) => {
    const { lng, lat, minutes, mode, direction } = c.req.valid("query");
    const { maxMinutes, deg } = MODES[mode];
    if (minutes > maxMinutes) {
      const message = `minutes: ${mode} は ${maxMinutes} 分までです`;
      return c.json({ error: { code: "invalid_request", message } }, 400, {
        "Cache-Control": "no-store",
      });
    }
    const loaded = await load(c.env, waitUntilOf(c)).catch((e: unknown) => {
      throw new Unavailable("経路タイルを読めません", { cause: e });
    });
    const compute = () =>
      isochrone(loaded.network(mode), { center: { lng, lat }, minutes, deg, direction });
    const cells = await budget(memoryOf(mode, minutes), compute);
    return c.json(
      {
        type: "Feature" as const,
        geometry: cellsToPolygon(cells, deg),
        properties: { mode, minutes, direction, cell_deg: deg, cells: cells.length },
        source: { dataset: c.env.DATASET, version: loaded.version, attribution: ATTRIBUTION },
      },
      200,
      { "Content-Type": "application/geo+json", "Cache-Control": "public, max-age=3600" },
    );
  });

  app.doc31("/openapi.json", {
    openapi: "3.1.0",
    security: [{ ApiKeyQuery: [] }, { ApiKeyBearer: [] }, {}],
    info: {
      title: "Queria Routing",
      version: API_VERSION,
      description: [
        "道路網から到達圏 (地点から徒歩・自転車・車で何分で行けるかの範囲) を計算する API。",
        "- `GET /v1/isochrone`: 到達圏を GeoJSON で返す",
        "計算は npm の `@queria-io/routing` と同じで、同じ経路タイルを読めばブラウザでも同じ結果になる。",
        "API キーを `key` のクエリか `Authorization: Bearer` で渡す。キーは [queria.io](https://queria.io/settings/developer-keys) でログインして発行する。ブラウザから呼ぶときは、呼び出し元の Origin をキーに登録する。",
        `呼び出しの回数の上限は、${RATE_LIMIT}。結果を公開するときは \`source.attribution\` の出典も表示する。`,
        "`info.version` はセマンティックバージョニングで付ける。1.0.0 より前は互換性を約束しない。",
      ].join("\n\n"),
    },
  });
  app.openAPIRegistry.registerComponent("securitySchemes", "ApiKeyQuery", {
    type: "apiKey",
    in: "query",
    name: "key",
  });
  app.openAPIRegistry.registerComponent("securitySchemes", "ApiKeyBearer", {
    type: "http",
    scheme: "bearer",
  });

  const DOCS_HTML = `<!doctype html>
  <html lang="ja">
  <head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Queria Routing API</title>
  </head>
  <body>
  <script id="api-reference" data-url="/openapi.json"></script>
  <script src="https://cdn.jsdelivr.net/npm/@scalar/api-reference@1.74.0"></script>
  </body>
  </html>`;

  app.get("/", (c) => c.redirect("/docs", 302));
  app.get("/docs", (c) => c.html(DOCS_HTML, 200, { "Cache-Control": "public, max-age=3600" }));
  app.all("/v1/isochrone", (c) => {
    c.header("Allow", "GET");
    return fail(c, "method_not_allowed", "GET で呼んでください");
  });
  app.notFound((c) => fail(c, "not_found", "見つかりません"));
  return app;
};

export default makeApp(fromQueria);
