import { describe, expect, it } from "vitest";
import type { MultiPolygon } from "../src/contour";
import { meshCell, meshCode, meshShares } from "../src/mesh";

const cellOf = (lng: number, lat: number, size: 1000 | 500 | 250 | 125) => {
  const c = meshCell(size);
  return [Math.floor(lng / c.lng), Math.floor(lat / c.lat)] as [number, number];
};

describe("meshCode", () => {
  it("新宿駅を含む 3 次メッシュ", () => {
    expect(meshCode(cellOf(139.7006, 35.6896, 1000), 1000)).toBe("53394526");
  });

  it("分割メッシュは 3 次メッシュの後に 1〜4 を足す", () => {
    expect(meshCode(cellOf(139.7006, 35.6896, 250), 250)).toMatch(/^53394526[1-4]{2}$/);
    expect(meshCode(cellOf(139.7006, 35.6896, 125), 125)).toMatch(/^53394526[1-4]{3}$/);
  });

  it("南西の角は 1、北東の角は 4", () => {
    const sw = cellOf(139.7 + 1e-9, 35.6833334 + 1e-7, 500);
    expect(meshCode(sw, 500).slice(-1)).toBe("1");
    expect(meshCode([sw[0] + 1, sw[1] + 1], 500).slice(-1)).toBe("4");
  });
});

describe("meshShares", () => {
  const cell = meshCell(250);
  const rect = (x0: number, y0: number, x1: number, y1: number): MultiPolygon => ({
    type: "MultiPolygon",
    coordinates: [
      [
        [
          [x0, y0],
          [x1, y0],
          [x1, y1],
          [x0, y1],
          [x0, y0],
        ].map(([x, y]): [number, number] => [x * cell.lng, y * cell.lat]),
      ],
    ],
  });
  const base = [139.7 / cell.lng, 35.7 / cell.lat].map(Math.floor);

  it("gives the share of each mesh that a rectangle covers", () => {
    const [x, y] = base;
    const shares = meshShares(rect(x + 0.5, y, x + 2, y + 1), 250);

    expect(shares.map((s) => s.share).sort()).toEqual([0.5, 1]);
    expect(shares.find((s) => s.share === 1)?.code).toBe(meshCode([x + 1, y], 250));
  });

  it("leaves out the hole", () => {
    const [x, y] = base;
    const outer = rect(x, y, x + 3, y + 3).coordinates[0][0];
    const hole = rect(x + 1, y + 1, x + 2, y + 2).coordinates[0][0].reverse();
    const shares = meshShares({ type: "MultiPolygon", coordinates: [[outer, hole]] }, 250);

    expect(shares).toHaveLength(8);
    expect(shares.every((s) => s.share === 1)).toBe(true);
  });

  it("returns nothing for an empty area", () => {
    expect(meshShares({ type: "MultiPolygon", coordinates: [] }, 250)).toEqual([]);
  });
});
