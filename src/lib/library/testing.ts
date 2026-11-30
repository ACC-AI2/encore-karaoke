/**
 * Test helpers for the library scanner (not used at runtime): a minimal ZIP writer that
 * can also build broken and hostile zips, and a temp library builder over the fixtures.
 */
import { mkdir, utimes, writeFile } from "node:fs/promises";
import path from "node:path";
import { crc32, deflateRawSync } from "node:zlib";
import { cdgFixture, silentMp3 } from "./fixtures";

export interface ZipEntrySpec {
  name: string;
  data: Uint8Array;
  method?: "store" | "deflate";
  /** Set the "encrypted" flag (the data is not actually encrypted). */
  encrypted?: boolean;
  /** Lie about the uncompressed size in the headers. */
  declaredSize?: number;
}

/** Bytes of a ZIP archive holding `entries`. */
export function makeZip(entries: ZipEntrySpec[]): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const e of entries) {
    const name = Buffer.from(e.name, "utf8");
    const raw = Buffer.from(e.data);
    const deflate = e.method === "deflate";
    const body = deflate ? deflateRawSync(raw) : raw;
    const crc = crc32(raw);
    const size = e.declaredSize ?? raw.length;
    const flags = (e.encrypted ? 1 : 0) | 0x800; // UTF-8 names
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(deflate ? 8 : 0, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(size, 22);
    local.writeUInt16LE(name.length, 26);
    locals.push(local, name, body);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(flags, 8);
    central.writeUInt16LE(deflate ? 8 : 0, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(body.length, 20);
    central.writeUInt32LE(size, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);
    offset += local.length + name.length + body.length;
  }
  const cd = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}

/** A distinct CD+G stream: `seconds` long, with `variant` written into one data byte. */
export function cdgBytes(seconds: number, variant = 0): Uint8Array {
  const b = cdgFixture(seconds);
  // Packet 4 is the first tile; byte 4 is its colour0 (0-15): a harmless distinct mark.
  b[4 * 24 + 4] = variant % 16;
  b[4 * 24 + 5] = Math.floor(variant / 16) % 16;
  b[4 * 24 + 6] = Math.floor(variant / 256) % 18;
  return b;
}

export const mp3Bytes = (seconds: number) => silentMp3(seconds).bytes;

/** Write a file with a fixed mtime (old enough to be past the settle window). */
export async function put(
  file: string,
  data: Uint8Array | string,
  mtime = new Date("2026-01-01T00:00:00Z"),
) {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, data);
  await utimes(file, mtime, mtime);
}

/** A loose pair `<dir>/<base>.mp3` + `.cdg`. */
export async function putPair(root: string, rel: string, seconds = 3, variant = 0) {
  await put(path.join(root, `${rel}.mp3`), mp3Bytes(seconds));
  await put(path.join(root, `${rel}.cdg`), cdgBytes(seconds, variant));
}

export async function putZip(
  root: string,
  rel: string,
  seconds = 3,
  variant = 0,
  method: "store" | "deflate" = "deflate",
) {
  const base = path.basename(rel);
  await put(
    path.join(root, `${rel}.zip`),
    makeZip([
      { name: `${base}.mp3`, data: mp3Bytes(seconds), method },
      { name: `${base}.cdg`, data: cdgBytes(seconds, variant), method },
      { name: "readme.txt", data: Buffer.from("ignored") },
    ]),
  );
}

/**
 * A scan's problems apart from "not_listed_duration": the fixtures here are seconds long,
 * so every playable one is also reported as too short for search. Tests about other
 * problems compare these.
 */
export const withoutListing = <T extends { kind: string }>(problems: T[]): T[] =>
  problems.filter((p) => p.kind !== "not_listed_duration");
