// stats を数える範囲。円 (中心と半径) と、利用者が渡す GeoJSON の多角形を、到達圏と同じ MultiPolygon
// (外周は反時計回り、穴は時計回り) にする
import { type Cell, meshCell, type MultiPolygon } from "@queria-io/routing";

type Ring = [number, number][];

/** 地球半径 (m)。queria.io の SQL の関数 trade_area_* (DuckDB の ST_Distance_Sphere) と同じ値 */
const EARTH_RADIUS_M = 6371000;
/** 円の頂点の数。trade_area_* と同じ */
const CIRCLE_VERTICES = 64;

const round7 = (x: number) => Math.round(x * 1e7) / 1e7;

/** 環の符号つき面積の 2 倍。反時計回りなら正 */
const area2 = (ring: Ring) =>
  ring.reduce((s, [x, y], i) => {
    const [nx, ny] = ring[(i + 1) % ring.length];
    return s + x * ny - nx * y;
  }, 0);

/** 環を閉じ、向きを外周は反時計回り・穴は時計回りにそろえる */
const orient = (ring: Ring, outer: boolean): Ring => {
  const [first, last] = [ring[0], ring.at(-1)!];
  const closed: Ring = first[0] === last[0] && first[1] === last[1] ? ring : [...ring, first];
  return area2(closed) > 0 === outer ? closed : closed.toReversed();
};

/**
 * 中心から半径 radiusM の円。球面上で中心から 64 方位に radiusM 進んだ点を結び、1e-7 度に丸める。
 * queria.io の trade_area_* の円と同じ頂点になる
 */
export const circle = (lng: number, lat: number, radiusM: number): MultiPolygon => {
  const [lat1, lng1, d] = [(lat * Math.PI) / 180, (lng * Math.PI) / 180, radiusM / EARTH_RADIUS_M];
  const ring = Array.from({ length: CIRCLE_VERTICES + 1 }, (_, i): [number, number] => {
    const b = (2 * Math.PI * (i % CIRCLE_VERTICES)) / CIRCLE_VERTICES;
    const lat2 = Math.asin(
      Math.sin(lat1) * Math.cos(d) + Math.cos(lat1) * Math.sin(d) * Math.cos(b),
    );
    const lng2 =
      lng1 +
      Math.atan2(
        Math.sin(b) * Math.sin(d) * Math.cos(lat1),
        Math.cos(d) - Math.sin(lat1) * Math.sin(lat2),
      );
    return [round7((lng2 * 180) / Math.PI), round7((lat2 * 180) / Math.PI)];
  });
  return { type: "MultiPolygon", coordinates: [[orient(ring, true)]] };
};

/** GeoJSON の Polygon か MultiPolygon (Feature に包んでもよい) */
export type AreaInput =
  | { type: "Polygon"; coordinates: Ring[] }
  | { type: "MultiPolygon"; coordinates: Ring[][] }
  | { type: "Feature"; geometry: AreaInput };

/** 渡された多角形を MultiPolygon にする。各多角形の最初の環を外周、残りを穴とする */
export const toMultiPolygon = (input: AreaInput): MultiPolygon => {
  if (input.type === "Feature") return toMultiPolygon(input.geometry);
  const polygons = input.type === "Polygon" ? [input.coordinates] : input.coordinates;
  return {
    type: "MultiPolygon",
    coordinates: polygons.map((rings) => rings.map((ring, i) => orient(ring, i === 0))),
  };
};

/** 範囲の外接矩形に入る 250m メッシュの数。読む行の上限をこれで見る */
export const boundingMeshes = (area: MultiPolygon): number => {
  const points = area.coordinates.flat(2);
  if (!points.length) return 0;
  const { lng, lat } = meshCell(250);
  const span = (i: 0 | 1, size: number) => {
    const [min, max] = points.reduce(
      ([lo, hi], p) => [Math.min(lo, p[i]), Math.max(hi, p[i])],
      [Infinity, -Infinity],
    );
    return Math.floor(max / size) - Math.floor(min / size) + 1;
  };
  return span(0, lng) * span(1, lat);
};

/** 範囲の頂点の数 */
export const vertices = (area: MultiPolygon): number => area.coordinates.flat(2).length;

/**
 * 250m メッシュ (4 分の 1 地域メッシュ) のコード (10 桁) の南西の端。緯度は 1 次 40 分・2 次 5 分・3 次 30 秒・500m 15 秒・
 * 250m 7.5 秒、経度は 1 次 1 度・2 次 7 分 30 秒・3 次 45 秒・500m 22.5 秒・250m 11.25 秒の和。
 * 500m・250m の位置は 1=南西 2=南東 3=北西 4=北東
 */
const southWest = (code: string): [number, number] => {
  const d = (i: number, n = 1) => Number(code.slice(i, i + n));
  const lat =
    d(0, 2) / 1.5 + d(4) / 12 + d(6) / 120 + (d(8) > 2 ? 1 / 240 : 0) + (d(9) > 2 ? 1 / 480 : 0);
  const lng =
    100 +
    d(2, 2) +
    d(5) / 8 +
    d(7) / 80 +
    (d(8) % 2 === 0 ? 1 / 160 : 0) +
    (d(9) % 2 === 0 ? 1 / 320 : 0);
  return [lng, lat];
};

/** 250m メッシュのコードの、meshCell(250) の格子での位置 (meshCode の逆) */
export const cellOfCode = (code: string): Cell => {
  const [lng, lat] = southWest(code);
  const { lng: w, lat: h } = meshCell(250);
  return [Math.round(lng / w), Math.round(lat / h)];
};

/** 250m メッシュのコードの四角を並べた MultiPolygon。市区町村のメッシュを範囲にするときに使う */
export const meshSquares = (codes: string[]): MultiPolygon => ({
  type: "MultiPolygon",
  coordinates: codes.map((code) => {
    const [w, s] = southWest(code);
    const [e, n] = [w + 1 / 320, s + 1 / 480];
    return [
      [
        [w, s],
        [e, s],
        [e, n],
        [w, n],
        [w, s],
      ],
    ];
  }),
});
