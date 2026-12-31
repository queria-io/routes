// The file reader is not on npm yet. Keep its pinned Git subdirectory a
// build dependency only. Include the MIT license and the compiled ESM/types
// in the tarball so consumers can install with npm as well as pnpm.
import { copyFile, cp, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const dir = dirname(fileURLToPath(import.meta.resolve("@queria-io/fdl-files")));
await cp(dir, "dist/reader", { recursive: true });
await copyFile(join(dir, "../LICENSE"), "dist/reader/LICENSE");
for (const file of ["dist/fdl.js", "dist/fdl.d.ts"]) {
  const text = await readFile(file, "utf8");
  await writeFile(file, text.replaceAll("@queria-io/fdl-files", "./reader/index.js"));
}
