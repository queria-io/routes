import { describe, expect, it } from "vitest";
import { matrix } from "../src/matrix";
import { memoryNetwork, twoWay } from "./fixture";

const ORIGIN = { lng: 139.4385, lat: 35.7108 };
const lngAt = (m: number) => ORIGIN.lng + m / (111_320 * Math.cos((ORIGIN.lat * Math.PI) / 180));
const at = (m: number) => ({ lng: lngAt(m), lat: ORIGIN.lat });

/** 40 nodes 100 m apart on an east-west road, 75 seconds each on foot (80 m a minute) */
const xs = Array.from({ length: 40 }, (_, i) => (i - 20) * 100);
const roads = xs.slice(1).map((_, i): [number, number, number] => [i, i + 1, 75]);
const walk = memoryNetwork(xs.map(lngAt), xs.map(() => ORIGIN.lat), twoWay(roads)).network;

describe("matrix", () => {
  it("returns minutes along the road between every source and target", async () => {
    const m = await matrix(walk, { sources: [at(-500), at(0)], targets: [at(0), at(800), at(-1000)], maxMinutes: 60 });

    expect(m.minutes.map((r) => r.map((t) => t && Math.round(t * 100) / 100))).toEqual([
      [6.25, 16.25, 6.25],
      [0, 10, 12.5],
    ]);
    // Lengths are measured on the sphere, about 0.1% shorter than the fixture's 111,320 m a degree
    expect(m.distances.map((r) => r.map((d) => d && Math.round(d / 10) * 10))).toEqual([
      [500, 1300, 500],
      [0, 800, 1000],
    ]);
    expect(m.sources[0]).toMatchObject({ lat: ORIGIN.lat });
    expect(m.sources[0]!.distance).toBeLessThan(1);
  });

  it("counts the part of a road between two points on it", async () => {
    const m = await matrix(walk, { sources: [at(-30)], targets: [at(30)], maxMinutes: 60 });

    expect(m.minutes[0][0]).toBeCloseTo(60 / 80);
  });

  it("gives the same minutes when it searches from the targets", async () => {
    const points = [at(-1500), at(-200), at(350), at(1200)];
    const many = await matrix(walk, { sources: points, targets: [at(100)], maxMinutes: 60 });
    const one = await matrix(walk, { sources: [at(100)], targets: points, maxMinutes: 60 });

    expect(many.minutes.map((r) => r[0])).toEqual(one.minutes[0].map((t) => expect.closeTo(t!, 6)));
  });

  it("leaves a pair empty beyond maxMinutes and a point with no road near it", async () => {
    const far = { lng: 140.5, lat: 36.5 };
    const m = await matrix(walk, { sources: [at(0), far], targets: [at(500), at(1500)], maxMinutes: 10 });

    expect(m.minutes).toEqual([[expect.closeTo(6.25, 3), null], [null, null]]);
    expect(m.sources[1]).toBeUndefined();
  });

  it("snaps to a long road that ends in a tile far from the point", async () => {
    // The border of two tiles is 0 m. Nodes 50 m apart on both sides, and one 3 km road across the border
    const border = (Math.floor(((ORIGIN.lng + 180) / 360) * 4096) / 4096) * 360 - 180;
    const kx = 111_320 * Math.cos((ORIGIN.lat * Math.PI) / 180);
    const side = Array.from({ length: 35 }, (_, i) => 1500 + i * 50);
    const nodes = [...side.map((x) => -x).reverse(), ...side];
    const point = (m: number) => ({ lng: border + m / kx, lat: ORIGIN.lat });
    const arcs = twoWay(nodes.slice(1).map((x, i) => [i, i + 1, ((x - nodes[i]) / 80) * 60]));
    const { network } = memoryNetwork(nodes.map((x) => point(x).lng), nodes.map(() => ORIGIN.lat), arcs);
    // The other end of the road is 2,700 m from the point, past the 1 km where roads are looked for
    const m = await matrix(network, { sources: [point(-1200)], targets: [point(-1600), point(1600)], maxMinutes: 60 });

    expect(m.sources[0]!.distance).toBeLessThan(1);
    expect(m.minutes[0]).toEqual([expect.closeTo(400 / 80, 2), expect.closeTo(2800 / 80, 2)]);
  });

  it("follows one-way roads", async () => {
    // A one-way road eastward, and a slow two-way road back
    const lon = [0, 100, 200, 0, 200].map(lngAt);
    const lat = [0, 0, 0, 100, 100].map((y) => ORIGIN.lat + y / 110_574);
    const { network } = memoryNetwork(lon, lat, [
      { from: 0, to: 1, seconds: 10 },
      { from: 1, to: 2, seconds: 10 },
      ...twoWay([[2, 4, 100], [4, 3, 100], [3, 0, 100]]),
    ]);
    const m = await matrix(network, { sources: [at(50)], targets: [at(150)], maxMinutes: 60 });
    const back = await matrix(network, { sources: [at(150)], targets: [at(50)], maxMinutes: 60 });

    expect(m.minutes[0][0]).toBeCloseTo(10 / 60);
    expect(back.minutes[0][0]).toBeCloseTo((5 + 300 + 5) / 60);
    // Back the long way round: 50 m, up 100 m, west 200 m, down 100 m and 50 m east
    expect(back.distances[0][0]).toBeCloseTo(500, -1);
    expect(m.distances[0][0]).toBeCloseTo(100, -1);
  });

  it("gives the same lengths when it searches from the targets", async () => {
    const points = [at(-1500), at(-200), at(350), at(1200)];
    const many = await matrix(walk, { sources: points, targets: [at(100)], maxMinutes: 60 });
    const one = await matrix(walk, { sources: [at(100)], targets: points, maxMinutes: 60 });

    expect(many.distances.map((r) => r[0])).toEqual(one.distances[0].map((d) => expect.closeTo(d!, 3)));
  });
});
