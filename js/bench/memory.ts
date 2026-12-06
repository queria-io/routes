// Time and memory of an isochrone near Shinjuku Station, reading the routing tiles of the Queria
// dataset `routes` from data.queria.io. The memory counts the tiles read, as a Worker holds them.
// Usage: node --expose-gc --import tsx bench/memory.ts MINUTES [car|walk] [SPACING_M] [out|both]
import { httpStore } from "@queria-io/fdl-js";
import { datasetNetworks, isochrone } from "../src/index";

const [minutes, mode = "car", spacing = mode === "car" ? 50 : 30, keep = "out"] = [
  Number(process.argv[2]),
  process.argv[3],
  Number(process.argv[4] ?? NaN) || undefined,
  process.argv[5],
];
const center = { lng: 139.7006, lat: 35.6896 };
const options = { size: 100_000, ...(keep === "out" && { direction: "out" as const }) };
const network = await datasetNetworks(httpStore("https://data.queria.io/datasets/queria/routes/"), "HEAD", options)(mode);
const used = () => process.memoryUsage().heapUsed + process.memoryUsage().arrayBuffers;
global.gc?.();
const before = used();
let peak = before;
// Live memory: collect garbage before each sample
const timer = setInterval(() => {
  global.gc?.();
  peak = Math.max(peak, used());
}, 20);
await isochrone(network, { center, minutes, spacing, direction: "out" });
clearInterval(timer);
// Again with the tiles already read, for the time of the computation alone
const t0 = performance.now();
const area = await isochrone(network, { center, minutes, spacing, direction: "out" });
const ms = Math.round(performance.now() - t0);
const kb = Math.round(JSON.stringify(area).length / 1e3);
console.log(`${mode} ${minutes} min (${keep}): ${area.coordinates.flat(2).length} points, ${kb} KB, ${ms} ms, ${Math.round((peak - before) / 1e6)} MB`);
