import { describe, expect, it } from "vitest";
import { censusOf } from "../src/stats";

describe("censusOf", () => {
  it("multiplies each mesh by its share and rounds the sums", () => {
    const census = censusOf(
      [
        { code: "5339452611", share: 1 },
        { code: "5339452612", share: 0.25 },
        { code: "5339452613", share: 0.5 },
      ],
      [
        { mesh_code: "5339452611", census_population: 100n, census_population_65_over: 30n },
        { mesh_code: "5339452612", census_population: 10n, census_population_65_over: null },
      ],
    );

    expect(census).toMatchObject({
      population: 103,
      population_65_over: 30,
      households: 0,
      meshes: 2,
    });
  });
});
