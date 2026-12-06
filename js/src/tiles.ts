// Parse the tiles of docs/spec.md. The arrays are views on the tile's bytes, not copies.

export interface NodeTile {
  n: number;
  /** Longitude and latitude in 1e-7 degrees */
  lon: Int32Array;
  lat: Int32Array;
}

export interface Section {
  first: Uint32Array;
  head: Uint32Array;
  /** Tenths of a second */
  time: Uint16Array;
  attr: Uint8Array;
}

export interface ProfileTile {
  n: number;
  symmetric: boolean;
  extTile: Uint32Array;
  extLocal: Uint32Array;
  /** Undefined when the tile was read keeping only the arcs of the other direction */
  out?: Section;
  in?: Section;
}

const magic = (bytes: Uint8Array, expected: string) => {
  const found = String.fromCharCode(...bytes.subarray(0, 4));
  if (found !== expected) throw new Error(`not a routing tile: ${found}`);
};

/** Read little-endian arrays one after another. Copies a part only when it is not aligned */
function reader(buffer: ArrayBuffer, start = 4) {
  const view = new DataView(buffer);
  let at = start;
  const u32 = () => ((at += 4), view.getUint32(at - 4, true));
  const array = <T>(Make: { new (b: ArrayBuffer, o: number, n: number): T; BYTES_PER_ELEMENT: number }, n: number): T => {
    const bytes = n * Make.BYTES_PER_ELEMENT;
    const a = at % Make.BYTES_PER_ELEMENT === 0 ? new Make(buffer, at, n) : new Make(buffer.slice(at, at + bytes), 0, n);
    at += bytes;
    return a;
  };
  return { u32, array };
}

export function parseNodeTile(buffer: ArrayBuffer): NodeTile {
  magic(new Uint8Array(buffer), "QRN1");
  const r = reader(buffer);
  const n = r.u32();
  return { n, lon: r.array(Int32Array, n), lat: r.array(Int32Array, n) };
}

/** The section of a direction, or an error when the tile was read without it */
export function sectionOf(g: ProfileTile, direction: "out" | "in"): Section {
  const s = g[direction];
  if (!s) throw new Error(`the network keeps only the arcs of the other direction, not ${direction}`);
  return s;
}

const copy = (s: Section): Section => ({ first: s.first.slice(), head: s.head.slice(), time: s.time.slice(), attr: s.attr.slice() });

/**
 * Reads a profile tile. With `keep`, only the arcs of that direction are kept, copied out of the
 * buffer so that the buffer and the other direction's arcs are freed: half the memory of a profile
 * that is not symmetric
 */
export function parseProfileTile(buffer: ArrayBuffer, keep?: "out" | "in"): ProfileTile {
  magic(new Uint8Array(buffer), "QRP1");
  const r = reader(buffer);
  const symmetric = (r.u32() & 1) === 1;
  const n = r.u32();
  const e = r.u32();
  const extTile = r.array(Uint32Array, e);
  const extLocal = r.array(Uint32Array, e);
  const section = (): Section => {
    const m = r.u32();
    return {
      first: r.array(Uint32Array, n + 1),
      head: r.array(Uint32Array, m),
      time: r.array(Uint16Array, m),
      attr: r.array(Uint8Array, m),
    };
  };
  const out = section();
  const back = symmetric ? out : section();
  if (!keep || symmetric) return { n, symmetric, extTile, extLocal, out, in: back };
  const kept = copy(keep === "out" ? out : back);
  return { n, symmetric, extTile: extTile.slice(), extLocal: extLocal.slice(), [keep]: kept };
}
