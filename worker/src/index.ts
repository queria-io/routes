// 到達圏と所要時間の API。地点から徒歩・車で何分で行けるか (来られるか) の範囲を GeoJSON で返し (/v1/isochrone)、
// 地点から地点への所要時間をまとめて返す (/v1/matrix)。経由地を通る道のりの線・長さ・時間を返す (/v1/route) (README.md)。円や渡された多角形の中の人口・世帯・施設を返し
// (/v1/stats)、人口などが目標に届く分数か半径を探す (/v1/threshold)。候補地ごとに同じ条件の範囲の値も並べる (POST /v1/stats の points)。
// 計算は @queria-io/routes で、ブラウザで計算するときと同じコード。この Worker は入口として、キーの照合と
// 経路タイルの読み先だけを持つ。応答は Queria の API で共通の形 (snake_case・source・{"error":{"code","message"}})
import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import {
  isochrone,
  isochroneLevels,
  matrix,
  meshShares,
  meters,
  route,
  type MultiPolygon,
} from "@queria-io/routes";
import type { Context } from "hono";
import { cors } from "hono/cors";
import { HTTPException } from "hono/http-exception";

import { boundingMeshes, circle, shapeError, toMultiPolygon, vertices } from "./area";
import { memoryBudget } from "./budget";
import { checkKey, type KeyService } from "./keys";
import { dataOptionsOf, fromDataset, type Loaded, Unavailable } from "./source";
import {
  CENSUS_COLUMNS,
  censusOf,
  edgeMeshes,
  FACILITY_COLUMNS,
  facilitiesOf,
  fromMeshDataset,
  type MeshRow,
  type MeshTable,
  meshValuesOf,
} from "./stats";
import { cachedRows, firstReaching } from "./threshold";

/** リクエストの中で持つ値。tier は API キーの照合の結果 (src/keys.ts) */
type Variables = { tier: "trial" | "free" | "pro" };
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
  /** stats の 250m メッシュのデータセット (handle/name)。profile.mesh_250m と profile.mesh_250m_facility を読む (src/stats.ts) */
  STATS_DATASET: string;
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

const API_VERSION = "0.5.1";
const RATE_LIMIT =
  "無料のキーは 1 分に 300 回・1 日 5 万回、Pro のキーは 1 分に 3,000 回、キーなしは IP アドレスごとに 1 分に 10 回・1 日 100 回まで";
const ATTRIBUTION = ["© OpenStreetMap contributors", "出典: 国土地理院 (標高タイル)"];
const CENSUS_ATTRIBUTION = [
  "出典: 政府統計の総合窓口 (e-Stat)、総務省統計局「令和2年国勢調査」250m メッシュ統計",
];
const FACILITY_ATTRIBUTION = ["© Overture Maps Foundation", "© OpenStreetMap contributors"];

/** stats に指定できるもの。カンマで区切って複数指定できる */
const STATS = ["census", "facilities", "meshes"] as const;
type Stat = (typeof STATS)[number];

/** 応答の census の名前 (列から census_ を外したもの)。限界値商圏の target に指定できる */
const CENSUS_KEYS = CENSUS_COLUMNS.map((c) => c.replace(/^census_/, ""));

/**
 * 円と多角形の大きさの上限。読む 250m メッシュの数を、車 30 分の到達圏と同じくらいまでに抑える。
 * 半径 10km の円の外接矩形は 250m メッシュ約 6,400 個、多角形は外接矩形で 20,000 個 (約 1,250km²) まで
 */
export const AREA_LIMITS = { radiusM: 10_000, meshes: 20_000, vertices: 20_000 } as const;
/**
 * POST /v1/stats で複数の地点を渡すときの上限。points は地点の数。到達圏は 1 回の呼び出しの計算量を、上限の分数の到達圏に換算した数で抑える
 * (到達圏の計算の時間とメモリは分数の 2 乗ほど)。徒歩は 60 分でも 20 地点、車は 60 分で 1 地点・30 分で 4 地点・15 分で 16 地点まで。
 * 車 60 分の到達圏 1 個は東京都心で 10.9 秒 (README.md の「API」の表)
 */
export const POINTS_LIMITS = { points: 20, walk: 20, car: 1 } as const;
/** 限界値商圏で半径を広げる刻み (m) */
const RADIUS_STEP = 50;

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

/** stats のメッシュの表を読む。テストでは手元の行を渡す */
export type LoadStats = (env: Env, waitUntil?: (p: Promise<unknown>) => void) => Promise<MeshTable>;

const openedStats = new Map<string, ReturnType<typeof fromMeshDataset>>();
export const statsFromQueria: LoadStats = (env, waitUntil) => {
  const { STATS_DATASET } = env;
  const open = openedStats.get(STATS_DATASET) ?? fromMeshDataset(STATS_DATASET, dataOptionsOf(env));
  openedStats.set(STATS_DATASET, open);
  return open(waitUntil);
};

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

export const makeApp = (
  load: Load,
  loadStats: LoadStats = statsFromQueria,
  runtime: Runtime = WORKER,
) => {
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
    if (!runtime.forward || c.get("tier") !== "pro") return;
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
              message: `${message}。これより長い計算は有料プランのキーで受けます`,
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
    "/v1/stats": ["GET", "HEAD", "POST"],
    "/v1/threshold": ["GET", "HEAD"],
  };
  app.use("/v1/*", async (c, next) => {
    if (!ACCEPTED[c.req.path]?.includes(c.req.method)) return next();
    const checked = await checkKey(c.env.KEYS, "routes", c.req.raw);
    if (!checked.ok) return fail(c, checked.code, checked.message);
    c.set("tier", checked.tier);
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

  const Stats = z
    .object({
      census: z
        .object({
          ...Object.fromEntries(
            CENSUS_COLUMNS.map((c) => [c.replace(/^census_/, ""), z.number().int()]),
          ),
          meshes: z
            .number()
            .int()
            .openapi({ description: "範囲が重なる、人口か世帯のある 250m メッシュの数" }),
          source: z.lazy(() => Source),
        })
        .optional()
        .openapi({
          description:
            "令和2年国勢調査の 250m メッシュ統計を、範囲が重なる面積の割合で按分した合計 (メッシュの中では一様に住むと仮定)。年齢・世帯の種類・外国人の内訳は秘匿のメッシュを含まないので、合計が population・households に届かないことがある。年齢は 0〜14 歳・15〜64 歳・65 歳以上・75 歳以上・85 歳以上・95 歳以上 (65 歳以上は 75 歳以上を含む) で、それぞれ男女別の値がある",
        }),
      facilities: z
        .object({
          ...Object.fromEntries(FACILITY_COLUMNS.map((c) => [c, z.number().int()])),
          meshes: z
            .number()
            .int()
            .openapi({ description: "範囲が重なる、施設の件数のある 250m メッシュの数" }),
          source: z.lazy(() => Source),
        })
        .optional()
        .openapi({
          description:
            "範囲の中の Overture Maps の施設の件数。範囲に丸ごと入る 250m メッシュはメッシュの件数を足し、端のメッシュは施設の位置が範囲に入るかで数える。facility_count は全体、ほかは飲食・食料品・買い物・医療・教育",
        }),
      meshes: z
        .array(
          z.object({
            mesh_code: z.string(),
            share: z.number().openapi({ description: "メッシュのうち範囲が覆う面積の割合 (0〜1)" }),
            population: z.number().int().nullable(),
            households: z.number().int().nullable(),
            facilities: z.number().int().nullable(),
            percentile: z
              .object(
                Object.fromEntries(
                  ["population", "aged_65_over_rate", "facilities"].map((k) => [
                    k,
                    z.object({
                      national: z.number().nullable(),
                      prefecture: z.number().nullable(),
                      city: z.number().nullable(),
                    }),
                  ]),
                ),
              )
              .openapi({
                description:
                  "メッシュの人口・高齢化率・施設の件数の、全国・同じ都道府県・同じ市区町村 (政令指定都市は区) の 250m メッシュの中のパーセンタイル (0〜100、小数 1 桁)。このメッシュ以外の値のあるメッシュのうち、値がこのメッシュより小さいものの割合。人口と高齢化率は国勢調査のメッシュ、施設は人口か施設のあるメッシュと比較する。値の無いメッシュと、比較するメッシュの無いときは null",
              }),
          }),
        )
        .optional()
        .openapi({
          description:
            "範囲が重なる 250m メッシュごとの割合と、按分する前のメッシュの値 (人口・世帯・施設の件数) とパーセンタイル。地図に塗るときに使う。行の無いメッシュは値が null",
        }),
    })
    .openapi("Stats");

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
        stats: Stats.optional().openapi({ description: "stats を指定したときだけ返す" }),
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
        stats: z
          .string()
          .optional()
          .transform((v, ctx) => {
            const asked = v ? [...new Set(v.split(","))] : [];
            const unknown = asked.filter((x) => !(STATS as readonly string[]).includes(x));
            if (unknown.length) {
              ctx.addIssue({ code: "custom", message: `${unknown.join(",")} は指定できません` });
              return z.NEVER;
            }
            return asked as Stat[];
          })
          .openapi({
            type: "string",
            example: "census,facilities",
            description:
              "カンマ区切りで指定する。census: 到達圏の中の人口・男女・年齢区分・世帯の人員と種類 (令和2年国勢調査の 250m メッシュを重なる面積で按分)。facilities: 到達圏の中の施設の件数。meshes: 重なる 250m メッシュごとの割合と値。指定しても 1 回と数える",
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
      403: error(
        "Origin が登録されていない、キーが停止している、または上限を超える計算に有料プランのキーが要る (plan_required)",
      ),
      429: error("回数の上限を超えた"),
      502: error("経路タイルか 250m メッシュの表を読めない"),
    },
  });

  const unavailable = (e: unknown): never => {
    throw new Unavailable("250m メッシュの表を読めません", { cause: e });
  };

  /**
   * 範囲が重なる 250m メッシュの値を按分して合計する (施設は端のメッシュの点を数える)。指定された stats だけを返す。
   * rowsOf は限界値商圏で読んだ行を使い回すときに渡す
   */
  const statsIn = async (
    env: Env,
    table: MeshTable,
    area: MultiPolygon,
    asked: Stat[],
    rowsOf: (codes: string[]) => Promise<MeshRow[]> = table.rows,
  ) => {
    const shares = meshShares(area, 250);
    const [rows, points] = await Promise.all([
      rowsOf(shares.map((s) => s.code)),
      asked.includes("facilities") ? table.points(edgeMeshes(shares)) : [],
    ]).catch(unavailable);
    const source = (attribution: string[]) => ({
      dataset: env.STATS_DATASET,
      version: table.version,
      attribution,
    });
    return {
      ...(asked.includes("census") && {
        census: { ...censusOf(shares, rows), source: source(CENSUS_ATTRIBUTION) },
      }),
      ...(asked.includes("facilities") && {
        facilities: {
          ...facilitiesOf(shares, rows, points, area),
          source: source(FACILITY_ATTRIBUTION),
        },
      }),
      ...(asked.includes("meshes") && { meshes: meshValuesOf(shares, rows) }),
    };
  };

  /** stats の出典をまとめたもの (応答の最上位の source) */
  const statsSource = (env: Env, table: MeshTable, asked: Stat[]) => ({
    dataset: env.STATS_DATASET,
    version: table.version,
    attribution: [
      ...(asked.some((a) => a !== "facilities") ? CENSUS_ATTRIBUTION : []),
      // meshes もメッシュごとの施設の件数を返すので、施設の出典を入れる
      ...(asked.some((a) => a !== "census") ? FACILITY_ATTRIBUTION : []),
    ],
  });

  app.openapi(isochroneRoute, async (c) => {
    const { lng, lat, minutes, mode, direction, stats, slope, walk_speed } = c.req.valid("query");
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
    const found = stats.length
      ? await statsIn(
          c.env,
          await loadStats(c.env, waitUntilOf(c)).catch(unavailable),
          geometry,
          stats,
        )
      : undefined;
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
          ...(found && { stats: found }),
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
        "Origin が登録されていない、キーが停止している、または上限を超える計算に有料プランのキーが要る (plan_required)",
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
        "Origin が登録されていない、キーが停止している、または上限を超える計算に有料プランのキーが要る (plan_required)",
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

  const bad = (c: Context, message: string) =>
    c.json({ error: { code: "invalid_request" as const, message } }, 400, {
      "Cache-Control": "no-store",
    });

  /** stats のクエリ (カンマ区切り)。指定が無ければ fallback */
  const statsQuery = (fallback: Stat[], description: string) =>
    z
      .string()
      .optional()
      .transform((v, ctx) => {
        const asked = v ? [...new Set(v.split(","))] : fallback;
        const unknown = asked.filter((x) => !(STATS as readonly string[]).includes(x));
        if (unknown.length) {
          ctx.addIssue({ code: "custom", message: `${unknown.join(",")} は指定できません` });
          return z.NEVER;
        }
        return asked as Stat[];
      })
      .openapi({ type: "string", example: "census,facilities", description });

  const AreaFeature = z
    .object({
      type: z.literal("Feature"),
      geometry: z.object({
        type: z.literal("MultiPolygon"),
        coordinates: z.array(z.array(z.array(z.tuple([z.number(), z.number()])))),
      }),
      properties: z.object({
        center: Point.optional().openapi({ description: "円のときだけ。中心" }),
        radius_m: z.number().optional().openapi({ description: "円のときだけ。半径 (m)" }),
        stats: Stats,
      }),
      source: Source,
    })
    .openapi("AreaStats");

  const statsResponses = {
    200: {
      content: { "application/geo+json": { schema: AreaFeature } },
      description: "範囲と、その中の値",
    },
    400: error("問い合わせの誤り"),
    401: error("API キーが無効"),
    403: error("Origin が登録されていない、またはキーが停止している"),
    429: error("回数の上限を超えた"),
    502: error("250m メッシュの表を読めない"),
  };

  const STATS_DESCRIPTION = `カンマ区切りで指定する。既定は census。census: 範囲の中の人口・男女・年齢区分・世帯の人員と種類 (令和2年国勢調査の 250m メッシュを重なる面積で按分)。facilities: 範囲の中の施設の件数。meshes: 重なる 250m メッシュごとの割合と値。指定しても 1 回と数える`;

  /** 渡された範囲の大きさと形を確かめる。受けられなければその理由 */
  const areaError = (area: MultiPolygon) =>
    vertices(area) > AREA_LIMITS.vertices
      ? `area: 頂点は ${AREA_LIMITS.vertices.toLocaleString()} 個までにしてください`
      : boundingMeshes(area) > AREA_LIMITS.meshes
        ? `area: 範囲の外接矩形を 250m メッシュ ${AREA_LIMITS.meshes.toLocaleString()} 個 (約 ${Math.round((AREA_LIMITS.meshes * 0.0625) / 10) * 10}km²) までにしてください`
        : shapeError(area);

  /** 範囲の中の値を Feature にして返す */
  const statsFeature = async (
    c: AppContext,
    area: MultiPolygon,
    asked: Stat[],
    properties: { center?: { lng: number; lat: number }; radius_m?: number },
    cacheControl: string,
  ) => {
    const table = await loadStats(c.env, waitUntilOf(c)).catch(unavailable);
    const found = await statsIn(c.env, table, area, asked);
    return c.json(
      {
        type: "Feature" as const,
        geometry: area,
        properties: { ...properties, stats: found },
        source: statsSource(c.env, table, asked),
      },
      200,
      { "Content-Type": "application/geo+json", "Cache-Control": cacheControl },
    );
  };

  const Lng = z.number().min(122).max(154);
  const Lat = z.number().min(20).max(46);
  const Radius = z.number().positive().max(AREA_LIMITS.radiusM);

  const statsGetRoute = createRoute({
    method: "get",
    path: "/v1/stats",
    summary: "円の中の人口・施設",
    description: [
      `中心から半径 radius_m (${AREA_LIMITS.radiusM.toLocaleString()}m まで) の円の中の値を返す。`,
      "円は球面上で中心から 64 方位に半径だけ進んだ点を結んだ多角形。人口と世帯は到達圏の stats と同じく 250m メッシュを重なる面積で按分する。",
    ].join(""),
    request: {
      query: z.object({
        lng: z.coerce.number().pipe(Lng).openapi({ example: 139.3952 }),
        lat: z.coerce.number().pipe(Lat).openapi({ example: 35.6713 }),
        radius_m: z.coerce.number().pipe(Radius).openapi({ example: 1000 }),
        stats: statsQuery(["census"], STATS_DESCRIPTION),
      }),
    },
    responses: statsResponses,
  });

  app.openapi(statsGetRoute, async (c) => {
    const { lng, lat, radius_m, stats } = c.req.valid("query");
    return statsFeature(
      c,
      circle(lng, lat, radius_m),
      stats,
      { center: { lng, lat }, radius_m },
      "private, max-age=3600",
    );
  });

  const Position = z
    .array(z.number())
    .min(2)
    .max(3)
    .refine(([x, y]) => x >= 122 && x <= 154 && y >= 20 && y <= 46, {
      message: "経度 122〜154・緯度 20〜46 の範囲で渡してください",
    })
    .transform(([x, y]): [number, number] => [x, y]);
  const Ring = z.array(Position).min(4);
  const Geometry = z.discriminatedUnion("type", [
    z.object({ type: z.literal("Polygon"), coordinates: z.array(Ring).min(1) }),
    z.object({
      type: z.literal("MultiPolygon"),
      coordinates: z.array(z.array(Ring).min(1)).min(1),
    }),
  ]);

  const StatsPoint = z
    .object({
      id: z.string().max(200).optional().openapi({
        description: "地点を見分ける名前。応答にそのまま返す",
      }),
      lng: Lng,
      lat: Lat,
    })
    .openapi("StatsPoint");

  const IsochroneArea = z
    .object({
      mode: z.enum(["walk", "car"]).default("walk"),
      minutes: z.number().positive(),
      direction: z.enum(["in", "out"]).default("in"),
      slope: z.boolean().default(true),
      walk_speed: z.number().min(WALK_SPEED.min).max(WALK_SPEED.max).default(TILE_WALK_SPEED),
    })
    .openapi("IsochroneArea", {
      description: "到達圏の条件。中身は GET /v1/isochrone の同じ名前の引数と同じ",
    });

  const StatsRequest = z
    .object({
      area: z
        .union([Geometry, z.object({ type: z.literal("Feature"), geometry: Geometry })])
        .optional()
        .openapi({
          description:
            "GeoJSON の Polygon か MultiPolygon (Feature に包んでもよい)。各多角形の最初の環を外周、残りを穴とする。環の向きは問わない。辺が交わる多角形、重なる多角形、外周の外の穴は受けない",
        }),
      center: z.object({ lng: Lng, lat: Lat }).optional().openapi({ description: "円の中心" }),
      radius_m: Radius.optional().openapi({
        description: "円の半径 (m)。center か points と一緒に渡す",
      }),
      points: z
        .array(StatsPoint)
        .min(1)
        .max(POINTS_LIMITS.points)
        .optional()
        .openapi({
          description: `地点 (${POINTS_LIMITS.points} 地点まで)。それぞれに radius_m の円か isochrone の到達圏を取り、地点ごとの値を並べて返す`,
        }),
      isochrone: IsochroneArea.optional().openapi({
        description: "points と一緒に渡す。各地点の到達圏の条件",
      }),
      stats: z.array(z.enum(STATS)).min(1).default(["census"]).openapi({
        description:
          "census・facilities・meshes から選ぶ。既定は census。中身は GET /v1/stats・到達圏の stats と同じ。points のときは meshes を指定できない",
      }),
      geometry: z.boolean().default(false).openapi({
        description:
          "points のとき、true なら各地点の範囲を geometry に入れる。false なら geometry は null",
      }),
    })
    .openapi("StatsRequest");

  const PointsStats = z
    .object({
      type: z.literal("FeatureCollection"),
      features: z
        .array(
          z.object({
            type: z.literal("Feature"),
            geometry: z
              .object({
                type: z.literal("MultiPolygon"),
                coordinates: z.array(z.array(z.array(z.tuple([z.number(), z.number()])))),
              })
              .nullable(),
            properties: z.object({
              id: z.string().optional(),
              center: Point,
              stats: Stats,
            }),
          }),
        )
        .openapi({ description: "地点ごとの範囲と値。points と同じ順" }),
      radius_m: z.number().optional().openapi({ description: "円のとき。半径 (m)" }),
      isochrone: z
        .record(z.string(), z.unknown())
        .optional()
        .openapi({ description: "到達圏のとき。使った条件 (既定値を埋めたもの)" }),
      source: Source,
      routing_source: Source.optional().openapi({
        description: "到達圏のときだけ。到達圏の計算に使った経路タイルの出典",
      }),
    })
    .openapi("PointsStats");

  const statsPostRoute = createRoute({
    method: "post",
    path: "/v1/stats",
    summary: "多角形・円・複数地点の人口・施設",
    description: [
      "次のどれかの組で渡す。area: 多角形 (手で描いた範囲、町丁目の境界など) の中の値。center と radius_m: 円の中の値。",
      `points と radius_m か isochrone: 地点 (${POINTS_LIMITS.points} 地点まで) のそれぞれに同じ条件の円か到達圏を取り、地点ごとの値を並べた FeatureCollection を返す (候補地の比較)。どの値をどれだけ重く見るかは使う側で決める。`,
      `多角形は外接矩形が 250m メッシュ ${AREA_LIMITS.meshes.toLocaleString()} 個 (約 ${Math.round((AREA_LIMITS.meshes * 0.0625) / 10) * 10}km²) まで、頂点は ${AREA_LIMITS.vertices.toLocaleString()} 個まで。`,
      `到達圏は、地点ごとの (分数 ÷ 分数の上限)² の合計を徒歩 ${POINTS_LIMITS.walk}、車 ${POINTS_LIMITS.car} までにする (車 ${MODES.car.maxMinutes} 分なら ${POINTS_LIMITS.car} 地点、${MODES.car.maxMinutes / 2} 分なら ${POINTS_LIMITS.car * 4} 地点)。道に寄せられない地点は範囲が空で、値は 0 になる。`,
      "回数の上限は 1 回の呼び出しで 1 回と数える。",
    ].join(""),
    request: {
      body: { content: { "application/json": { schema: StatsRequest } }, required: true },
    },
    responses: {
      ...statsResponses,
      200: {
        content: { "application/geo+json": { schema: z.union([AreaFeature, PointsStats]) } },
        description:
          "area・center のときは範囲と値の Feature、points のときは地点ごとの Feature を並べた FeatureCollection",
      },
    },
  });

  /** 地点ごとに同じ条件の円か到達圏を取り、値を並べる */
  const pointsStats = async (
    c: AppContext,
    points: z.infer<typeof StatsPoint>[],
    shape: { radius_m: number } | { isochrone: z.infer<typeof IsochroneArea> },
    stats: Stat[],
    geometry: boolean,
  ) => {
    const table = await loadStats(c.env, waitUntilOf(c)).catch(unavailable);
    // 地点の周りの範囲を作って use に渡す。到達圏は範囲を作って数えるまでを枠の中で行い、格子も読んだ行も
    // 枠を返す前に手放す
    type Around = <T>(
      center: { lng: number; lat: number },
      use: (area: MultiPolygon) => Promise<T>,
    ) => Promise<T>;
    const around = async (): Promise<{ around: Around; version?: string }> => {
      if ("radius_m" in shape)
        return { around: ({ lng, lat }, use) => use(circle(lng, lat, shape.radius_m)) };
      const { mode, minutes, direction, slope, walk_speed } = shape.isochrone;
      const loaded = await load(c.env, waitUntilOf(c)).catch((e: unknown) => {
        throw new Unavailable("経路タイルを読めません", { cause: e });
      });
      const tileMinutes = minutes * scaleOf(mode, walk_speed);
      return {
        version: loaded.version,
        around: (center, use) =>
          budget(
            memoryOf(mode, tileMinutes),
            async () =>
              use(
                await isochrone(
                  loaded.network(profileOf(mode, slope), {
                    direction,
                    maxBytes: runtime.isochroneTileBytes,
                    readAhead: runtime.readAhead,
                  }),
                  {
                    center,
                    minutes: tileMinutes,
                    spacing: MODES[mode].spacing,
                    direction,
                  },
                ),
              ),
            waitUntilOf(c),
          ),
      };
    };
    const { around: aroundOf, version } = await around();
    const featureOf = ({ id, lng, lat }: z.infer<typeof StatsPoint>) =>
      aroundOf({ lng, lat }, async (polygon) => ({
        type: "Feature" as const,
        geometry: geometry ? polygon : null,
        properties: {
          ...(id !== undefined && { id }),
          center: { lng, lat },
          stats: await statsIn(c.env, table, polygon, stats),
        },
      }));
    // 地点は 1 つずつ数える。持つメモリは 1 地点分で済む
    type Feature = Awaited<ReturnType<typeof featureOf>>;
    const features = await points.reduce<Promise<Feature[]>>(
      async (done, p) => [...(await done), await featureOf(p)],
      Promise.resolve([]),
    );
    return c.json(
      {
        type: "FeatureCollection" as const,
        features,
        ...shape,
        source: statsSource(c.env, table, stats),
        ...(version !== undefined && {
          routing_source: { dataset: c.env.DATASET, version, attribution: ATTRIBUTION },
        }),
      },
      200,
      { "Content-Type": "application/geo+json", "Cache-Control": "no-store" },
    );
  };

  const COMBINATIONS =
    "area、center と radius_m、points と radius_m、points と isochrone のどれか 1 つの組で渡してください";

  app.openapi(statsPostRoute, async (c) => {
    const { area, center, radius_m, points, isochrone: iso, stats, geometry } = c.req.valid("json");
    const given = [area, center, radius_m, points, iso].map((v) => v !== undefined);
    const is = (...want: boolean[]) => want.every((w, i) => w === given[i]);
    if (area && is(true, false, false, false, false)) {
      const polygon = toMultiPolygon(area);
      const reason = areaError(polygon);
      if (reason) return bad(c, reason);
      return statsFeature(c, polygon, stats, {}, "no-store");
    }
    if (center && radius_m !== undefined && is(false, true, true, false, false))
      return statsFeature(
        c,
        circle(center.lng, center.lat, radius_m),
        stats,
        { center, radius_m },
        "no-store",
      );
    if (!points || area || center || (radius_m === undefined) === (iso === undefined))
      return bad(c, COMBINATIONS);
    if (stats.includes("meshes"))
      return bad(
        c,
        "stats: points のときは meshes を指定できません。地図に塗るときは地点ごとに呼んでください",
      );
    if (radius_m !== undefined) return pointsStats(c, points, { radius_m }, stats, geometry);
    if (!iso) return bad(c, COMBINATIONS);
    const scale = scaleOf(iso.mode, iso.walk_speed);
    const { maxMinutes } = MODES[iso.mode];
    if (iso.minutes * scale > maxMinutes)
      return bad(
        c,
        `isochrone.minutes: ${iso.mode} は ${Math.floor((maxMinutes / scale) * 10) / 10} 分までです`,
      );
    const share = ((iso.minutes * scale) / maxMinutes) ** 2;
    if (points.length * share > POINTS_LIMITS[iso.mode])
      return bad(
        c,
        `points: ${iso.mode} ${iso.minutes} 分の到達圏は ${Math.floor(POINTS_LIMITS[iso.mode] / share)} 地点までにしてください`,
      );
    return pointsStats(c, points, { isochrone: iso }, stats, geometry);
  });

  const Threshold = z
    .object({
      type: z.literal("Feature"),
      geometry: z
        .object({
          type: z.literal("MultiPolygon"),
          coordinates: z.array(z.array(z.array(z.tuple([z.number(), z.number()])))),
        })
        .openapi({ description: "見つけた分数の到達圏か、半径の円" }),
      properties: z.object({
        mode: z.enum(["walk", "car", "circle"]),
        target: z.string(),
        value: z.number(),
        reached: z.boolean().openapi({
          description:
            "上限の分数・半径までに目標に届いたか。届かなければ minutes・radius_m は上限で、stats はその範囲の値",
        }),
        minutes: z.number().int().optional().openapi({
          description: "walk・car のとき。target が value 以上になる最小の分数 (1 分刻み)",
        }),
        radius_m: z
          .number()
          .int()
          .optional()
          .openapi({
            description: `circle のとき。target が value 以上になる最小の半径 (${RADIUS_STEP}m 刻み)`,
          }),
        direction: z.enum(["in", "out"]).optional(),
        slope: z.boolean().optional(),
        walk_speed: z.number().optional(),
        stats: Stats,
      }),
      source: Source,
    })
    .openapi("Threshold");

  const thresholdRoute = createRoute({
    method: "get",
    path: "/v1/threshold",
    summary: "限界値商圏",
    description: [
      "地点の周りの人口などが目標の値に届く、最小の分数 (到達圏) か半径 (円) を返す。",
      "値は stats の census と同じく 250m メッシュを重なる面積で按分した合計で、範囲を広げても減らない。",
      `徒歩・車は 1 分刻みで、上限は到達圏と同じ (徒歩 ${MODES.walk.maxMinutes} 分、車 ${MODES.car.maxMinutes} 分)。円は ${RADIUS_STEP}m 刻みで ${AREA_LIMITS.radiusM.toLocaleString()}m まで。`,
      "到達圏の分数は、上限の分数で 1 回探索した結果から輪郭を引き直して比べるので、同じ分数の /v1/isochrone と格子の間隔ほどずれることがある。",
      "回数の上限は 1 回の呼び出しで 1 回と数える。",
    ].join(""),
    request: {
      query: z.object({
        lng: z.coerce.number().pipe(Lng).openapi({ example: 139.3952 }),
        lat: z.coerce.number().pipe(Lat).openapi({ example: 35.6713 }),
        target: z.enum(CENSUS_KEYS).default("population").openapi({
          description:
            "目標にする census の値の名前 (population・households・population_65_over など)。既定は population",
        }),
        value: z.coerce.number().positive().openapi({ example: 30000, description: "目標の値" }),
        mode: z.enum(["walk", "car", "circle"]).default("walk").openapi({
          description: "walk・car: 到達圏の分数を探す。circle: 円の半径を探す",
        }),
        direction: z
          .enum(["in", "out"])
          .default("in")
          .openapi({ description: "walk・car のとき。到達圏と同じ" }),
        slope: z
          .enum(["true", "false"])
          .default("true")
          .transform((v) => v === "true")
          .openapi({ type: "boolean", description: "walk のとき。false なら坂を入れない" }),
        walk_speed: z.coerce
          .number()
          .min(WALK_SPEED.min)
          .max(WALK_SPEED.max)
          .default(TILE_WALK_SPEED)
          .openapi({ description: "walk のとき。平らな道の分速 (m)" }),
        stats: statsQuery(
          [],
          "census のほかに返すもの (facilities・meshes) をカンマ区切りで指定する。census は必ず返す",
        ),
      }),
    },
    responses: {
      200: {
        content: { "application/geo+json": { schema: Threshold } },
        description: "目標に届く範囲",
      },
      400: error("問い合わせの誤り"),
      401: error("API キーが無効"),
      403: error("Origin が登録されていない、またはキーが停止している"),
      429: error("回数の上限を超えた"),
      502: error("経路タイルか 250m メッシュの表を読めない"),
    },
  });

  app.openapi(thresholdRoute, async (c) => {
    const { lng, lat, target, value, mode, direction, slope, walk_speed, stats } =
      c.req.valid("query");
    const asked: Stat[] = ["census", ...stats.filter((s) => s !== "census")];
    const table = await loadStats(c.env, waitUntilOf(c)).catch(unavailable);
    // 段 (分か、半径の刻み) を 1 つずつ広げて、値が value に届く最小の段を探す。from までは届かないと分かっている。
    // 見つかった段 (届かなければ max) の範囲と stats を返し、last でなく届かなければ undefined。
    // 読んだ行は段の探索の中だけで覚えておき、探索が終われば手放す
    type Found = {
      area: MultiPolygon;
      step?: number;
      max: number;
      stats: Awaited<ReturnType<typeof statsIn>>;
    };
    const search = async (
      max: number,
      areaAt: (step: number) => MultiPolygon,
      from: number,
      last: boolean,
    ): Promise<Found | undefined> => {
      const rowsOf = cachedRows(table);
      const valueAt = async (step: number) => {
        const shares = meshShares(areaAt(step), 250);
        const rows = await rowsOf(shares.map((s) => s.code)).catch(unavailable);
        return censusOf(shares, rows)[target];
      };
      const step = await firstReaching(max, value, valueAt, from);
      if (step === undefined && !last) return undefined;
      const area = areaAt(step ?? max);
      return { area, step, max, stats: await statsIn(c.env, table, area, asked, rowsOf) };
    };
    // 到達圏は、まず上限の 1/4 の分数まで探索し、そこで届かなければ上限まで探索し直す。目標の多くは短い分数で
    // 届くので、上限まで探索する手間 (時間は分数の 2 乗ほど) を省ける。探索した格子と読んだ行は、段の探索と
    // stats を数え終わるまで枠の中で持ち、枠を返す前に手放す
    const isochroneStage = async (
      travel: "walk" | "car",
      searchMinutes: number,
      from: number,
      last: boolean,
    ): Promise<Found | undefined> => {
      const scale = scaleOf(travel, walk_speed);
      const loaded = await load(c.env, waitUntilOf(c)).catch((e: unknown) => {
        throw new Unavailable("経路タイルを読めません", { cause: e });
      });
      return budget(
        memoryOf(travel, searchMinutes),
        async () => {
          const drawAt = await isochroneLevels(
            loaded.network(profileOf(travel, slope), {
              direction,
              maxBytes: runtime.isochroneTileBytes,
              readAhead: runtime.readAhead,
            }),
            {
              center: { lng, lat },
              minutes: searchMinutes,
              spacing: MODES[travel].spacing,
              direction,
            },
          );
          return search(
            Math.floor(searchMinutes / scale),
            (step) => drawAt(step * scale),
            from,
            last,
          );
        },
        waitUntilOf(c),
      );
    };
    const run = async (): Promise<Found | undefined> => {
      if (mode === "circle")
        return search(
          AREA_LIMITS.radiusM / RADIUS_STEP,
          (step) => circle(lng, lat, step * RADIUS_STEP),
          0,
          true,
        );
      const maxMinutes = MODES[mode].maxMinutes;
      const first = await isochroneStage(mode, maxMinutes / 4, 0, false);
      // 1 段目の上限までは届かないと分かっているので、2 段目はその先から探す
      return (
        first ??
        isochroneStage(
          mode,
          maxMinutes,
          Math.floor(maxMinutes / 4 / scaleOf(mode, walk_speed)),
          true,
        )
      );
    };
    const result = await run();
    // 最後の段 (last) は届かなくても範囲を返すので、ここには来ない
    if (!result) throw new Error("範囲を決められませんでした");
    const { area, step, max, stats: found } = result;
    return c.json(
      {
        type: "Feature" as const,
        geometry: area,
        properties: {
          mode,
          target,
          value,
          reached: step !== undefined,
          ...(mode === "circle"
            ? { radius_m: (step ?? max) * RADIUS_STEP }
            : { minutes: step ?? max, direction }),
          ...(mode === "walk" && { slope, walk_speed }),
          stats: found,
        },
        source: statsSource(c.env, table, asked),
      },
      200,
      { "Content-Type": "application/geo+json", "Cache-Control": "private, max-age=3600" },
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
        "- `GET /v1/stats`・`POST /v1/stats`: 円や渡した多角形の中の人口・世帯・施設を返す",
        "- `GET /v1/threshold`: 人口などが目標に届く到達圏の分数か円の半径を返す (限界値商圏)",
        "計算は npm の `@queria-io/routes` と同じで、同じ経路タイルを読めばブラウザでも同じ結果になる。",
        `分数の上限は、到達圏が徒歩 ${MODES.walk.maxMinutes} 分・車 ${MODES.car.maxMinutes} 分、経路と所要時間が徒歩 ${MODES.walk.pathMinutes} 分・車 ${MODES.car.pathMinutes} 分。有料プランのキーなら、これを超える呼び出しも ${LONG_MINUTES} 分まで同じ呼び方で受け、Cloudflare Containers で計算して返す (止まっているコンテナを起こすときは 1 分ほど余計にかかる)。無料のキーでは 403 (\`plan_required\`) を返す。`,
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
  app.all("/v1/stats", (c) => {
    c.header("Allow", "GET, POST");
    return fail(c, "method_not_allowed", "GET か POST で呼んでください");
  });
  app.all("/v1/threshold", (c) => {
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

export default makeApp(fromQueria, statsFromQueria);
