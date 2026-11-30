/**
 * How long an MP3 plays, from its first bytes (and its size), without decoding it.
 *
 *   1. Skip an ID3v2 tag (10-byte header, syncsafe size, optional footer).
 *   2. Find the first MPEG audio frame: a valid Layer III header whose next frame
 *      (at the computed frame length) is also a valid header, so stray 0xFF bytes in
 *      a tag or cover art don't count.
 *   3. A Xing/Info tag (VBR or LAME CBR) or a VBRI tag in that frame gives the frame
 *      count: duration = frames x samples per frame / sample rate.
 *   4. Otherwise estimate from the bitrate: audio bytes x 8 / bitrate (exact for CBR).
 *
 * Then reconcile with the CDG: CD+G is 300 packets of 24 bytes a second, so its length
 * in seconds is bytes / 7200. If the MP3 can't be read, the CDG's length is used; if the
 * two disagree by more than 10 seconds, the pair may be mismatched.
 */
import { open } from "node:fs/promises";

export const CDG_BYTES_PER_SECOND = 7200;
export const MISMATCH_SECONDS = 10;
/** Bytes of audio read after any ID3v2 tag to find the first frame. */
export const HEAD_BYTES = 128 * 1024;

const BITRATES_V1 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320];
const BITRATES_V2 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160];
const RATES: Record<number, number[]> = {
  3: [44100, 48000, 32000], // MPEG-1
  2: [22050, 24000, 16000], // MPEG-2
  0: [11025, 12000, 8000], // MPEG-2.5
};

export interface FrameHeader {
  version: 1 | 2 | 2.5;
  bitrateKbps: number;
  sampleRate: number;
  samplesPerFrame: number;
  frameBytes: number;
  mono: boolean;
}

/** A Layer III frame header at `at`, or null. */
export function parseFrameHeader(b: Uint8Array, at: number): FrameHeader | null {
  if (at + 4 > b.length || b[at] !== 0xff || (b[at + 1] & 0xe0) !== 0xe0) return null;
  const v = (b[at + 1] >> 3) & 3;
  const layer = (b[at + 1] >> 1) & 3;
  if (v === 1 || layer !== 1) return null; // reserved version; Layer III only
  const bi = b[at + 2] >> 4;
  const si = (b[at + 2] >> 2) & 3;
  if (bi === 0 || bi === 15 || si === 3) return null; // free format, bad, reserved
  const mpeg1 = v === 3;
  const bitrateKbps = (mpeg1 ? BITRATES_V1 : BITRATES_V2)[bi];
  const sampleRate = RATES[v][si];
  const padding = (b[at + 2] >> 1) & 1;
  const frameBytes = Math.floor(((mpeg1 ? 144 : 72) * bitrateKbps * 1000) / sampleRate) + padding;
  return {
    version: mpeg1 ? 1 : v === 2 ? 2 : 2.5,
    bitrateKbps,
    sampleRate,
    samplesPerFrame: mpeg1 ? 1152 : 576,
    frameBytes,
    mono: b[at + 3] >> 6 === 3,
  };
}

/** Bytes taken by an ID3v2 tag at the start of `b` (0 if none). */
export function id3v2Size(b: Uint8Array): number {
  if (b.length < 10 || b[0] !== 0x49 || b[1] !== 0x44 || b[2] !== 0x33) return 0; // "ID3"
  const syncsafe = [b[6], b[7], b[8], b[9]];
  if (syncsafe.some((x) => x & 0x80)) return 0;
  const size = (b[6] << 21) | (b[7] << 14) | (b[8] << 7) | b[9];
  const footer = b[5] & 0x10 ? 10 : 0;
  return 10 + size + footer;
}

export interface Mp3Info {
  durationSeconds: number;
  method: "xing" | "vbri" | "bitrate";
  /** Offset of the first frame in the file. */
  firstFrame: number;
  header: FrameHeader;
}

const u32 = (b: Uint8Array, at: number) =>
  ((b[at] << 24) | (b[at + 1] << 16) | (b[at + 2] << 8) | b[at + 3]) >>> 0;

/**
 * Duration from `head` (the file's bytes starting at `headOffset`), the file size and
 * whether it ends with a 128-byte ID3v1 tag. Null when no frame is found.
 */
export function mp3Duration(
  head: Uint8Array,
  opts: { headOffset: number; fileSize: number; id3v1?: boolean },
): Mp3Info | null {
  for (let i = 0; i + 4 <= head.length; i++) {
    if (head[i] !== 0xff) continue;
    const h = parseFrameHeader(head, i);
    if (!h || h.frameBytes < 24) continue;
    const next = i + h.frameBytes;
    const fileEnd = opts.fileSize - opts.headOffset;
    // The next frame must be a frame too, unless this one ends the file or the head.
    if (next + 4 <= head.length && !parseFrameHeader(head, next)) continue;
    if (next > fileEnd) continue;
    const firstFrame = opts.headOffset + i;
    const side = h.version === 1 ? (h.mono ? 17 : 32) : h.mono ? 9 : 17;
    const xing = i + 4 + side;
    const tag = String.fromCharCode(...head.subarray(xing, xing + 4));
    if ((tag === "Xing" || tag === "Info") && xing + 12 <= head.length && u32(head, xing + 4) & 1) {
      const frames = u32(head, xing + 8);
      if (frames > 0)
        return {
          durationSeconds: (frames * h.samplesPerFrame) / h.sampleRate,
          method: "xing",
          firstFrame,
          header: h,
        };
    }
    const vbri = i + 36;
    if (
      String.fromCharCode(...head.subarray(vbri, vbri + 4)) === "VBRI" &&
      vbri + 18 <= head.length
    ) {
      const frames = u32(head, vbri + 14);
      if (frames > 0)
        return {
          durationSeconds: (frames * h.samplesPerFrame) / h.sampleRate,
          method: "vbri",
          firstFrame,
          header: h,
        };
    }
    const audioBytes = opts.fileSize - firstFrame - (opts.id3v1 ? 128 : 0);
    return {
      durationSeconds: Math.max(0, (audioBytes * 8) / (h.bitrateKbps * 1000)),
      method: "bitrate",
      firstFrame,
      header: h,
    };
  }
  return null;
}

/** Read just enough of an MP3 file for mp3Duration. Null when no frame is found. */
export async function readMp3Duration(path: string): Promise<Mp3Info | null> {
  const fh = await open(path, "r");
  try {
    const { size } = await fh.stat();
    const first = Buffer.alloc(Math.min(10, size));
    await fh.read(first, 0, first.length, 0);
    const offset = Math.min(id3v2Size(first), size);
    const head = Buffer.alloc(Math.min(HEAD_BYTES, size - offset));
    await fh.read(head, 0, head.length, offset);
    let id3v1 = false;
    if (size >= 128) {
      const tail = Buffer.alloc(3);
      await fh.read(tail, 0, 3, size - 128);
      id3v1 = tail.toString("latin1") === "TAG";
    }
    return mp3Duration(head, { headOffset: offset, fileSize: size, id3v1 });
  } finally {
    await fh.close();
  }
}

export interface Reconciled {
  /** The duration to store: the MP3's when it was readable, else the CDG's. */
  seconds: number | null;
  source: "mp3" | "cdg" | "none";
  cdgSeconds: number | null;
  /** MP3 and CDG differ by more than MISMATCH_SECONDS: possibly the wrong pair. */
  mismatch: boolean;
}

export function reconcileDuration(mp3: Mp3Info | null, cdgBytes: number | null): Reconciled {
  const cdgSeconds = cdgBytes && cdgBytes > 0 ? cdgBytes / CDG_BYTES_PER_SECOND : null;
  if (mp3 && mp3.durationSeconds > 0)
    return {
      seconds: mp3.durationSeconds,
      source: "mp3",
      cdgSeconds,
      mismatch:
        cdgSeconds !== null && Math.abs(mp3.durationSeconds - cdgSeconds) > MISMATCH_SECONDS,
    };
  return {
    seconds: cdgSeconds,
    source: cdgSeconds === null ? "none" : "cdg",
    cdgSeconds,
    mismatch: false,
  };
}
