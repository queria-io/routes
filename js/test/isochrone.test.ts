import { describe, expect, it } from "vitest";
import { isochrone } from "../src/isochrone";
import { nodeKey, reachedCount, search } from "../src/search";
import { parseProfileTile } from "../src/tiles";
import { encodeProfileTile, memoryNetwork, twoWay } from "./fixture";

/** The middle of one zoom-12 tile, so that the test roads stay inside it */
const ORIGIN = { lng: 139.4385, lat: 35.7108 };
/** Longitudes of nodes on an east-west line, x in units of gridM meters from ORIGIN */
const line = (xs: number[], gridM: number) =>
  xs.map((x) => ORIGIN.lng + (x * gridM) / (111_320 * Math.cos((ORIGIN.lat * Math.PI) / 180)));

describe("tiles", () => {
  it("reads both sections of a one-way arc", () => {
    const g = parseProfileTile(encodeProfileTile(3, [{ from: 0, to: 2, seconds: 12.5, startable: false }]));

    expect([...g.out.first]).toEqual([0, 1, 1, 1]);
    expect([...g.in.first]).toEqual([0, 0, 0, 1]);
    expect([g.out.head[0], g.out.time[0], g.out.attr[0]]).toEqual([2, 125, 0]);
    expect(g.in.head[0]).toBe(0);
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
    const cells = await isochrone(network, { center: ORIGIN, minutes: 1, deg: 0.0001 });

    expect(cells.length).toBeGreaterThan(2);
  });

  it("paints the road around the center when neither end is within the limit", async () => {
    // A 900 m road (11.25 minutes on foot) with the center in the middle. 2 minutes reach 160 m each way
    const lon = line([-450, 450], 1);
    const { network } = memoryNetwork(lon, lon.map(() => ORIGIN.lat), twoWay([[0, 1, 675]]));
    const deg = 0.0001;
    const xs = (await isochrone(network, { center: ORIGIN, minutes: 2, deg })).map(([cx]) => cx);
    const at = (m: number) => Math.floor(line([m], 1)[0] / deg);

    expect(xs).toContain(at(0));
    expect(xs).toContain(at(-150));
    expect(xs).toContain(at(150));
    expect(xs).not.toContain(at(-250));
  });

  it("paints a one-way road from the center back to where it can be entered", async () => {
    // One-way 0 → 1, 1 km in 1 minute. The center is 100 m before node 1. Coming in, half a
    // minute reaches 500 m back up the road; nothing beyond the center counts
    const lon = line([0, 1000], 1);
    const center = { lng: line([900], 1)[0], lat: ORIGIN.lat };
    const { network } = memoryNetwork(lon, lon.map(() => ORIGIN.lat), [{ from: 0, to: 1, seconds: 60 }]);
    const deg = 0.0001;
    const xs = (await isochrone(network, { center, minutes: 0.5, deg })).map(([cx]) => cx);
    const at = (m: number) => Math.floor(line([m], 1)[0] / deg);

    expect(xs).toContain(at(900));
    expect(xs).toContain(at(500));
    expect(xs).not.toContain(at(300));
    expect(xs).not.toContain(at(950));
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
    // a-b is 100 m, b-f 1,600 m (20 minutes at 80 m/min). 15 minutes from a reach 40% of b-f
    const lon = line([0, 1, 17], 100);
    const lat = lon.map(() => ORIGIN.lat);
    // Thirty short roads near a, so that a is not taken for an isolated piece of road
    const spurLon = Array.from({ length: 30 }, (_, i) => lon[0] - (i + 1) * 1e-5);
    const { network } = memoryNetwork(
      [...lon, ...spurLon],
      [...lat, ...spurLon.map(() => ORIGIN.lat)],
      twoWay([[0, 1, 75], [1, 2, 1200], [0, 3, 1], ...spurLon.slice(1).map((_, i): [number, number, number] => [i + 3, i + 4, 1])]),
    );
    const deg = 0.001;
    const cells = await isochrone(network, { center: { lng: lon[0], lat: ORIGIN.lat }, minutes: 15, deg, direction: "out" });
    const xs = cells.map(([cx]) => cx);
    const at = (ratio: number) => Math.floor((lon[1] + (lon[2] - lon[1]) * ratio) / deg);

    expect(xs).toContain(at(0.4));
    expect(xs).not.toContain(Math.floor(lon[2] / deg));
  });
});
