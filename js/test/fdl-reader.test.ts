// FDL 0.51.0 and bcc0182. Each dataset contains rows 1, 2 and 3 with row 2 deleted.
// The old fixture has only the delete Parquet. The new one has only the Puffin vector.
import { expect, it } from "vitest";
import objects from "./fdl-objects.json";
import { datasetArchives, type Store } from "../src/index";
it.each(["old", "new"] as const)(
  "reads %s inventory and excludes the deleted row",
  async (kind) => {
    const files = new Map(
      Object.entries(objects[kind]).map(([key, value]) => [
        key,
        Uint8Array.from(atob(value), (c) => c.charCodeAt(0)),
      ]),
    );
    const store: Store = {
      text: async (key) => (files.has(key) ? new TextDecoder().decode(files.get(key)) : null),
      size: async (key) => files.get(key)?.length ?? null,
      range: async (key, offset, length) => {
        const bytes = files.get(key);
        if (!bytes) throw Error(key);
        return bytes.slice(offset, offset + length).buffer;
      },
    };
    const archives = await datasetArchives(store, "1.0.0");
    expect([...archives.keys()]).toEqual(["tile1", "tile3"]);
    expect(archives.get("tile1")).toMatch(/^assets\/[a-f0-9]{64}$/);
  },
  20000,
);
