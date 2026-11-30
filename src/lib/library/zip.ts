/**
 * A karaoke .zip: exactly one .mp3 and one .cdg inside (other files are ignored). Read
 * by streaming (yauzl), never into memory. Extraction writes only into the cache root,
 * under names we choose (`<cache>/<key>/audio.mp3` and `lyrics.cdg`), never the entry's
 * own path, so a hostile name can't place a file anywhere; yauzl also refuses absolute
 * and `..` entry names outright.
 *
 * The cache key is the song id's 16 characters plus 8 from the MP3 entry's size and
 * CRC-32 (from the central directory): two zips with the same lyrics but different audio
 * are one song (the id is the CDG's) yet never share, or overwrite, an extraction.
 *
 * Limits: at most 50 entries; the MP3 at most 60 MiB and the CDG at most 20 MiB, by the
 * declared size and by the bytes actually inflated (yauzl checks they agree); no
 * encrypted entries.
 */
import { createHash, randomBytes } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, rename, rm, stat } from "node:fs/promises";
import path from "node:path";
import { Transform, type Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import yauzl, { type Entry, type ZipFile } from "yauzl";
import { base32, libraryIdFromSha256 } from "./id";
import { MEDIA_LIMITS } from "./limits";
import { HEAD_BYTES, id3v2Size, mp3Duration, type Mp3Info } from "./mp3-duration";

export const ZIP_LIMITS = {
  entries: 50,
  mp3Bytes: MEDIA_LIMITS.mp3Bytes,
  cdgBytes: MEDIA_LIMITS.cdgBytes,
} as const;

export class ZipRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ZipRefused";
  }
}

/** The cache folder's trouble (a full disk, read-only, gone), not the zip's. */
export class ZipCacheError extends Error {
  constructor(cause: unknown) {
    const code = (cause as NodeJS.ErrnoException)?.code;
    super(`${code ? `${code}: ` : ""}${(cause as Error)?.message ?? String(cause)}`);
    this.name = "ZipCacheError";
  }
}

/** Errors a write into the cache gives (as opposed to reading the zip). */
const CACHE_CODES = new Set([
  "ENOSPC",
  "EDQUOT",
  "EROFS",
  "ENOTEMPTY",
  "EEXIST",
  "EXDEV",
  "EMFILE",
  "ENFILE",
]);
const asCacheError = (e: unknown) =>
  CACHE_CODES.has((e as NodeJS.ErrnoException)?.code ?? "") ? new ZipCacheError(e) : e;

/** macOS's resource forks and folder files in a zip: never songs. */
export function isMacJunk(name: string): boolean {
  const base = name.split("/").pop() ?? name;
  return name.startsWith("__MACOSX/") || base.startsWith("._") || base === ".DS_Store";
}

export interface ZipRead {
  videoId: string;
  cdgSha256: string;
  cdgBytes: number;
  audioBytes: number;
  mp3: Mp3Info | null;
  /** The cache folder this pair extracts to (whether or not it was extracted). */
  cacheKey: string;
  /** Cache-relative paths, when extracted. */
  audioPath: string | null;
  cdgPath: string | null;
}

/** `<id's 16 characters>-<8 characters of the MP3's size and CRC-32>`. */
export function zipCacheKey(
  videoId: string,
  mp3: { uncompressedSize: number; crc32: number },
): string {
  const audio = createHash("sha256")
    .update(`${mp3.uncompressedSize}:${mp3.crc32 >>> 0}`)
    .digest();
  return `${videoId.slice(5)}-${base32(audio).slice(0, 8)}`;
}

/** A cache folder name this code makes (and the only kind pruning may delete). */
export const CACHE_KEY = /^[a-z2-7]{16}-[a-z2-7]{8}$/;

function openZip(file: string): Promise<ZipFile> {
  return new Promise((resolve, reject) =>
    yauzl.open(
      file,
      { lazyEntries: true, autoClose: false, validateEntrySizes: true, strictFileNames: false },
      (err, zip) => (err ? reject(err) : resolve(zip)),
    ),
  );
}

async function listEntries(zip: ZipFile): Promise<Entry[]> {
  if (zip.entryCount > ZIP_LIMITS.entries)
    throw new ZipRefused(`${zip.entryCount} entries (at most ${ZIP_LIMITS.entries})`);
  return new Promise((resolve, reject) => {
    const out: Entry[] = [];
    zip.on("entry", (e: Entry) => {
      out.push(e);
      zip.readEntry();
    });
    zip.once("end", () => resolve(out));
    zip.once("error", reject);
    zip.readEntry();
  });
}

const kindOf = (name: string) => {
  const ext = path.extname(name).toLowerCase();
  return ext === ".mp3" ? "mp3" : ext === ".cdg" ? "cdg" : null;
};

/** Counts bytes (refusing past `max`) and keeps the first `head` bytes. */
function meter(max: number, label: string, head = 0) {
  let bytes = 0;
  const chunks: Buffer[] = [];
  let kept = 0;
  const t = new Transform({
    transform(chunk: Buffer, _enc, cb) {
      bytes += chunk.length;
      if (bytes > max) return cb(new ZipRefused(`${label} is over ${max} bytes`));
      if (kept < head) {
        chunks.push(chunk.subarray(0, head - kept));
        kept += Math.min(chunk.length, head - kept);
      }
      cb(null, chunk);
    },
  });
  return { t, bytes: () => bytes, head: () => Buffer.concat(chunks) };
}

const sink = () =>
  new Transform({
    transform(_c, _e, cb) {
      cb();
    },
  });

async function sizeOf(file: string): Promise<number | null> {
  try {
    return (await stat(file)).size;
  } catch {
    return null;
  }
}

/**
 * Move a finished extraction into place atomically. The same key is the same pair, so
 * if another scanner got there first and its copy is whole, ours is just dropped; a
 * partial one (sizes wrong) is swapped out.
 */
async function placeExtraction(tmp: string, target: string, cdgBytes: number, audioBytes: number) {
  try {
    await rename(tmp, target);
    return;
  } catch (e) {
    const code = (e as NodeJS.ErrnoException)?.code;
    if (code !== "EEXIST" && code !== "ENOTEMPTY") throw new ZipCacheError(e);
  }
  const whole =
    (await sizeOf(path.join(target, "lyrics.cdg"))) === cdgBytes &&
    (await sizeOf(path.join(target, "audio.mp3"))) === audioBytes;
  if (whole) {
    await rm(tmp, { recursive: true, force: true });
    return;
  }
  const aside = `${target}.old-${randomBytes(4).toString("hex")}`;
  try {
    await rename(target, aside);
    await rename(tmp, target);
  } catch (e) {
    throw new ZipCacheError(e);
  }
  await rm(aside, { recursive: true, force: true }).catch(() => {});
}

/**
 * Read a zip's song. With `cacheRoot`, also extract it there (replacing an earlier
 * extraction of the same song); without, just hash and measure (dry runs).
 * Throws ZipRefused for a zip that breaks the rules, other errors for unreadable files.
 */
export async function readKaraokeZip(
  file: string,
  opts: { cacheRoot?: string } = {},
): Promise<ZipRead> {
  const zip = await openZip(file);
  let tmp: string | null = null;
  try {
    const entries = (await listEntries(zip)).filter(
      (e) => !e.fileName.endsWith("/") && !isMacJunk(e.fileName),
    );
    const mp3s = entries.filter((e) => kindOf(e.fileName) === "mp3");
    const cdgs = entries.filter((e) => kindOf(e.fileName) === "cdg");
    if (mp3s.length !== 1 || cdgs.length !== 1)
      throw new ZipRefused(
        `needs exactly one .mp3 and one .cdg (has ${mp3s.length} and ${cdgs.length})`,
      );
    const [mp3, cdg] = [mp3s[0], cdgs[0]];
    for (const e of [mp3, cdg])
      if (e.isEncrypted()) throw new ZipRefused("encrypted entries are not supported");
    if (mp3.uncompressedSize > ZIP_LIMITS.mp3Bytes)
      throw new ZipRefused(`the .mp3 is over ${ZIP_LIMITS.mp3Bytes} bytes`);
    if (cdg.uncompressedSize > ZIP_LIMITS.cdgBytes)
      throw new ZipRefused(`the .cdg is over ${ZIP_LIMITS.cdgBytes} bytes`);

    if (opts.cacheRoot) {
      tmp = path.join(opts.cacheRoot, `.tmp-${randomBytes(6).toString("hex")}`);
      try {
        await mkdir(tmp, { recursive: true });
      } catch (e) {
        tmp = null;
        throw new ZipCacheError(e);
      }
    }

    // The lyrics first: their hash is the song's id.
    const hash = createHash("sha256");
    const cdgMeter = meter(ZIP_LIMITS.cdgBytes, "the .cdg");
    const hasher = new Transform({
      transform(chunk: Buffer, _e, cb) {
        hash.update(chunk);
        cb(null, chunk);
      },
    });
    await pipeline(
      (await zip.openReadStreamPromise(cdg)) as Readable,
      cdgMeter.t,
      hasher,
      tmp ? createWriteStream(path.join(tmp, "lyrics.cdg")) : sink(),
    ).catch((e: unknown) => {
      throw asCacheError(e);
    });
    const cdgSha256 = hash.digest("hex");
    const videoId = libraryIdFromSha256(cdgSha256);

    const audioMeter = meter(ZIP_LIMITS.mp3Bytes, "the .mp3", HEAD_BYTES + 4096);
    await pipeline(
      (await zip.openReadStreamPromise(mp3)) as Readable,
      audioMeter.t,
      tmp ? createWriteStream(path.join(tmp, "audio.mp3")) : sink(),
    ).catch((e: unknown) => {
      throw asCacheError(e);
    });
    const head = audioMeter.head();
    const offset = Math.min(id3v2Size(head), head.length);
    const info = mp3Duration(head.subarray(offset), {
      headOffset: offset,
      fileSize: audioMeter.bytes(),
    });

    const cacheKey = zipCacheKey(videoId, mp3);
    let audioPath: string | null = null;
    let cdgPath: string | null = null;
    if (tmp && opts.cacheRoot) {
      const dir = cacheKey;
      const target = path.join(opts.cacheRoot, dir);
      await placeExtraction(tmp, target, cdgMeter.bytes(), audioMeter.bytes());
      tmp = null;
      audioPath = `${dir}/audio.mp3`;
      cdgPath = `${dir}/lyrics.cdg`;
    }
    return {
      videoId,
      cdgSha256,
      cdgBytes: cdgMeter.bytes(),
      audioBytes: audioMeter.bytes(),
      mp3: info,
      cacheKey,
      audioPath,
      cdgPath,
    };
  } finally {
    zip.close();
    if (tmp) await rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
}
