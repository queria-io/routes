// A network encoded as docs/spec.md describes and read back with the parsers.
import { tileAt, type Network } from "../src/source";
import { parseNodeTile, parseProfileTile } from "../src/tiles";

export interface Arc {
  from: number;
  to: number;
  seconds: number;
  startable?: boolean;
}

const bytes = (parts: ArrayBufferView[]) => {
  const out = new Uint8Array(parts.reduce((s, p) => s + p.byteLength, 0));
  parts.reduce((at, p) => (out.set(new Uint8Array(p.buffer, p.byteOffset, p.byteLength), at), at + p.byteLength), 0);
  return out.buffer;
};
const magic = (s: string) => new Uint8Array([...s].map((c) => c.charCodeAt(0)));
const u32 = (...xs: number[]) => new Uint32Array(xs);

export const encodeNodeTile = (lon: number[], lat: number[]) =>
  bytes([magic("QRN1"), u32(lon.length), Int32Array.from(lon, (x) => Math.round(x * 1e7)), Int32Array.from(lat, (x) => Math.round(x * 1e7))]);

const section = (n: number, arcs: { tail: number; head: number; seconds: number; startable: boolean }[]) => {
  const sorted = [...arcs].sort((a, b) => a.tail - b.tail);
  const first = Uint32Array.from({ length: n + 1 }, (_, v) => sorted.filter((a) => a.tail < v).length);
  return [
    u32(sorted.length),
    first,
    Uint32Array.from(sorted, (a) => a.head),
    Uint16Array.from(sorted, (a) => a.seconds * 10),
    Uint8Array.from(sorted, (a) => (a.startable ? 1 : 0)),
  ];
};

/** A profile tile of nodes 0 .. n - 1. Node n + k is external node k, given as its tile and local number */
export const encodeProfileTile = (n: number, arcs: Arc[], external: [tile: number, local: number][] = []) => {
  const all = arcs.map((a) => ({ ...a, startable: a.startable ?? true }));
  return bytes([
    magic("QRP1"),
    u32(0, n, external.length),
    u32(...external.map(([tile]) => tile)),
    u32(...external.map(([, local]) => local)),
    ...section(n, all.filter((a) => a.from < n).map((a) => ({ tail: a.from, head: a.to, seconds: a.seconds, startable: a.startable }))),
    ...section(n, all.filter((a) => a.to < n).map((a) => ({ tail: a.to, head: a.from, seconds: a.seconds, startable: a.startable }))),
  ]);
};

/** Roads both ways */
export const twoWay = (roads: [number, number, number][]): Arc[] =>
  roads.flatMap(([a, b, seconds]) => [
    { from: a, to: b, seconds },
    { from: b, to: a, seconds },
  ]);

/** `tile` is the tile of the first node */
export function memoryNetwork(lon: number[], lat: number[], arcs: Arc[], keep?: "out" | "in"): { network: Network; tile: number } {
  const tileOf = lon.map((x, i) => tileAt(x, lat[i]));
  const tiles = new Map(
    [...new Set(tileOf)].map((tile) => {
      const own = lon.flatMap((_, i) => (tileOf[i] === tile ? [i] : []));
      const touching = arcs.filter((a) => tileOf[a.from] === tile || tileOf[a.to] === tile);
      const external = [...new Set(touching.flatMap((a) => [a.from, a.to]))].filter((i) => tileOf[i] !== tile);
      const numbered = [...own, ...external];
      const at = (i: number): [number, number] => [tileOf[i], lon.slice(0, i).filter((_, j) => tileOf[j] === tileOf[i]).length];
      return [
        tile,
        {
          nodes: parseNodeTile(encodeNodeTile(own.map((i) => lon[i]), own.map((i) => lat[i]))),
          profile: parseProfileTile(
            encodeProfileTile(
              own.length,
              touching.map((a) => ({ ...a, from: numbered.indexOf(a.from), to: numbered.indexOf(a.to) })),
              external.map(at),
            ),
            keep,
          ),
        },
      ] as const;
    }),
  );
  return {
    tile: tileOf[0],
    network: {
      nodes: async (t) => tiles.get(t)?.nodes,
      profile: async (t) => tiles.get(t)?.profile,
    },
  };
}
