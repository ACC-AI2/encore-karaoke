/**
 * One library scan: walk the folder, keep library_files and the library songs in step,
 * and deep-check library songs that a TV reported failing.
 *
 * Per file (a pair, or a zip):
 *   - unchanged path + size + mtime (and, for a zip, its extracted files still cached):
 *     a stat, no reading; its row is touched at most once a day (last_seen_at);
 *   - changed or new: hash the CDG (the song's id), read the MP3's duration, parse the
 *     name; insert the song if new (not playable until its ok file row is saved), else
 *     refresh its parsed fields (the curation guard keeps a curator's edits); save the
 *     file row;
 *   - still being copied (modified in the last minute): left as it was;
 *   - not readable right now (an empty file, or ENOTCONN, ESTALE, EACCES, EBUSY,
 *     ETIMEDOUT, EAGAIN, EIO, ENOENT when read): a problem, never an error row; a file
 *     we knew stays as it was. Rows that are errors because of I/O are retried later;
 *     format errors (not an MP3, a bad .cdg size, a refused zip, too big) stay until the
 *     file changes.
 * One bad file never stops a scan: every row is checked against the table's rules first
 * (a name with "\" or over 1,024 characters is a problem, an impossible duration is
 * dropped), a failing batch write is retried row by row, and whatever happens per file
 * becomes a problem while the scan goes on.
 * Names are read in Unicode NFC (a Mac writes NFD), for pairing, parsing and raw_title;
 * paths are stored byte-exact, as they must be to open the file. New songs have no
 * published_at by default (they list after dated YouTube songs); `publishedAt: "mtime"`
 * uses the file's.
 * After a walk of the WHOLE library in one run (no unreadable directory, not interrupted,
 * not resumed), known files whose paths this scan didn't see are marked missing, unless
 * that would be more than 25% of the known files (and at least 5): then nothing is marked
 * and the scan says the folder looks empty or unmounted. A resumed scan marks nothing
 * missing (the paths seen before the restart are gone with that process); the next full
 * scan does. A missing library folder is "not available", never "deleted", and the deep
 * check waits for it. A song with no 'ok' file is set embeddable = false, and true again
 * when a file returns. Nothing is deleted, and nothing is written inside the library
 * folder (zips extract into the cache folder, which must not be inside it).
 * Same lyrics with different audio at two paths: one song; the oldest ok row plays (the
 * media route's choice), and the others are listed as a problem.
 * While a scan runs its heartbeat moves every 30 s (and after each batch), so a second
 * worker never takes over a live scan.
 */
import { realpath, rm, stat } from "node:fs/promises";
import { opendir } from "node:fs/promises";
import path from "node:path";
import { hashFile, libraryIdFromSha256 } from "./id";
import { readMp3Duration, reconcileDuration, type Mp3Info } from "./mp3-duration";
import { listedBySearch, SEARCH_SECONDS } from "../room/search";
import { pairDirectory, type Candidate, type Problem } from "./pair";
import { artistCandidates, artistKey, parseFileName, type LibraryOrder } from "./parse-file-name";
import type {
  FileStatus,
  FileWrite,
  LibraryFile,
  LibraryScan,
  LibrarySong,
  LibraryStore,
} from "./store";
import { walkLibrary, type WalkDir } from "./walk";
import { CACHE_KEY, readKaraokeZip, ZipCacheError, ZipRefused, ZIP_LIMITS } from "./zip";

export const MAX_PROBLEMS = 200;
/**
 * Songs search won't list (outside 60-900 s) are counted apart
 * (ScanSummary.notListedDuration), with only the first few listed: an unchanged
 * one is reported on every scan, and they must never crowd out other problems.
 */
export const MAX_NOT_LISTED_SHOWN = 5;
export const VALVE = { fraction: 0.25, min: 5 } as const;
/** A file row's paths, as the table allows them. */
export const MAX_PATH = 1024;
/** Longer than this, an MP3 header's duration is a corrupt header, not a song. */
export const MAX_SONG_SECONDS = 6 * 3600;
/**
 * A listing problem for a playable file of this length, or null when search lists it
 * (60-900 s or unknown, src/lib/room/search.ts). The file and its song are left as they are.
 */
export function listingProblem(filePath: string, seconds: number | null): Problem | null {
  if (seconds === null || listedBySearch(seconds)) return null;
  const whole = Math.round(seconds);
  return {
    kind: "not_listed_duration",
    path: filePath,
    detail:
      whole < SEARCH_SECONDS.min
        ? `${whole} s: shorter than 1 minute`
        : `${Math.floor(whole / 60)} min ${whole % 60} s: longer than 15 minutes`,
  };
}

/** last_seen_at of an unchanged file moves at most this often. */
export const SEEN_EVERY_MS = 24 * 3600_000;
export const HEARTBEAT_MS = 30_000;
const CDG_PACKET = 24;

export interface ScanOptions {
  store: LibraryStore;
  libraryDir: string;
  cacheDir: string;
  dryRun?: boolean;
  order?: LibraryOrder;
  /** published_at for a new library song: none (default), or the file's mtime. */
  publishedAt?: "mtime" | "none";
  now?: () => Date;
  settleMs?: number;
  signal?: AbortSignal;
  /** The scan row being run: its cursor to resume from and its start. */
  scan?: Pick<LibraryScan, "id" | "cursor" | "startedAt"> | null;
  batchSize?: number;
  deepCheckLimit?: number;
  /** How often the heartbeat moves while the scan runs (default 30 s). */
  heartbeatMs?: number;
  /** The worker running `scan` (its claimed_by): heartbeats are written only for it. */
  holder?: string;
  log?: (line: string) => void;
}

export interface ScanSummary {
  /** The whole library was walked in this run (only then are files marked missing). */
  complete: boolean;
  /** Stopped early (signal): the scan row keeps its cursor for the next run. */
  interrupted: boolean;
  /** Another worker took this scan over (its heartbeat was refused): it stopped. */
  lost: boolean;
  available: boolean;
  dryRun: boolean;
  resumedFrom: string | null;
  cursor: string | null;
  dirs: number;
  candidates: number;
  unchanged: number;
  added: number;
  changed: number;
  settling: number;
  /** Empty files or I/O errors on read: left as they were, tried again next scan. */
  notDownloaded: number;
  /** Zips extracted again because their cached files were gone. */
  reextracted: number;
  /** Old zip extractions removed after their zip changed. */
  cacheRemoved: number;
  songs: { inserted: number; updated: number };
  missing: { marked: number; restored: number; heldBack: number };
  availability: { on: number; off: number };
  fileErrors: number;
  reports: { checked: number; broken: number };
  skipped: { symlinks: number; ignored: number };
  files: Record<FileStatus, number>;
  cacheBytes: number;
  durationMs: number;
  /** Problems, not counting the songs search won't list (notListedDuration). */
  problemCount: number;
  /** Playable songs outside 60-900 s (search won't list them); the first few are in `problems`. */
  notListedDuration: number;
  problems: Problem[];
  /** The first new or changed songs, as parsed (for dry runs and the admin page). */
  samples: {
    path: string;
    videoId: string;
    artist: string | null;
    song: string;
    versionTags: string[];
    durationSeconds: number | null;
    status: FileStatus;
  }[];
}

export const MAX_SAMPLES = 20;

const iso = (ms: number) => new Date(Math.floor(ms)).toISOString();
const code = (e: unknown) => (e as NodeJS.ErrnoException)?.code ?? "";

/** Errors that mean "not readable right now": a placeholder, a share gone away, a lock. */
const INCONCLUSIVE_CODES = new Set([
  "ENOTCONN",
  "ESTALE",
  "EACCES",
  "EPERM",
  "EBUSY",
  "ETIMEDOUT",
  "EAGAIN",
  "EIO",
  "ENOENT",
]);
/** The likely cloud placeholders among those (reported as "not downloaded yet"). */
const PLACEHOLDER_CODES = new Set(["EIO", "ENOENT", "ETIMEDOUT", "EAGAIN"]);
export const isInconclusiveError = (e: unknown) => INCONCLUSIVE_CODES.has(code(e));
export const isPlaceholderError = (e: unknown) => PLACEHOLDER_CODES.has(code(e));
/** An error row caused by I/O rather than by the file's content: retried on later scans. */
export const isIoErrorText = (error: string | null) =>
  !!error && /\b(E[A-Z]{3,9})\b|can't be read/.test(error);

const isWithin = (child: string, parent: string) =>
  child === parent || child.startsWith(parent + path.sep);

async function exists(p: string, size?: number | null): Promise<boolean> {
  try {
    const st = await stat(p);
    return st.isFile() && (size == null || st.size === size);
  } catch {
    return false;
  }
}

async function dirBytes(root: string): Promise<number> {
  let total = 0;
  try {
    for await (const e of await opendir(root, { recursive: true })) {
      if (!e.isFile()) continue;
      try {
        total += (await stat(path.join(e.parentPath, e.name))).size;
      } catch {
        // removed meanwhile
      }
    }
  } catch {
    return 0;
  }
  return total;
}

/** Why a CDG's size can't be CD+G, or null. */
export function cdgSizeProblem(bytes: number | null): string | null {
  if (!bytes) return "the .cdg is empty";
  if (bytes % CDG_PACKET !== 0) return "the .cdg's size is not a whole number of CD+G packets";
  return null;
}

/** A path the table can't hold (library_files_paths), or null. */
export function pathProblem(p: string): string | null {
  if (p.includes("\\")) return 'a "\\" in the name';
  if (p.length > MAX_PATH) return `the path is longer than ${MAX_PATH} characters`;
  if (p.startsWith("/") || /(^|\/)\.\.(\/|$)/.test(p)) return "the path leaves the library";
  return null;
}

/** A file row checked against the table's rules: its fixes, or why it can't be stored. */
export function checkFileRow(row: FileWrite): { row: FileWrite; problem: string | null } {
  for (const p of [row.path, row.audioPath, row.cdgPath]) {
    const why = pathProblem(p);
    if (why) return { row, problem: why };
  }
  if (!/\.mp3$/i.test(row.audioPath) || !/\.cdg$/i.test(row.cdgPath))
    return { row, problem: "unexpected file extensions" };
  if ((row.container === "zip") !== /\.zip$/i.test(row.path))
    return { row, problem: "a zip's path must end in .zip" };
  const fixed = { ...row };
  const d = fixed.durationSeconds;
  if (d !== null && (!Number.isFinite(d) || d < 0 || d > 999_999.99)) fixed.durationSeconds = null;
  for (const k of ["sizeBytes", "audioBytes", "cdgBytes"] as const) {
    const v = fixed[k];
    if (v !== null && (!Number.isSafeInteger(v) || v < 0)) return { row, problem: `bad ${k}` };
  }
  if (fixed.error && fixed.error.length > 500) fixed.error = fixed.error.slice(0, 500);
  return { row: fixed, problem: null };
}

export type DeepCheck = null | { broken: string } | { notDownloaded: string };

/**
 * The deep check of one file: lyrics sized right, audio frames found. A file that is
 * empty or can't be read right now (see INCONCLUSIVE_CODES) is inconclusive, never
 * "broken".
 */
export async function deepCheckFile(
  file: LibraryFile,
  roots: { libraryDir: string; cacheDir: string },
): Promise<DeepCheck> {
  const root = file.container === "zip" ? roots.cacheDir : roots.libraryDir;
  const audio = path.join(root, file.audioPath);
  const cdg = path.join(root, file.cdgPath);
  let cdgBytes: number;
  try {
    const st = await stat(cdg);
    if (!st.isFile()) return { broken: "the lyrics are not a file" };
    cdgBytes = st.size;
  } catch (e) {
    return isInconclusiveError(e)
      ? { notDownloaded: `the lyrics can't be read right now (${code(e)})` }
      : { broken: `the lyrics can't be read: ${code(e)}` };
  }
  if (cdgBytes === 0) return { notDownloaded: "the lyrics file is empty (not downloaded yet?)" };
  const sizeProblem = cdgSizeProblem(cdgBytes);
  if (sizeProblem) return { broken: sizeProblem };
  let info: Mp3Info | null;
  try {
    if ((await stat(audio)).size === 0)
      return { notDownloaded: "the audio file is empty (not downloaded yet?)" };
    info = await readMp3Duration(audio);
  } catch (e) {
    return isInconclusiveError(e)
      ? { notDownloaded: `the audio can't be read right now (${code(e)})` }
      : { broken: `the audio can't be read: ${code(e)}` };
  }
  return info ? null : { broken: "no MP3 audio frames found" };
}

export async function scanLibrary(opts: ScanOptions): Promise<ScanSummary> {
  const store = opts.store;
  const now = opts.now ?? (() => new Date());
  const dryRun = opts.dryRun ?? false;
  const batchSize = opts.batchSize ?? 500;
  const started = now();
  const log = opts.log ?? (() => {});
  const problems: Problem[] = [];
  let problemCount = 0;
  const notListed: Problem[] = [];
  let notListedCount = 0;
  const problem = (p: Problem) => {
    if (p.kind === "not_listed_duration") {
      notListedCount++;
      if (notListed.length < MAX_NOT_LISTED_SHOWN) notListed.push(p);
      return;
    }
    problemCount++;
    if (problems.length < MAX_PROBLEMS) problems.push(p);
  };
  const s: ScanSummary = {
    complete: false,
    interrupted: false,
    lost: false,
    available: true,
    dryRun,
    resumedFrom: opts.scan?.cursor ?? null,
    cursor: opts.scan?.cursor ?? null,
    dirs: 0,
    candidates: 0,
    unchanged: 0,
    added: 0,
    changed: 0,
    settling: 0,
    notDownloaded: 0,
    reextracted: 0,
    cacheRemoved: 0,
    songs: { inserted: 0, updated: 0 },
    missing: { marked: 0, restored: 0, heldBack: 0 },
    availability: { on: 0, off: 0 },
    fileErrors: 0,
    reports: { checked: 0, broken: 0 },
    skipped: { symlinks: 0, ignored: 0 },
    files: { ok: 0, missing: 0, error: 0 },
    cacheBytes: 0,
    durationMs: 0,
    problemCount: 0,
    notListedDuration: 0,
    problems,
    samples: [],
  };

  // Stopped by the caller, or by losing the scan to another worker.
  const stop = new AbortController();
  if (opts.signal?.aborted) stop.abort();
  else opts.signal?.addEventListener("abort", () => stop.abort(), { once: true });
  /** Move the heartbeat; a refusal means another worker holds the scan now. */
  const beatNow = async () => {
    if (!opts.scan || dryRun || s.lost) return;
    const held = await store.heartbeat(
      opts.scan.id,
      now().toISOString(),
      s.cursor,
      opts.holder ?? "",
    );
    if (!held) {
      s.lost = true;
      stop.abort();
      log(`library scan ${opts.scan.id}: taken over by another worker; stopping`);
    }
  };
  // The heartbeat moves on a timer too, so a long batch never looks like a dead worker.
  let beat: ReturnType<typeof setInterval> | undefined;
  if (opts.scan && !dryRun) {
    beat = setInterval(() => {
      beatNow().catch((e: unknown) => {
        log(`library scan heartbeat failed: ${e instanceof Error ? e.message : String(e)}`);
      });
    }, opts.heartbeatMs ?? HEARTBEAT_MS);
    beat.unref?.();
  }
  try {
    return await run();
  } finally {
    clearInterval(beat);
  }

  async function finish() {
    // The backstop: whatever a failed write left behind, every library song ends the
    // scan playable exactly when it has an ok file.
    if (!dryRun && !s.lost) {
      try {
        const r = await store.reconcileAvailability();
        s.availability.on += r.on;
        s.availability.off += r.off;
      } catch (e) {
        problem({
          kind: "save_failed",
          path: "",
          detail: `couldn't check which songs can play: ${(e as Error).message}`.slice(0, 300),
        });
      }
    }
    s.files = await store.countFiles();
    s.cacheBytes = await dirBytes(opts.cacheDir);
    s.durationMs = now().getTime() - started.getTime();
    s.problemCount = problemCount;
    s.notListedDuration = notListedCount;
    problems.push(...notListed);
    return s;
  }

  async function run(): Promise<ScanSummary> {
    // -- the roots ------------------------------------------------------------
    let libraryDir: string;
    try {
      libraryDir = await realpath(opts.libraryDir);
      if (!(await stat(libraryDir)).isDirectory()) throw new Error("not a directory");
    } catch (e) {
      s.available = false;
      problem({
        kind: "library_unavailable",
        path: "",
        detail: `library folder not available: ${(e as Error).message}`,
      });
      // No deep check either: with the folder away, every file would look broken.
      return finish();
    }
    const cacheReal = await realpath(opts.cacheDir).catch(() => path.resolve(opts.cacheDir));
    if (isWithin(cacheReal, libraryDir))
      throw new Error(
        "ENCORE_LIBRARY_CACHE must not be inside the library folder (nothing is written there)",
      );

    /** Songs whose files changed state at the end of the scan (missing, errors). */
    const affected = new Set<string>();
    /** Every candidate path this run walked past: what isn't here after a full walk is gone. */
    const seenPaths = new Set<string>();
    let walkErrors = 0;
    let batch: { dirs: WalkDir[]; candidates: Candidate[] } = { dirs: [], candidates: [] };

    const flush = async () => {
      if (batch.dirs.length === 0) return;
      const { dirs, candidates } = batch;
      batch = { dirs: [], candidates: [] };
      for (const c of candidates) seenPaths.add(c.path);
      const known = await store.filesByPath(candidates.map((c) => c.path));
      const at = now().toISOString();
      const seenAgo = now().getTime() - SEEN_EVERY_MS;
      /** Known rows to touch: last seen over a day ago, or missing and back. */
      const touch: string[] = [];
      const erroredKnown: { id: string; error: string; videoId: string }[] = [];
      const oldCacheDirs = new Set<string>();
      const songs = new Map<string, LibrarySong>();
      const files: FileWrite[] = [];
      /** Songs saved in this batch: playable once their ok rows are in. */
      const batchSongs = new Set<string>();
      /** New or changed playable files search won't list: reported once their rows are saved. */
      const unlistedNew: Problem[] = [];

      const keep = (k: LibraryFile | undefined) => {
        if (!k) return;
        if (k.status === "missing") {
          s.missing.restored++;
          affected.add(k.videoId);
          touch.push(k.id);
        } else if (Date.parse(k.lastSeenAt) < seenAgo) touch.push(k.id);
      };
      /** Not readable right now: reported; a file we knew is left as it was. */
      const notReadable = (c: Candidate, k: LibraryFile | undefined, e: unknown, what: string) => {
        s.notDownloaded++;
        const placeholder = e === null || isPlaceholderError(e);
        problem({
          kind: placeholder ? "not_downloaded" : "not_readable",
          path: c.path,
          detail:
            e === null
              ? "an empty file: not downloaded yet?"
              : `${what} can't be read right now (${code(e)}); kept as it was, tried again next scan`,
        });
        void k; // a file we knew keeps its row and status (a missing one stays missing)
      };

      type Work = { c: Candidate; k: LibraryFile | undefined; size: number; mtimeMs: number };
      const work: Work[] = [];
      for (const c of candidates) {
        const k = known.get(c.path);
        const settling = c.container === "pair" ? c.mp3.settling || c.cdg.settling : c.zip.settling;
        const size = c.container === "pair" ? c.mp3.size + c.cdg.size : c.zip.size;
        const mtimeMs =
          c.container === "pair" ? Math.max(c.mp3.mtimeMs, c.cdg.mtimeMs) : c.zip.mtimeMs;
        const names = c.container === "pair" ? [c.path, c.mp3.rel] : [c.path];
        const badName = names.map(pathProblem).find(Boolean);
        if (badName) {
          problem({
            kind: "bad_name",
            path: c.path,
            detail: `the name can't be used: ${badName}; rename the file`,
          });
          continue;
        }
        if (settling) {
          s.settling++;
          continue;
        }
        const empty =
          c.container === "pair" ? c.mp3.size === 0 || c.cdg.size === 0 : c.zip.size === 0;
        if (empty) {
          notReadable(c, k, null, "");
          continue;
        }
        if (c.container === "pair") {
          const big: Problem | null =
            c.mp3.size > ZIP_LIMITS.mp3Bytes
              ? {
                  kind: "bad_audio",
                  path: c.path,
                  detail: `the .mp3 is over ${ZIP_LIMITS.mp3Bytes} bytes`,
                }
              : c.cdg.size > ZIP_LIMITS.cdgBytes
                ? {
                    kind: "bad_cdg",
                    path: c.path,
                    detail: `the .cdg is over ${ZIP_LIMITS.cdgBytes} bytes`,
                  }
                : null;
          if (big) {
            problem(big);
            if (k && k.status !== "error")
              erroredKnown.push({ id: k.id, error: big.detail!, videoId: k.videoId });
            continue;
          }
        }
        const same =
          k &&
          k.sizeBytes === size &&
          k.mtime === iso(mtimeMs) &&
          (c.container === "zip" || (k.audioPath === c.mp3.rel && k.cdgPath === c.cdg.rel));
        if (same && k) {
          // A format error stays until the file changes; one caused by I/O is retried.
          if (k.status === "error" && !isIoErrorText(k.error)) {
            keep(k);
            s.unchanged++;
            continue;
          }
          if (k.status !== "error") {
            const cached =
              c.container === "pair" ||
              dryRun ||
              ((await exists(path.join(opts.cacheDir, k.audioPath), k.audioBytes)) &&
                (await exists(path.join(opts.cacheDir, k.cdgPath), k.cdgBytes)));
            if (cached) {
              keep(k);
              s.unchanged++;
              if (k.status === "ok") {
                const unlisted = listingProblem(c.path, k.durationSeconds);
                if (unlisted) problem(unlisted);
              }
              continue;
            }
            s.reextracted++;
          }
        }
        work.push({ c, k, size, mtimeMs });
      }

      const names = work.flatMap((w) => artistCandidates(w.c.path.normalize("NFC")));
      const knownArtists = names.length
        ? new Set([...(await store.knownArtists([...new Set(names)]))].map(artistKey))
        : new Set<string>();

      for (const { c, k, size, mtimeMs } of work) {
        if (stop.signal.aborted) break;
        try {
          await readOne(c, k, size, mtimeMs);
        } catch (e) {
          // Anything unexpected about one file: a problem, and the scan goes on.
          problem({
            kind: "unreadable",
            path: c.path,
            detail: `unexpected: ${(e as Error)?.message ?? String(e)}`.slice(0, 300),
          });
        }
      }

      async function readOne(
        c: Candidate,
        k: LibraryFile | undefined,
        size: number,
        mtimeMs: number,
      ) {
        let videoId: string;
        let sha: string;
        let cdgBytes: number;
        let audioBytes: number;
        let mp3: Mp3Info | null = null;
        let audioPath: string;
        let cdgPath: string;
        let error: string | null = null;
        try {
          if (c.container === "pair") {
            const h = await hashFile(path.join(libraryDir, c.cdg.rel));
            sha = h.sha256;
            cdgBytes = h.bytes;
            videoId = libraryIdFromSha256(sha);
            audioBytes = c.mp3.size;
            audioPath = c.mp3.rel;
            cdgPath = c.cdg.rel;
            try {
              mp3 = await readMp3Duration(path.join(libraryDir, c.mp3.rel));
              if (!mp3) error = "no MP3 audio frames found";
            } catch (e) {
              if (isInconclusiveError(e)) return notReadable(c, k, e, "the audio");
              error = `the audio can't be read: ${code(e) || (e as Error).message}`;
            }
          } else {
            const z = await readKaraokeZip(
              path.join(libraryDir, c.zip.rel),
              dryRun ? {} : { cacheRoot: opts.cacheDir },
            );
            videoId = z.videoId;
            sha = z.cdgSha256;
            cdgBytes = z.cdgBytes;
            audioBytes = z.audioBytes;
            mp3 = z.mp3;
            audioPath = z.audioPath ?? `${z.cacheKey}/audio.mp3`;
            cdgPath = z.cdgPath ?? `${z.cacheKey}/lyrics.cdg`;
            if (!mp3) error = "no MP3 audio frames found";
            const oldDir = k?.container === "zip" ? k.audioPath.split("/")[0] : null;
            if (oldDir && oldDir !== z.cacheKey) oldCacheDirs.add(oldDir);
          }
        } catch (e) {
          if (e instanceof ZipCacheError) {
            // The cache's trouble (a full disk), not the file's: nothing about the row changes.
            problem({
              kind: "cache_failed",
              path: c.path,
              detail: `couldn't extract into the cache: ${e.message}`,
            });
            return;
          }
          if (isInconclusiveError(e)) return notReadable(c, k, e, "the file");
          const detail =
            e instanceof ZipRefused ? e.message : `${code(e)} ${(e as Error).message}`.trim();
          problem({ kind: c.container === "zip" ? "bad_zip" : "unreadable", path: c.path, detail });
          // A file we knew that is now refused (its format): kept, as an error.
          if (k && k.status !== "error")
            erroredKnown.push({ id: k.id, error: detail.slice(0, 500), videoId: k.videoId });
          return;
        }
        error ??= cdgSizeProblem(cdgBytes);
        if (error) {
          s.fileErrors++;
          problem({
            kind: error.includes("cdg") ? "bad_cdg" : "bad_audio",
            path: c.path,
            detail: error,
          });
        }
        // A corrupt Xing/VBRI frame count: trust the lyrics' length instead.
        if (
          mp3 &&
          (!Number.isFinite(mp3.durationSeconds) || mp3.durationSeconds > MAX_SONG_SECONDS)
        ) {
          problem({
            kind: "duration_mismatch",
            path: c.path,
            detail: "the MP3 header gives an impossible length; using the lyrics' length",
          });
          mp3 = { ...mp3, durationSeconds: 0 };
        }
        const d = reconcileDuration(mp3, cdgBytes);
        if (d.mismatch)
          problem({
            kind: "duration_mismatch",
            path: c.path,
            detail: `audio ${Math.round(mp3!.durationSeconds)} s, lyrics ${Math.round(d.cdgSeconds!)} s: possibly the wrong pair`,
          });
        const parsed = parseFileName({
          relPath: (c.container === "pair" ? c.cdg.rel : c.zip.rel).normalize("NFC"),
          order: opts.order,
          knownArtists,
        });
        const checked = checkFileRow({
          container: c.container,
          path: c.path,
          audioPath,
          cdgPath,
          sizeBytes: size,
          mtime: iso(mtimeMs),
          audioBytes,
          cdgBytes,
          cdgSha256: sha,
          videoId,
          durationSeconds: d.seconds === null ? null : Math.round(d.seconds * 100) / 100,
          status: error ? "error" : "ok",
          error,
          missingSince: null,
          lastSeenAt: at,
        });
        if (checked.problem) {
          problem({
            kind: "bad_name",
            path: c.path,
            detail: `can't be stored: ${checked.problem}`,
          });
          return;
        }
        songs.set(videoId, {
          videoId,
          rawTitle: parsed.rawTitle,
          artist: parsed.artist,
          song: parsed.song,
          versionTags: parsed.versionTags,
          language: parsed.language,
          durationSeconds:
            checked.row.durationSeconds === null ? null : Math.round(checked.row.durationSeconds),
          publishedAt: opts.publishedAt === "mtime" ? iso(mtimeMs) : null,
        });
        files.push(checked.row);
        if (!error) {
          const unlisted = listingProblem(c.path, checked.row.durationSeconds);
          if (unlisted) unlistedNew.push(unlisted);
        }
        if (s.samples.length < MAX_SAMPLES)
          s.samples.push({
            path: c.path,
            videoId,
            artist: parsed.artist,
            song: parsed.song,
            versionTags: parsed.versionTags,
            durationSeconds:
              checked.row.durationSeconds === null ? null : Math.round(checked.row.durationSeconds),
            status: error ? "error" : "ok",
          });
        if (k) {
          s.changed++;
          if (k.videoId !== videoId) batchSongs.add(k.videoId); // its old song may lose its file
        } else s.added++;
        batchSongs.add(videoId);
      }

      if (dryRun) {
        const existing = await store.songsById([...songs.keys()]);
        s.songs.inserted += [...songs.keys()].filter((id) => !existing.has(id)).length;
        s.songs.updated += [...songs.keys()].filter((id) => existing.has(id)).length;
        unlistedNew.forEach(problem);
      } else {
        const savedSongs = await saveSongsSafely([...songs.values()], at);
        const savedFiles = await saveFilesSafely(files.filter((f) => savedSongs.has(f.videoId)));
        for (const p of unlistedNew) if (savedFiles.has(p.path)) problem(p);
        if (touch.length) await store.markSeen(touch, at);
        for (const e of erroredKnown) {
          await store.setFileError([e.id], e.error);
          affected.add(e.videoId);
        }
        if (oldCacheDirs.size) {
          const inUse = await store.cacheDirsInUse([...oldCacheDirs]);
          for (const dir of oldCacheDirs) {
            if (inUse.has(dir) || (!CACHE_KEY.test(dir) && !/^[a-z2-7]{16}$/.test(dir))) continue;
            await rm(path.join(opts.cacheDir, dir), { recursive: true, force: true });
            s.cacheRemoved++;
          }
        }
        // New songs become playable now that their ok rows are saved.
        // Not fatal: the reconcile at the end of the scan catches what this misses.
        await refreshAvailability([...batchSongs]).catch((e: unknown) =>
          problem({
            kind: "save_failed",
            path: dirs[dirs.length - 1].rel,
            detail: `couldn't turn new songs on yet: ${(e as Error).message}`.slice(0, 300),
          }),
        );
      }
      if (stop.signal.aborted) return; // this batch may be partial: don't move the cursor past it
      s.cursor = dirs[dirs.length - 1].rel;
      await beatNow();
    };

    // -- the walk ---------------------------------------------------------------
    for await (const dir of walkLibrary({
      root: libraryDir,
      after: opts.scan?.cursor ?? null,
      settleMs: opts.settleMs,
      now: () => now().getTime(),
      signal: stop.signal,
      onError: (rel, e) => {
        walkErrors++;
        problem({ kind: "directory_unreadable", path: rel, detail: code(e) || e.message });
      },
    })) {
      s.dirs++;
      s.skipped.symlinks += dir.skipped.symlinks;
      s.skipped.ignored += dir.skipped.ignored;
      const { candidates, problems: found } = pairDirectory(dir.files);
      found.forEach(problem);
      s.candidates += candidates.length;
      batch.dirs.push(dir);
      batch.candidates.push(...candidates);
      if (batch.candidates.length >= batchSize) await flush();
      if (stop.signal.aborted) break;
    }
    if (!stop.signal.aborted) await flush();
    s.interrupted = Boolean(stop.signal.aborted);
    s.complete = !s.interrupted && walkErrors === 0;
    if (s.complete) s.cursor = null;

    // -- missing files: after a complete walk in this run, within the valve -------
    if (s.complete && !s.resumedFrom) {
      const counts = await store.countFiles();
      const knownCount = counts.ok + counts.error;
      const limit = Math.max(VALVE.min - 1, Math.floor(knownCount * VALVE.fraction));
      const gone: { id: string; videoId: string }[] = [];
      let held = false;
      for (let after: string | null = null; ;) {
        const page = await store.listKnownPaths(after, 1000);
        for (const f of page) if (!seenPaths.has(f.path)) gone.push(f);
        if (gone.length > limit && gone.length >= VALVE.min) {
          held = true;
          break;
        }
        if (page.length < 1000) break;
        after = page[page.length - 1].id;
      }
      if (held) {
        s.missing.heldBack = gone.length;
        problem({
          kind: "looks_unmounted",
          path: "",
          detail: `library folder looks empty or unmounted: ${gone.length}+ of ${knownCount} known files are gone; nothing was marked missing`,
        });
      } else if (gone.length) {
        s.missing.marked = gone.length;
        if (!dryRun)
          for (let i = 0; i < gone.length; i += 500)
            await store.markMissing(
              gone.slice(i, i + 500).map((u) => u.id),
              now().toISOString(),
            );
        gone.forEach((u) => affected.add(u.videoId));
      }
    }

    await refreshAvailability([...affected]);
    await deepCheck();
    log(
      `library scan: ${s.dirs} dirs, ${s.candidates} songs on disk, ${s.added} new, ${s.changed} changed`,
    );
    return finish();

    // -- helpers -----------------------------------------------------------------

    /** Save songs; a failing batch is retried row by row. Answers the ids saved. */
    async function saveSongsSafely(rows: LibrarySong[], at: string): Promise<Set<string>> {
      const saved = new Set<string>();
      if (!rows.length) return saved;
      try {
        const r = await store.saveSongs(rows, at);
        s.songs.inserted += r.inserted;
        s.songs.updated += r.updated;
        rows.forEach((x) => saved.add(x.videoId));
        return saved;
      } catch {
        for (const row of rows) {
          try {
            const r = await store.saveSongs([row], at);
            s.songs.inserted += r.inserted;
            s.songs.updated += r.updated;
            saved.add(row.videoId);
          } catch (e) {
            problem({
              kind: "save_failed",
              path: row.rawTitle,
              detail: `couldn't be saved: ${(e as Error).message}`.slice(0, 300),
            });
          }
        }
        return saved;
      }
    }

    /** Saves the rows (one by one if the batch is refused); returns the saved paths. */
    async function saveFilesSafely(rows: FileWrite[]): Promise<Set<string>> {
      const saved = new Set<string>();
      if (!rows.length) return saved;
      try {
        await store.saveFiles(rows);
        rows.forEach((r) => saved.add(r.path));
      } catch {
        for (const row of rows) {
          try {
            await store.saveFiles([row]);
            saved.add(row.path);
          } catch (e) {
            problem({
              kind: "save_failed",
              path: row.path,
              detail: `couldn't be saved: ${(e as Error).message}`.slice(0, 300),
            });
          }
        }
      }
      return saved;
    }

    /**
     * embeddable = has an 'ok' file, for these songs. Also lists a song's other ok files
     * with different audio (the oldest row is the one that plays).
     */
    async function refreshAvailability(ids: string[]) {
      for (let i = 0; i < ids.length; i += 500) {
        const chunk = ids.slice(i, i + 500);
        const files = await store.filesForSongs(chunk);
        const okFiles = files.filter((f) => f.status === "ok");
        const ok = new Set(okFiles.map((f) => f.videoId));
        const current = await store.songsById(chunk);
        const changes = chunk.flatMap((id) => {
          const cur = current.get(id);
          if (!cur || cur.embeddable === ok.has(id)) return [];
          return [{ videoId: id, embeddable: ok.has(id) }];
        });
        s.availability.on += changes.filter((c) => c.embeddable).length;
        s.availability.off += changes.filter((c) => !c.embeddable).length;
        if (changes.length && !dryRun)
          await store.setSongAvailability(changes, now().toISOString());
        for (const id of chunk) {
          const mine = okFiles
            .filter((f) => f.videoId === id)
            .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
          const [plays, ...rest] = mine;
          const audioOf = (f: LibraryFile) =>
            f.container === "zip" ? f.audioPath : `${f.audioBytes}`;
          for (const other of rest)
            if (audioOf(other) !== audioOf(plays))
              problem({
                kind: "same_lyrics_different_audio",
                path: other.path,
                detail: `same lyrics as ${plays.path} but different audio: that one plays, this one isn't used`,
              });
        }
      }
    }

    /** Library songs a TV reported failing: check their files ourselves (never YouTube). */
    async function deepCheck() {
      if (dryRun) return;
      const reports = await store.uncheckedLibraryReports(opts.deepCheckLimit ?? 100);
      if (reports.length === 0) return;
      const ids = [...new Set(reports.map((r) => r.videoId))];
      const files = (await store.filesForSongs(ids)).filter((f) => f.status === "ok");
      const inconclusive = new Set<string>();
      for (const f of files) {
        const r = await deepCheckFile(f, { libraryDir: opts.libraryDir, cacheDir: opts.cacheDir });
        if (r && "notDownloaded" in r) {
          // Not "broken": the report waits for a check that can read the file.
          inconclusive.add(f.videoId);
          problem({ kind: "not_downloaded", path: f.path, detail: r.notDownloaded });
        } else if (r) {
          s.reports.broken++;
          problem({ kind: "deep_check_failed", path: f.path, detail: r.broken });
          await store.setFileError([f.id], r.broken);
        }
      }
      await refreshAvailability(ids);
      const done = reports.filter((r) => !inconclusive.has(r.videoId));
      await store.markReportsChecked(
        done.map((r) => r.id),
        now().toISOString(),
      );
      s.reports.checked += done.length;
    }
  }
}
