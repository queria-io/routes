// 本番と同じデータ (data.queria.io の routing・area_profile) で、到達圏と stats=census の値、
// 到達圏の周りに置いた 200 地点から中心までの所要時間を計算する。
// 使い方: tsx bench/accuracy/run.mts SITES_JSON OUT_JSON
import { readFile, writeFile } from "node:fs/promises";
import { isochrone, matrix, meshShares } from "@queria-io/routing";
import { fromDataset } from "../../src/source";
import { censusOf, fromMeshDataset } from "../../src/stats";

// API と同じ格子の間隔
const SPACING: Record<string, number> = { walk: 30, bike: 30, car: 50 };
const CASES = [
  { mode: "walk", minutes: 10 },
  { mode: "walk", minutes: 15 },
  { mode: "bike", minutes: 10 },
  { mode: "car", minutes: 10 },
];

const [sitesPath, outPath] = process.argv.slice(2);
const sites: { name: string; center: { lng: number; lat: number } }[] = JSON.parse(
  await readFile(sitesPath, "utf8"),
);
// 読んだ範囲は手元に持ち、同じ範囲を読み直さない
const kept = new Map<string, Response>();
const cache = {
  match: async (url: RequestInfo | URL) => kept.get(String(url))?.clone(),
  put: async (url: RequestInfo | URL, res: Response) => void kept.set(String(url), res),
};
const loaded = await fromDataset("queria/routing", { cache })();
const meshes = await fromMeshDataset("queria/area_profile")();

// 決まった種の乱数 (Park–Miller)
const random = (seed: number) => () => (seed = (seed * 16807) % 2147483647) / 2147483647;

const out = [];
for (const site of sites) {
  for (const { mode, minutes } of CASES) {
    const area = await isochrone(loaded.network(mode), {
      center: site.center,
      minutes,
      spacing: SPACING[mode],
    });
    const shares = meshShares(area, 250);
    const census = censusOf(shares, await meshes.rows(shares.map((s) => s.code)));
    // 到達圏の外接矩形を各辺 15% 広げた範囲に 200 地点を置く
    const points = area.coordinates.flat(2);
    const [x0, x1] = [Math.min(...points.map((p) => p[0])), Math.max(...points.map((p) => p[0]))];
    const [y0, y1] = [Math.min(...points.map((p) => p[1])), Math.max(...points.map((p) => p[1]))];
    const rnd = random(1);
    const sources = Array.from({ length: 200 }, () => ({
      lng: x0 + (x1 - x0) * (rnd() * 1.3 - 0.15),
      lat: y0 + (y1 - y0) * (rnd() * 1.3 - 0.15),
    }));
    const m = await matrix(loaded.network(mode), {
      sources,
      targets: [site.center],
      maxMinutes: minutes * 2,
    });
    out.push({
      ...site,
      mode,
      minutes,
      area,
      shares,
      census,
      sources,
      minutesTo: m.minutes.map((row) => row[0]),
      versions: { routing: loaded.version, area_profile: meshes.version },
    });
    console.error(site.name, mode, minutes, census.population);
  }
}
await writeFile(outPath, JSON.stringify(out));
