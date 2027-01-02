import { icebergRead } from "icebird/src/read.js";
import { resolve, ExpiredError, type MetadataStore as Store } from "@queria-io/fdl";
import { parseIcebergJson } from "icebird/src/json.js";

import { parquetReadObjects, parquetSchema, parquetMetadataAsync } from "hyparquet";
import { decompress } from "fzstd";
export type { Store };

function check(ok: unknown): asserts ok {
  if (!ok) throw Error("Invalid dataset snapshot");
}
function safe(key: string) {
  check(
    typeof key === "string" &&
      key.startsWith("tables/") &&
      key.split("/").every((s) => /^[\w.=-]+$/.test(s) && s !== "." && s !== ".."),
  );
  return key;
}
// Newer manifests omit fdl:id. The Iceberg schema always holds the column IDs.
type Field = { name: string; "fdl:id"?: number };
type Legacy = { path: string; bytes: number; rows: number; deletes?: Legacy };
type Table = { name: string; schema?: { fields: Field[] }; "fdl:files"?: Legacy[] };
// Storage without a version list still serves a commit it was pinned to. The SDK needs a list, so give it that one release.
async function pinnedList(store: Store, commit: string) {
  const text =
    (await store.text("datapackage-" + commit + ".json")) ??
    (await store.text("commits/" + commit + ".json"));
  if (text === null) return null;
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  const hash =
    "sha256:" + Array.from(new Uint8Array(digest), (x) => x.toString(16).padStart(2, "0")).join("");
  const path = "datapackage-" + commit + ".json";
  const release = { path, hash, "fdl:version": "0.0.0", "fdl:commit": commit };
  const doc = JSON.parse(text);
  if (doc["fdl:withdrawn"] !== undefined || doc["fdl:expired"] !== undefined)
    throw new ExpiredError("version unavailable");
  return JSON.stringify({
    id: doc.id ?? doc["fdl:id"],
    name: doc.name ?? "pinned",
    resources: [release],
  });
}

// The SDK reports a withdrawn version as a plain error. Callers drop what they hold only on ExpiredError.
function withdrawn(error: unknown): never {
  if (error instanceof Error && error.message.startsWith("version withdrawn"))
    throw new ExpiredError(error.message);
  throw error;
}

// SDK selects the version and enforces withdrawal. Keep legacy commit paths local to the store.
export async function release(store: Store, version: string) {
  const list = await store.text("datapackage.json");
  if (!list && !/^[a-f0-9-]{36}$/i.test(version)) throw new NotFoundError("datapackage.json");
  const root = "https://snapshot.invalid/";
  const selected = await resolve(root, {
    version,
    fetch: async (url) => {
      if (url === root + "datapackage.json") {
        const releases = list ?? (await pinnedList(store, version));
        return new Response(releases, { status: releases ? 200 : 404 });
      }
      const key = url.slice(root.length);
      // An old list has no dataset ID, so the SDK reads it from the manifest at the listed path.
      check(/^(datapackage-|commits\/)[a-f0-9-]+\.json$/i.test(key));
      const body = await store.text(key);
      return new Response(body, { status: body ? 200 : 404 });
    },
  }).catch(withdrawn);
  const { commit, hash, id } = selected;
  const entry =
    list &&
    JSON.parse(list).resources.find((r: Record<string, string>) => r["fdl:commit"] === commit);
  const current = "datapackage-" + commit + ".json",
    old = "commits/" + commit + ".json";
  const key = entry?.path ?? current;
  check(key === current || key === old);
  return {
    commit,
    async load() {
      const text = (await store.text(key)) ?? (!entry ? await store.text(old) : null);
      if (!text) throw new NotFoundError(key);
      if (hash) {
        const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
        check(
          hash ===
            "sha256:" +
              Array.from(new Uint8Array(digest), (x) => x.toString(16).padStart(2, "0")).join(""),
        );
      }
      const doc = JSON.parse(text);
      if (doc["fdl:withdrawn"] !== undefined || doc["fdl:expired"] !== undefined)
        throw new ExpiredError("version unavailable");
      check(
        /\/(schemas\/v2\/manifest|profiles\/2\/datapackage)\.json$/.test(doc.$schema) &&
          doc["fdl:commit"] === commit &&
          (!id || id === (doc.id ?? doc["fdl:id"])) &&
          Array.isArray(doc.resources),
      );
      return { created: doc.created as string, tables: doc.resources as Table[] };
    },
  };
}

export class NotFoundError extends Error {
  constructor(readonly key: string) {
    super("not found: " + key);
  }
}
async function retry<T>(read: () => Promise<T>) {
  try {
    return await read();
  } catch {
    return read();
  }
}
export type HttpOptions = { fetch?: typeof fetch; headers?: Record<string, string> };
export function httpStore(root: string, options: HttpOptions = {}): Store {
  const base = new URL(root);
  async function request(key: string, init: RequestInit = {}) {
    const url = new URL(root + key);
    check(url.href.startsWith(base.href) && url.origin === base.origin && !url.hash && !url.search);
    const response = await retry(async () => {
      const res = await (options.fetch ?? fetch)(url.href, {
        ...init,
        headers: { ...options.headers, ...init.headers },
      });
      if (res.status >= 500) throw Error(res.status + " " + url.href);
      return res;
    });
    if (!response.ok && response.status !== 404) throw Error(response.status + " " + url.href);
    return response;
  }
  return {
    id: base.href,
    async text(key) {
      const r = await request(key, key === "datapackage.json" ? { cache: "no-store" } : {});
      return r.ok ? r.text() : null;
    },
    async size(key) {
      const r = await request(key, { method: "HEAD" });
      if (!r.ok) return null;
      const n = r.headers.get("content-length");
      check(n && /^\d+$/.test(n));
      return Number(n);
    },
    async range(key, offset, length) {
      const r = await request(key, {
        headers: { range: "bytes=" + offset + "-" + (offset + length - 1) },
      });
      if (!r.ok) throw new NotFoundError(root + key);
      const b = await r.arrayBuffer();
      return r.status === 206 ? b : b.slice(offset, offset + length);
    },
  };
}
export const compressors = {
  ZSTD(input: Uint8Array, length: number) {
    check(Number.isSafeInteger(length) && length >= 0 && length <= 256 * 1024 * 1024);
    return decompress(input, new Uint8Array(length));
  },
};
// Tile manifests are small. Let Icebird read the entire active snapshot, including deletes.
export async function tileRows<T>(
  store: Store,
  selected: Awaited<ReturnType<typeof release>>,
  name: string,
): Promise<T[]> {
  const { commit } = selected;
  const { tables } = await selected.load();
  const table = tables.find((t) => t.name === name);
  if (!table) throw Error(name + " is missing");
  const [ns, t] = name.split(".");
  check(/^tilesets\.\w+$/.test(name));
  const body = await store.text("rest/" + commit + "/v1/namespaces/" + ns + "/tables/" + t);
  if (body === null) {
    // Pre-catalog mirrors store positions in a second Parquet file.
    const legacy = table["fdl:files"];
    check(legacy);
    const read = async (f: Legacy) => {
      const file = await store.range(safe(f.path), 0, f.bytes);
      const metadata = await parquetMetadataAsync(file);
      check(file.byteLength === f.bytes && Number(metadata.num_rows) === f.rows);
      return { file, metadata };
    };
    const result: T[] = [];
    for (const entry of legacy) {
      const deleted = new Set<number>();
      if (entry.deletes) {
        const positions = await parquetReadObjects({
          ...(await read(entry.deletes)),
          columns: ["pos"],
          compressors,
        });
        for (const { pos } of positions) {
          const n = Number(pos);
          check(
            (typeof pos === "bigint" || typeof pos === "number") &&
              Number.isSafeInteger(n) &&
              n >= 0 &&
              n < entry.rows,
          );
          deleted.add(n);
        }
        check(deleted.size === entry.deletes.rows);
      }
      const data = await read(entry);
      const fields = parquetSchema(data.metadata).children.map((c) => c.element);
      const rows = await parquetReadObjects({ ...data, compressors });
      for (const [i, row] of rows.entries()) {
        if (deleted.has(i)) continue;
        const projected = table.schema?.fields.map((f) => {
          const physical =
            fields.find((c) => c.field_id === f["fdl:id"]) ??
            fields.find((c) => c.field_id == null && c.name === f.name);
          return [f.name, physical ? row[physical.name] : null];
        });
        result.push((projected?.length ? Object.fromEntries(projected) : row) as T);
      }
    }
    return result;
  }
  const response = parseIcebergJson(body);
  const metadata = response.metadata as NonNullable<Parameters<typeof icebergRead>[0]["metadata"]>;
  const base = metadata.location;
  const scope = "catalog/" + commit + "/" + name;
  check(
    new URL(base).href === base &&
      /^https?:/.test(base) &&
      base.endsWith("/" + scope) &&
      response["metadata-location"] === base + "/metadata/v1.metadata.json",
  );
  const root = base.slice(0, -scope.length);
  const schema = metadata.schemas.find((s) => s["schema-id"] === metadata["current-schema-id"]);
  const fields = table.schema?.fields;
  check(
    fields &&
      schema &&
      fields.length === schema.fields.length &&
      fields.every((f) =>
        schema.fields.some((c) => c.name === f.name && (f["fdl:id"] ?? c.id) === c.id),
      ),
  );
  const summary = metadata.snapshots?.find(
    (s) => s["snapshot-id"] === metadata["current-snapshot-id"],
  )?.summary;
  check(summary);
  const expected =
    Number(summary["total-records"]) - Number(summary["total-position-deletes"] ?? 0);
  const old = table["fdl:files"];
  if (old) check(old.reduce((n, f) => n + f.rows - (f.deletes?.rows ?? 0), 0) === expected);
  if (!expected && summary["total-data-files"] === "0") return [];
  let remaining = 32 * 1024 * 1024;
  const reader = async (url: string, length?: number) => {
    check(url.startsWith(root));
    const key = url.slice(root.length);
    if (key.startsWith("tables/")) safe(key);
    else
      check(
        url === base + "/data/deletes.puffin" ||
          (url.startsWith(base + "/metadata/") &&
            /^[\w.-]+\.avro$/.test(url.slice(base.length + 10))),
      );
    const bytes = length ?? (await store.size(key));
    check(bytes && Number.isSafeInteger(bytes) && bytes > 0 && (remaining -= bytes) >= 0);
    const file = await store.range(key, 0, bytes);
    check(file.byteLength === bytes);
    return file;
  };
  const rows = await icebergRead({ tableUrl: base, metadata, resolver: { reader } });
  check(rows.length === expected);
  return rows as T[];
}
