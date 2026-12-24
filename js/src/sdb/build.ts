/// <reference types="node" />
// Runs in Node.js during sdb build. The app never loads this file
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { open, stat } from "node:fs/promises";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { bytesToHeader } from "pmtiles";
import type { SeparateIndex } from "static-db-builder/plugin";
import { fileOf, type Layout } from "./client.js";

const HEADER_BYTES = 127;

const openAsset = async (assets: string, sha256: string): Promise<Readable> => {
  if (!/^https?:/.test(assets)) return createReadStream(join(assets, sha256));
  const url = `${assets.replace(/\/?$/, "/")}${sha256}`;
  const res = await fetch(url);
  if (!res.ok || !res.body) throw new Error(`${res.status} ${url}`);
  return Readable.fromWeb(res.body as Parameters<typeof Readable.fromWeb>[0]);
};

/** Copies an asset and compares its content with its name */
const copy = async (assets: string, sha256: string, to: string) => {
  const hash = createHash("sha256");
  await pipeline(
    await openAsset(assets, sha256),
    async function* (chunks: AsyncIterable<Uint8Array>) {
      for await (const chunk of chunks) {
        hash.update(chunk);
        yield chunk;
      }
    },
    createWriteStream(to),
  );
  if (hash.digest("hex") !== sha256) throw new Error(`The content of asset ${sha256} does not match its name`);
};

/** Everything before the tiles: the header, the directories and the metadata */
const readHead = async (path: string): Promise<Buffer> => {
  const file = await open(path);
  try {
    const read = async (length: number) => {
      const { buffer, bytesRead } = await file.read(Buffer.alloc(length), 0, length, 0);
      if (bytesRead !== length) throw new Error(`${path} is too short`);
      return buffer;
    };
    const first = await read(HEADER_BYTES);
    if (first.toString("latin1", 0, 7) !== "PMTiles") throw new Error(`${path} is not a PMTiles archive`);
    const header = bytesToHeader(new Uint8Array(first).buffer);
    const { rootDirectoryOffset, rootDirectoryLength, leafDirectoryOffset = 0, leafDirectoryLength = 0 } = header;
    const end = Math.max(rootDirectoryOffset + rootDirectoryLength, leafDirectoryOffset + leafDirectoryLength);
    if (end > header.tileDataOffset) throw new Error(`${path} has directories after its tiles`);
    return await read(header.tileDataOffset);
  } finally {
    await file.close();
  }
};

/** Copies the archives as they are, and returns their heads for the manifest */
export const write = async (
  { db, rows, out, limits }: Parameters<SeparateIndex["write"]>[0],
  assets: string,
): Promise<Layout> => {
  const found = await db.runAndReadAll(`select name, sha256 from ${rows} order by name`);
  const archives = found.getRows().map(([name, sha256]) => ({ name: String(name), sha256: String(sha256) }));
  if (!archives.some(({ name }) => name === "nodes")) throw new Error("The table has no nodes archive");
  const heads = await Promise.all(
    archives.map(async ({ name, sha256 }) => {
      if (!/^\w+$/.test(name)) throw new Error(`Invalid archive name ${name}`);
      if (!/^[0-9a-f]{64}$/.test(sha256)) throw new Error(`Invalid sha256 of ${name}`);
      const path = join(out, fileOf(name));
      await copy(assets, sha256, path);
      const { size } = await stat(path);
      if (size > limits.maxFile) throw new Error(`${name} has ${size} bytes. The host takes ${limits.maxFile}`);
      return [name, (await readHead(path)).toString("base64")] as const;
    }),
  );
  return { archives: Object.fromEntries(heads) };
};
