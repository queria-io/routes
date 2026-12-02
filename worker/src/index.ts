// 到達圏と所要時間の API。地点から徒歩・車で何分で行けるか (来られるか) の範囲を GeoJSON で返し (/v1/isochrone)、
// 地点から地点への所要時間をまとめて返す (/v1/matrix) (README.md)。
// 計算は @queria-io/routing で、ブラウザで計算するときと同じコード。この Worker は入口として、キーの照合と
// 経路タイルの読み先だけを持つ。応答は Queria の API で共通の形 (snake_case・source・{"error":{"code","message"}})
import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import { isochrone, matrix, meshShares } from "@queria-io/routing";
import type { Context } from "hono";
import { cors } from "hono/cors";
import { HTTPException } from "hono/http-exception";

import { memoryBudget } from "./budget";
import { checkKey, type KeyService } from "./keys";
import { fromDataset, type Loaded, Unavailable } from "./source";
import {
  CENSUS_COLUMNS,
  censusOf,
  edgeMeshes,
  FACILITY_COLUMNS,
  facilitiesOf,
  fromMeshDataset,
  type MeshTable,
  meshValuesOf,
} from "./stats";

export type Env = {
  /** 経路タイルのデータセット (handle/name)。data.queria.io/datasets/<DATASET>/ から読む */
  DATASET: string;
  /** stats の 250m メッシュのデータセット (handle/name)。profile.mesh_250m と profile.mesh_250m_facility を読む (src/stats.ts) */
  STATS_DATASET: string;
  /** data.queria.io (Queria の data-gateway)。無ければふつうの fetch で読む */
  DATA_GATEWAY?: Fetcher;
  /** API キーの照合と回数の上限 (src/keys.ts)。無ければ照合しない (テスト・手元) */
  KEYS?: KeyService;
};

const API_VERSION = "0.1.0";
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

/**
 * 移動手段ごとの分数の上限と、到達圏を塗るマスの大きさ (度)。車は範囲が広いのでマスを粗くする。
 * mb は上限の分数で計算するときに持つ経路タイルのメモリ。東京都心 (新宿駅) で測った値 (README.md の「API」の表)
 */
export const MODES = {
  walk: { maxMinutes: 60, spacing: 30, mb: 20 },
  car: { maxMinutes: 30, spacing: 50, mb: 80 },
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

/**
 * 所要時間で、次の探索のために持っておく経路タイルの量 (節点と移動手段のアーカイブそれぞれ)。車 30 分の探索は
 * それだけで 60MB ほど持つので、足して isolate の 128MB に収まる量にする
 */
const MATRIX_TILE_BYTES = 24e6;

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

const round = (x: number, digits: number) => Math.round(x * 10 ** digits) / 10 ** digits;

const fail = (c: Context, code: ErrorCode, message: string) =>
  c.json({ error: { code, message } }, STATUS[code], { "Cache-Control": "no-store" });

/** 経路タイルを読む。テストでは手元の道路網を渡す */
export type Load = (env: Env, waitUntil?: (p: Promise<unknown>) => void) => Promise<Loaded>;

/** stats のメッシュの表を読む。テストでは手元の行を渡す */
export type LoadStats = (env: Env, waitUntil?: (p: Promise<unknown>) => void) => Promise<MeshTable>;

const openedStats = new Map<string, ReturnType<typeof fromMeshDataset>>();
const statsFromQueria: LoadStats = ({ STATS_DATASET, DATA_GATEWAY: gateway }, waitUntil) => {
  const open =
    openedStats.get(STATS_DATASET) ??
    fromMeshDataset(STATS_DATASET, {
      fetch: gateway ? (input, init) => gateway.fetch(input, init) : fetch,
    });
  openedStats.set(STATS_DATASET, open);
  return open(waitUntil);
};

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

export const makeApp = (load: Load, loadStats: LoadStats = statsFromQueria) => {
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
  };
  app.use("/v1/*", async (c, next) => {
    if (!ACCEPTED[c.req.path]?.includes(c.req.method)) return next();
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
            "到達圏。道の所要時間を spacing_m 間隔の格子に置き、道から 60m までは徒歩 (徒歩は walk_speed、車は分速 80m) で広げて、時間内の範囲の輪郭を引いた形。外周は反時計回り、穴は時計回り (RFC 7946)。道が無く届かないときは空の MultiPolygon",
        }),
      properties: z.object({
        mode: z.enum(["walk", "car"]),
        minutes: z.number(),
        direction: z.enum(["in", "out"]),
        slope: z.boolean().optional().openapi({ description: "徒歩だけ。坂を入れたか" }),
        walk_speed: z.number().optional().openapi({ description: "徒歩だけ。平らな道の分速 (m)" }),
        stats: z
          .object({
            census: z
              .object({
                ...Object.fromEntries(
                  CENSUS_COLUMNS.map((c) => [c.replace(/^census_/, ""), z.number().int()]),
                ),
                meshes: z
                  .number()
                  .int()
                  .openapi({ description: "到達圏が重なる、人口か世帯のある 250m メッシュの数" }),
                source: z.lazy(() => Source),
              })
              .optional()
              .openapi({
                description:
                  "令和2年国勢調査の 250m メッシュ統計を、到達圏が重なる面積の割合で按分した合計 (メッシュの中では一様に住むと仮定)。年齢・世帯の種類・外国人の内訳は秘匿のメッシュを含まないので、合計が population・households に届かないことがある。年齢は 0〜14 歳・15〜64 歳・65 歳以上・75 歳以上・85 歳以上・95 歳以上 (65 歳以上は 75 歳以上を含む) で、それぞれ男女別の値がある",
              }),
            facilities: z
              .object({
                ...Object.fromEntries(FACILITY_COLUMNS.map((c) => [c, z.number().int()])),
                meshes: z
                  .number()
                  .int()
                  .openapi({ description: "到達圏が重なる、施設の件数のある 250m メッシュの数" }),
                source: z.lazy(() => Source),
              })
              .optional()
              .openapi({
                description:
                  "到達圏の中の Overture Maps の施設の件数。到達圏に丸ごと入る 250m メッシュはメッシュの件数を足し、端のメッシュは施設の位置が到達圏に入るかで数える。facility_count は全体、ほかは飲食・食料品・買い物・医療・教育",
              }),
            meshes: z
              .array(
                z.object({
                  mesh_code: z.string(),
                  share: z
                    .number()
                    .openapi({ description: "メッシュのうち到達圏が覆う面積の割合 (0〜1)" }),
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
                  "到達圏が重なる 250m メッシュごとの割合と、按分する前のメッシュの値 (人口・世帯・施設の件数) とパーセンタイル。地図に塗るときに使う。行の無いメッシュは値が null",
              }),
          })
          .optional()
          .openapi({ description: "stats を指定したときだけ返す" }),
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
      `分数の上限は徒歩が ${MODES.walk.maxMinutes} 分、車が ${MODES.car.maxMinutes} 分。`,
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
      403: error("Origin が登録されていない、またはキーが停止している"),
      429: error("回数の上限を超えた"),
      502: error("経路タイルか 250m メッシュの表を読めない"),
    },
  });

  /** 到達圏が重なる 250m メッシュの値を按分して合計する (施設は端のメッシュの点を数える)。指定された stats だけを返す */
  const statsIn = async (
    env: Env,
    area: Parameters<typeof meshShares>[0],
    asked: Stat[],
    waitUntil?: (p: Promise<unknown>) => void,
  ) => {
    const unavailable = (e: unknown) => {
      throw new Unavailable("250m メッシュの表を読めません", { cause: e });
    };
    const table = await loadStats(env, waitUntil).catch(unavailable);
    const shares = meshShares(area, 250);
    const [rows, points] = await Promise.all([
      table.rows(
        shares.map((s) => s.code),
        asked.includes("meshes"),
      ),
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

  app.openapi(isochroneRoute, async (c) => {
    const { lng, lat, minutes, mode, direction, stats, slope, walk_speed } = c.req.valid("query");
    const { maxMinutes, spacing } = MODES[mode];
    // 経路タイルの上での分数。上限もこれで見る
    const tileMinutes = minutes * scaleOf(mode, walk_speed);
    if (tileMinutes > maxMinutes) {
      const message = `minutes: ${mode} は ${Math.floor((maxMinutes / scaleOf(mode, walk_speed)) * 10) / 10} 分までです`;
      return c.json({ error: { code: "invalid_request", message } }, 400, {
        "Cache-Control": "no-store",
      });
    }
    const loaded = await load(c.env, waitUntilOf(c)).catch((e: unknown) => {
      throw new Unavailable("経路タイルを読めません", { cause: e });
    });
    const compute = () =>
      isochrone(loaded.network(profileOf(mode, slope)), {
        center: { lng, lat },
        minutes: tileMinutes,
        spacing,
        direction,
      });
    const geometry = await budget(memoryOf(mode, tileMinutes), compute, waitUntilOf(c));
    const found = stats.length ? await statsIn(c.env, geometry, stats, waitUntilOf(c)) : undefined;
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
      distance_m: z.number().openapi({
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
          description: `これより遠い組は null にする。小さくすると速く返る。既定と上限は到達圏と同じ (徒歩 ${MODES.walk.maxMinutes} 分、車 ${MODES.car.maxMinutes} 分)`,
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
      "出発地から目的地への道のりの所要時間を、すべての組についてまとめて返す (物件から最寄り駅まで徒歩何分、店舗から競合店まで車で何分など)。",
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
      403: error("Origin が登録されていない、またはキーが停止している"),
      429: error("回数の上限を超えた"),
      502: error("経路タイルを読めない"),
    },
  });

  app.openapi(matrixRoute, async (c) => {
    const { sources, targets, mode, max_minutes, slope, walk_speed } = c.req.valid("json");
    const scale = scaleOf(mode, walk_speed);
    const maxMinutes = Math.floor((MODES[mode].maxMinutes / scale) * 10) / 10;
    const limit = MATRIX_LIMITS[mode];
    const bad = (message: string) =>
      c.json({ error: { code: "invalid_request", message } }, 400, { "Cache-Control": "no-store" });
    if (max_minutes !== undefined && max_minutes > maxMinutes)
      return bad(`max_minutes: ${mode} は ${maxMinutes} 分までです`);
    const max = max_minutes ?? maxMinutes;
    const fewer = Math.min(sources.length, targets.length);
    if (fewer * max * scale > limit.budget)
      return bad(
        `sources・targets: ${mode} は少ない側の地点数 × max_minutes を ${Math.floor(limit.budget / scale)} までにしてください (いまは ${fewer} × ${max})`,
      );
    if (Math.max(sources.length, targets.length) > limit.points)
      return bad(`sources・targets: ${limit.points} 地点までにしてください`);
    const loaded = await load(c.env, waitUntilOf(c)).catch((e: unknown) => {
      throw new Unavailable("経路タイルを読めません", { cause: e });
    });
    // 所要時間は探索を何度も行い、読んだタイルも持つので、どの移動手段も枠を全部取って isolate の中で 1 つずつ計算する
    const m = await budget(
      BUDGET_MB,
      () =>
        matrix(loaded.network(profileOf(mode, slope), { maxBytes: MATRIX_TILE_BYTES }), {
          sources,
          targets,
          maxMinutes: max * scale,
        }),
      waitUntilOf(c),
    );
    const snapped = (p: (typeof m.sources)[number]) =>
      p ? { lng: round(p.lng, 6), lat: round(p.lat, 6), distance_m: Math.round(p.distance) } : null;
    return c.json(
      {
        mode,
        max_minutes: max,
        ...(mode === "walk" && { slope, walk_speed }),
        minutes: m.minutes.map((row) => row.map((t) => (t === null ? null : round(t / scale, 1)))),
        sources: m.sources.map(snapped),
        targets: m.targets.map(snapped),
        source: { dataset: c.env.DATASET, version: loaded.version, attribution: ATTRIBUTION },
      },
      200,
      { "Cache-Control": "no-store" },
    );
  });

  app.doc31("/openapi.json", {
    openapi: "3.1.0",
    security: [{ ApiKeyQuery: [] }, { ApiKeyBearer: [] }, {}],
    info: {
      title: "Queria Routing",
      version: API_VERSION,
      description: [
        "道路網から到達圏 (地点から徒歩・車で何分で行けるかの範囲) と地点間の所要時間を計算する API。",
        "- `GET /v1/isochrone`: 到達圏を GeoJSON で返す",
        "- `POST /v1/matrix`: 出発地から目的地への所要時間をまとめて返す",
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
  app.all("/v1/matrix", (c) => {
    c.header("Allow", "POST");
    return fail(c, "method_not_allowed", "POST で呼んでください");
  });
  app.notFound((c) => fail(c, "not_found", "見つかりません"));
  return app;
};

export default makeApp(fromQueria, statsFromQueria);
