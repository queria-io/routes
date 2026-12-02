// Run the isochrone on local archives, counting the bytes and requests read.
// Usage: tsx bench/run.ts TILE_DIR SPECS_JSON OUT_JSON
import { open, readFile, writeFile } from "node:fs/promises";
import type { Source } from "pmtiles";
import { isochrone, meshShares, pmtilesNetwork } from "../src/index";

const [dir, specsPath, outPath] = process.argv.slice(2);
const stats = { bytes: 0, requests: 0 };
const fileSource = (path: string): Source => ({
  getKey: () => path,
  getBytes: async (offset, length) => {
    const f = await open(path);
    const buf = Buffer.alloc(length);
    const { bytesRead } = await f.read(buf, 0, length, offset);
    await f.close();
    stats.bytes += bytesRead;
    stats.requests++;
    return { data: buf.buffer.slice(buf.byteOffset, buf.byteOffset + bytesRead) };
  },
});
const specs = JSON.parse(await readFile(specsPath, "utf8"));
const out = [];
for (const s of specs) {
  Object.assign(stats, { bytes: 0, requests: 0 });
  const network = pmtilesNetwork((name) => fileSource(`${dir}/${name}.pmtiles`), s.mode);
  global.gc?.();
  const used = () => process.memoryUsage().heapUsed + process.memoryUsage().arrayBuffers;
  const heap0 = used();
  let peak = heap0;
  // Live memory: collect garbage before each sample
  const timer = setInterval(() => {
    global.gc?.();
    peak = Math.max(peak, used());
  }, 20);
  const t0 = performance.now();
  const area = await isochrone(network, { center: s.center, minutes: s.minutes, spacing: s.spacing });
  const ms = Math.round(performance.now() - t0);
  clearInterval(timer);
  const heapMB = Math.round((peak - heap0) / 1e5) / 10;
  const t1 = performance.now();
  const shares = meshShares(area, 250);
  const sharesMs = Math.round(performance.now() - t1);
  const points = area.coordinates.flat(2).length;
  const kb = Math.round(JSON.stringify(area).length / 1e3);
  out.push({ ...s, area, ms, ...stats, heapMB, points, kb, meshes: shares.length, sharesMs });
  console.log(s.name, points, "points", kb, "KB", ms, "ms", (stats.bytes / 1e6).toFixed(2), "MB", heapMB, "MB peak", shares.length, "meshes", sharesMs, "ms shares");
}
await writeFile(outPath, JSON.stringify(out));
