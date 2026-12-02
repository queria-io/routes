import { describe, expect, it } from "vitest";
import { memoryNetwork, twoWay } from "../../js/test/fixture";
import { type Load, makeApp } from "../src/index";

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
const app = makeApp(load);
const env = { DATASET: "queria/routing" };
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
      cell_deg: 0.001,
    });
    expect(body.source).toEqual({
      dataset: "queria/routing",
      version: "routing-20261202-abcdef12",
      attribution: ["© OpenStreetMap contributors"],
    });
    // 5 分で東西に 400m ずつ。0.001 度 (約 90m) のマスで 9〜10 マス
    const xs = body.geometry.coordinates[0][0].map(([x]) => x);
    expect(Math.max(...xs) - Math.min(...xs)).toBeGreaterThan(0.008);
    expect(Math.max(...xs) - Math.min(...xs)).toBeLessThan(0.011);
  });

  it("returns an empty area where there is no road", async () => {
    const res = await get("lng=140.5&lat=36.5&minutes=10");
    const body = await json(res);

    expect(res.status).toBe(200);
    expect(body.geometry.coordinates).toEqual([]);
    expect(body.properties.cells).toBe(0);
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
