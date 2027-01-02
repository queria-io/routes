import { createHash } from "node:crypto";
import { ExpiredError } from "@queria-io/fdl";
import { expect, it } from "vitest";
import { release } from "../src/snapshot";

const OLD = "01900000-0000-7000-8000-000000000002";
const NEW = "01900000-0000-7000-8000-000000000003";
const ID = "01900000-0000-7000-8000-000000000001";

function manifest(commit: string) {
  return JSON.stringify({
    $schema: "https://fdl.queria.io/schemas/v2/manifest.json",
    id: ID,
    name: "sample",
    "fdl:commit": commit,
    created: "2027-01-01T00:00:00Z",
    resources: [],
  });
}
const files: Record<string, string> = {
  [`datapackage-${OLD}.json`]: manifest(OLD),
  [`datapackage-${NEW}.json`]: manifest(NEW),
};
const row = (name: string, commit: string) => {
  const path = `datapackage-${commit}.json`;
  const hash = "sha256:" + createHash("sha256").update(files[path]).digest("hex");
  return { name, path, hash, "fdl:commit": commit };
};
// A list whose old-format rows are followed by a new-format row, which has no fdl:version
const list = JSON.stringify({
  $schema: "https://fdl.queria.io/schemas/v2/catalog.json",
  profile: "data-package-catalog",
  id: ID,
  name: "sample",
  resources: [{ ...row("1.0.0", OLD), "fdl:version": "1.0.0" }, row("2.0.0", NEW)],
});

const commitOf = async (texts: Record<string, string>, version: string) => {
  const store = {
    id: version,
    text: async (key: string) => texts[key] ?? null,
    size: async () => null,
    range: async () => new ArrayBuffer(0),
  };
  const selected = await release(store, version);
  await selected.load();
  return selected.commit;
};

it("selects the latest and pinned versions from a list of old and new rows", async () => {
  const texts = { ...files, "datapackage.json": list };
  expect(await commitOf(texts, "latest")).toBe(NEW);
  expect(await commitOf(texts, "1.0.0")).toBe(OLD);
  expect(await commitOf(texts, OLD)).toBe(OLD);
});

it("reads a pinned commit from storage without a version list", async () => {
  expect(await commitOf(files, OLD)).toBe(OLD);
  expect(await commitOf({ [`commits/${OLD}.json`]: files[`datapackage-${OLD}.json`] }, OLD)).toBe(
    OLD,
  );
  await expect(commitOf({}, OLD)).rejects.toThrow();
});

it("reports a withdrawn version as ExpiredError", async () => {
  const withdrawn = JSON.parse(list);
  withdrawn.resources[0]["fdl:withdrawn"] = "wrong rows";
  const texts = { ...files, "datapackage.json": JSON.stringify(withdrawn) };
  await expect(commitOf(texts, OLD)).rejects.toBeInstanceOf(ExpiredError);
  expect(await commitOf(texts, "latest")).toBe(NEW);
});
