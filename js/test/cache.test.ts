import { describe, expect, it } from "vitest";
import { cached, pmtilesNetworks, readingAhead } from "../src/source";
import type { ProfileTile } from "../src/tiles";

describe("cached", () => {
  it("reads a tile once", async () => {
    const reads: number[] = [];
    const get = cached(async (t) => (reads.push(t), t));
    await Promise.all([get(1), get(1), get(2)]);

    expect(reads).toEqual([1, 2]);
  });

  it("drops the least recently used tile", async () => {
    const reads: number[] = [];
    const get = cached(async (t) => (reads.push(t), t), 2);
    for (const t of [1, 2, 1, 3, 1, 2]) await get(t);

    expect(reads).toEqual([1, 2, 3, 2]);
  });

  it("drops the least recently used tiles past the bytes given", async () => {
    const reads: number[] = [];
    const get = cached(async (t) => (reads.push(t), t), 100, 20, () => 10);
    for (const t of [1, 2, 1, 3, 1, 2]) await get(t);

    expect(reads).toEqual([1, 2, 3, 2]);
  });

  it("reads again after a failed read", async () => {
    let fail = true;
    const get = cached(async (t) => {
      if (fail) throw new Error("503");
      return t;
    });
    await expect(get(1)).rejects.toThrow("503");
    fail = false;

    expect(await get(1)).toBe(1);
  });
});

describe("pmtilesNetworks", () => {
  it("shares the node tiles and opens each archive once", () => {
    const opened: string[] = [];
    const networks = pmtilesNetworks((name) => (opened.push(name), `https://example.invalid/${name}.pmtiles`));
    const walk = networks("walk");
    const car = networks("car");

    expect(walk.nodes).toBe(car.nodes);
    expect(networks("walk").profile).toBe(walk.profile);
    expect(opened).toEqual(["nodes", "walk", "car"]);
  });
});

describe("readingAhead", () => {
  it("starts reading the linked profile tiles and the node tiles, without going further", async () => {
    const profiles: number[] = [];
    const nodes: number[] = [];
    const links: Record<number, number[]> = { 1: [2, 3, 2], 2: [1, 4], 3: [1] };
    const tile = (t: number) => ({ extTile: Uint32Array.from(links[t] ?? []) }) as ProfileTile;
    const profile = readingAhead(
      async (t) => (profiles.push(t), tile(t)),
      async (t) => (nodes.push(t), undefined),
    );
    await profile(1);
    await new Promise((r) => setTimeout(r));

    expect(profiles).toEqual([1, 2, 3]);
    expect(nodes.sort((a, b) => a - b)).toEqual([1, 2, 3]);
  });
});
