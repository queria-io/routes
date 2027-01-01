// Workers disallow runtime WebAssembly compilation. Use Hyparquet's own JS decoder.
import { snappyUncompress as decode } from "hyparquet";
export function snappyUncompress(input, length) {
  if (!Number.isSafeInteger(length) || length < 0 || length > 256 * 1024 * 1024)
    throw Error("Invalid Snappy page length");
  const output = new Uint8Array(length);
  decode(input, output);
  return output;
}
export const snappyUncompressor = () => snappyUncompress;
