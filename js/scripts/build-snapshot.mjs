// Bundle only the snapshot entry so the codec selection also works in consumers using npm.
import { build } from "esbuild";
import { dirname, join } from "node:path";
import { readFile, writeFile } from "node:fs/promises";
const { metafile } = await build({
  entryPoints: ["src/snapshot.ts"],
  outfile: "dist/snapshot.js",
  bundle: true,
  platform: "browser",
  format: "esm",
  minify: true,
  sourcemap: true,
  metafile: true,
  external: ["hyparquet", "fzstd"],
  alias: { hysnappy: "./scripts/snappy.mjs" },
});
const roots = new Set();
for (const path of Object.keys(metafile.outputs["dist/snapshot.js"].inputs)) {
  if (!path.includes("node_modules/")) continue;
  let dir = dirname(path);
  while (dir !== "." && !await readFile(join(dir, "package.json")).catch(() => null))
    dir = dirname(dir);
  if (dir === ".") throw Error("Missing package for " + path);
  roots.add(dir);
}
const notices = [];
for (const dir of roots) {
  const {name} = JSON.parse(await readFile(join(dir, "package.json"), "utf8"));
  notices.push(name + "\n" + await readFile(join(dir, "LICENSE"), "utf8"));
}
await writeFile("dist/THIRD-PARTY-NOTICES.txt", notices.join("\n"));
