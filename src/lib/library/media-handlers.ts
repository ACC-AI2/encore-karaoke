/**
 * Library song media, as plain `Request -> Response` functions over injected
 * dependencies (unit-tested with fakes). The route files only build the real
 * dependencies (./media-server.ts) and call these.
 *
 *   POST /api/media/ticket  { roomId, itemId }  -> 200 { audioUrl, cdgUrl, expiresAt }
 *     Bearer token (Supabase access token) required. media_item_for_tv decides:
 *     the room's TV, on a trusted screen (tv_not_trusted), the item playing now, a
 *     library song with an ok file. The URLs
 *     are same-origin paths carrying a media token (./media-token.ts), 30 minutes.
 *     roomId is checked for shape only: the item determines the room.
 *     60 tickets per user per hour (too_fast). Errors: { error: { code, message } }.
 *   GET | HEAD /media/<token>/<audio|cdg>
 *     The file itself, streamed in 64 KiB chunks; one byte range -> 206, several ->
 *     the whole file (200), unsatisfiable -> 416. A file over its limit (./limits.ts:
 *     60 MiB audio, 20 MiB CDG; a file swapped on disk since the scan) -> 413, so it
 *     can't swamp the TV tab. Errors are plain text. At most 32
 *     streams open in this process (503) and 6 per token (429); a stream whose reader
 *     stops reading for 30 s is closed.
 *   GET /api/media/screen  -> 200 { trusted, label, network: "ok" | "blocked" }
 *     Bearer token required: is this browser a trusted screen, and may this request's
 *     network fetch media at all. Served on any network (it tells only the caller about
 *     itself), 120 a user an hour.
 *
 * Network (ticket and files): fail closed, see ./media-network.ts. A request must name an
 * allowed Host and carry no mark of the public tunnel; refused ones get a 404.
 *
 * Files: the song's first `ok` library_files row names a path relative to the library
 * root (a loose pair) or the zip cache root (an extracted zip). It must end in .mp3
 * (audio) or .cdg (lyrics); it is resolved with realpath and must still be inside its
 * root, so `..` and symlinks out of the root are refused; the last component is opened
 * with O_NOFOLLOW. Nothing is ever written.
 */
import { constants as fsConstants } from "node:fs";
import { open, realpath, type FileHandle } from "node:fs/promises";
import path from "node:path";
import type { Readable } from "node:stream";
import { z } from "zod";
import type { AttemptLimiter } from "../admin/limiter";
import { MEDIA_LIMITS } from "./limits";
import { mediaRequestAllowed, type MediaNetworkConfig } from "./media-network";
import type { RoomErrorCode } from "../room/types";
import { fail, handle, readJson, requireUser } from "../youtube/handlers";
import { MIN_SECRET_LENGTH, mintMediaToken, verifyMediaToken } from "./media-token";

export const TICKETS_PER_HOUR = 60;
export const CHUNK_BYTES = 64 * 1024;
const NO_STORE = { "cache-control": "no-store" };
const FILE_CACHE_CONTROL = "private, no-store, no-transform";

export type MediaKind = "audio" | "cdg";

export interface LibraryFileRef {
  container: "pair" | "zip";
  /** Library-relative (pair) or cache-relative (zip). */
  audioPath: string;
  cdgPath: string;
}

export type GateAnswer = { songId: string } | { refused: RoomErrorCode };

export interface ScreenTrust {
  trusted: boolean;
  label: string | null;
}

export interface MediaDeps {
  /** ENCORE_MEDIA_SECRET; tokens are refused (503) unless it has 32+ characters. */
  secret: string | undefined;
  /** Access token -> user id, or null. Null when Supabase isn't configured. */
  verifyToken: ((token: string) => Promise<string | null>) | null;
  /** media_item_for_tv. Throws only for infrastructure trouble. */
  mediaItemForTv: ((userId: string, itemId: string) => Promise<GateAnswer>) | null;
  /** The song's chosen ok file, or null. */
  findFile: ((songId: string) => Promise<LibraryFileRef | null>) | null;
  /** Drop a cached findFile answer (the file wasn't where it said). */
  forgetFile?: (songId: string) => void;
  /** Is this user a trusted screen (trusted_tv_devices). */
  screenTrust: ((userId: string) => Promise<ScreenTrust>) | null;
  libraryDir: string;
  cacheDir: string;
  network: MediaNetworkConfig;
  /** Counts tickets per user (perIp = TICKETS_PER_HOUR, windowMs = 1 hour). */
  limiter: AttemptLimiter;
  /** Counts screen-status reads per user (SCREEN_READS_PER_HOUR an hour). */
  screenLimiter: AttemptLimiter;
  streams: StreamGuard;
  now?: () => Date;
  log?: (line: string) => void;
}

export const SCREEN_READS_PER_HOUR = 120;

function fromHome(req: Request, deps: MediaDeps): boolean {
  return mediaRequestAllowed(req.headers, deps.network).ok;
}

/** Caps on open media streams: per process, and per token (one song for one TV). */
export class StreamGuard {
  readonly maxOpen: number;
  readonly perToken: number;
  readonly idleMs: number;
  /** A single read from disk may take this long before the stream gives up. */
  readonly readMs: number;
  private open = 0;
  private readonly byToken = new Map<string, number>();

  constructor(
    opts: { maxOpen?: number; perToken?: number; idleMs?: number; readMs?: number } = {},
  ) {
    this.maxOpen = opts.maxOpen ?? 32;
    this.perToken = opts.perToken ?? 6;
    this.idleMs = opts.idleMs ?? 30_000;
    this.readMs = opts.readMs ?? 30_000;
  }

  get openStreams(): number {
    return this.open;
  }

  /** A release function (call it once the stream is done), or why not. */
  acquire(token: string): (() => void) | "busy" | "token" {
    if (this.open >= this.maxOpen) return "busy";
    const mine = this.byToken.get(token) ?? 0;
    if (mine >= this.perToken) return "token";
    this.open++;
    this.byToken.set(token, mine + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.open--;
      const left = (this.byToken.get(token) ?? 1) - 1;
      if (left > 0) this.byToken.set(token, left);
      else this.byToken.delete(token);
    };
  }
}

/**
 * The file as a web stream that reads only when asked (highWaterMark 0), closes the
 * file when done, cancelled or aborted, and gives up when the reader hasn't asked for
 * more in `idleMs`.
 */
export function guardedStream(
  node: Readable,
  idleMs: number,
  release: () => void,
  onIdle: () => void,
  readMs: number = idleMs,
): ReadableStream<Uint8Array> {
  const it = node[Symbol.asyncIterator]() as AsyncIterator<Buffer>;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let finished = false;
  const finish = () => {
    if (finished) return;
    finished = true;
    clearTimeout(timer);
    release();
  };
  node.once("close", finish);
  let ctrl: ReadableStreamDefaultController<Uint8Array>;
  const arm = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      onIdle();
      node.destroy();
      finish();
      try {
        ctrl.error(new Error("idle"));
      } catch {
        // already closed
      }
    }, idleMs);
    timer.unref?.();
  };
  return new ReadableStream<Uint8Array>(
    {
      start(c) {
        ctrl = c;
        arm();
      },
      async pull(c) {
        clearTimeout(timer); // the reader is reading; a slow disk isn't the reader's stall
        // ...but a read that never comes back (a hung share) mustn't hold the slot.
        let deadline: ReturnType<typeof setTimeout> | undefined;
        const stuck = new Promise<never>((_, reject) => {
          deadline = setTimeout(() => reject(new Error("read timed out")), readMs);
          deadline.unref?.();
        });
        try {
          const r = await Promise.race([it.next(), stuck]);
          clearTimeout(deadline);
          if (r.done) {
            finish();
            c.close();
            return;
          }
          c.enqueue(new Uint8Array(r.value.buffer, r.value.byteOffset, r.value.byteLength));
          arm();
        } catch (e) {
          clearTimeout(deadline);
          node.destroy();
          finish();
          c.error(e);
        }
      },
      cancel() {
        node.destroy();
        finish();
      },
    },
    { highWaterMark: 0 },
  );
}

const secretOk = (s: string | undefined) => typeof s === "string" && s.length >= MIN_SECRET_LENGTH;

const STATUS: Partial<Record<RoomErrorCode, number>> = {
  not_joined: 403,
  removed: 403,
  not_allowed: 403,
  room_ended: 409,
  song_not_found: 404,
  media_unavailable: 409,
  tv_not_trusted: 403,
};

const MESSAGES: Partial<Record<RoomErrorCode, string>> = {
  not_joined: "join the room first",
  removed: "removed from this room",
  not_allowed: "only the room's TV plays library songs",
  room_ended: "this party has ended",
  song_not_found: "that isn't the library song playing now",
  media_unavailable: "that song's file can't be played right now",
  tv_not_trusted: "this screen isn't allowed to play the household's own files",
};

// ---------------------------------------------------------------------------
// POST /api/media/ticket

const ticketSchema = z.object({ roomId: z.uuid(), itemId: z.uuid() });

export function handleMediaTicket(req: Request, deps: MediaDeps): Promise<Response> {
  return handle(deps, async () => {
    if (!fromHome(req, deps))
      fail(404, "media_unavailable", "library songs play on the home network only");
    if (!deps.verifyToken || !deps.mediaItemForTv)
      fail(503, "not_configured", "the backend is not configured");
    if (!secretOk(deps.secret)) fail(503, "not_configured", "library media is not set up");
    const userId = await requireUser(req, deps.verifyToken);
    if (!deps.limiter.check(userId, { global: false }).allowed)
      fail(429, "too_fast", "too many media requests; try again in a while");
    deps.limiter.fail(userId, { global: false }); // counts this ticket
    const { itemId } = await readJson(req, ticketSchema);

    let answer: GateAnswer;
    try {
      answer = await deps.mediaItemForTv(userId, itemId);
    } catch (e) {
      deps.log?.(`media_item_for_tv failed: ${e instanceof Error ? e.message : String(e)}`);
      fail(503, "network", "could not check the song right now");
    }
    if ("refused" in answer)
      fail(
        STATUS[answer.refused] ?? 502,
        STATUS[answer.refused] ? answer.refused : "unknown",
        MESSAGES[answer.refused] ?? "something went wrong",
      );

    const { token, expiresAt } = mintMediaToken(answer.songId, {
      secret: deps.secret,
      now: deps.now?.(),
    });
    return Response.json(
      {
        audioUrl: `/media/${token}/audio`,
        cdgUrl: `/media/${token}/cdg`,
        expiresAt: expiresAt.toISOString(),
      },
      { status: 200, headers: NO_STORE },
    );
  });
}

// ---------------------------------------------------------------------------
// GET /api/media/screen

export function handleScreenStatus(req: Request, deps: MediaDeps): Promise<Response> {
  return handle(deps, async () => {
    if (!deps.verifyToken || !deps.screenTrust)
      fail(503, "not_configured", "the backend is not configured");
    const userId = await requireUser(req, deps.verifyToken);
    if (!deps.screenLimiter.check(userId, { global: false }).allowed)
      fail(429, "too_fast", "too many checks; try again in a while");
    deps.screenLimiter.fail(userId, { global: false });
    let trust: ScreenTrust;
    try {
      trust = await deps.screenTrust(userId);
    } catch (e) {
      deps.log?.(`screen trust lookup failed: ${e instanceof Error ? e.message : String(e)}`);
      fail(503, "network", "could not check this screen right now");
    }
    return Response.json(
      {
        trusted: trust.trusted,
        label: trust.label,
        network: fromHome(req, deps) ? "ok" : "blocked",
      },
      { status: 200, headers: NO_STORE },
    );
  });
}

// ---------------------------------------------------------------------------
// Byte ranges (RFC 9110 section 14)

export type RangeAnswer =
  { kind: "full" } | { kind: "partial"; start: number; end: number } | { kind: "unsatisfiable" };

/**
 * One `bytes=` range -> partial; several, a malformed header or another unit -> the
 * whole file (a server may ignore Range); a range starting at or past the end, or a
 * zero suffix -> unsatisfiable.
 */
export function parseRange(header: string | null, size: number): RangeAnswer {
  if (!header) return { kind: "full" };
  const unit = /^\s*bytes\s*=\s*(.+)$/i.exec(header);
  if (!unit || unit[1].includes(",")) return { kind: "full" };
  const m = /^(\d{0,15})\s*-\s*(\d{0,15})\s*$/.exec(unit[1]);
  if (!m || (m[1] === "" && m[2] === "")) return { kind: "full" };
  if (m[1] === "") {
    const n = Number(m[2]);
    if (n === 0 || size === 0) return { kind: "unsatisfiable" };
    return { kind: "partial", start: Math.max(0, size - n), end: size - 1 };
  }
  const start = Number(m[1]);
  if (start >= size) return { kind: "unsatisfiable" };
  if (m[2] === "") return { kind: "partial", start, end: size - 1 };
  const last = Number(m[2]);
  if (last < start) return { kind: "full" };
  return { kind: "partial", start, end: Math.min(last, size - 1) };
}

// ---------------------------------------------------------------------------
// GET | HEAD /media/<token>/<kind>

function text(status: number, body: string, headers: Record<string, string> = {}): Response {
  return new Response(body, {
    status,
    headers: { "content-type": "text/plain; charset=utf-8", ...NO_STORE, ...headers },
  });
}

const EXT: Record<MediaKind, string> = { audio: ".mp3", cdg: ".cdg" };
const TYPE: Record<MediaKind, string> = { audio: "audio/mpeg", cdg: "application/octet-stream" };

/** `rel` inside `root`, after resolving every symlink; or null. */
async function resolveInside(root: string, rel: string, ext: string): Promise<string | null> {
  if (!rel || path.isAbsolute(rel) || rel.includes("\0") || rel.includes("\\")) return null;
  if (path.extname(rel).toLowerCase() !== ext) return null;
  let realRoot: string;
  let real: string;
  try {
    realRoot = await realpath(root);
    real = await realpath(path.resolve(realRoot, rel));
  } catch {
    return null;
  }
  if (!real.startsWith(realRoot + path.sep)) return null;
  if (path.extname(real).toLowerCase() !== ext) return null;
  return real;
}

export async function handleMediaFile(
  req: Request,
  params: { token: string; kind: string },
  deps: MediaDeps,
): Promise<Response> {
  if (!fromHome(req, deps)) return text(404, "Not Found");
  if (req.method !== "GET" && req.method !== "HEAD")
    return text(405, "Method Not Allowed", { allow: "GET, HEAD" });
  const kind = params.kind as MediaKind;
  if (kind !== "audio" && kind !== "cdg") return text(404, "Not Found");
  if (!secretOk(deps.secret) || !deps.findFile) return text(503, "library media is not set up");

  let token: string;
  try {
    token = decodeURIComponent(params.token);
  } catch {
    return text(404, "Not Found");
  }
  const checked = verifyMediaToken(token, { secret: deps.secret, now: deps.now?.() });
  if (!checked.ok) return text(403, "this link has expired or is not valid");

  // The cached row may be stale (the file moved, a zip was re-extracted): on a miss,
  // forget it and look once more before giving up.
  let fh: FileHandle | null = null;
  for (let attempt = 0; attempt < 2 && !fh; attempt++) {
    if (attempt > 0) {
      if (!deps.forgetFile) break;
      deps.forgetFile(checked.songId);
    }
    let file: LibraryFileRef | null;
    try {
      file = await deps.findFile(checked.songId);
    } catch (e) {
      deps.log?.(`media: file lookup failed: ${e instanceof Error ? e.message : String(e)}`);
      return text(503, "could not look the song up right now");
    }
    if (!file) continue;
    const root = file.container === "zip" ? deps.cacheDir : deps.libraryDir;
    const real = await resolveInside(
      root,
      kind === "audio" ? file.audioPath : file.cdgPath,
      EXT[kind],
    );
    if (!real) {
      deps.log?.(`media: ${checked.songId} ${kind}: not found under its root, or outside it`);
      continue;
    }
    try {
      fh = await open(real, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
    } catch {
      fh = null;
    }
  }
  if (!fh) return text(404, "Not Found");
  let size: number;
  try {
    const st = await fh.stat();
    if (!st.isFile()) {
      await fh.close();
      return text(404, "Not Found");
    }
    size = st.size;
  } catch {
    await fh.close().catch(() => {});
    return text(404, "Not Found");
  }
  const limit = kind === "audio" ? MEDIA_LIMITS.mp3Bytes : MEDIA_LIMITS.cdgBytes;
  if (size > limit) {
    await fh.close();
    deps.log?.(`media: ${checked.songId} ${kind}: ${size} bytes, over the ${limit}-byte limit`);
    return text(
      413,
      `this song's ${kind === "audio" ? "audio" : "lyrics"} file is too large to play (over ${limit / 1048576} MiB)`,
    );
  }

  const range = parseRange(req.headers.get("range"), size);
  const headers: Record<string, string> = {
    "content-type": TYPE[kind],
    "accept-ranges": "bytes",
    "cache-control": FILE_CACHE_CONTROL,
  };
  if (range.kind === "unsatisfiable") {
    await fh.close();
    return new Response(null, {
      status: 416,
      headers: { ...headers, "content-range": `bytes */${size}` },
    });
  }
  const start = range.kind === "partial" ? range.start : 0;
  const end = range.kind === "partial" ? range.end : size - 1;
  const length = size === 0 ? 0 : end - start + 1;
  headers["content-length"] = String(length);
  if (range.kind === "partial") headers["content-range"] = `bytes ${start}-${end}/${size}`;
  const status = range.kind === "partial" ? 206 : 200;

  if (req.method === "HEAD" || length === 0) {
    await fh.close();
    return new Response(null, { status, headers });
  }

  const release = deps.streams.acquire(token);
  if (release === "busy" || release === "token") {
    await fh.close();
    return release === "busy"
      ? text(503, "too many songs streaming right now", { "retry-after": "5" })
      : text(429, "too many streams of this song", { "retry-after": "5" });
  }
  // autoClose: the handle closes when the stream ends or is destroyed.
  const stream = fh.createReadStream({ start, end, highWaterMark: CHUNK_BYTES });
  const stop = () => stream.destroy();
  if (req.signal.aborted) stop();
  else req.signal.addEventListener("abort", stop, { once: true });
  stream.once("close", () => req.signal.removeEventListener("abort", stop));
  // A failed read mid-stream: the client sees a truncated body; nothing is buffered.
  stream.on("error", (e) => deps.log?.(`media: read failed: ${e.message}`));
  const body = guardedStream(
    stream,
    deps.streams.idleMs,
    release,
    () => deps.log?.(`media: ${checked.songId} ${kind}: reader idle, stream closed`),
    deps.streams.readMs,
  );
  return new Response(body, { status, headers });
}

// ---------------------------------------------------------------------------

/**
 * Wraps a lookup with a small time-limited cache (hits `ttlMs`, misses `missTtlMs`).
 * `.forget(key)` drops one answer.
 */
export function cachedLookup<T>(
  lookup: (key: string) => Promise<T | null>,
  { ttlMs = 60_000, missTtlMs = 10_000, max = 1000, now = Date.now } = {},
): ((key: string) => Promise<T | null>) & { forget(key: string): void } {
  const cache = new Map<string, { at: number; value: T | null }>();
  const get = async (key: string) => {
    const t = now();
    const hit = cache.get(key);
    if (hit && t - hit.at < (hit.value === null ? missTtlMs : ttlMs)) return hit.value;
    const value = await lookup(key);
    cache.delete(key);
    cache.set(key, { at: t, value });
    while (cache.size > max) cache.delete(cache.keys().next().value!);
    return value;
  };
  return Object.assign(get, { forget: (key: string) => void cache.delete(key) });
}
