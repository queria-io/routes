import { describe, expect, it } from "vitest";
import { memoryNetwork, twoWay } from "../../js/test/fixture";
import { meshCell, meshCode } from "@queria-io/routing";
import { type Api, apisOf, type Load, type LoadStats, makeApp } from "../src/index";

/** 東西に 100m おきの 40 個の節点を結ぶ道。徒歩で 1 区間 75 秒 (分速 80m) */
const ORIGIN = { lng: 139.4385, lat: 35.7108 };
const lon = Array.from(
  { length: 40 },
  (_, i) => ORIGIN.lng + ((i - 20) * 100) / (111_320 * Math.cos((ORIGIN.lat * Math.PI) / 180)),
);
const { network } = memoryNetwork(
  lon,
  lon.map(() => ORIGIN.lat),
  twoWay(lon.slice(1).map((_, i) => [i, i + 1, 75])),
);
const load: Load = async () => ({ version: "routing-20261202-abcdef12", network: () => network });
/** 中心の 250m メッシュに 1,000 人・400 世帯が住み、中心に飲食店が 1 件ある */
const centerMesh = meshCode(
  [Math.floor(ORIGIN.lng / meshCell(250).lng), Math.floor(ORIGIN.lat / meshCell(250).lat)],
  250,
);
const loadStats: LoadStats = async () => ({
  version: "area_profile-20261202-abcdef12",
  rows: async (codes) =>
    codes.includes(centerMesh)
      ? [
          {
            mesh_code: centerMesh,
            census_population: 1000n,
            census_households: 400n,
            census_population_65_over: null,
            facility_count: 20n,
            food_count: 8n,
          },
        ]
      : [],
  points: async (codes) =>
    codes.includes(centerMesh)
      ? [{ mesh_code: centerMesh, longitude: ORIGIN.lng, latitude: ORIGIN.lat, category: "food" }]
      : [],
});
const app = makeApp(load, loadStats);
const env = { DATASET: "queria/routing", STATS_DATASET: "queria/area_profile" };
const get = (query: string) => app.request(`/v1/isochrone?${query}`, {}, env);

type Body = {
  type: string;
  geometry: { type: string; coordinates: [number, number][][][] };
  properties: Record<string, unknown>;
  source: unknown;
  error: { code: string; message: string };
};
const json = async (res: Response): Promise<Body> => (await res.json()) as Body;

describe("GET /v1/isochrone", () => {
  it("scales the walk by walk_speed, and limits minutes by the distance", async () => {
    const res = await get(
      `lng=${ORIGIN.lng}&lat=${ORIGIN.lat}&minutes=10&walk_speed=40&slope=false`,
    );
    const body = await json(res);
    // 分速 40m の 10 分は分速 80m の 5 分と同じ東西 400m ずつ
    const xs = body.geometry.coordinates[0][0].map(([x]) => x);
    expect(Math.max(...xs) - Math.min(...xs)).toBeGreaterThan(0.008);
    expect(Math.max(...xs) - Math.min(...xs)).toBeLessThan(0.011);
    expect(body.properties).toMatchObject({ slope: false, walk_speed: 40 });

    const fast = await get(`lng=${ORIGIN.lng}&lat=${ORIGIN.lat}&minutes=45&walk_speed=120`);
    expect(fast.status).toBe(400);
    expect((await json(fast)).error.message).toContain("40 分まで");
  });

  it("returns the area as a GeoJSON feature with its source", async () => {
    const res = await get(`lng=${ORIGIN.lng}&lat=${ORIGIN.lat}&minutes=5`);
    const body = await json(res);

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("application/geo+json");
    expect(body.type).toBe("Feature");
    expect(body.geometry.type).toBe("MultiPolygon");
    expect(body.geometry.coordinates).toHaveLength(1);
    expect(body.properties).toMatchObject({
      mode: "walk",
      minutes: 5,
      direction: "in",
      spacing_m: 30,
    });
    expect(body.source).toEqual({
      dataset: "queria/routing",
      version: "routing-20261202-abcdef12",
      attribution: ["© OpenStreetMap contributors", "出典: 国土地理院 (標高タイル)"],
    });
    // 5 分で東西に 400m ずつ。0.001 度 (約 90m) のマスで 9〜10 マス
    const xs = body.geometry.coordinates[0][0].map(([x]) => x);
    expect(Math.max(...xs) - Math.min(...xs)).toBeGreaterThan(0.008);
    expect(Math.max(...xs) - Math.min(...xs)).toBeLessThan(0.011);
  });

  it("apportions the census population of the meshes the area covers", async () => {
    const res = await get("lng=139.4385&lat=35.7108&minutes=5&stats=census");
    const body = await json(res);
    const census = (body.properties.stats as { census: Record<string, unknown> }).census;

    expect(res.status).toBe(200);
    expect(census.meshes).toBe(1);
    expect(census.population).toBeGreaterThan(0);
    expect(census.population).toBeLessThan(1000);
    expect(census.population_65_over).toBe(0);
    expect(census.source).toEqual({
      dataset: "queria/area_profile",
      version: "area_profile-20261202-abcdef12",
      attribution: expect.any(Array),
    });
  });

  it("returns facilities and meshes from one read when asked together", async () => {
    const res = await get("lng=139.4385&lat=35.7108&minutes=5&stats=facilities,meshes");
    const stats = (await json(res)).properties.stats as {
      census?: unknown;
      facilities: Record<string, unknown>;
      meshes: { mesh_code: string; share: number; population: number | null }[];
    };

    expect(res.status).toBe(200);
    expect(stats.census).toBeUndefined();
    // 中心のメッシュは端なので、件数を按分せず中の点を数える
    expect(stats.facilities.facility_count).toBe(1);
    expect(stats.facilities.food_count).toBe(1);
    expect(stats.facilities.meshes).toBe(1);
    const center = stats.meshes.find((m) => m.mesh_code === centerMesh);
    expect(center?.population).toBe(1000);
    expect(center?.share).toBeGreaterThan(0);
  });

  it("refuses an unknown stats", async () => {
    const res = await get("lng=139.4385&lat=35.7108&minutes=5&stats=census,shops");

    expect(res.status).toBe(400);
    expect((await json(res)).error.code).toBe("invalid_request");
  });

  it("leaves out stats unless asked", async () => {
    const body = await json(await get("lng=139.4385&lat=35.7108&minutes=5"));

    expect(body.properties.stats).toBeUndefined();
  });

  it("returns an empty area where there is no road", async () => {
    const res = await get("lng=140.5&lat=36.5&minutes=10");
    const body = await json(res);

    expect(res.status).toBe(200);
    expect(body.geometry.coordinates).toEqual([]);
  });

  it("refuses more minutes than the mode allows", async () => {
    const res = await get(`lng=${ORIGIN.lng}&lat=${ORIGIN.lat}&minutes=31&mode=car`);

    expect(res.status).toBe(400);
    expect((await json(res)).error.code).toBe("invalid_request");
  });

  it("refuses an unknown mode and a point outside Japan", async () => {
    expect((await get(`lng=${ORIGIN.lng}&lat=${ORIGIN.lat}&minutes=5&mode=train`)).status).toBe(
      400,
    );
    expect((await get(`lng=0&lat=0&minutes=5`)).status).toBe(400);
  });

  it("answers 502 when the tiles cannot be read", async () => {
    const broken = makeApp(async () => Promise.reject(new Error("down")));
    const res = await broken.request(
      `/v1/isochrone?lng=${ORIGIN.lng}&lat=${ORIGIN.lat}&minutes=5`,
      {},
      env,
    );

    expect(res.status).toBe(502);
    expect((await json(res)).error).toEqual({
      code: "internal",
      message: "経路タイルを読めません",
    });
  });

  it("answers 405 to other methods", async () => {
    const res = await app.request("/v1/isochrone", { method: "POST" }, env);

    expect(res.status).toBe(405);
    expect(res.headers.get("allow")).toBe("GET");
  });

  it("refuses an invalid key before reading the tiles", async () => {
    let read = false;
    const keyed = makeApp(async () => ((read = true), { version: "", network: () => network }));
    const KEYS = {
      check: async () => ({
        ok: false as const,
        status: 401 as const,
        code: "invalid_key" as const,
        message: "無効なキー",
      }),
    };
    const res = await keyed.request(
      `/v1/isochrone?lng=1&lat=1&minutes=1&key=qa_x`,
      {},
      { ...env, KEYS },
    );

    expect(res.status).toBe(401);
    expect(read).toBe(false);
  });
});

const post = (body: unknown, e: Record<string, unknown> = env) =>
  app.request(
    "/v1/matrix",
    { method: "POST", body: JSON.stringify(body), headers: { "Content-Type": "application/json" } },
    e,
  );
/** ORIGIN から東に m メートルの地点 */
const east = (m: number) => ({
  lng: ORIGIN.lng + m / (111_320 * Math.cos((ORIGIN.lat * Math.PI) / 180)),
  lat: ORIGIN.lat,
});

type MatrixBody = {
  minutes: (number | null)[][];
  slope?: boolean;
  walk_speed?: number;
  sources: ({ lng: number; lat: number; distance_m: number } | null)[];
  targets: unknown[];
  max_minutes: number;
  source: unknown;
  error: { code: string; message: string };
};

describe("POST /v1/matrix", () => {
  it("returns minutes between every source and target", async () => {
    const res = await post({ sources: [east(0), east(-300)], targets: [east(410), east(-1000)] });
    const body = (await res.json()) as MatrixBody;

    expect(res.status).toBe(200);
    // 410m は 5.125 分
    expect(body.minutes).toEqual([
      [5.1, 12.5],
      [8.9, 8.8],
    ]);
    expect(body).toMatchObject({ max_minutes: 60, slope: true, walk_speed: 80 });
    expect(body.sources[0]).toMatchObject({ distance_m: 0 });
    expect(body.source).toMatchObject({ dataset: "queria/routing" });
  });

  it("reads the walk without slopes when slope is false, and scales minutes by walk_speed", async () => {
    // 坂で徒歩が 2 倍かかる道。slope: false なら坂を入れない徒歩 (walk_flat) を読む
    const { network: uphill } = memoryNetwork(
      lon,
      lon.map(() => ORIGIN.lat),
      twoWay(lon.slice(1).map((_, i) => [i, i + 1, 150])),
    );
    const slopes = makeApp(
      async () => ({
        version: "v",
        network: (mode: string) => (mode === "walk_flat" ? network : uphill),
      }),
      loadStats,
    );
    const ask = async (body: object) =>
      (await (
        await slopes.request(
          "/v1/matrix",
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ sources: [east(0)], targets: [east(410)], ...body }),
          },
          env,
        )
      ).json()) as MatrixBody;

    expect((await ask({})).minutes).toEqual([[10.3]]);
    expect((await ask({ slope: false })).minutes).toEqual([[5.1]]);
    // 分速 40m なら 2 倍。上限は道のり (分速 80m で 60 分) で決まるので 120 分になる
    expect(await ask({ slope: false, walk_speed: 40 })).toMatchObject({
      minutes: [[10.3]],
      max_minutes: 120,
      walk_speed: 40,
    });
  });

  it("leaves pairs beyond max_minutes and points away from roads empty", async () => {
    const res = await post({
      sources: [east(0), { lng: 140.5, lat: 36.5 }],
      targets: [east(1500)],
      max_minutes: 10,
    });
    const body = (await res.json()) as MatrixBody;

    expect(body.minutes).toEqual([[null], [null]]);
    expect(body.sources[1]).toBeNull();
  });

  it("leaves slope and walk_speed out of a car's answer", async () => {
    const car = (await (
      await post({ sources: [east(0)], targets: [east(200)], mode: "car" })
    ).json()) as MatrixBody;

    expect(car.slope).toBeUndefined();
    expect(car.walk_speed).toBeUndefined();
  });

  it("checks the key of a POST", async () => {
    const KEYS = {
      check: async () => ({
        ok: false as const,
        status: 401 as const,
        code: "invalid_key" as const,
        message: "無効なキー",
      }),
    };
    const res = await post({ sources: [east(0)], targets: [east(100)] }, { ...env, KEYS });

    expect(res.status).toBe(401);
  });

  it("refuses too many points, too many minutes and a GET", async () => {
    const many = Array.from({ length: 11 }, () => east(0));

    // 車は少ない側の地点数 × max_minutes が 300 まで。11 地点なら 27 分までは受ける
    expect((await post({ sources: many, targets: many, mode: "car" })).status).toBe(400);
    expect(
      (await post({ sources: many, targets: many, mode: "car", max_minutes: 27 })).status,
    ).toBe(200);
    expect(
      (await post({ sources: [east(0)], targets: [east(0)], mode: "car", max_minutes: 31 })).status,
    ).toBe(400);
    expect((await post({ sources: [], targets: [east(0)] })).status).toBe(400);
    expect((await app.request("/v1/matrix", {}, env)).status).toBe(405);
  });

  it("refuses a body that is not JSON as an invalid request", async () => {
    const res = await app.request(
      "/v1/matrix",
      { method: "POST", body: "{", headers: { "Content-Type": "application/json" } },
      env,
    );

    expect(res.status).toBe(400);
    expect((await json(res)).error.code).toBe("invalid_request");
  });
});

describe("other paths", () => {
  it("answers 404 without checking the key", async () => {
    let checked = false;
    const KEYS = {
      check: async () => ((checked = true), { ok: true as const, tier: "free" as const }),
    };
    const res = await app.request("/v1/isochrones", {}, { ...env, KEYS });

    expect(res.status).toBe(404);
    expect(checked).toBe(false);
  });
});

describe("hosts", () => {
  it("serves each API on its own host, and both elsewhere", () => {
    expect(apisOf("routes.queria.io")).toEqual(["routing"]);
    expect(apisOf("routing.queria.io")).toEqual(["routing"]);
    expect(apisOf("analytics.queria.io")).toEqual(["analytics"]);
    expect(apisOf("queria-routing.example.workers.dev")).toEqual(["routing", "analytics"]);
  });

  it("answers 404 for the other API's paths without checking the key", async () => {
    const apis = {
      routing: makeApp(load, loadStats, ["routing"]),
      analytics: makeApp(load, loadStats, ["analytics"]),
    };
    const checks: string[] = [];
    const KEYS = {
      check: async ({ api }: { api: string }) => (
        checks.push(api),
        { ok: true as const, tier: "free" as const }
      ),
    };
    const at = (app: ReturnType<typeof makeApp>, path: string) =>
      app.request(`${path}lng=${ORIGIN.lng}&lat=${ORIGIN.lat}`, {}, { ...env, KEYS });

    expect((await at(apis.routing, "/v1/stats?radius_m=500&")).status).toBe(404);
    expect((await at(apis.analytics, "/v1/isochrone?minutes=5&")).status).toBe(404);
    expect(checks).toEqual([]);
    expect((await at(apis.routing, "/v1/isochrone?minutes=5&")).status).toBe(200);
    expect((await at(apis.analytics, "/v1/stats?radius_m=500&")).status).toBe(200);
    expect(checks).toEqual(["routing", "analytics"]);
  });

  it("lists only the host's paths in the OpenAPI document", async () => {
    const paths = async (apis: Api[]) =>
      Object.keys(
        (
          (await (
            await makeApp(load, loadStats, apis).request("/openapi.json", {}, env)
          ).json()) as {
            paths: object;
          }
        ).paths,
      );

    expect(await paths(["routing"])).toEqual(["/v1/isochrone", "/v1/matrix"]);
    expect(await paths(["analytics"])).toEqual(["/v1/stats", "/v1/threshold"]);
  });
});
