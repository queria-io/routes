import { readFile } from "node:fs/promises";
import assert from "node:assert/strict";
globalThis.WebAssembly = undefined;
const { datasetArchives } = await import("../dist/index.js");
const fixtures = JSON.parse(await readFile("test/fdl-objects.json", "utf8"));
for (const kind of ["old", "new"]) {
  const files = new Map(Object.entries(fixtures[kind]).map(([key, base64]) =>
    [key, Uint8Array.from(Buffer.from(base64, "base64"))]
  ));
  const found = await datasetArchives({
    text: async key => files.has(key) ? new TextDecoder().decode(files.get(key)) : null,
    size: async key => files.get(key)?.byteLength ?? null,
    range: async (key, start, length) => files.get(key).slice(start, start + length).buffer,
  });
  assert.deepEqual([...found.keys()], ["tile1","tile3"]);
}
