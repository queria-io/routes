import { describe, expect, it } from "vitest";
import { censusOf, facilitiesOf, insideArea, meshValuesOf } from "../src/stats";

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

/** 経度 0〜1・緯度 0〜1 の正方形 (内側に 0.4〜0.6 の穴) */
const square = {
  type: "MultiPolygon" as const,
  coordinates: [
    [
      [
        [0, 0],
        [1, 0],
        [1, 1],
        [0, 1],
        [0, 0],
      ],
      [
        [0.4, 0.4],
        [0.4, 0.6],
        [0.6, 0.6],
        [0.6, 0.4],
        [0.4, 0.4],
      ],
    ],
  ] as [number, number][][][],
};

describe("insideArea", () => {
  it("tells points inside from points outside or in a hole", () => {
    expect(insideArea(square, [0.2, 0.2])).toBe(true);
    expect(insideArea(square, [0.5, 0.5])).toBe(false);
    expect(insideArea(square, [1.5, 0.5])).toBe(false);
  });
});

describe("facilitiesOf", () => {
  it("adds the counts of whole meshes and counts the points inside in edge meshes", () => {
    const shares = [
      { code: "5339452611", share: 0.5 },
      { code: "5339452612", share: 1 },
    ];
    const rows = [
      { mesh_code: "5339452611", facility_count: 9n, food_count: 4n },
      { mesh_code: "5339452612", facility_count: 3n, food_count: 1n, census_population: 50n },
    ];
    const points = [
      { mesh_code: "5339452611", longitude: 0.2, latitude: 0.2, category: "food" },
      { mesh_code: "5339452611", longitude: 0.3, latitude: 0.2, category: null },
      { mesh_code: "5339452611", longitude: 1.5, latitude: 0.2, category: "food" },
      // 丸ごと入るメッシュの点はメッシュの件数で数えているので、二重に数えない
      { mesh_code: "5339452612", longitude: 0.2, latitude: 0.2, category: "food" },
    ];

    expect(facilitiesOf(shares, rows, points, square)).toMatchObject({
      facility_count: 5,
      food_count: 2,
      grocery_count: 0,
      meshes: 2,
    });
  });

  it("counts only the meshes that have facility rows", () => {
    const shares = [{ code: "5339452611", share: 1 }];
    const rows = [{ mesh_code: "5339452611", census_population: 50n }];

    expect(facilitiesOf(shares, rows, [], square)).toMatchObject({ facility_count: 0, meshes: 0 });
    // 施設だけのメッシュは人口のメッシュに数えない
    expect(censusOf(shares, rows)).toMatchObject({ population: 50, meshes: 1 });
  });
});

describe("meshValuesOf", () => {
  const none = { national: null, prefecture: null, city: null };

  it("returns each mesh's share and its values before apportioning", () => {
    expect(
      meshValuesOf(
        [
          { code: "5339452611", share: 0.123456 },
          { code: "5339452612", share: 1 },
        ],
        [
          {
            mesh_code: "5339452611",
            census_population: 80n,
            facility_count: 3n,
            census_population_pct_national: 41.2,
            census_population_pct_prefecture: 30.5,
            census_population_pct_city: 12,
          },
        ],
      ),
    ).toEqual([
      {
        mesh_code: "5339452611",
        share: 0.1235,
        population: 80,
        households: null,
        facilities: 3,
        percentile: {
          population: { national: 41.2, prefecture: 30.5, city: 12 },
          aged_65_over_rate: none,
          facilities: none,
        },
      },
      {
        mesh_code: "5339452612",
        share: 1,
        population: null,
        households: null,
        facilities: null,
        percentile: { population: none, aged_65_over_rate: none, facilities: none },
      },
    ]);
  });
});
