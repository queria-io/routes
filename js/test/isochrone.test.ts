import { describe, expect, it } from "vitest";
import type { MultiPolygon } from "../src/contour";
import { isochrone, isochroneLevels } from "../src/isochrone";
import { nodeKey, reachedCount, search } from "../src/search";
import { parseProfileTile, sectionOf } from "../src/tiles";
import { encodeProfileTile, memoryNetwork, twoWay } from "./fixture";

/** The middle of one zoom-12 tile, so that the test roads stay inside it */
const ORIGIN = { lng: 139.4385, lat: 35.7108 };
/** Longitudes of nodes on an east-west line, x in units of gridM meters from ORIGIN */
const line = (xs: number[], gridM: number) =>
  xs.map((x) => ORIGIN.lng + (x * gridM) / (111_320 * Math.cos((ORIGIN.lat * Math.PI) / 180)));

/** Whether a point lies in the area (even-odd over all rings) */
const covers = (area: MultiPolygon, lng: number, lat = ORIGIN.lat) =>
  area.coordinates.flat().reduce(
    (odd, ring) =>
      ring.slice(1).reduce((o, [nx, ny], i) => {
        const [x, y] = ring[i];
        return y > lat !== ny > lat && lng < ((nx - x) * (lat - y)) / (ny - y) + x ? !o : o;
      }, odd),
    false,
  );

describe("tiles", () => {
  it("reads both sections of a one-way arc", () => {
    const g = parseProfileTile(encodeProfileTile(3, [{ from: 0, to: 2, seconds: 12.5, startable: false }]));

    const [out, back] = [sectionOf(g, "out"), sectionOf(g, "in")];

    expect([...out.first]).toEqual([0, 1, 1, 1]);
    expect([...back.first]).toEqual([0, 0, 0, 1]);
    expect([out.head[0], out.time[0], out.attr[0]]).toEqual([2, 125, 0]);
    expect(back.head[0]).toBe(0);
  });

  it("keeps only the arcs of one direction when asked", () => {
    const encoded = encodeProfileTile(3, [{ from: 0, to: 2, seconds: 12.5 }]);
    const g = parseProfileTile(encoded, "in");

    expect(g.out).toBeUndefined();
    expect([...sectionOf(g, "in").first]).toEqual([0, 0, 0, 1]);
    expect(() => sectionOf(g, "out")).toThrow();
  });
});

describe("search", () => {
  it("follows one-way arcs only forward when going out", async () => {
    const lon = line([0, 1, 2], 100);
    const { network, tile } = memoryNetwork(lon, lon.map(() => ORIGIN.lat), [
      { from: 0, to: 1, seconds: 60 },
      { from: 1, to: 2, seconds: 60 },
    ]);
    const out = await search(network, new Map([[nodeKey(tile, 1), 0]]), 10, "out");
    const back = await search(network, new Map([[nodeKey(tile, 1), 0]]), 10, "in");

    expect([...out.minutes.get(tile)!]).toEqual([Infinity, 0, 1]);
    expect([...back.minutes.get(tile)!]).toEqual([1, 0, Infinity]);
  });
});

describe("isochrone", () => {
  it("does not start on an isolated piece of road nearer than the network", async () => {
    // Nodes 0-1: a 10 m piece right at the center. Nodes 2..41: a line of 40 nodes 50 m away
    const lon = [ORIGIN.lng, ...line([0.1], 10), ...line(Array.from({ length: 40 }, (_, i) => i), 10)];
    const lat = [ORIGIN.lat, ORIGIN.lat, ...Array.from({ length: 40 }, () => ORIGIN.lat + 50 / 110_574)];
    const roads = Array.from({ length: 39 }, (_, i): [number, number, number] => [i + 2, i + 3, 7.5]);
    const { network } = memoryNetwork(lon, lat, twoWay([[0, 1, 7.5], ...roads]));
    const area = await isochrone(network, { center: ORIGIN, minutes: 1, spacing: 5, offRoad: 10 });

    expect(covers(area, line([3], 10)[0], ORIGIN.lat + 50 / 110_574)).toBe(true);
  });

  it("paints the road around the center when neither end is within the limit", async () => {
    // A 900 m road (11.25 minutes on foot) with the center in the middle. 2 minutes reach 160 m each way
    const lon = line([-450, 450], 1);
    const { network } = memoryNetwork(lon, lon.map(() => ORIGIN.lat), twoWay([[0, 1, 675]]));
    const area = await isochrone(network, { center: ORIGIN, minutes: 2, spacing: 10, offRoad: 20 });
    const at = (m: number) => covers(area, line([m], 1)[0]);

    expect([at(0), at(-150), at(150)]).toEqual([true, true, true]);
    expect([at(-250), at(250)]).toEqual([false, false]);
  });

  it("paints a one-way road from the center back to where it can be entered", async () => {
    // One-way 0 → 1, 1 km in 1 minute. The center is 100 m before node 1. Coming in, half a
    // minute reaches 500 m back up the road; nothing beyond the center counts
    const lon = line([0, 1000], 1);
    const center = { lng: line([900], 1)[0], lat: ORIGIN.lat };
    const { network } = memoryNetwork(lon, lon.map(() => ORIGIN.lat), [{ from: 0, to: 1, seconds: 60 }]);
    const area = await isochrone(network, { center, minutes: 0.5, spacing: 10, offRoad: 20 });
    const at = (m: number) => covers(area, line([m], 1)[0]);

    expect([at(900), at(500)]).toEqual([true, true]);
    expect([at(300), at(950)]).toEqual([false, false]);
  });
});

describe("isochroneLevels", () => {
  it("draws the area of isochrone for each minutes up to the search, within a grid step", async () => {
    // A 3 km road with the center in the middle, roads every 100 m (75 seconds on foot)
    const lon = line(Array.from({ length: 31 }, (_, i) => i - 15), 100);
    const { network } = memoryNetwork(lon, lon.map(() => ORIGIN.lat), twoWay(lon.slice(1).map((_, i) => [i, i + 1, 75])));
    const levels = await isochroneLevels(network, { center: ORIGIN, minutes: 12 });

    const width = (area: MultiPolygon) => {
      const xs = area.coordinates.flat(2).map(([x]) => x);
      return (Math.max(...xs) - Math.min(...xs)) * 111_320 * Math.cos((ORIGIN.lat * Math.PI) / 180);
    };
    for (const minutes of [3, 7, 12]) {
      const once = await isochrone(network, { center: ORIGIN, minutes });
      // The grid starts where the reached roads end, so the outline moves by less than its spacing (30 m)
      expect(Math.abs(width(levels(minutes)) - width(once))).toBeLessThan(30);
    }
  });

  it("stops at the minutes searched", async () => {
    const lon = line(Array.from({ length: 31 }, (_, i) => i - 15), 100);
    const { network } = memoryNetwork(lon, lon.map(() => ORIGIN.lat), twoWay(lon.slice(1).map((_, i) => [i, i + 1, 75])));
    const levels = await isochroneLevels(network, { center: ORIGIN, minutes: 5 });

    expect(levels(20)).toEqual(levels(5));
  });
});

/*
 * Cases taken from Valhalla's test/isochrone.cc (OriginEdge, LongEdge).
 * Valhalla is MIT licensed. Copyright (c) 2018 Valhalla contributors,
 * Copyright (c) 2015-2017 Mapillary AB, Mapzen
 */
describe("Valhalla isochrone cases", () => {
  it("OriginEdge: from b, 10 minutes reach neither a nor c 2 km away", async () => {
    const lon = line([-1, 0, 1], 2000);
    const { network, tile } = memoryNetwork(lon, lon.map(() => ORIGIN.lat), twoWay([[0, 1, 1500], [1, 2, 1500]]));
    const r = await search(network, new Map([[nodeKey(tile, 1), 0]]), 10, "out");

    expect(reachedCount(r)).toBe(1);
    expect([...r.minutes.get(tile)!]).toEqual([Infinity, 0, Infinity]);
  });

  it("LongEdge: a long road b-f is inside the area up to the point the limit reaches", async () => {
    // a-b is 100 m, b-f 1,600 m (20 minutes at 80 m/min). 15 minutes from a reach 68.75% of b-f
    const lon = line([0, 1, 17], 100);
    const lat = lon.map(() => ORIGIN.lat);
    // Thirty short roads near a, so that a is not taken for an isolated piece of road
    const spurLon = Array.from({ length: 30 }, (_, i) => lon[0] - (i + 1) * 1e-5);
    const { network } = memoryNetwork(
      [...lon, ...spurLon],
      [...lat, ...spurLon.map(() => ORIGIN.lat)],
      twoWay([[0, 1, 75], [1, 2, 1200], [0, 3, 1], ...spurLon.slice(1).map((_, i): [number, number, number] => [i + 3, i + 4, 1])]),
    );
    const area = await isochrone(network, { center: { lng: lon[0], lat: ORIGIN.lat }, minutes: 15, direction: "out" });
    const at = (ratio: number) => covers(area, lon[1] + (lon[2] - lon[1]) * ratio);

    expect(at(0.65)).toBe(true);
    expect([at(0.72), at(1)]).toEqual([false, false]);
  });
});

describe("networks keeping one direction", () => {
  // A 6 × 6 grid 100 m apart: two-way roads east-west, one-way roads north on even columns and south on odd ones
  const N = 6;
  const kx = 111_320 * Math.cos((ORIGIN.lat * Math.PI) / 180);
  const at = (i: number) => [ORIGIN.lng + ((i % N) * 100) / kx, ORIGIN.lat + (Math.floor(i / N) * 100) / 110_574];
  const lon = Array.from({ length: N * N }, (_, i) => at(i)[0]);
  const lat = Array.from({ length: N * N }, (_, i) => at(i)[1]);
  const arcs = Array.from({ length: N * N }, (_, i) => [
    ...(i % N < N - 1 ? twoWay([[i, i + 1, 75]]) : []),
    ...(i < N * (N - 1) ? [(i % N) % 2 ? { from: i + N, to: i, seconds: 60 } : { from: i, to: i + N, seconds: 60 }] : []),
  ]).flat();
  const center = { lng: lon[14] + 20 / kx, lat: lat[14] + 30 / 110_574 };

  it("draw the same isochrones as the network with both", async () => {
    for (const direction of ["in", "out"] as const) {
      const both = await isochrone(memoryNetwork(lon, lat, arcs).network, { center, minutes: 4, direction });
      const one = await isochrone(memoryNetwork(lon, lat, arcs, direction).network, { center, minutes: 4, direction });
      expect(one).toEqual(both);
    }
  });
});

describe("reads", () => {
  it("asks for the nodes and the roads around the start together", async () => {
    const { network } = memoryNetwork([139.7, 139.701], [35.7, 35.7], twoWay([[0, 1, 60]]));
    const asked: string[] = [];
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    const slow = {
      nodes: async (t: number) => (asked.push("nodes"), await held, network.nodes(t)),
      profile: async (t: number) => (asked.push("profile"), await held, network.profile(t)),
    };
    const area = isochrone(slow, { center: { lng: 139.7, lat: 35.7 }, minutes: 5 });
    await Promise.resolve();
    expect(new Set(asked)).toEqual(new Set(["nodes", "profile"]));
    release();
    expect((await area).coordinates.length).toBeGreaterThan(0);
  });
});
