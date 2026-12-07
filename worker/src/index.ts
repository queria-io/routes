// 到達圏と所要時間の API。地点から徒歩・車で何分で行けるか (来られるか) の範囲を GeoJSON で返し (/v1/isochrone)、
// 地点から地点への所要時間をまとめて返す (/v1/matrix)。経由地を通る道のりの線・長さ・時間を返す (/v1/route) (README.md)。
// 範囲の中の人口などの集計は analytics.queria.io (queria-io/analytics) が受ける。
// 計算は @queria-io/routes で、ブラウザで計算するときと同じコード。この Worker は入口として、キーの照合と
// 経路タイルの読み先だけを持つ。応答は Queria の API で共通の形 (snake_case・source・{"error":{"code","message"}})
import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import { isochrone, matrix, meters, route } from "@queria-io/routes";
import type { Context } from "hono";
import { cors } from "hono/cors";
import { HTTPException } from "hono/http-exception";

import { memoryBudget } from "./budget";
import { checkKey, type KeyService } from "./keys";
import { dataOptionsOf, fromDataset, type Loaded, Unavailable } from "./source";

/**
 * リクエストの中で持つ値。API キーの照合の結果 (src/keys.ts) から決める。
 * long は Containers の長い計算を受けるか。有料プランで、ブラウザに置かないキー (Origin を登録していないキー) だけ。
 * ブラウザに置くキーはページから誰でも取り出せるので、費用のかかる計算には使わせない
 */
type Variables = { long: boolean };
type AppContext = Context<{ Bindings: Env; Variables: Variables }>;

/** Containers に回した応答。道の型付きの応答とは別の形なので、投げて onError でそのまま返す */
class Forwarded extends Error {
  constructor(readonly response: Response) {
    super("forwarded");
  }
}

export type Env = {
  /** 経路タイルのデータセット (handle/name)。data.queria.io/datasets/<DATASET>/ から読む */
  DATASET: string;
  /** データを写した自分の R2 バケット (セルフホスト)。datasets/<データセット>/ の下に置く。あれば data.queria.io を読まない */
  DATA?: R2Bucket;
  /** Queria の API トークン (任意、secret)。DATA も DATA_GATEWAY も無いときに名乗り、data.queria.io の上限をトークンごとにする */
  QUERIA_TOKEN?: string;
  /** data.queria.io (Queria の data-gateway)。無ければふつうの fetch で読む */
  DATA_GATEWAY?: Fetcher;
  /** API キーの照合と回数の上限 (src/keys.ts)。無ければ照合しない (セルフホスト・テスト・手元) */
  KEYS?: KeyService;
  /** 長い計算を受ける Containers (src/container.ts)。本番だけ */
  LONG?: DurableObjectNamespace;
};

const API_VERSION = "0.6.0";
const RATE_LIMIT =
  "無料のキーは 1 分に 300 回・1 日 5 万回、Pro のキーは 1 分に 3,000 回、キーなしは IP アドレスごとに 1 分に 10 回・1 日 100 回まで";
const ATTRIBUTION = ["© OpenStreetMap contributors", "出典: 国土地理院 (標高タイル)"];
/**
 * 移動手段ごとの分数の上限と、到達圏を塗るマスの大きさ (度)。車は範囲が広いのでマスを粗くする。
 * mb は上限の分数で計算するときに持つメモリ (読んだ経路タイルを含む)。東京都心 (新宿駅) で測った値 (README.md の「API」の表)
 * pathMinutes は経路・所要時間の上限。道のりをたどるために探索したタイルを全部持つので、車は 60 分だと
 * 110MB ほどになり isolate に収まらない (45 分で 70MB)
 */
export const MODES = {
  walk: { maxMinutes: 60, pathMinutes: 60, spacing: 30, mb: 20 },
  car: { maxMinutes: 60, pathMinutes: 45, spacing: 50, mb: 70 },
} as const;

/**
 * 所要時間の地点数の上限。探索は出発地と目的地の少ない側の地点ごとに 1 回で、1 回の手間は分数とともに増えるので、
 * 「少ない側の地点数 × max_minutes」に上限を置く (budget)。多い側は地点を道に寄せる手間だけなので points で抑える。
 * 東京都心で 1 回の計算が 10 秒ほどに収まるように決めた (README.md の「負荷」)
 */
export const MATRIX_LIMITS = {
  walk: { budget: 6000, points: 1000 },
  car: { budget: 300, points: 1000 },
} as const;

/** 有料プランの長い計算 (Containers、src/server.ts の LONG) の分数の上限。応答の説明に書く */
export const LONG_MINUTES = 180;

/** 計算する場所ごとの上限。Workers の isolate (WORKER) と、長い計算を受ける Containers (LONG、src/server.ts) */
export type Runtime = {
  /** 到達圏・経路・所要時間の分数の上限 (経路タイルの上の分)。無ければ移動手段ごとの MODES */
  minutes?: number;
  /** 同時に流す計算のメモリの枠 (MB) */
  budgetMb: number;
  /**
   * 到達圏で、経路タイルの置き場が持つ量 (節点と移動手段のアーカイブそれぞれ)。探索は読んだタイルを自分で持ち、
   * 輪郭を引くときは 1 枚ずつ読み直すので、置き場には近くの数枚だけ持たせて、読み終えたタイルを手放す
   */
  isochroneTileBytes: number;
  /** 所要時間・経路で、次の探索のために持っておく経路タイルの量 (節点と移動手段のアーカイブそれぞれ) */
  matrixTileBytes: number;
  /**
   * 経路タイルを探索が着く前に読み始める (NetworkOptions.readAhead)。1 回の読みが遅い Containers の中で、
   * 読みを待つ時間を減らす。読むタイルが 1〜2 周り増えるので、メモリの狭い isolate では使わない
   */
  readAhead?: boolean;
  /** 所要時間の「少ない側の地点数 × max_minutes」の上限 (MATRIX_LIMITS の budget) に掛ける数 */
  matrixScale: number;
  /**
   * Workers の上限を超える呼び出しを Containers に回す (src/main.ts)。有料プランのキーだけ回し、ほかは 403 で断る。
   * 無ければ (セルフホスト・テスト・Containers の中) 上限を超える呼び出しは 400
   */
  forward?: (env: Env, request: Request) => Promise<Response>;
};

/**
 * isolate のメモリは 128MB で、計算にはそのうち 96MB を使う。車 30 分の所要時間の探索はそれだけで 60MB ほど
 * 持つので、所要時間で持っておく経路タイルは足して 128MB に収まる量にする
 */
export const WORKER: Runtime = {
  budgetMb: 96,
  isochroneTileBytes: 8e6,
  matrixTileBytes: 24e6,
  matrixScale: 1,
};

/** 移動手段ごとの、経路タイルの上で最も速い分速 (m)。直線距離をこれで割った分数より早くは着かない */
const FASTEST = {
  // 経路タイルの車の速さは高速道路の 70km/h が最も速い (build/routing_build/build.py の CAR_KMH)
  car: 70_000 / 60,
  // 坂の下り (Tobler の式で勾配 -5%) で平らな道の 1.2 倍ほど
  walk: 80 * 1.2,
} as const;

/** 経路の地点数 (出発地・経由地・目的地) の上限。区間ごとに 1 回探索するので、車の上限の分数の区間を並べても 20 秒ほどに収まる数にする */
export const ROUTE_POINTS = 10;

/** 経路タイルの徒歩の分速 (m)。walk_speed を変えると、経路タイルの時間をこの比で伸び縮みさせる */
const TILE_WALK_SPEED = 80;
/** walk_speed に渡せる分速 (m) の範囲 */
const WALK_SPEED = { min: 40, max: 120 } as const;

/** 読む経路タイル。徒歩で坂を入れないときは walk_flat */
const profileOf = (mode: keyof typeof MODES, slope: boolean) =>
  mode === "walk" && !slope ? "walk_flat" : mode;

/** 経路タイルの上での分数 ÷ 求める分数。分速 40m なら経路タイルの 80m の 1 分が 2 分になるので 0.5 */
const scaleOf = (mode: keyof typeof MODES, walkSpeed: number) =>
  mode === "walk" ? walkSpeed / TILE_WALK_SPEED : 1;

/**
 * 計算のメモリの見積もり。読む範囲の面積は分数の 2 乗に比例するので、上限の分数での値に (分数 / 上限)² を掛ける。
 * 枠 (Runtime の budgetMb) に入らない計算は、前の計算が終わるまで待つ
 */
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
  | "plan_required"
  | "internal";

const STATUS: Record<ErrorCode, 400 | 401 | 403 | 404 | 405 | 429 | 502> = {
  invalid_request: 400,
  plan_required: 403,
  invalid_key: 401,
  key_suspended: 403,
  origin_not_allowed: 403,
  not_found: 404,
  method_not_allowed: 405,
  rate_limited: 429,
  internal: 502,
};

const round = (x: number, digits: number) => Math.round(x * 10 ** digits) / 10 ** digits;

const fail = (c: Context, code: ErrorCode, message: string) =>
  c.json({ error: { code, message } }, STATUS[code], { "Cache-Control": "no-store" });

/** 経路タイルを読む。テストでは手元の道路網を渡す */
export type Load = (env: Env, waitUntil?: (p: Promise<unknown>) => void) => Promise<Loaded>;

/** データセットごとに開いたものを isolate の中で使い回す */
const opened = new Map<string, ReturnType<typeof fromDataset>>();
export const fromQueria: Load = (env, waitUntil) => {
  const { DATASET } = env;
  const open =
    opened.get(DATASET) ??
    fromDataset(DATASET, {
      ...dataOptionsOf(env),
      cache: caches.default,
    });
  opened.set(DATASET, open);
  return open(waitUntil);
};

/** 2 点の間を移動手段で行くのに、経路タイルの上で少なくとも何分かかるか */
const atLeast = (mode: keyof typeof MODES, a: LngLat, b: LngLat) =>
  meters([a.lng, a.lat], [b.lng, b.lat]) / FASTEST[mode];

type LngLat = { lng: number; lat: number };

export const makeApp = (load: Load, runtime: Runtime = WORKER) => {
  const budget = memoryBudget(runtime.budgetMb);
  const BUDGET_MB = runtime.budgetMb;
  /** 到達圏の分数の上限 (経路タイルの上の分) */
  const isochroneMax = (mode: keyof typeof MODES) => runtime.minutes ?? MODES[mode].maxMinutes;
  /** 経路・所要時間の分数の上限 (経路タイルの上の分) */
  const pathMax = (mode: keyof typeof MODES) => runtime.minutes ?? MODES[mode].pathMinutes;
  /**
   * Workers の上限を超える呼び出しを、有料プランのキーなら Containers に回す (応答は Forwarded で投げる)。
   * 回さないときは何もしない。body は検査した本文 (POST)。本文は検査で読み終えているので、作り直して渡す
   */
  const longer = async (c: AppContext, body?: unknown) => {
    if (!runtime.forward || !c.get("long")) return;
    const headers = new Headers(c.req.raw.headers);
    headers.delete("content-length");
    const request =
      body === undefined
        ? c.req.raw
        : new Request(c.req.url, { method: "POST", headers, body: JSON.stringify(body) });
    throw new Forwarded(await runtime.forward(c.env, request));
  };
  /** 上限を超えて回せないとき。本番 (forward あり) は有料プランで受けると伝える */
  const tooLong = (c: Context, message: string) =>
    runtime.forward
      ? c.json(
          {
            error: {
              code: "plan_required" as const,
              message: `${message}。これより長い計算は、有料プランのサーバー用のキー (Origin を登録していないキー) で受けます`,
            },
          },
          403,
          { "Cache-Control": "no-store" },
        )
      : c.json({ error: { code: "invalid_request" as const, message } }, 400, {
          "Cache-Control": "no-store",
        });
  const waitUntilOf = (c: Context) => {
    try {
      const ctx = c.executionCtx;
      return (p: Promise<unknown>) => ctx.waitUntil(p);
    } catch {
      return undefined;
    }
  };
  const app = new OpenAPIHono<{ Bindings: Env; Variables: Variables }>({
    defaultHook: (result, c) => {
      if (result.success) return undefined;
      const issue = result.error.issues[0];
      return fail(c, "invalid_request", `${issue?.path.join(".") ?? ""}: ${issue?.message ?? ""}`);
    },
  });

  app.onError((err, c) => {
    if (err instanceof Forwarded) return err.response;
    // 本文を JSON として読めないとき、検査の前に hono が 400 の HTTPException を投げる
    if (err instanceof HTTPException && err.status === 400)
      return fail(c, "invalid_request", "リクエストの本文を JSON として読めません");
    console.error(err);
    if (err instanceof Unavailable || err.cause instanceof Unavailable)
      return fail(c, "internal", err.message);
    return fail(c, "internal", "サーバーで問題が起きました");
  });

  app.use("*", cors({ origin: "*", allowMethods: ["GET", "POST"] }));

  // API キーと Origin を照合し、回数の上限を数える (src/keys.ts)。経路タイルを読む前に断る。
  // 道ごとの受けるメソッド (所要時間は POST、到達圏は GET) 以外は 405、無い道は 404 で返すので、照合せず回数にも数えない
  const ACCEPTED: Record<string, string[] | undefined> = {
    "/v1/isochrone": ["GET", "HEAD"],
    "/v1/matrix": ["POST"],
    "/v1/route": ["POST"],
  };
  app.use("/v1/*", async (c, next) => {
    if (!ACCEPTED[c.req.path]?.includes(c.req.method)) return next();
    const checked = await checkKey(c.env.KEYS, "routes", c.req.raw);
    if (!checked.ok) return fail(c, checked.code, checked.message);
    c.set("long", checked.tier === "pro" && checked.browser === false);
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
            "到達圏。道の所要時間を spacing_m 間隔の格子に置き、道から 60m までは徒歩 (徒歩は walk_speed、車は分速 80m) で広げて、時間内の範囲の輪郭を引いた形。外周は反時計回り、穴は時計回り (RFC 7946)。道が無く届かないときは空の MultiPolygon",
        }),
      properties: z.object({
        mode: z.enum(["walk", "car"]),
        minutes: z.number(),
        direction: z.enum(["in", "out"]),
        slope: z.boolean().optional().openapi({ description: "徒歩だけ。坂を入れたか" }),
        walk_speed: z.number().optional().openapi({ description: "徒歩だけ。平らな道の分速 (m)" }),
        spacing_m: z.number().int().openapi({
          description: "輪郭を引いた格子の間隔 (メートル)。徒歩は 30、車は 50",
        }),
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
      `分数の上限は徒歩が ${MODES.walk.maxMinutes} 分、車が ${MODES.car.maxMinutes} 分 (有料プランのキーは ${LONG_MINUTES} 分)。`,
      "速さは徒歩が平らな道で分速 80m (walk_speed で変えられる。坂の上りと急な下りは Tobler のハイキング関数で遅くし、slope=false で坂を入れない)、車は道路の種類ごとの控えめな走行速度。信号待ち・混雑の時間帯は見ない。",
      `徒歩の分数の上限は分速 80m のときの値で、分速を変えると上限も変わる (分速 ${TILE_WALK_SPEED}m で ${MODES.walk.maxMinutes} 分、${TILE_WALK_SPEED * MODES.walk.maxMinutes}m 分まで)。`,
    ].join(""),
    request: {
      query: z.object({
        lng: z.coerce.number().min(122).max(154).openapi({ example: 139.3943 }),
        lat: z.coerce.number().min(20).max(46).openapi({ example: 35.6795 }),
        minutes: z.coerce.number().positive().openapi({ example: 10 }),
        mode: z.enum(["walk", "car"]).default("walk"),
        direction: z.enum(["in", "out"]).default("in").openapi({
          description:
            "in: その地点に minutes 分以内で着ける範囲 (商圏)。out: その地点から minutes 分以内で行ける範囲。車の一方通行と徒歩の坂で違いが出る",
        }),
        slope: z
          .enum(["true", "false"])
          .default("true")
          .transform((v) => v === "true")
          .openapi({ type: "boolean", description: "徒歩だけ。false なら坂を入れない" }),
        walk_speed: z.coerce
          .number()
          .min(WALK_SPEED.min)
          .max(WALK_SPEED.max)
          .default(TILE_WALK_SPEED)
          .openapi({ description: "徒歩だけ。平らな道の分速 (m)" }),
      }),
    },
    responses: {
      200: {
        content: { "application/geo+json": { schema: Isochrone } },
        description: "到達圏",
      },
      400: error("問い合わせの誤り"),
      401: error("API キーが無効"),
      403: error(
        "Origin が登録されていない、キーが停止している、または上限を超える計算に有料プランのサーバー用のキーが要る (plan_required)",
      ),
      429: error("回数の上限を超えた"),
      502: error("経路タイルを読めない"),
    },
  });

  app.openapi(isochroneRoute, async (c) => {
    const { lng, lat, minutes, mode, direction, slope, walk_speed } = c.req.valid("query");
    const { spacing } = MODES[mode];
    const maxMinutes = isochroneMax(mode);
    // 経路タイルの上での分数。上限もこれで見る
    const tileMinutes = minutes * scaleOf(mode, walk_speed);
    if (tileMinutes > maxMinutes) {
      await longer(c);
      return tooLong(
        c,
        `minutes: ${mode} は ${Math.floor((maxMinutes / scaleOf(mode, walk_speed)) * 10) / 10} 分までです`,
      );
    }
    const loaded = await load(c.env, waitUntilOf(c)).catch((e: unknown) => {
      throw new Unavailable("経路タイルを読めません", { cause: e });
    });
    const compute = () =>
      isochrone(
        loaded.network(profileOf(mode, slope), {
          direction,
          maxBytes: runtime.isochroneTileBytes,
          readAhead: runtime.readAhead,
        }),
        {
          center: { lng, lat },
          minutes: tileMinutes,
          spacing,
          direction,
        },
      );
    const geometry = await budget(memoryOf(mode, tileMinutes), compute, waitUntilOf(c));
    return c.json(
      {
        type: "Feature" as const,
        geometry,
        properties: {
          mode,
          minutes,
          direction,
          ...(mode === "walk" && { slope, walk_speed }),
          spacing_m: spacing,
        },
        source: { dataset: c.env.DATASET, version: loaded.version, attribution: ATTRIBUTION },
      },
      200,
      // URL にキーが入るので、共有のキャッシュには置かせない (停止したキーの答えを返させない)
      { "Content-Type": "application/geo+json", "Cache-Control": "private, max-age=3600" },
    );
  });

  const Point = z
    .object({
      lng: z.number().min(122).max(154),
      lat: z.number().min(20).max(46),
    })
    .openapi("Point");

  const Snapped = z
    .object({
      lng: z.number(),
      lat: z.number(),
      snap_distance_m: z.number().openapi({
        description: "渡した地点から道に寄せた地点までの直線距離 (m)。所要時間には入らない",
      }),
    })
    .nullable()
    .openapi("Snapped", { description: "地点を寄せた道の上の位置。近くに道が無いときは null" });

  const MatrixRequest = z
    .object({
      sources: z.array(Point).min(1).openapi({ description: "出発地" }),
      targets: z.array(Point).min(1).openapi({ description: "目的地" }),
      mode: z.enum(["walk", "car"]).default("walk"),
      max_minutes: z
        .number()
        .positive()
        .optional()
        .openapi({
          description: `これより遠い組は null にする。小さくすると速く返る。既定は徒歩 ${MODES.walk.pathMinutes} 分、車 ${MODES.car.pathMinutes} 分。有料プランのキーは ${LONG_MINUTES} 分まで`,
        }),
      slope: z.boolean().default(true).openapi({ description: "徒歩だけ。false なら坂を入れない" }),
      walk_speed: z
        .number()
        .min(WALK_SPEED.min)
        .max(WALK_SPEED.max)
        .default(TILE_WALK_SPEED)
        .openapi({ description: "徒歩だけ。平らな道の分速 (m)" }),
    })
    .openapi("MatrixRequest");

  const Matrix = z
    .object({
      mode: z.enum(["walk", "car"]),
      max_minutes: z.number(),
      slope: z.boolean().optional().openapi({ description: "徒歩だけ。坂を入れたか" }),
      walk_speed: z.number().optional().openapi({ description: "徒歩だけ。平らな道の分速 (m)" }),
      minutes: z.array(z.array(z.number().nullable())).openapi({
        description:
          "minutes[i][j] は sources[i] から targets[j] までの所要時間 (分、小数 1 桁)。max_minutes までに着かない組と、道に寄せられない地点は null",
      }),
      distance_m: z.array(z.array(z.number().nullable())).openapi({
        description:
          "distance_m[i][j] は minutes[i][j] の道のりの長さ (m、整数)。道に寄せた地点から道に沿って測る。minutes が null の組は null",
      }),
      sources: z.array(Snapped),
      targets: z.array(Snapped),
      source: Source,
    })
    .openapi("Matrix");

  const matrixRoute = createRoute({
    method: "post",
    path: "/v1/matrix",
    summary: "所要時間",
    description: [
      "出発地から目的地への道のりの所要時間と長さを、すべての組についてまとめて返す (物件から最寄り駅まで徒歩何分、店舗から競合店まで車で何分など)。",
      "地点は到達圏と同じく最も近い道に寄せ、その道の途中から数える。速さも到達圏と同じ。",
      "例: 不動産の広告の徒歩所要時間 (道路距離 80m を 1 分とし、1 分未満は切り上げ) は、slope: false (walk_speed は既定の 80) で求めた minutes を切り上げる。minutes は小数 1 桁に丸めた値なので、境目の数 m の差は区別できない。",
      `地点数の上限は、出発地と目的地の少ない側の地点数 × max_minutes が徒歩 ${MATRIX_LIMITS.walk.budget}、車 ${MATRIX_LIMITS.car.budget} まで (車 30 分なら少ない側 ${MATRIX_LIMITS.car.budget / 30} 地点、車 10 分なら ${MATRIX_LIMITS.car.budget / 10} 地点)。多い側は ${MATRIX_LIMITS.walk.points} 地点まで。`,
      "回数の上限は 1 回の呼び出しで 1 回と数える。",
    ].join(""),
    request: {
      body: { content: { "application/json": { schema: MatrixRequest } }, required: true },
    },
    responses: {
      200: { content: { "application/json": { schema: Matrix } }, description: "所要時間" },
      400: error("問い合わせの誤り"),
      401: error("API キーが無効"),
      403: error(
        "Origin が登録されていない、キーが停止している、または上限を超える計算に有料プランのサーバー用のキーが要る (plan_required)",
      ),
      429: error("回数の上限を超えた"),
      502: error("経路タイルを読めない"),
    },
  });

  app.openapi(matrixRoute, async (c) => {
    const body = c.req.valid("json");
    const { sources, targets, mode, max_minutes, slope, walk_speed } = body;
    const scale = scaleOf(mode, walk_speed);
    const tileMax = pathMax(mode);
    const maxMinutes = Math.floor((tileMax / scale) * 10) / 10;
    const limit = {
      ...MATRIX_LIMITS[mode],
      budget: MATRIX_LIMITS[mode].budget * runtime.matrixScale,
    };
    const bad = (message: string) =>
      c.json({ error: { code: "invalid_request", message } }, 400, { "Cache-Control": "no-store" });
    if (max_minutes !== undefined && max_minutes > maxMinutes) {
      await longer(c, body);
      return tooLong(c, `max_minutes: ${mode} は ${maxMinutes} 分までです`);
    }
    // 分数を渡されず、上限までに着かないことが直線距離から確かな組があれば、最初から Containers で計算する
    if (
      max_minutes === undefined &&
      sources.some((a) => targets.some((b) => atLeast(mode, a, b) > tileMax))
    )
      await longer(c, body);
    const max = max_minutes ?? maxMinutes;
    const fewer = Math.min(sources.length, targets.length);
    if (fewer * max * scale > limit.budget) {
      // Containers は地点を多く受けるので、有料プランのキーなら回す
      await longer(c, body);
      return bad(
        `sources・targets: ${mode} は少ない側の地点数 × max_minutes を ${Math.floor(limit.budget / scale)} までにしてください (いまは ${fewer} × ${max})`,
      );
    }
    if (Math.max(sources.length, targets.length) > limit.points)
      return bad(`sources・targets: ${limit.points} 地点までにしてください`);
    const loaded = await load(c.env, waitUntilOf(c)).catch((e: unknown) => {
      throw new Unavailable("経路タイルを読めません", { cause: e });
    });
    // 所要時間は探索を何度も行い、読んだタイルも持つので、どの移動手段も枠を全部取って isolate の中で 1 つずつ計算する
    const m = await budget(
      BUDGET_MB,
      () =>
        // 探索は少ない側の地点から 1 方向だけなので、その向きの辺だけを読む (matrix と同じ決め方)
        matrix(
          loaded.network(profileOf(mode, slope), {
            maxBytes: runtime.matrixTileBytes,
            readAhead: runtime.readAhead,
            direction: sources.length <= targets.length ? "out" : "in",
          }),
          {
            sources,
            targets,
            maxMinutes: max * scale,
          },
        ),
      waitUntilOf(c),
    );
    // 分数を渡されず、道に寄せた組が上限までに着かなければ、Containers で計算し直す (直線距離では近いのに遠回りの組)
    const unreached = m.minutes.some((row, i) =>
      row.some((t, j) => t === null && m.sources[i] && m.targets[j]),
    );
    if (max_minutes === undefined && unreached) await longer(c, body);
    const snapped = (p: (typeof m.sources)[number]) =>
      p
        ? { lng: round(p.lng, 6), lat: round(p.lat, 6), snap_distance_m: Math.round(p.distance) }
        : null;
    return c.json(
      {
        mode,
        max_minutes: max,
        ...(mode === "walk" && { slope, walk_speed }),
        minutes: m.minutes.map((row) => row.map((t) => (t === null ? null : round(t / scale, 1)))),
        distance_m: m.distances.map((row) => row.map((d) => (d === null ? null : Math.round(d)))),
        sources: m.sources.map(snapped),
        targets: m.targets.map(snapped),
        source: { dataset: c.env.DATASET, version: loaded.version, attribution: ATTRIBUTION },
      },
      200,
      { "Cache-Control": "no-store" },
    );
  });

  const RouteRequest = z
    .object({
      points: z
        .array(Point)
        .min(2)
        .max(ROUTE_POINTS)
        .openapi({ description: `出発地・経由地・目的地の順 (${ROUTE_POINTS} 地点まで)` }),
      mode: z.enum(["walk", "car"]).default("walk"),
      slope: z.boolean().default(true).openapi({ description: "徒歩だけ。false なら坂を入れない" }),
      walk_speed: z
        .number()
        .min(WALK_SPEED.min)
        .max(WALK_SPEED.max)
        .default(TILE_WALK_SPEED)
        .openapi({ description: "徒歩だけ。平らな道の分速 (m)" }),
    })
    .openapi("RouteRequest");

  const RouteFeature = z
    .object({
      type: z.literal("Feature"),
      geometry: z
        .object({
          type: z.literal("LineString"),
          coordinates: z.array(z.tuple([z.number(), z.number()])),
        })
        .openapi({
          description: "道に寄せた出発地から目的地までの道のり。区間をつないだ 1 本の線",
        }),
      properties: z.object({
        mode: z.enum(["walk", "car"]),
        slope: z.boolean().optional().openapi({ description: "徒歩だけ。坂を入れたか" }),
        walk_speed: z.number().optional().openapi({ description: "徒歩だけ。平らな道の分速 (m)" }),
        minutes: z.number().openapi({ description: "所要時間 (分、小数 1 桁)" }),
        distance_m: z.number().openapi({ description: "道のりの長さ (m)" }),
        legs: z
          .array(
            z.object({
              minutes: z.number(),
              distance_m: z.number(),
              coordinates: z.number().int().openapi({
                description:
                  "この区間の点の数。区間の境の点は両方に数え、geometry.coordinates では 1 つにまとめる (経由地を出る道と着く道が違うときは 2 点)",
              }),
            }),
          )
          .openapi({ description: "legs[i] は points[i] から points[i + 1] まで" }),
        points: z.array(Snapped),
      }),
      source: Source,
    })
    .openapi("Route");

  const routeRoute = createRoute({
    method: "post",
    path: "/v1/route",
    summary: "経路",
    description: [
      "出発地から経由地を順に通って目的地まで、最も早く着く道のりの線・長さ・所要時間を返す。",
      "地点は到達圏と同じく最も近い道に寄せ、その道の途中から数える。速さも到達圏・所要時間と同じ。",
      `区間ごとの所要時間の上限は徒歩 ${MODES.walk.pathMinutes} 分、車 ${MODES.car.pathMinutes} 分 (徒歩は分速 ${TILE_WALK_SPEED}m のときの値で、分速を変えると上限も変わる。有料プランのキーは ${LONG_MINUTES} 分) まで。上限までに着かない区間と、近くに道が無い地点は 404 で返す。`,
      "回数の上限は 1 回の呼び出しで 1 回と数える。",
    ].join(""),
    request: {
      body: { content: { "application/json": { schema: RouteRequest } }, required: true },
    },
    responses: {
      200: { content: { "application/geo+json": { schema: RouteFeature } }, description: "経路" },
      400: error("問い合わせの誤り"),
      401: error("API キーが無効"),
      403: error(
        "Origin が登録されていない、キーが停止している、または上限を超える計算に有料プランのサーバー用のキーが要る (plan_required)",
      ),
      404: error("上限の分数までに着かない区間がある、または近くに道が無い地点がある"),
      429: error("回数の上限を超えた"),
      502: error("経路タイルを読めない"),
    },
  });

  app.openapi(routeRoute, async (c) => {
    const body = c.req.valid("json");
    const { points, mode, slope, walk_speed } = body;
    const scale = scaleOf(mode, walk_speed);
    const tileMax = pathMax(mode);
    // 上限までに着かないことが直線距離から確かな区間があれば、最初から Containers で計算する
    if (points.slice(1).some((b, i) => atLeast(mode, points[i], b) > tileMax))
      await longer(c, body);
    const loaded = await load(c.env, waitUntilOf(c)).catch((e: unknown) => {
      throw new Unavailable("経路タイルを読めません", { cause: e });
    });
    // 区間を 1 つずつ探索し、読んだタイルは区間のあいだで使い回すので、所要時間と同じく枠を全部取る
    const r = await budget(
      BUDGET_MB,
      () =>
        route(
          loaded.network(profileOf(mode, slope), {
            maxBytes: runtime.matrixTileBytes,
            readAhead: runtime.readAhead,
            direction: "out",
          }),
          {
            points,
            maxMinutes: tileMax,
          },
        ),
      waitUntilOf(c),
    );
    const notFound = (message: string) =>
      c.json({ error: { code: "not_found" as const, message } }, 404, {
        "Cache-Control": "no-store",
      });
    const away = r.points.findIndex((p) => !p);
    if (away >= 0) return notFound(`points[${away}]: 1km 以内に道がありません`);
    const legs = r.legs.flatMap((leg) => (leg ? [leg] : []));
    const missing = r.legs.findIndex((leg) => !leg);
    if (missing >= 0) {
      await longer(c, body);
      return notFound(
        `points[${missing}] から points[${missing + 1}] まで、${Math.floor((tileMax / scale) * 10) / 10} 分までに着く道がありません`,
      );
    }
    // 区間の境の点は 1 つにまとめる。経由地を出るときと着くときで寄せた道が違えば、2 点とも残す
    const coordinates = legs.flatMap((leg, i) => {
      const [x0, y0] = leg.coordinates[0];
      const prev = i > 0 ? legs[i - 1].coordinates.at(-1)! : undefined;
      const joined = prev && prev[0] === x0 && prev[1] === y0;
      return (joined ? leg.coordinates.slice(1) : leg.coordinates).map(
        ([x, y]): [number, number] => [round(x, 6), round(y, 6)],
      );
    });
    const sum = (f: (leg: (typeof legs)[number]) => number) =>
      legs.reduce((s, leg) => s + f(leg), 0);
    return c.json(
      {
        type: "Feature" as const,
        geometry: { type: "LineString" as const, coordinates },
        properties: {
          mode,
          ...(mode === "walk" && { slope, walk_speed }),
          minutes: round(sum((leg) => leg.minutes) / scale, 1),
          distance_m: Math.round(sum((leg) => leg.distance)),
          legs: legs.map((leg) => ({
            minutes: round(leg.minutes / scale, 1),
            distance_m: Math.round(leg.distance),
            coordinates: leg.coordinates.length,
          })),
          points: r.points.map((p) =>
            p
              ? {
                  lng: round(p.lng, 6),
                  lat: round(p.lat, 6),
                  snap_distance_m: Math.round(p.distance),
                }
              : null,
          ),
        },
        source: { dataset: c.env.DATASET, version: loaded.version, attribution: ATTRIBUTION },
      },
      200,
      { "Content-Type": "application/geo+json", "Cache-Control": "no-store" },
    );
  });

  app.doc31("/openapi.json", {
    openapi: "3.1.0",
    security: [{ ApiKeyQuery: [] }, { ApiKeyBearer: [] }, {}],
    info: {
      title: "Queria Routes",
      version: API_VERSION,
      description: [
        "道路網から到達圏 (地点から徒歩・車で何分で行けるかの範囲) と地点間の所要時間を計算する API。",
        "- `GET /v1/isochrone`: 到達圏を GeoJSON で返す",
        "- `POST /v1/matrix`: 出発地から目的地への所要時間をまとめて返す",
        "- `POST /v1/route`: 経由地を順に通る道のりの線・長さ・所要時間を返す",
        "計算は npm の `@queria-io/routes` と同じで、同じ経路タイルを読めばブラウザでも同じ結果になる。",
        `分数の上限は、到達圏が徒歩 ${MODES.walk.maxMinutes} 分・車 ${MODES.car.maxMinutes} 分、経路と所要時間が徒歩 ${MODES.walk.pathMinutes} 分・車 ${MODES.car.pathMinutes} 分。有料プランのサーバー用のキー (Origin を登録していないキー) なら、これを超える呼び出しも ${LONG_MINUTES} 分まで同じ呼び方で受け、Cloudflare Containers で計算して返す (止まっているコンテナを起こすときは 1 分ほど余計にかかる)。無料のキーと、ブラウザ用のキー (Origin を登録したキー) では 403 (\`plan_required\`) を返す。`,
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
  <title>Queria Routes API</title>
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
  app.all("/v1/matrix", (c) => {
    c.header("Allow", "POST");
    return fail(c, "method_not_allowed", "POST で呼んでください");
  });
  app.all("/v1/route", (c) => {
    c.header("Allow", "POST");
    return fail(c, "method_not_allowed", "POST で呼んでください");
  });
  app.notFound((c) => fail(c, "not_found", "見つかりません"));
  return app;
};

export default makeApp(fromQueria);
