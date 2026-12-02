// Run the matrix on local archives, counting the bytes read and the memory still held.
// Usage: node --expose-gc --import tsx bench/matrix.ts TILE_DIR SPECS_JSON
// SPECS_JSON: [{ name, mode, s, t, sKm, tKm, max, cacheMB? }]: s sources and t targets on grids of
// sKm and tKm squares around Shinjuku station, searched up to max minutes
import { open } from "node:fs/promises";
import type { Source } from "pmtiles";
import { matrix, pmtilesNetwork } from "../src/index";

const dir = process.argv[2];
const stats = { bytes: 0, reads: 0 };
const fileSource = (path: string): Source => ({
  getKey: () => path,
  getBytes: async (offset, length) => {
    const f = await open(path);
    const buf = Buffer.alloc(length);
    const { bytesRead } = await f.read(buf, 0, length, offset);
    await f.close();
    stats.bytes += bytesRead;
    stats.reads++;
    return { data: buf.buffer.slice(buf.byteOffset, buf.byteOffset + bytesRead) };
  },
});
/** Points spread evenly in a square of side km around a center, in a fixed order */
const grid = (lng: number, lat: number, km: number, n: number) => {
  const k = Math.ceil(Math.sqrt(n));
  const dLng = km / (111.32 * Math.cos((lat * Math.PI) / 180));
  const dLat = km / 110.574;
  return Array.from({ length: n }, (_, i) => ({
    lng: lng + ((i % k) / (k - 1) - 0.5) * dLng,
    lat: lat + (Math.floor(i / k) / (k - 1) - 0.5) * dLat,
  }));
};
const SHINJUKU = [139.7006, 35.6896] as const;
const specs = JSON.parse(process.argv[3] ?? "[]") as { name: string; mode: string; s: number; t: number; sKm: number; tKm: number; max: number; cacheMB?: number }[];
for (const s of specs) {
  Object.assign(stats, { bytes: 0, reads: 0 });
  const base = pmtilesNetwork((name) => fileSource(`${dir}/${name}.pmtiles`), s.mode, { maxBytes: (s.cacheMB ?? Infinity) * 1e6 });
  global.gc?.();
  const used = () => {
    const m = process.memoryUsage();
    return m.heapUsed + m.arrayBuffers;
  };
  const heap0 = used();
  let peak = 0;
  let calls = 0;
  // Memory still held, after a full collection now and then
  const sample = () => {
    if (++calls % 500 === 0) {
      global.gc?.();
      peak = Math.max(peak, used() - heap0);
    }
  };
  // Sample the memory each time the search asks for a tile
  const network = { nodes: (t: number) => (sample(), base.nodes(t)), profile: (t: number) => (sample(), base.profile(t)) };
  const t0 = performance.now();
  const m = await matrix(network, {
    sources: grid(...SHINJUKU, s.sKm, s.s),
    targets: grid(SHINJUKU[0] + 0.003, SHINJUKU[1] + 0.002, s.tKm, s.t),
    maxMinutes: s.max,
  });
  const ms = Math.round(performance.now() - t0);
  const reached = m.minutes.flat().filter((x) => x !== null).length;
  console.log(JSON.stringify({ ...s, ms, readMB: +(stats.bytes / 1e6).toFixed(1), heldMB: Math.round(peak / 1e6), reads: stats.reads, reached }));
}
