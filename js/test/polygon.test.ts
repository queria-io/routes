import { describe, expect, it } from "vitest";
import type { Cell } from "../src/isochrone";
import { cellsToPolygon } from "../src/polygon";

const square = (x0: number, y0: number, n: number): Cell[] =>
  Array.from({ length: n * n }, (_, i): Cell => [x0 + (i % n), y0 + Math.floor(i / n)]);

describe("cellsToPolygon", () => {
  it("outlines one cell counterclockwise", () => {
    expect(cellsToPolygon([[2, 3]], 1).coordinates).toEqual([
      [[[2, 3], [3, 3], [3, 4], [2, 4], [2, 3]]],
    ]);
  });

  it("merges cells that share a side and drops straight corners", () => {
    const { coordinates } = cellsToPolygon(square(0, 0, 3), 0.5);
    expect(coordinates).toHaveLength(1);
    expect(coordinates[0]).toEqual([[[0, 0], [1.5, 0], [1.5, 1.5], [0, 1.5], [0, 0]]]);
  });

  it("keeps cells that touch only at a corner apart", () => {
    expect(cellsToPolygon([[0, 0], [1, 1]], 1).coordinates).toHaveLength(2);
  });

  it("makes a hole clockwise inside its polygon, and an island inside the hole", () => {
    const ring = square(0, 0, 5).filter(([x, y]) => !(x >= 1 && x <= 3 && y >= 1 && y <= 3));
    const { coordinates } = cellsToPolygon([...ring, [2, 2]], 1);
    const big = coordinates.find((p) => p.length === 2)!;
    expect(big[1]).toEqual([[1, 1], [1, 4], [4, 4], [4, 1], [1, 1]]);
    expect(coordinates.find((p) => p.length === 1)![0]).toEqual([[2, 2], [3, 2], [3, 3], [2, 3], [2, 2]]);
  });

  it("splits a ring that closes on itself at a corner into an outer ring and a hole", () => {
    // A ring of cells around (1, 1) whose ends (0, 1) and (1, 0) touch only at the corner (1, 1)
    const cells: Cell[] = [[0, 1], [0, 2], [1, 2], [2, 2], [2, 1], [2, 0], [1, 0]];
    const { coordinates } = cellsToPolygon(cells, 1);
    const simple = (r: [number, number][]) => new Set(r.slice(0, -1).map(String)).size === r.length - 1;

    expect(coordinates).toHaveLength(1);
    expect(coordinates[0]).toHaveLength(2);
    expect(coordinates[0].every(simple)).toBe(true);
  });

  it("splits a hole of two cells touching at a corner into two holes", () => {
    const cells = square(0, 0, 4).filter(([x, y]) => !((x === 1 && y === 1) || (x === 2 && y === 2)));
    const { coordinates } = cellsToPolygon(cells, 1);

    expect(coordinates).toHaveLength(1);
    const holes = coordinates[0].slice(1);
    expect(holes).toHaveLength(2);
    // Each hole is one clockwise square: [x, y] corners of the cell (1, 1) and of the cell (2, 2)
    const corners = holes.map((h) => h.slice(0, -1).map(String).sort());
    expect(corners.sort()).toEqual([
      ["1,1", "1,2", "2,1", "2,2"],
      ["2,2", "2,3", "3,2", "3,3"],
    ]);
  });

  it("returns no polygon for no cells", () => {
    expect(cellsToPolygon([], 0.001).coordinates).toEqual([]);
  });
});
