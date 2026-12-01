// Run the isochrone on local archives, counting the bytes and requests read.
// Usage: tsx bench/run.ts TILE_DIR SPECS_JSON OUT_JSON
import { open, readFile, writeFile } from "node:fs/promises";
import type { Source } from "pmtiles";
import { isochrone, pmtilesNetwork } from "../src/index";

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
  const heap0 = process.memoryUsage().heapUsed;
  const t0 = performance.now();
  const cells = await isochrone(network, { center: s.center, minutes: s.minutes, deg: s.mode === "car" ? 0.003 : 0.001 });
  const ms = Math.round(performance.now() - t0);
  const heapMB = Math.round((process.memoryUsage().heapUsed - heap0) / 1e5) / 10;
  out.push({ ...s, deg: s.mode === "car" ? 0.003 : 0.001, cells, ms, ...stats, heapMB });
  console.log(s.name, cells.length, "cells", ms, "ms", (stats.bytes / 1e6).toFixed(2), "MB", stats.requests, "reads", heapMB, "MB heap");
}
await writeFile(outPath, JSON.stringify(out));
