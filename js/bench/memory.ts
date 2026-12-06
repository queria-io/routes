// Time and memory of an isochrone near Shinjuku Station, reading the routing tiles of the Queria
// dataset `routes` from data.queria.io. The bytes fetched are kept outside the measure, as a Worker
// keeps them in the Cache API; the memory counts the tiles the network and the search hold.
// Usage: node --expose-gc --import tsx bench/memory.ts MINUTES [car|walk] [SPACING_M] [out|both]
// HOLD_MB: bytes of tiles the network holds for each archive (unlimited by default; the Worker uses 8)
import { httpStore } from "@queria-io/fdl-js";
import { datasetNetworks, isochrone } from "../src/index";

const [minutes, mode = "car", spacing = mode === "car" ? 50 : 30, keep = "out"] = [
  Number(process.argv[2]),
  process.argv[3],
  Number(process.argv[4] ?? NaN) || undefined,
  process.argv[5],
];
const hold = Number(process.env.HOLD_MB ?? Infinity) * 1e6;
const center = { lng: 139.7006, lat: 35.6896 };
const http = httpStore("https://data.queria.io/datasets/queria/routes/");
const fetched = new Map<string, Promise<ArrayBuffer>>();
const store: typeof http = {
  ...http,
  range: (key, offset, length) => {
    const k = `${key}:${offset}:${length}`;
    const hit = fetched.get(k) ?? http.range(key, offset, length);
    fetched.set(k, hit);
    // A failed read is not kept, so that the next run reads again
    hit.catch(() => fetched.get(k) === hit && fetched.delete(k));
    return hit;
  },
};
const options = { maxBytes: hold, ...(keep === "out" && { direction: "out" as const }) };
const run = async () =>
  isochrone(await datasetNetworks(store, "HEAD", options)(mode), { center, minutes, spacing, direction: "out" });
// Fetch the bytes once
await run();
const used = () => process.memoryUsage().heapUsed + process.memoryUsage().arrayBuffers;
global.gc?.();
const before = used();
let peak = before;
// Live memory: collect garbage before each sample
const timer = setInterval(() => {
  global.gc?.();
  peak = Math.max(peak, used());
}, 20);
await run();
clearInterval(timer);
const t0 = performance.now();
const area = await run();
const ms = Math.round(performance.now() - t0);
const kb = Math.round(JSON.stringify(area).length / 1e3);
console.log(`${mode} ${minutes} min (${keep}, hold ${hold / 1e6} MB): ${area.coordinates.flat(2).length} points, ${kb} KB, ${ms} ms, ${Math.round((peak - before) / 1e6)} MB`);
