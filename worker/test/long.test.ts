import { describe, expect, it } from "vitest";
import { memoryNetwork, twoWay } from "../../js/test/fixture";
import { type Load, makeApp, WORKER } from "../src/index";

/** 東西に 100m おきの 40 個の節点を結ぶ道。1 区間 20 分かかる遅い道 */
const ORIGIN = { lng: 139.4385, lat: 35.7108 };
const lon = Array.from(
  { length: 40 },
  (_, i) => ORIGIN.lng + ((i - 20) * 100) / (111_320 * Math.cos((ORIGIN.lat * Math.PI) / 180)),
);
const { network } = memoryNetwork(
  lon,
  lon.map(() => ORIGIN.lat),
  twoWay(lon.slice(1).map((_, i) => [i, i + 1, 1200])),
);
const load: Load = async () => ({ version: "routes-20261207-abcdef12", network: () => network });
const east = (m: number) => ({
  lng: ORIGIN.lng + m / (111_320 * Math.cos((ORIGIN.lat * Math.PI) / 180)),
  lat: ORIGIN.lat,
});

/** Containers に回した呼び出しを覚え、そのまま 200 で返す */
const setup = (tier: "free" | "pro", browser = false) => {
  const forwarded: { url: string; body: unknown }[] = [];
  const app = makeApp(load, {
    ...WORKER,
    forward: async (_env, request) => {
      forwarded.push({
        url: request.url,
        body: request.method === "POST" ? await request.json() : undefined,
      });
      return Response.json({ from: "container" });
    },
  });
  const KEYS = { check: async () => ({ ok: true as const, tier, browser }) };
  const env = { DATASET: "queria/routes", KEYS };
  const post = (path: string, body: unknown) =>
    app.request(
      path,
      {
        method: "POST",
        body: JSON.stringify(body),
        headers: { "Content-Type": "application/json" },
      },
      env,
    );
  const get = (query: string) => app.request(`/v1/isochrone?${query}`, {}, env);
  return { forwarded, post, get };
};

describe("calls beyond the Workers limits", () => {
  it("sends a long isochrone to Containers for a paid key, and refuses it for a free key", async () => {
    const pro = setup("pro");
    const res = await pro.get(`lng=${ORIGIN.lng}&lat=${ORIGIN.lat}&minutes=90&mode=car`);
    expect(await res.json()).toEqual({ from: "container" });
    expect(pro.forwarded[0].url).toContain("minutes=90");

    const free = setup("free");
    const refused = await free.get(`lng=${ORIGIN.lng}&lat=${ORIGIN.lat}&minutes=90&mode=car`);
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ error: { code: "plan_required" } });
    expect(free.forwarded).toEqual([]);
  });

  it("refuses a long call for a paid browser key, which anyone can copy from a page", async () => {
    const browser = setup("pro", true);
    const refused = await browser.get(`lng=${ORIGIN.lng}&lat=${ORIGIN.lat}&minutes=90&mode=car`);
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ error: { code: "plan_required" } });
    expect(browser.forwarded).toEqual([]);
  });

  it("sends a route to Containers first when the straight line already takes longer", async () => {
    const pro = setup("pro");
    // 70km は車で 60 分を超える (経路タイルで最も速いのは 70km/h)
    const far = { points: [ORIGIN, east(70_000)], mode: "car" };
    expect(await (await pro.post("/v1/route", far)).json()).toEqual({ from: "container" });
    expect(pro.forwarded[0].body).toMatchObject({ points: far.points, mode: "car" });

    // 無料のキーは Workers で探して、着かなければ 404
    expect((await setup("free").post("/v1/route", far)).status).toBe(404);
  });

  it("sends a route to Containers again when a near leg is not reached in time", async () => {
    const pro = setup("pro");
    // 1km は直線では近いが、この道は 1 区間 20 分で 45 分までに着かない
    const res = await pro.post("/v1/route", { points: [east(0), east(1000)], mode: "car" });
    expect(await res.json()).toEqual({ from: "container" });
    expect(pro.forwarded).toHaveLength(1);
  });

  it("sends a matrix to Containers when a pair is far or not reached, unless max_minutes is given", async () => {
    const pro = setup("pro");
    const far = { sources: [ORIGIN], targets: [east(100), east(70_000)], mode: "car" };
    expect(await (await pro.post("/v1/matrix", far)).json()).toEqual({ from: "container" });

    const slow = { sources: [east(0)], targets: [east(1000)], mode: "car" };
    expect(await (await pro.post("/v1/matrix", slow)).json()).toEqual({ from: "container" });

    // 分数を渡せば、その分数までの答え (着かない組は null) を Workers で返す
    const given = await pro.post("/v1/matrix", { ...slow, max_minutes: 30 });
    expect(await given.json()).toMatchObject({ minutes: [[null]] });
    expect(pro.forwarded).toHaveLength(2);
  });
});
