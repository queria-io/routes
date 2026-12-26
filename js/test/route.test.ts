import { describe, expect, it } from "vitest";
import { matrix } from "../src/matrix";
import { route } from "../src/route";
import { memoryNetwork, twoWay } from "./fixture";

const ORIGIN = { lng: 139.4385, lat: 35.7108 };
const lngAt = (m: number) => ORIGIN.lng + m / (111_320 * Math.cos((ORIGIN.lat * Math.PI) / 180));
const latAt = (m: number) => ORIGIN.lat + m / 110_574;
const at = (x: number, y = 0) => ({ lng: lngAt(x), lat: latAt(y) });

/** 40 nodes 100 m apart on an east-west road, 75 seconds each on foot (80 m a minute) */
const xs = Array.from({ length: 40 }, (_, i) => (i - 20) * 100);
const walk = memoryNetwork(xs.map(lngAt), xs.map(() => ORIGIN.lat), twoWay(xs.slice(1).map((_, i) => [i, i + 1, 75]))).network;

describe("route", () => {
  it("returns the road, its length and minutes between two points", async () => {
    const r = await route(walk, { points: [at(-450), at(820)], maxMinutes: 60 });

    expect(r.legs[0]!.minutes).toBeCloseTo(1270 / 80, 3);
    expect(r.legs[0]!.distance).toBeCloseTo(1270, -1);
    expect(r.legs[0]!.coordinates).toHaveLength(15);
    expect(r.legs[0]!.coordinates[0][0]).toBeCloseTo(lngAt(-450), 6);
    expect(r.legs[0]!.coordinates.at(-1)![0]).toBeCloseTo(lngAt(820), 6);
  });

  it("gives the same minutes as the matrix", async () => {
    const points = [at(-1500), at(350), at(-200), at(1200)];
    const r = await route(walk, { points, maxMinutes: 60 });
    const m = await matrix(walk, { sources: points.slice(0, -1), targets: points.slice(1), maxMinutes: 60 });

    expect(r.legs.map((l) => l!.minutes)).toEqual(m.minutes.map((row, i) => expect.closeTo(row[i]!, 6)));
  });

  it("goes straight along the road between two points on the same arc", async () => {
    const r = await route(walk, { points: [at(-80), at(-20)], maxMinutes: 60 });

    expect(r.legs[0]!.minutes).toBeCloseTo(60 / 80);
    expect(r.legs[0]!.coordinates).toHaveLength(2);
  });

  it("takes the faster way around a one-way road", async () => {
    // A one-way road eastward along y = 0, and a two-way road back along y = 100
    const { network } = memoryNetwork([0, 100, 200, 0, 200].map(lngAt), [0, 0, 0, 100, 100].map(latAt), [
      { from: 0, to: 1, seconds: 10 },
      { from: 1, to: 2, seconds: 10 },
      ...twoWay([[2, 4, 100], [4, 3, 100], [3, 0, 100]]),
    ]);
    const back = await route(network, { points: [at(150), at(50)], maxMinutes: 60 });

    expect(back.legs[0]!.coordinates.map(([, lat]) => Math.round((lat - ORIGIN.lat) * 110_574))).toEqual([0, 0, 100, 100, 0, 0]);
  });

  it("takes any road at a junction that a point is snapped to", async () => {
    // A one-way loop of 220 seconds from (0, 0) to the east and back, and a two-way road from (0, 0) to the south
    const loop = [
      { from: 0, to: 1, seconds: 10 },
      { from: 1, to: 2, seconds: 100 },
      { from: 2, to: 3, seconds: 100 },
      { from: 3, to: 0, seconds: 10 },
    ];
    const { network } = memoryNetwork([0, 100, 200, 100, 0].map(lngAt), [0, 0, -50, -50, -100].map(latAt), [...loop, ...twoWay([[0, 4, 20]])]);
    // From the northwest, the nearest point of all three roads is (0, 0) itself
    for (const y of [2, 4, 6, 8, 10]) {
      const r = await route(network, { points: [at(-10, y), at(-10, -100), at(-10, y)], maxMinutes: 60 });

      expect(r.legs.map((l) => l!.minutes)).toEqual([expect.closeTo(20 / 60), expect.closeTo(20 / 60)]);
    }
  });

  it("leaves a leg empty beyond maxMinutes and a point with no road near it", async () => {
    const r = await route(walk, { points: [at(0), at(1500), { lng: 140.5, lat: 36.5 }], maxMinutes: 10 });

    expect(r.legs).toEqual([undefined, undefined]);
    expect(r.points[2]).toBeUndefined();
  });
});

describe("without a limit of minutes", () => {
  it("leaves a pair empty when no road joins the points", async () => {
    // The same road with a gap in the middle
    const parts = xs.slice(1).flatMap((_, i): [number, number, number][] => (i === 19 ? [] : [[i, i + 1, 75]]));
    const { network } = memoryNetwork(xs.map(lngAt), xs.map(() => ORIGIN.lat), twoWay(parts));
    const points = [at(-450), at(820)];

    expect((await route(network, { points, maxMinutes: Infinity })).legs).toEqual([undefined]);
    expect(await matrix(network, { sources: [points[0]], targets: [points[1]], maxMinutes: Infinity })).toMatchObject({
      minutes: [[null]],
      distances: [[null]],
    });
  });
});

describe("a network keeping only the out arcs", () => {
  it("gives the same routes and matrix as the network with both", async () => {
    const { network: out } = memoryNetwork(xs.map(lngAt), xs.map(() => ORIGIN.lat), twoWay(xs.slice(1).map((_, i) => [i, i + 1, 75])), "out");
    const points = [at(-1500), at(350), at(-200)];

    expect(await route(out, { points, maxMinutes: 60 })).toEqual(await route(walk, { points, maxMinutes: 60 }));
    const pairs = { sources: [at(-50)], targets: points, maxMinutes: 60 };
    expect(await matrix(out, pairs)).toEqual(await matrix(walk, pairs));
  });
});
