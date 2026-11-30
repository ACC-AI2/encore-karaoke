/**
 * A library song's catalogue id: `file:` + the first 16 characters of the lowercase
 * RFC 4648 base32 encoding of the CDG file's SHA-256 (80 bits). From the content, not
 * the path, so renaming or moving a file keeps its song, and the same CDG at two paths
 * (or in a zip and loose) is one song. Matches LIBRARY_ID in src/lib/room/ids.ts.
 */
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import type { Readable } from "node:stream";

const ALPHABET = "abcdefghijklmnopqrstuvwxyz234567";

/** RFC 4648 base32, lowercase, no padding. */
export function base32(bytes: Uint8Array): string {
  let out = "";
  let bits = 0;
  let value = 0;
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
    value &= (1 << bits) - 1;
  }
  if (bits > 0) out += ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

export function libraryIdFromSha256(hex: string): string {
  if (!/^[0-9a-f]{64}$/.test(hex)) throw new TypeError("not a sha256 hex digest");
  return `file:${base32(Buffer.from(hex, "hex")).slice(0, 16)}`;
}

/** SHA-256 and byte count of a stream, without holding it in memory. */
export async function hashStream(stream: Readable): Promise<{ sha256: string; bytes: number }> {
  const hash = createHash("sha256");
  let bytes = 0;
  for await (const chunk of stream) {
    hash.update(chunk as Buffer);
    bytes += (chunk as Buffer).length;
  }
  return { sha256: hash.digest("hex"), bytes };
}

export function hashFile(path: string): Promise<{ sha256: string; bytes: number }> {
  return hashStream(createReadStream(path, { highWaterMark: 256 * 1024 }));
}
