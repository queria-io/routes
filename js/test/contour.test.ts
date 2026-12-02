import { describe, expect, it } from "vitest";
import { area2, contour, type Grid } from "../src/contour";

/** A grid of 1 × 1 cells from rows of values, the first row at the bottom */
const grid = (rows: number[][]): Grid => ({
  x0: 0,
  y0: 0,
  dx: 1,
  dy: 1,
  w: rows[0].length,
  h: rows.length,
  values: Float32Array.from(rows.flat()),
});
const X = 9;

describe("contour", () => {
  it("draws a point inside as a diamond halfway to its neighbors", () => {
    const { coordinates } = contour(grid([[X, X, X], [X, 0, X], [X, X, X]]), 1, 2);

    expect(coordinates).toHaveLength(1);
    expect(area2(coordinates[0][0].slice(0, -1))).toBeCloseTo(1);
    expect(coordinates[0][0]).toContainEqual([1, 0.5]);
  });

  it("places the outline by the values on either side", () => {
    const { coordinates } = contour(grid([[X, X, X], [X, 0, 4], [X, X, X]]), 1, 4);

    expect(coordinates[0][0]).toContainEqual([1.25, 1]);
  });

  it("makes a hole for a point out of reach inside the area", () => {
    const rows = [
      [X, X, X, X, X],
      [X, 0, 0, 0, X],
      [X, 0, X, 0, X],
      [X, 0, 0, 0, X],
      [X, X, X, X, X],
    ];
    const { coordinates } = contour(grid(rows), 1, 2);

    expect(coordinates).toHaveLength(1);
    expect(coordinates[0]).toHaveLength(2);
    expect(area2(coordinates[0][0].slice(0, -1))).toBeGreaterThan(0);
    expect(area2(coordinates[0][1].slice(0, -1))).toBeLessThan(0);
  });

  it("keeps two points that touch only at a corner apart when the middle is out", () => {
    const rows = [
      [X, X, X, X],
      [X, 0, X, X],
      [X, X, 0, X],
      [X, X, X, X],
    ];

    expect(contour(grid(rows), 0.5, 2).coordinates).toHaveLength(2);
    expect(contour(grid(rows), 1, 2).coordinates).toHaveLength(1);
  });

  it("draws nothing when nothing is inside", () => {
    expect(contour(grid([[X, X], [X, X]]), 1, 2).coordinates).toEqual([]);
  });
});
