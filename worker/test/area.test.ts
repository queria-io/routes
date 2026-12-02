import { describe, expect, it } from "vitest";
import { boundingMeshes, circle, toMultiPolygon } from "../src/area";
import { firstReaching } from "../src/threshold";

const area2 = (ring: [number, number][]) =>
  ring.reduce((s, [x, y], i) => {
    const [nx, ny] = ring[(i + 1) % ring.length];
    return s + x * ny - nx * y;
  }, 0);

describe("circle", () => {
  it("draws 64 points counterclockwise at the radius", () => {
    const ring = circle(139.3952, 35.6713, 1000).coordinates[0][0];
    const kx = 111_195 * Math.cos((35.6713 * Math.PI) / 180);
    const distance = ([x, y]: [number, number]) =>
      Math.hypot((x - 139.3952) * kx, (y - 35.6713) * 111_195);

    expect(ring).toHaveLength(65);
    expect(ring[0]).toEqual(ring[64]);
    expect(area2(ring)).toBeGreaterThan(0);
    for (const p of ring) expect(Math.abs(distance(p) - 1000)).toBeLessThan(5);
  });
});

describe("toMultiPolygon", () => {
  it("closes rings and turns outer rings counterclockwise and holes clockwise", () => {
    const clockwise: [number, number][] = [
      [139, 35],
      [139, 35.01],
      [139.01, 35.01],
      [139.01, 35],
    ];
    const hole: [number, number][] = [
      [139.004, 35.004],
      [139.006, 35.004],
      [139.006, 35.006],
      [139.004, 35.006],
      [139.004, 35.004],
    ];
    const [[outer, inner]] = toMultiPolygon({
      type: "Feature",
      geometry: { type: "Polygon", coordinates: [clockwise, hole] },
    }).coordinates;

    expect(outer).toHaveLength(5);
    expect(outer[0]).toEqual(outer[4]);
    expect(area2(outer)).toBeGreaterThan(0);
    expect(area2(inner)).toBeLessThan(0);
  });
});

describe("boundingMeshes", () => {
  it("counts the 250m meshes of the bounding box", () => {
    // 250m メッシュは経度 1/320 度・緯度 1/480 度。ちょうど 2 × 3 個の矩形の内側
    const [x, y] = [139 + 0.5 / 320, 35 + 0.5 / 480];
    const area = toMultiPolygon({
      type: "Polygon",
      coordinates: [
        [
          [x, y],
          [x + 1 / 320, y],
          [x + 1 / 320, y + 2 / 480],
          [x, y + 2 / 480],
        ],
      ],
    });
    expect(boundingMeshes(area)).toBe(6);
  });
});

describe("firstReaching", () => {
  it("finds the least step at which the value reaches the target", async () => {
    const asked: number[] = [];
    const valueAt = async (step: number) => {
      asked.push(step);
      return step * 10;
    };

    expect(await firstReaching(60, 235, valueAt)).toBe(24);
    // 倍にしていく 1・2・4・8・16・32 と、16〜32 の二分探索
    expect(asked.length).toBeLessThan(12);
    expect(await firstReaching(60, 10, async (s) => s * 10)).toBe(1);
    expect(await firstReaching(60, 601, async (s) => s * 10)).toBeUndefined();
    expect(await firstReaching(60, 600, async (s) => s * 10)).toBe(60);
  });

  it("starts after the step already known to fall short", async () => {
    const asked: number[] = [];
    const valueAt = async (step: number) => {
      asked.push(step);
      return step * 10;
    };

    expect(await firstReaching(30, 95, valueAt, 7)).toBe(10);
    expect(Math.min(...asked)).toBeGreaterThan(7);
    expect(await firstReaching(30, 301, async (s) => s * 10, 7)).toBeUndefined();
  });
});
