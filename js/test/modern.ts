// Turn a fixture into what FDL publishes now: releases without fdl:version, columns without fdl:id, no file list
export async function modern(files: Map<string, Uint8Array>) {
  const strip = (key: string, ...names: string[]) =>
    JSON.parse(new TextDecoder().decode(files.get(key)), (name, value) =>
      names.includes(name) ? undefined : value,
    );
  const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
  const list = strip("datapackage.json", "fdl:version", "fdl:catalog");
  const result = new Map(files);
  for (const release of list.resources) {
    const manifest = bytes(strip(release.path, "fdl:id", "fdl:type", "fdl:files"));
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", manifest));
    release.hash =
      "sha256:" + Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("");
    result.set(release.path, manifest);
  }
  return result.set("datapackage.json", bytes(list));
}
