import { describe, expect, it } from "vitest";
import { censusOf, facilitiesOf, meshValuesOf } from "../src/stats";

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

describe("facilitiesOf", () => {
  it("apportions the facility counts and counts only the meshes that have them", () => {
    const shares = [
      { code: "5339452611", share: 0.5 },
      { code: "5339452612", share: 1 },
    ];
    const rows = [
      { mesh_code: "5339452611", facility_count: 9n, food_count: 4n },
      { mesh_code: "5339452612", census_population: 50n },
    ];

    expect(facilitiesOf(shares, rows)).toMatchObject({
      facility_count: 5,
      food_count: 2,
      meshes: 1,
    });
    // 施設だけのメッシュは人口のメッシュに数えない
    expect(censusOf(shares, rows)).toMatchObject({ population: 50, meshes: 1 });
  });
});

describe("meshValuesOf", () => {
  it("returns each mesh's share and its values before apportioning", () => {
    expect(
      meshValuesOf(
        [
          { code: "5339452611", share: 0.123456 },
          { code: "5339452612", share: 1 },
        ],
        [{ mesh_code: "5339452611", census_population: 80n, facility_count: 3n }],
      ),
    ).toEqual([
      { mesh_code: "5339452611", share: 0.1235, population: 80, households: null, facilities: 3 },
      { mesh_code: "5339452612", share: 1, population: null, households: null, facilities: null },
    ]);
  });
});
