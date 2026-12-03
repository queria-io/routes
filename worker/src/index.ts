// 到達圏と所要時間の API。地点から徒歩・車で何分で行けるか (来られるか) の範囲を GeoJSON で返し (/v1/isochrone)、
// 地点から地点への所要時間をまとめて返す (/v1/matrix) (README.md)。円や渡された多角形の中の人口・世帯・施設を返し
// (/v1/stats)、人口などが目標に届く分数か半径を探す (/v1/threshold)。
// 計算は @queria-io/routing で、ブラウザで計算するときと同じコード。この Worker は入口として、キーの照合と
// 経路タイルの読み先だけを持つ。応答は Queria の API で共通の形 (snake_case・source・{"error":{"code","message"}})
import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import {
  type Cell,
  isochrone,
  isochroneLevels,
  matrix,
  meshShares,
  type MultiPolygon,
} from "@queria-io/routing";
import type { Context } from "hono";
import { cors } from "hono/cors";
import { HTTPException } from "hono/http-exception";

import { boundingMeshes, cellOfCode, circle, meshSquares, toMultiPolygon, vertices } from "./area";
import { memoryBudget } from "./budget";
import {
  catchmentCodes,
  cellsInside,
  cellsWithin,
  DEMANDS,
  fromSaturationDataset,
  type LoadSaturation,
  rankSaturation,
} from "./saturation";
import { checkKey, type KeyService } from "./keys";
import { fromDataset, type Loaded, Unavailable } from "./source";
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

const API_VERSION = "0.2.0";
const RATE_LIMIT =
  "無料のキーは 1 分に 300 回・1 日 5 万回、Pro のキーは 1 分に 3,000 回、キーなしは IP アドレスごとに 1 分に 10 回・1 日 100 回まで";
const ATTRIBUTION = ["© OpenStreetMap contributors", "出典: 国土地理院 (標高タイル)"];
const CENSUS_ATTRIBUTION = [
  "出典: 政府統計の総合窓口 (e-Stat)、総務省統計局「令和2年国勢調査」250m メッシュ統計",
];
const FACILITY_ATTRIBUTION = [
  "出典: Queria の poi (自治体の営業許可の台帳・公的な施設一覧・AllThePlaces を突き合わせたもの)",
  "© Overture Maps Foundation",
  "© OpenStreetMap contributors",
];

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
/** 限界値商圏で半径を広げる刻み (m) */
const RADIUS_STEP = 50;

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

const openedSaturation = new Map<string, LoadSaturation>();
const saturationFromQueria = ({ STATS_DATASET, DATA_GATEWAY: gateway }: Env): LoadSaturation => {
  const open =
    openedSaturation.get(STATS_DATASET) ??
    fromSaturationDataset(STATS_DATASET, {
      fetch: gateway ? (input, init) => gateway.fetch(input, init) : fetch,
    });
  openedSaturation.set(STATS_DATASET, open);
  return open;
};

/** /v1/saturation の範囲と商圏の半径 (m) の上限。読む範囲は半径の和の円で、東京都心で 1 回 数秒に収まるように決めた */
/**
 * /v1/saturation の上限。並べるメッシュは 4,000 個 (約 250km²)、商圏の半径は 3,000m まで。読む範囲は並べるメッシュの商圏を
 * 合わせた範囲で、東京都心の飲食店でも isolate のメモリに収まるように決めた (README.md)
 */
export const SATURATION_LIMITS = {
  radius: 5000,
  catchment: 3000,
  limit: 500,
  meshes: 4000,
  industries: 10,
} as const;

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

export const makeApp = (
  load: Load,
  loadStats: LoadStats = statsFromQueria,
  loadSaturation: (env: Env) => LoadSaturation = saturationFromQueria,
) => {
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
    "/v1/stats": ["GET", "HEAD", "POST"],
    "/v1/threshold": ["GET", "HEAD"],
    "/v1/saturation": ["GET", "HEAD", "POST"],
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
            "範囲の中の閉店を除いた店舗・施設の件数 (Queria の poi)。範囲に丸ごと入る 250m メッシュはメッシュの件数を足し、端のメッシュは施設の位置が範囲に入るかで数える。facility_count は全体、ほかは飲食・食料品・買い物・医療・教育",
        }),
      meshes: z
        .array(
          z.object({
            mesh_code: z.string(),
            share: z.number().openapi({ description: "メッシュのうち範囲が覆う面積の割合 (0〜1)" }),
            population: z.number().int().nullable(),
            households: z.number().int().nullable(),
            facilities: z.number().int().nullable(),
          }),
        )
        .optional()
        .openapi({
          description:
            "範囲が重なる 250m メッシュごとの割合と、按分する前のメッシュの値 (人口・世帯・施設の件数)。地図に塗るときに使う。行の無いメッシュは値が null",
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
      ...(asked.includes("facilities") ? FACILITY_ATTRIBUTION : []),
    ],
  });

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
        city_code: z.string().optional().openapi({
          description:
            "市区町村のときだけ。geometry はその市区町村の 250m メッシュの四角を並べた MultiPolygon",
        }),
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
    404: error("市区町村が見つからない"),
    429: error("回数の上限を超えた"),
    502: error("250m メッシュの表を読めない"),
  };

  const STATS_DESCRIPTION = `カンマ区切りで指定する。既定は census。census: 範囲の中の人口・男女・年齢区分・世帯の人員と種類 (令和2年国勢調査の 250m メッシュを重なる面積で按分)。facilities: 範囲の中の施設の件数。meshes: 重なる 250m メッシュごとの割合と値。指定しても 1 回と数える`;

  /** 範囲の大きさを確かめる。上限を超えていればその理由 */
  const tooLarge = (area: MultiPolygon) =>
    vertices(area) > AREA_LIMITS.vertices
      ? `area: 頂点は ${AREA_LIMITS.vertices.toLocaleString()} 個までにしてください`
      : boundingMeshes(area) > AREA_LIMITS.meshes
        ? `area: 範囲の外接矩形を 250m メッシュ ${AREA_LIMITS.meshes.toLocaleString()} 個 (約 ${Math.round((AREA_LIMITS.meshes * 0.0625) / 10) * 10}km²) までにしてください`
        : undefined;

  /** 範囲の中の値を Feature にして返す */
  const statsFeature = async (
    c: Context<{ Bindings: Env }>,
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
    z.object({ type: z.literal("MultiPolygon"), coordinates: z.array(z.array(Ring).min(1)) }),
  ]);

  /** 範囲。POST /v1/stats と POST /v1/saturation で同じ形で受ける */
  const AreaRequest = z.object({
    area: z
      .union([Geometry, z.object({ type: z.literal("Feature"), geometry: Geometry })])
      .optional()
      .openapi({
        description:
          "GeoJSON の Polygon か MultiPolygon (Feature に包んでもよい。到達圏の応答もそのまま渡せる)。各多角形の最初の環を外周、残りを穴とする。環の向きは問わない",
      }),
    center: z.object({ lng: Lng, lat: Lat }).optional().openapi({ description: "円の中心" }),
    radius_m: Radius.optional().openapi({ description: "円の半径 (m)" }),
    city_code: z
      .string()
      .regex(/^\d{5}$/, "5 桁の市区町村コードで指定してください")
      .optional()
      .openapi({
        example: "13212",
        description:
          "市区町村コード (5 桁の標準地域コード)。中心がその市区町村の町丁目に入る 250m メッシュを範囲にする (境にかかるメッシュは中心のある側にまるごと入れる)。政令指定都市と特別区部 (13100) は区のメッシュを合わせた範囲",
      }),
  });

  const StatsRequest = AreaRequest.extend({
    stats: z.array(z.enum(STATS)).min(1).default(["census"]).openapi({
      description:
        "census・facilities・meshes から選ぶ。既定は census。中身は GET /v1/stats・到達圏の stats と同じ",
    }),
  }).openapi("StatsRequest");

  type AreaFound =
    | {
        polygon: MultiPolygon;
        /** 市区町村のときのメッシュ */
        cells?: Cell[];
        properties: {
          center?: { lng: number; lat: number };
          radius_m?: number;
          city_code?: string;
        };
      }
    | { error: string; notFound?: boolean };

  /** 渡された範囲 (多角形・円・市区町村のどれか 1 つ) を MultiPolygon にする */
  const areaOf = async (
    env: Env,
    { area, center, radius_m, city_code }: z.infer<typeof AreaRequest>,
    waitUntil?: (p: Promise<unknown>) => void,
  ): Promise<AreaFound> => {
    const given = [
      area !== undefined,
      center !== undefined || radius_m !== undefined,
      city_code !== undefined,
    ];
    if (given.filter(Boolean).length !== 1 || (given[1] && (!center || radius_m === undefined)))
      return { error: "area、center と radius_m、city_code のどれか 1 つを渡してください" };
    if (center && radius_m !== undefined)
      return {
        polygon: circle(center.lng, center.lat, radius_m),
        properties: { center, radius_m },
      };
    if (area) {
      const polygon = toMultiPolygon(area);
      const reason = tooLarge(polygon);
      return reason ? { error: reason } : { polygon, properties: {} };
    }
    const table = await loadStats(env, waitUntil).catch(unavailable);
    if (!table.cityMeshes) throw new Unavailable("市区町村のメッシュの表を読めません");
    const codes = await table.cityMeshes(city_code!).catch(unavailable);
    if (!codes.length)
      return { error: `city_code: ${city_code} の 250m メッシュはありません`, notFound: true };
    if (codes.length > AREA_LIMITS.meshes)
      return {
        error: `city_code: 250m メッシュ ${AREA_LIMITS.meshes.toLocaleString()} 個までの市区町村にしてください (${city_code} は ${codes.length.toLocaleString()} 個)`,
      };
    return {
      polygon: meshSquares(codes),
      cells: codes.map(cellOfCode),
      properties: { city_code: city_code! },
    };
  };

  const statsPostRoute = createRoute({
    method: "post",
    path: "/v1/stats",
    summary: "多角形・円・市区町村の中の人口・施設",
    description: [
      "area に渡した多角形 (手で描いた範囲、到達圏の geometry など)、center と radius_m の円、city_code の市区町村のどれか 1 つの中の値を返す。",
      "市区町村は、中心がその市区町村に入る 250m メッシュを丸ごと数える (按分しない)。人口は公表値と 1% ほど違うことがある。",
      `多角形は外接矩形が 250m メッシュ ${AREA_LIMITS.meshes.toLocaleString()} 個 (約 ${Math.round((AREA_LIMITS.meshes * 0.0625) / 10) * 10}km²) まで、頂点は ${AREA_LIMITS.vertices.toLocaleString()} 個まで。`,
      "回数の上限は 1 回の呼び出しで 1 回と数える。",
    ].join(""),
    request: {
      body: { content: { "application/json": { schema: StatsRequest } }, required: true },
    },
    responses: statsResponses,
  });

  app.openapi(statsPostRoute, async (c) => {
    const { stats, ...input } = c.req.valid("json");
    const found = await areaOf(c.env, input, waitUntilOf(c));
    if ("error" in found)
      return found.notFound
        ? c.json({ error: { code: "not_found" as const, message: found.error } }, 404, {
            "Cache-Control": "no-store",
          })
        : bad(c, found.error);
    return statsFeature(c, found.polygon, stats, found.properties, "no-store");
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
    const rowsOf = cachedRows(table);
    // 段 (分か、半径の刻み) ごとの範囲。円は計算がいらず、到達圏は searchMinutes 分まで 1 回探索して輪郭だけ引き直す
    type Levels = { max: number; areaAt: (step: number) => MultiPolygon };
    const levels = async (searchMinutes: number): Promise<Levels> => {
      if (mode === "circle")
        return {
          max: AREA_LIMITS.radiusM / RADIUS_STEP,
          areaAt: (step) => circle(lng, lat, step * RADIUS_STEP),
        };
      const scale = scaleOf(mode, walk_speed);
      const loaded = await load(c.env, waitUntilOf(c)).catch((e: unknown) => {
        throw new Unavailable("経路タイルを読めません", { cause: e });
      });
      const drawAt = await budget(
        memoryOf(mode, searchMinutes),
        () =>
          isochroneLevels(loaded.network(profileOf(mode, slope)), {
            center: { lng, lat },
            minutes: searchMinutes,
            spacing: MODES[mode].spacing,
            direction,
          }),
        waitUntilOf(c),
      );
      return { max: Math.floor(searchMinutes / scale), areaAt: (step) => drawAt(step * scale) };
    };
    const valueAt = (areaAt: Levels["areaAt"]) => async (step: number) => {
      const shares = meshShares(areaAt(step), 250);
      const rows = await rowsOf(shares.map((s) => s.code)).catch(unavailable);
      return censusOf(shares, rows)[target];
    };
    // 到達圏は、まず上限の 1/4 の分数まで探索し、そこで届かなければ上限まで探索し直す。目標の多くは短い分数で
    // 届くので、上限まで探索する手間 (時間は分数の 2 乗ほど) を省ける
    const maxMinutes = mode === "circle" ? 0 : MODES[mode].maxMinutes;
    const stages = mode === "circle" ? [0] : [maxMinutes / 4, maxMinutes];
    const run = async ([first, ...rest]: number[]): Promise<Levels & { step?: number }> => {
      const found = await levels(first);
      const step = await firstReaching(found.max, value, valueAt(found.areaAt));
      return step !== undefined || !rest.length ? { ...found, step } : run(rest);
    };
    const { max, areaAt, step } = await run(stages);
    const area = areaAt(step ?? max);
    const found = await statsIn(c.env, table, area, asked, rowsOf);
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

  const SaturationMesh = z
    .object({
      rank: z.number().int(),
      mesh_code: z
        .string()
        .openapi({ description: "250m メッシュ (4 分の 1 地域メッシュ) のコード (10 桁)" }),
      lng: z.number().openapi({ description: "メッシュの中心の経度" }),
      lat: z.number().openapi({ description: "メッシュの中心の緯度" }),
      demand: z.number().int().openapi({
        description: "メッシュの中心から catchment_m 以内に中心がある 250m メッシュの需要の合計",
      }),
      stores: z
        .number()
        .int()
        .openapi({ description: "メッシュの中心から catchment_m 以内にある、業種の店の数" }),
      per_store: z
        .number()
        .int()
        .nullable()
        .openapi({ description: "1 店あたりの需要 (demand ÷ stores)。店が無ければ null" }),
      per_store_after_entry: z.number().int().openapi({
        description:
          "もう 1 店出したときの 1 店あたりの需要 (demand ÷ (stores + 1))。この値の大きい順に並べる",
      }),
      national_ratio: z.number().nullable().openapi({
        description:
          "per_store_after_entry ÷ 全国の 1 店あたりの需要 (national.per_store)。1 より大きいほど全国より店が少ない",
      }),
    })
    .openapi("SaturationMesh");

  const Saturation = z
    .object({
      industries: z
        .array(z.object({ code: z.string(), name: z.string() }))
        .openapi({ description: "数えた業種。店は合わせて 1 つの競合として数える" }),
      demand: z.enum(DEMANDS),
      center: z.object({ lng: z.number(), lat: z.number() }).optional(),
      radius_m: z.number().optional(),
      city_code: z.string().optional(),
      catchment_m: z.number().int(),
      min_demand: z.number().int(),
      national: z
        .object({
          demand: z.number().int().openapi({ description: "全国の需要の合計" }),
          stores: z.number().int().openapi({ description: "全国の業種の店の数 (業種の合計)" }),
          per_store: z
            .number()
            .int()
            .nullable()
            .openapi({ description: "全国の 1 店あたりの需要" }),
        })
        .openapi({ description: "比べる基準。範囲の meshes と同じ表・同じ数え方で全国を数えた値" }),
      total: z
        .number()
        .int()
        .openapi({ description: "min_demand 以上で並べたメッシュの数。meshes は上から limit 件" }),
      meshes: z.array(SaturationMesh),
      source: Source,
    })
    .openapi("Saturation");

  const Industry = z
    .string()
    .regex(
      /^(\d{2}|\d{4})(,(\d{2}|\d{4}))*$/,
      "日本標準産業分類の中分類 (2 桁) か細分類 (4 桁) をカンマ区切りで指定してください",
    )
    .transform((v) => v.split(","))
    .refine((codes) => codes.length <= SATURATION_LIMITS.industries, {
      message: `業種は ${SATURATION_LIMITS.industries} 個までにしてください`,
    })
    .refine((codes) => new Set(codes).size === codes.length, {
      message: "同じ業種を 2 回指定しないでください",
    })
    .refine((codes) => !codes.some((c) => c.length === 4 && codes.includes(c.slice(0, 2))), {
      message: "中分類とその中の細分類を一緒に指定しないでください (店を 2 回数えるため)",
    })
    .openapi({
      type: "string",
      example: "7671,7691,7611",
      description: `カンマ区切りで ${SATURATION_LIMITS.industries} 個まで。複数の業種は、店を合わせて 1 つの競合として数える (喫茶店 7671・ハンバーガー店 7691・食堂, レストラン 7611 など)。日本標準産業分類の中分類 (2 桁) か細分類 (4 桁、平成25年改定)。例: 58 飲食料品小売業、76 飲食店、7671 喫茶店、5891 コンビニエンスストア、7841 一般公衆浴場業、8231 学習塾、83 医療業、85 社会保険・社会福祉・介護事業。細分類は店名や台帳の業種から決まる店だけを数えるので、中分類より少なく数える`,
    });
  const Catchment = z.number().int().min(250).max(SATURATION_LIMITS.catchment).openapi({
    description: "客が来る範囲とみなす、メッシュの中心からの直線距離 (m)。既定は 1000",
  });
  const Demand = z.enum(DEMANDS).openapi({
    description:
      "需要に使う国勢調査 (令和2年) の値。既定は population。population: 人口、population_under_15・population_15_64・population_65_over: 年齢区分の人口、households: 世帯数。年齢区分は秘匿のメッシュを含まない",
  });
  const MinDemand = z
    .number()
    .int()
    .min(0)
    .openapi({ description: "需要がこれより少ないメッシュは外す。既定は 500" });
  const Limit = z
    .number()
    .int()
    .min(1)
    .max(SATURATION_LIMITS.limit)
    .openapi({ description: "既定は 50" });

  const saturationResponses = {
    200: {
      content: { "application/json": { schema: Saturation } },
      description: "並べたメッシュ",
    },
    400: error("問い合わせの誤り"),
    401: error("API キーが無効"),
    403: error("Origin が登録されていない、またはキーが停止している"),
    404: error("業種か市区町村が見つからない"),
    429: error("回数の上限を超えた"),
    502: error("250m メッシュの表を読めない"),
  };

  const SATURATION_DESCRIPTION = [
    "範囲の中に中心がある 250m メッシュを、需要に対して業種の店・施設が少ない順 (飽和度の低い順) に並べる。店に限らず、医療・介護・教育などの施設も業種で選べる。",
    "メッシュごとに、中心から catchment_m 以内の需要 (国勢調査の人口・年齢区分・世帯数) と業種の店の数を数え、もう 1 店出したときの 1 店あたりの需要 (需要 ÷ (店の数 + 1)) の大きい順に返す。",
    "客も店も範囲と市区町村の境を越えて数える。需要は住む人だけで、通勤・通学の人や駅の乗降客は入らない。",
    "店は Queria の poi (自治体の台帳・公的な施設一覧・公式の店舗一覧・Overture Maps を突き合わせたもの) の閉店を除いた店舗・施設。",
    `並べるメッシュは ${SATURATION_LIMITS.meshes.toLocaleString()} 個、catchment_m は ${SATURATION_LIMITS.catchment.toLocaleString()} まで。`,
  ].join("");

  type SaturationQuery = {
    industry: string[];
    catchment_m: number;
    demand: (typeof DEMANDS)[number];
    min_demand: number;
    limit: number;
  };

  const notFound = (c: Context, message: string) =>
    c.json({ error: { code: "not_found" as const, message } }, 404, {
      "Cache-Control": "no-store",
    });

  /** 範囲の中に中心がある 250m メッシュを並べて返す */
  const saturationIn = async (
    c: Context<{ Bindings: Env }>,
    targets: Cell[],
    q: SaturationQuery,
    properties: { center?: { lng: number; lat: number }; radius_m?: number; city_code?: string },
    cacheControl: string,
  ) => {
    if (targets.length > SATURATION_LIMITS.meshes)
      return bad(
        c,
        `area: 並べる 250m メッシュを ${SATURATION_LIMITS.meshes.toLocaleString()} 個 (約 ${SATURATION_LIMITS.meshes * 0.0625}km²) までにしてください (いまは ${targets.length.toLocaleString()} 個)`,
      );
    const table = await loadSaturation(c.env)(waitUntilOf(c)).catch(unavailable);
    const found = await table.industries(q.industry).catch(unavailable);
    const missing = q.industry.filter((code) => !found.has(code));
    if (missing.length) return notFound(c, `industry: ${missing.join(",")} の店はありません`);
    const industries = q.industry.flatMap((code) => found.get(code) ?? []);
    // 全国の需要はどの業種の行も同じ。店は業種の合計
    const national = {
      demand: industries[0][q.demand],
      stores: industries.reduce((s, i) => s + i.facility_count, 0),
    };
    const codes = catchmentCodes(targets, q.catchment_m);
    const [demand, stores] = await Promise.all([
      table.demand(codes, q.demand),
      table.stores(codes, q.industry),
    ]).catch(unavailable);
    const nationalPerStore = national.stores ? national.demand / national.stores : null;
    const ranked = rankSaturation(
      { targets, catchment: q.catchment_m, minDemand: q.min_demand, nationalPerStore },
      demand,
      stores,
    );
    return c.json(
      {
        industries: industries.map((i) => ({ code: i.industry_code, name: i.industry_name })),
        demand: q.demand,
        ...properties,
        catchment_m: q.catchment_m,
        min_demand: q.min_demand,
        national: {
          ...national,
          per_store: nationalPerStore === null ? null : Math.round(nationalPerStore),
        },
        total: ranked.length,
        meshes: ranked.slice(0, q.limit),
        source: {
          dataset: c.env.STATS_DATASET,
          version: table.version,
          attribution: [...CENSUS_ATTRIBUTION, ...FACILITY_ATTRIBUTION],
        },
      },
      200,
      { "Cache-Control": cacheControl },
    );
  };

  const saturationGetRoute = createRoute({
    method: "get",
    path: "/v1/saturation",
    summary: "飽和度: 需要に対して店・施設が少ない地域 (円)",
    description: `地点から radius_m (${SATURATION_LIMITS.radius.toLocaleString()}m まで) の円を範囲にする。多角形や市区町村コードで範囲を渡すときは POST で呼ぶ。${SATURATION_DESCRIPTION}`,
    request: {
      query: z.object({
        lng: z.coerce.number().pipe(Lng).openapi({ example: 139.3952 }),
        lat: z.coerce.number().pipe(Lat).openapi({ example: 35.6713 }),
        radius_m: z.coerce.number().int().min(250).max(SATURATION_LIMITS.radius).default(2000),
        industry: Industry,
        catchment_m: z.coerce.number().pipe(Catchment).default(1000),
        demand: Demand.default("population"),
        min_demand: z.coerce.number().pipe(MinDemand).default(500),
        limit: z.coerce.number().pipe(Limit).default(50),
      }),
    },
    responses: saturationResponses,
  });

  app.openapi(saturationGetRoute, async (c) => {
    const { lng, lat, radius_m, ...q } = c.req.valid("query");
    return saturationIn(
      c,
      cellsWithin({ lng, lat }, radius_m),
      q,
      { center: { lng, lat }, radius_m },
      "private, max-age=3600",
    );
  });

  const SaturationRequest = AreaRequest.extend({
    industry: Industry,
    catchment_m: Catchment.default(1000),
    demand: Demand.default("population"),
    min_demand: MinDemand.default(500),
    limit: Limit.default(50),
  }).openapi("SaturationRequest");

  const saturationPostRoute = createRoute({
    method: "post",
    path: "/v1/saturation",
    summary: "飽和度: 需要に対して店・施設が少ない地域 (多角形・円・市区町村)",
    description: `範囲は POST /v1/stats と同じく、area の多角形 (到達圏の geometry など)、center と radius_m の円、city_code の市区町村のどれか 1 つで渡す。${SATURATION_DESCRIPTION}回数の上限は 1 回の呼び出しで 1 回と数える。`,
    request: {
      body: { content: { "application/json": { schema: SaturationRequest } }, required: true },
    },
    responses: saturationResponses,
  });

  app.openapi(saturationPostRoute, async (c) => {
    const { area, center, radius_m, city_code, ...q } = c.req.valid("json");
    const found = await areaOf(c.env, { area, center, radius_m, city_code }, waitUntilOf(c));
    if ("error" in found) return found.notFound ? notFound(c, found.error) : bad(c, found.error);
    // 市区町村はそのメッシュを、円と多角形は中心が範囲に入るメッシュを並べる
    const targets = found.cells ?? cellsInside(found.polygon);
    return saturationIn(c, targets, q, found.properties, "no-store");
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
        "- `GET /v1/stats`・`POST /v1/stats`: 円や渡した多角形の中の人口・世帯・施設を返す",
        "- `GET /v1/threshold`: 人口などが目標に届く到達圏の分数か円の半径を返す (限界値商圏)",
        "- `GET /v1/saturation`・`POST /v1/saturation`: 需要に対して業種の店・施設が少ない (飽和度の低い) 250m メッシュを並べて返す",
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
  app.all("/v1/saturation", (c) => {
    c.header("Allow", "GET, POST");
    return fail(c, "method_not_allowed", "GET か POST で呼んでください");
  });
  app.notFound((c) => fail(c, "not_found", "見つかりません"));
  return app;
};

export default makeApp(fromQueria, statsFromQueria, saturationFromQueria);
