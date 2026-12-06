import { describe, expect, it } from "vitest";
import { memoryNetwork, twoWay } from "../../js/test/fixture";
import { internalFetch, type Load, type LoadStats, makeApp } from "../src/index";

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
/** どの 250m メッシュにも 100 人・40 世帯が住む。読んだメッシュの数を数える */
let read = 0;
const loadStats: LoadStats = async () => ({
  version: "area_profile-20261202-abcdef12",
  rows: async (codes) => {
    read += codes.length;
    return codes.map((mesh_code) => ({
      mesh_code,
      census_population: 100n,
      census_households: 40n,
    }));
  },
  points: async () => [],
});
const app = makeApp(load, loadStats);
const env = { DATASET: "queria/routing", STATS_DATASET: "queria/area_profile" };

type Body = {
  geometry: { type: string; coordinates: [number, number][][][] };
  properties: {
    stats: { census: Record<string, number>; meshes?: unknown[] };
    [key: string]: unknown;
  };
  source: unknown;
  error: { code: string; message: string };
};
const json = async (res: Response) => (await res.json()) as Body;
const post = async (body: unknown) =>
  app.request(
    "/v1/stats",
    { method: "POST", body: JSON.stringify(body), headers: { "Content-Type": "application/json" } },
    env,
  );

/** 中心から東西南北に約 1km の正方形 (時計回りで渡す) */
const square = (d: number): [number, number][] => [
  [ORIGIN.lng - d, ORIGIN.lat - d],
  [ORIGIN.lng - d, ORIGIN.lat + d],
  [ORIGIN.lng + d, ORIGIN.lat + d],
  [ORIGIN.lng + d, ORIGIN.lat - d],
  [ORIGIN.lng - d, ORIGIN.lat - d],
];

describe("GET /v1/stats", () => {
  it("apportions the census of the meshes a circle covers", async () => {
    const res = await app.request(
      `/v1/stats?lng=${ORIGIN.lng}&lat=${ORIGIN.lat}&radius_m=1000`,
      {},
      env,
    );
    const body = await json(res);

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("application/geo+json");
    expect(body.properties).toMatchObject({ center: ORIGIN, radius_m: 1000 });
    // 半径 1km の円は 250m メッシュ (約 6.5 万 m²) 約 48 個分
    expect(body.properties.stats.census.population).toBeGreaterThan(4500);
    expect(body.properties.stats.census.population).toBeLessThan(5100);
    expect(body.source).toEqual({
      dataset: "queria/area_profile",
      version: "area_profile-20261202-abcdef12",
      attribution: [expect.stringContaining("国勢調査")],
    });
  });

  it("refuses a radius over 10km", async () => {
    const res = await app.request(
      `/v1/stats?lng=${ORIGIN.lng}&lat=${ORIGIN.lat}&radius_m=10001`,
      {},
      env,
    );
    expect(res.status).toBe(400);
  });
});

describe("POST /v1/stats", () => {
  it("takes a GeoJSON polygon in either orientation, in a Feature", async () => {
    const polygon = { type: "Polygon", coordinates: [square(0.01)] };
    const [a, b] = await Promise.all([
      post({ area: polygon, stats: ["census", "meshes"] }).then(json),
      post({
        area: {
          type: "Feature",
          properties: {},
          geometry: { ...polygon, coordinates: [square(0.01).toReversed()] },
        },
        stats: ["census", "meshes"],
      }).then(json),
    ]);

    expect(a.properties.stats.census.population).toBeGreaterThan(0);
    expect(a.properties.stats.census).toEqual(b.properties.stats.census);
    expect(a.properties.stats.meshes?.length).toBe(a.properties.stats.census.meshes);
  });

  it("leaves out a hole", async () => {
    const whole = await post({ area: { type: "Polygon", coordinates: [square(0.01)] } }).then(json);
    const holed = await post({
      area: { type: "Polygon", coordinates: [square(0.01), square(0.005)] },
    }).then(json);

    expect(holed.properties.stats.census.population).toBeCloseTo(
      whole.properties.stats.census.population * 0.75,
      -1,
    );
  });

  it("takes a circle", async () => {
    const res = await post({ center: ORIGIN, radius_m: 500 });
    expect((await json(res)).properties.stats.census.population).toBeGreaterThan(1000);
  });

  it("refuses both or neither of an area and a circle, and too large an area", async () => {
    const both = await post({
      area: { type: "Polygon", coordinates: [square(0.01)] },
      center: ORIGIN,
      radius_m: 500,
    });
    const neither = await post({ center: ORIGIN });
    const large = await post({ area: { type: "Polygon", coordinates: [square(0.5)] } });
    const outside = await post({
      area: {
        type: "Polygon",
        coordinates: [
          [
            [0, 0],
            [1, 0],
            [1, 1],
            [0, 0],
          ],
        ],
      },
    });

    expect([both.status, neither.status, large.status, outside.status]).toEqual([
      400, 400, 400, 400,
    ]);
    expect((await json(large)).error.message).toContain("20,000");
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
    const res = await app.request(
      "/v1/stats",
      { method: "POST", body: JSON.stringify({ center: ORIGIN, radius_m: 500 }) },
      { ...env, KEYS },
    );
    expect(res.status).toBe(401);
  });
});

describe("GET /v1/threshold", () => {
  const get = async (query: string) =>
    json(await app.request(`/v1/threshold?lng=${ORIGIN.lng}&lat=${ORIGIN.lat}&${query}`, {}, env));
  const statsAt = async (radius: number) => {
    const res = await app.request(
      `/v1/stats?lng=${ORIGIN.lng}&lat=${ORIGIN.lat}&radius_m=${radius}`,
      {},
      env,
    );
    return (await json(res)).properties.stats.census.population;
  };

  it("finds the least radius whose population reaches the value", async () => {
    const body = await get("mode=circle&value=3000");
    const radius = body.properties.radius_m as number;

    expect(body.properties).toMatchObject({ mode: "circle", target: "population", reached: true });
    expect(radius % 50).toBe(0);
    expect(await statsAt(radius)).toBeGreaterThanOrEqual(3000);
    expect(await statsAt(radius - 50)).toBeLessThan(3000);
    expect(body.properties.stats.census.population).toBe(await statsAt(radius));
  });

  it("reads each mesh once while widening", async () => {
    read = 0;
    const body = await get("mode=circle&value=3000");
    expect(read).toBe(body.properties.stats.census.meshes);
  });

  it("targets households, and says when the value is not reached", async () => {
    const households = await get("mode=circle&target=households&value=1200");
    const far = await get("mode=circle&value=100000000");

    expect(households.properties.stats.census.households).toBeGreaterThanOrEqual(1200);
    expect(far.properties).toMatchObject({ reached: false, radius_m: 10000 });
  });

  it("finds the minutes of the walk along the road", async () => {
    const body = await get("value=100&stats=meshes");
    const minutes = body.properties.minutes as number;

    expect(body.properties).toMatchObject({ mode: "walk", reached: true, slope: true });
    expect(minutes).toBeGreaterThan(0);
    expect(body.properties.stats.census.population).toBeGreaterThanOrEqual(100);
    expect(body.properties.stats.meshes).toBeDefined();
    expect(body.geometry.coordinates.length).toBe(1);
    // 道は東西に 2km ずつ (徒歩 25 分) なので、それより遠くは広がらない
    const far = await get("value=100000000");
    expect(far.properties).toMatchObject({ reached: false, minutes: 60 });
  });

  it("refuses an unknown target", async () => {
    const res = await app.request(
      `/v1/threshold?lng=${ORIGIN.lng}&lat=${ORIGIN.lat}&target=income&value=1`,
      {},
      env,
    );
    expect(res.status).toBe(400);
  });
});

describe("service binding の口", () => {
  const refuse = {
    check: async () => ({
      ok: false as const,
      status: 401 as const,
      code: "invalid_key" as const,
      message: "無効なキー",
    }),
  };
  const internal = internalFetch(app);

  it("/v1/stats はキーを照合せずに答える", async () => {
    const res = await internal(
      new Request(
        `https://routes.internal/v1/stats?lng=${ORIGIN.lng}&lat=${ORIGIN.lat}&radius_m=500`,
      ),
      { ...env, KEYS: refuse },
    );
    expect(res.status).toBe(200);
  });

  it("ほかの道は 404", async () => {
    const res = await internal(
      new Request(
        `https://routes.internal/v1/isochrone?lng=${ORIGIN.lng}&lat=${ORIGIN.lat}&minutes=5`,
      ),
      { ...env, KEYS: refuse },
    );
    expect(res.status).toBe(404);
  });

  it("公開の口は同じキーを断る", async () => {
    const res = await app.request(
      `/v1/stats?lng=${ORIGIN.lng}&lat=${ORIGIN.lat}&radius_m=500`,
      {},
      { ...env, KEYS: refuse },
    );
    expect(res.status).toBe(401);
  });
});
