/**
 * Catalogue export and import: the YouTube part of the song catalogue as one portable
 * file, so a new install has songs on day one without a YouTube API key.
 *
 * Format `encore-catalogue`, version 1: gzip NDJSON (one JSON object per line, UTF-8).
 *
 *   line 1      {"type":"header","format":"encore-catalogue","version":1,"exportedAt":…,
 *                "counts":{"channels":n,"videos":n,"videosByLanguage":{"en":n,…,"none":n}}}
 *   then        {"type":"channel",…}  one per channel, by channel id
 *   then        {"type":"video",…}    one per video, by video id
 *
 * Fields: `ChannelLine` and `VideoLine` below (the zod schemas are the spec). Two exports
 * of the same data on the same day are byte-identical before compression.
 *
 * Dates, not times: every timestamp the export writes (`exportedAt`, a channel's
 * `lastFullSync` and `lastRefresh`, a video's `lastChecked`) is the UTC date at
 * 00:00:00Z. The time of day says when this install's nightly jobs run, which says where
 * it is, and the importer needs only the day. `publishedAt` is the video's own public
 * upload time and stays exact. The importer reads both shapes (any ISO timestamp).
 *
 * What is in it (and why), decided in the task report and docs/ADMIN-GUIDE.md:
 *   - channels the catalogue syncs or that have an exported video; never the built-in
 *     `encore-library` channel; no household id, no timestamps of ours.
 *   - videos that are YouTube videos (source sync, manual or search), embeddable, not
 *     hidden, and not "missing once" on the last re-check. Not pasted links (`link`: any
 *     guest's paste, never reviewed), not library files, not dead or hidden videos: an
 *     importer with no key can never re-check them.
 *   - curated artist / song / tags / language as they are (hand edits are improvements),
 *     but not `hidden`, `locked` or `note` (the owner's own state and free text).
 *   - `lastChecked`: the day the exporter last saw the video playable. The importer uses it
 *     to decide whether the file knows better than its own row (a row of its own checked
 *     that day or later wins).
 * Nothing about rooms, people, queues, ratings, reports, usage, screens or song lists.
 * Theme lists are re-seeded after an import (`pnpm worker --seed-theme-lists --apply`).
 *
 * Import rules (importCatalogue):
 *   - the header must say this format and a version we read, or nothing is read;
 *   - every other line is validated on its own; a bad line is reported and skipped;
 *   - never deletes; a channel already here is left exactly as it is (title, star,
 *     language: the owner's), and so is its sync state, except a seeded channel that has
 *     never synced, which becomes "synced as of the export";
 *   - a video not here is inserted; one here is updated only when it isn't curated
 *     (locked, hidden or added by hand) and the file checked it more recently than this
 *     database did, or it is a guest's pasted link here that still plays (promoted, as a
 *     sync would); identical rows are left alone, so a second run changes nothing.
 * Writes go through the sync's own writers (SupabaseCatalogueStore.upsertVideos and
 * insertChannelIfAbsent), so the generated search columns, the starred-channel trigger
 * and the curation guard behave as they do for a sync.
 *
 * Plain Node (the worker): no enums or parameter properties here.
 */
import { createReadStream, createWriteStream } from "node:fs";
import { mkdtemp, open, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGunzip, createGzip } from "node:zlib";
import { z } from "zod";
import { SONG_LANGUAGES } from "../room/languages";
import type { Language } from "../room/types";
import type { ChannelUpsert, SyncStateRow, VideoRow } from "./sync";

export const CATALOGUE_FORMAT = "encore-catalogue";
export const CATALOGUE_VERSION = 1;
/** Versions this build can read. */
export const READABLE_VERSIONS: readonly number[] = [1];

/** The built-in channel of the household's own files: never exported or imported. */
export const LIBRARY_CHANNEL_ID = "encore-library";
/** Sources that are exported: YouTube videos that belong in a catalogue. */
export const EXPORTED_SOURCES = ["sync", "manual", "search"] as const;

// ---------------------------------------------------------------------------
// The format (zod: the spec, and the importer's validation)

/** No C0/C1 control characters (titles never need them; they break terminals and logs). */
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
const text = (max: number) =>
  z
    .string()
    .max(max)
    .refine((s) => !CONTROL.test(s), "has control characters");
const nonEmpty = (max: number) => text(max).refine((s) => s.trim().length > 0, "is empty");
const timestamp = z.iso.datetime({ offset: true });

const languageSchema = z.enum(SONG_LANGUAGES).nullable();
/** The database's channel id check, and never the library channel. */
const channelIdSchema = z
  .string()
  .regex(/^[A-Za-z0-9_-]{1,64}$/)
  .refine((s) => s !== LIBRARY_CHANNEL_ID, "is the built-in library channel");
/** YouTube image hosts only: the app puts these in <img src>. */
const videoThumbSchema = z
  .string()
  .max(300)
  .regex(/^https:\/\/i[0-9]?\.ytimg\.com\/[A-Za-z0-9_\-./]+$/, "is not a YouTube thumbnail URL")
  .nullable();
const channelThumbSchema = z
  .string()
  .max(500)
  .regex(
    /^https:\/\/yt[0-9]\.(?:ggpht|googleusercontent)\.com\/[A-Za-z0-9_\-./=]+$/,
    "is not a YouTube channel image URL",
  )
  .nullable();

export const headerSchema = z.object({
  type: z.literal("header"),
  format: z.literal(CATALOGUE_FORMAT),
  version: z.number().int(),
  exportedAt: timestamp,
  counts: z.object({
    channels: z.number().int().min(0),
    videos: z.number().int().min(0),
    videosByLanguage: z.record(z.string(), z.number().int().min(0)),
  }),
});
export type CatalogueHeader = z.infer<typeof headerSchema>;

export const channelLineSchema = z.strictObject({
  type: z.literal("channel"),
  channelId: channelIdSchema,
  title: text(200).nullable(),
  handle: z
    .string()
    .regex(/^@[^\s@]{1,100}$/u)
    .refine((s) => !CONTROL.test(s), "has control characters")
    .nullable(),
  thumbnailUrl: channelThumbSchema,
  language: languageSchema,
  starred: z.boolean(),
  kidsSafe: z.boolean(),
  /** Videos of this channel in the file. */
  videos: z.number().int().min(0),
  /**
   * The exporter's sync of this channel: null when it never synced it. `synced`: the file
   * holds the channel as of `lastRefresh`; `pending`: the exporter's sync was unfinished.
   */
  sync: z
    .strictObject({
      status: z.enum(["synced", "pending"]),
      uploadsPlaylistId: z
        .string()
        .regex(/^UU[A-Za-z0-9_-]{1,64}$/)
        .nullable(),
      lastFullSync: timestamp.nullable(),
      lastRefresh: timestamp.nullable(),
    })
    .nullable(),
});
export type ChannelLine = z.infer<typeof channelLineSchema>;

export const videoLineSchema = z.strictObject({
  type: z.literal("video"),
  videoId: z.string().regex(/^[A-Za-z0-9_-]{11}$/),
  channelId: channelIdSchema.nullable(),
  rawTitle: nonEmpty(500),
  artist: nonEmpty(500).nullable(),
  song: nonEmpty(500),
  versionTags: z.array(nonEmpty(60)).max(20),
  durationSeconds: z.number().int().min(0).max(1_000_000).nullable(),
  language: languageSchema,
  embeddable: z.boolean(),
  thumbnailUrl: videoThumbSchema,
  publishedAt: timestamp.nullable(),
  lastChecked: timestamp.nullable(),
  source: z.enum(EXPORTED_SOURCES),
});
export type VideoLine = z.infer<typeof videoLineSchema>;

const LANGUAGE_KEYS = [...SONG_LANGUAGES, "none"] as const;
const languageKey = (l: Language | null) => l ?? "none";

/** One JSON line with the keys in schema order, whatever order the input had. */
function channelJson(c: ChannelLine): string {
  return JSON.stringify({
    type: "channel",
    channelId: c.channelId,
    title: c.title,
    handle: c.handle,
    thumbnailUrl: c.thumbnailUrl,
    language: c.language,
    starred: c.starred,
    kidsSafe: c.kidsSafe,
    videos: c.videos,
    sync: c.sync && {
      status: c.sync.status,
      uploadsPlaylistId: c.sync.uploadsPlaylistId,
      lastFullSync: c.sync.lastFullSync,
      lastRefresh: c.sync.lastRefresh,
    },
  });
}

function videoJson(v: VideoLine): string {
  return JSON.stringify({
    type: "video",
    videoId: v.videoId,
    channelId: v.channelId,
    rawTitle: v.rawTitle,
    artist: v.artist,
    song: v.song,
    versionTags: v.versionTags,
    durationSeconds: v.durationSeconds,
    language: v.language,
    embeddable: v.embeddable,
    thumbnailUrl: v.thumbnailUrl,
    publishedAt: v.publishedAt,
    lastChecked: v.lastChecked,
    source: v.source,
  });
}

/**
 * Milliseconds since the epoch, or null. Postgres gives microseconds
 * ("…:15.790516+00:00"); the file carries milliseconds, so both sides are cut to ms.
 */
export function toMs(ts: string | null | undefined): number | null {
  if (!ts) return null;
  const cut = ts.replace(/(\.\d{3})\d+/, "$1");
  const ms = Date.parse(cut);
  return Number.isNaN(ms) ? null : ms;
}

/** A database timestamp as the file writes it (ISO, UTC, milliseconds), or null. */
export function isoOrNull(ts: string | null | undefined): string | null {
  const ms = toMs(ts);
  return ms === null ? null : new Date(ms).toISOString();
}

/**
 * A database timestamp as the export writes it: its UTC date at midnight
 * ("2026-11-29T00:00:00.000Z"), or null. See "Dates, not times" at the top.
 */
export function dayOrNull(ts: string | null | undefined): string | null {
  const ms = toMs(ts);
  return ms === null ? null : `${new Date(ms).toISOString().slice(0, 10)}T00:00:00.000Z`;
}

// ---------------------------------------------------------------------------
// Export

/** A channel as the export source reads it (camelCase of the columns). */
export interface ExportChannel {
  channelId: string;
  title: string | null;
  handle: string | null;
  thumbnailUrl: string | null;
  language: Language | null;
  starred: boolean;
  kidsSafe: boolean;
  sync: Pick<SyncStateRow, "status" | "uploadsPlaylistId" | "lastFullSync" | "lastRefresh"> | null;
}

/** Reads for the export. Supabase: ./catalogue-transfer-store.ts. */
export interface CatalogueExportSource {
  /** Every channel except the library channel, with its sync_state row if any. */
  listExportChannels(): Promise<ExportChannel[]>;
  /**
   * Exportable videos (EXPORTED_SOURCES, embeddable, not hidden, not missing once) with
   * video_id after `after`, ordered by video_id, at most `limit`.
   */
  pageExportVideos(after: string | null, limit: number): Promise<VideoRow[]>;
}

export interface ExportResult {
  header: CatalogueHeader;
  channels: ChannelLine[];
  /** Rows the format refuses (they would fail a stranger's import): left out. */
  skipped: { videoId: string; problem: string }[];
}

function problemOf(e: z.ZodError): string {
  return e.issues.map((i) => `${i.path.join(".") || "line"} ${i.message}`).join("; ");
}

/** A database row as a file line (not validated). */
export function videoLineFromRow(r: VideoRow): VideoLine {
  return {
    type: "video",
    videoId: r.videoId,
    channelId: r.channelId,
    rawTitle: r.rawTitle,
    artist: r.artist,
    song: r.song,
    versionTags: r.versionTags,
    durationSeconds: r.durationSeconds,
    language: r.language,
    embeddable: r.embeddable,
    thumbnailUrl: r.thumbnailUrl,
    publishedAt: isoOrNull(r.publishedAt),
    lastChecked: dayOrNull(r.lastChecked),
    source: r.source as VideoLine["source"],
  };
}

/**
 * Write the catalogue to `file` (gzip NDJSON). Videos are read in pages of `pageSize`
 * by video id and spooled to a temporary file beside `file`, counting as they go, so the
 * header's counts are exactly what the file holds; then header, channels and videos are
 * compressed into `file.partial`, renamed to `file` only when complete.
 */
export async function exportCatalogue(
  source: CatalogueExportSource,
  file: string,
  opts: {
    now?: () => Date;
    pageSize?: number;
    onPage?: (p: { videos: number }) => void;
  } = {},
): Promise<ExportResult> {
  const pageSize = opts.pageSize ?? 1000;
  const spoolDir = await mkdtemp(join(dirname(file), ".encore-export-"));
  const spool = join(spoolDir, "videos.ndjson");
  const partial = `${file}.partial`;
  try {
    const perChannel = new Map<string, number>();
    const byLanguage: Record<string, number> = Object.fromEntries(LANGUAGE_KEYS.map((k) => [k, 0]));
    const skipped: ExportResult["skipped"] = [];
    let videos = 0;
    const out = await open(spool, "w", 0o600);
    try {
      let after: string | null = null;
      for (;;) {
        const rows = await source.pageExportVideos(after, pageSize);
        if (rows.length === 0) break;
        let chunk = "";
        for (const r of rows) {
          const parsed = videoLineSchema.safeParse(videoLineFromRow(r));
          if (!parsed.success) {
            skipped.push({ videoId: r.videoId, problem: problemOf(parsed.error) });
            continue;
          }
          const v = parsed.data;
          chunk += `${videoJson(v)}\n`;
          videos++;
          byLanguage[languageKey(v.language)]++;
          if (v.channelId) perChannel.set(v.channelId, (perChannel.get(v.channelId) ?? 0) + 1);
        }
        if (chunk) await out.write(chunk);
        opts.onPage?.({ videos });
        // Only an empty page ends it: a project whose row cap is below pageSize answers
        // short pages, and stopping at the first one would cut the file silently.
        after = rows[rows.length - 1].videoId;
      }
    } finally {
      await out.close();
    }

    const channels: ChannelLine[] = [];
    const all = (await source.listExportChannels())
      .filter((c) => c.channelId !== LIBRARY_CHANNEL_ID)
      .sort((a, b) => (a.channelId < b.channelId ? -1 : a.channelId > b.channelId ? 1 : 0));
    for (const c of all) {
      const count = perChannel.get(c.channelId) ?? 0;
      // A channel nobody syncs and no exported video uses (e.g. stored for a guest's
      // pasted link) says something about this household and nothing useful: left out.
      if (!c.sync && count === 0) continue;
      const line: ChannelLine = {
        type: "channel",
        channelId: c.channelId,
        title: c.title,
        handle: c.handle,
        thumbnailUrl: c.thumbnailUrl,
        language: c.language,
        starred: c.starred,
        kidsSafe: c.kidsSafe,
        videos: count,
        sync: c.sync && {
          status: c.sync.status === "synced" ? "synced" : "pending",
          uploadsPlaylistId: c.sync.uploadsPlaylistId,
          lastFullSync: dayOrNull(c.sync.lastFullSync),
          lastRefresh: dayOrNull(c.sync.lastRefresh),
        },
      };
      const parsed = channelLineSchema.safeParse(line);
      if (!parsed.success)
        throw new Error(`channel ${c.channelId} can't be exported: ${problemOf(parsed.error)}`);
      channels.push(parsed.data);
    }

    const header: CatalogueHeader = {
      type: "header",
      format: CATALOGUE_FORMAT,
      version: CATALOGUE_VERSION,
      exportedAt: dayOrNull((opts.now?.() ?? new Date()).toISOString())!,
      counts: { channels: channels.length, videos, videosByLanguage: byLanguage },
    };
    async function* lines() {
      yield `${JSON.stringify(header)}\n`;
      for (const c of channels) yield `${channelJson(c)}\n`;
      for await (const chunk of createReadStream(spool)) yield chunk as Buffer;
    }
    await pipeline(Readable.from(lines()), createGzip({ level: 9 }), createWriteStream(partial));
    await rename(partial, file);
    return { header, channels, skipped };
  } finally {
    await rm(spoolDir, { recursive: true, force: true });
    await rm(partial, { force: true });
  }
}

// ---------------------------------------------------------------------------
// Reading a file

/** The file isn't an Encore catalogue this build can read: nothing was imported. */
export class CatalogueFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CatalogueFormatError";
  }
}

/** Longest line read; anything longer is a bad line (a video line is well under 2 KB). */
export const MAX_LINE_CHARS = 64 * 1024;

/** Lines of a local file, gunzipped when it starts with the gzip magic bytes. */
export async function* readCatalogueLines(file: string): AsyncGenerator<string> {
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(file))
    throw new CatalogueFormatError("give a local file path, not a URL (download it first)");
  const fh = await open(file, "r");
  let gz = false;
  try {
    const magic = Buffer.alloc(2);
    const { bytesRead } = await fh.read(magic, 0, 2, 0);
    gz = bytesRead === 2 && magic[0] === 0x1f && magic[1] === 0x8b;
  } finally {
    await fh.close();
  }
  const raw = createReadStream(file);
  const input = gz ? raw.pipe(createGunzip()) : raw;
  raw.on("error", (e) => input.destroy(e));
  const rl = createInterface({ input, crlfDelay: Infinity });
  try {
    for await (const line of rl) yield line;
  } finally {
    rl.close();
    raw.destroy();
  }
}

// ---------------------------------------------------------------------------
// Import

/** What the importer needs to know about a video already in the database. */
export interface LocalVideo extends VideoRow {
  locked: boolean;
  hidden: boolean;
}

export interface LocalSyncState {
  channelId: string;
  status: SyncStateRow["status"];
  nextPageToken: string | null;
  videosSeen: number;
  lastFullSync: string | null;
}

/** Reads and writes for the import. Supabase: ./catalogue-transfer-store.ts. */
export interface CatalogueImportTarget {
  existingChannels(channelIds: string[]): Promise<Set<string>>;
  syncStates(channelIds: string[]): Promise<Map<string, LocalSyncState>>;
  /** Insert if absent (never changes an existing channel). */
  insertChannel(row: ChannelUpsert): Promise<void>;
  /** Insert if absent (never changes an existing row). */
  insertSyncState(row: Omit<SyncStateRow, "lastError" | "nextPageToken">): Promise<void>;
  /**
   * The channel's sync is still the untouched seed (pending, never started): make it
   * synced as of the export. Conditional in the database too, so a sync that started in
   * the meantime wins. Returns whether it changed.
   */
  markSyncedIfUntouched(
    channelId: string,
    patch: Pick<SyncStateRow, "uploadsPlaylistId" | "lastFullSync" | "lastRefresh" | "videosSeen">,
  ): Promise<boolean>;
  localVideos(videoIds: string[]): Promise<Map<string, LocalVideo>>;
  /** The sync's writer (SupabaseCatalogueStore.upsertVideos). */
  upsertVideos(rows: VideoRow[], mode: "replace" | "insert-missing"): Promise<void>;
}

export interface ImportCounts {
  channels: { added: number; kept: number };
  syncStates: { added: number; markedSynced: number; kept: number };
  videos: {
    added: number;
    updated: number;
    unchanged: number;
    /** Here and locked, hidden or added by hand: the owner's row wins. */
    keptCurated: number;
    /** Here, different, and this database checked it at least as recently as the file. */
    keptNewer: number;
  };
}

export interface BadLine {
  line: number;
  problem: string;
}

export interface ImportResult {
  header: CatalogueHeader;
  dryRun: boolean;
  lines: number;
  counts: ImportCounts;
  badLines: number;
  /** The first MAX_BAD_LINES_KEPT bad lines. */
  bad: BadLine[];
  /** Header counts that don't match what was read (a damaged or edited file). */
  warnings: string[];
  addedByLanguage: Record<string, number>;
}

export const MAX_BAD_LINES_KEPT = 50;

export function isSameVideo(local: VideoRow, file: VideoRow): boolean {
  return (
    local.channelId === file.channelId &&
    local.rawTitle === file.rawTitle &&
    local.artist === file.artist &&
    local.song === file.song &&
    local.versionTags.length === file.versionTags.length &&
    local.versionTags.every((t, i) => t === file.versionTags[i]) &&
    local.durationSeconds === file.durationSeconds &&
    local.language === file.language &&
    local.embeddable === file.embeddable &&
    local.thumbnailUrl === file.thumbnailUrl &&
    local.source === file.source &&
    toMs(local.publishedAt) === toMs(file.publishedAt) &&
    toMs(local.lastChecked) === toMs(file.lastChecked)
  );
}

export type VideoDecision = "add" | "update" | "unchanged" | "keptCurated" | "keptNewer";

/** What the import does with one file row, given the database's row (if any). */
export function decideVideo(local: LocalVideo | undefined, file: VideoRow): VideoDecision {
  if (!local) return "add";
  if (isSameVideo(local, file)) return "unchanged";
  // The owner's: hand-edited (locked), hidden, or added by hand. The guard would keep the
  // curated fields anyway; the importer doesn't touch the row at all.
  if (local.locked || local.hidden || local.source === "manual" || local.source === "library")
    return "keptCurated";
  // A guest's paste here (unsearchable) that the file has as a catalogue song: promoted,
  // as a sync would, unless this database found it dead.
  if (local.source === "link" && local.embeddable) return "update";
  const mine = toMs(local.lastChecked) ?? Number.NEGATIVE_INFINITY;
  const theirs = toMs(file.lastChecked) ?? Number.NEGATIVE_INFINITY;
  if (mine >= theirs) return "keptNewer";
  return "update";
}

function videoRowFromLine(v: VideoLine): VideoRow {
  return {
    videoId: v.videoId,
    channelId: v.channelId,
    rawTitle: v.rawTitle,
    artist: v.artist,
    song: v.song,
    versionTags: v.versionTags,
    durationSeconds: v.durationSeconds,
    language: v.language,
    embeddable: v.embeddable,
    thumbnailUrl: v.thumbnailUrl,
    source: v.source,
    publishedAt: v.publishedAt,
    lastChecked: v.lastChecked,
  };
}

/** A sync_state row the importer may overwrite: the seed's pending row, never started. */
export function untouchedSeed(s: LocalSyncState): boolean {
  return (
    s.status === "pending" && s.nextPageToken === null && s.videosSeen === 0 && !s.lastFullSync
  );
}

/**
 * Import catalogue lines into `target`. Throws CatalogueFormatError (before any write)
 * when the first line isn't a header of this format and a readable version; store errors
 * propagate (batches already written stay: a re-run continues, the import is idempotent).
 */
export async function importCatalogue(
  lines: AsyncIterable<string> | Iterable<string>,
  target: CatalogueImportTarget,
  opts: {
    dryRun?: boolean;
    batchSize?: number;
    onBatch?: (p: { lines: number; counts: ImportCounts }) => void;
  } = {},
): Promise<ImportResult> {
  const dryRun = opts.dryRun ?? false;
  const batchSize = opts.batchSize ?? 250;
  const counts: ImportCounts = {
    channels: { added: 0, kept: 0 },
    syncStates: { added: 0, markedSynced: 0, kept: 0 },
    videos: { added: 0, updated: 0, unchanged: 0, keptCurated: 0, keptNewer: 0 },
  };
  const addedByLanguage: Record<string, number> = Object.fromEntries(
    LANGUAGE_KEYS.map((k) => [k, 0]),
  );
  const bad: BadLine[] = [];
  let badLines = 0;
  const report = (line: number, problem: string) => {
    badLines++;
    if (bad.length < MAX_BAD_LINES_KEPT) bad.push({ line, problem });
  };

  let header: CatalogueHeader | null = null;
  let lineNo = 0;
  let channelLines = 0;
  let videoLines = 0;
  const seenChannels = new Set<string>();
  const seenVideos = new Set<string>();
  let pendingChannels: ChannelLine[] = [];
  let pendingVideos: VideoRow[] = [];

  const flushChannels = async () => {
    if (pendingChannels.length === 0) return;
    const batch = pendingChannels;
    pendingChannels = [];
    const ids = batch.map((c) => c.channelId);
    const exists = await target.existingChannels(ids);
    const states = await target.syncStates(ids);
    for (const c of batch) {
      if (exists.has(c.channelId)) counts.channels.kept++;
      else {
        counts.channels.added++;
        if (!dryRun)
          await target.insertChannel({
            channelId: c.channelId,
            title: c.title,
            handle: c.handle,
            thumbnailUrl: c.thumbnailUrl,
            language: c.language,
            starred: c.starred,
            kidsSafe: c.kidsSafe,
          });
      }
      if (!c.sync) continue;
      const synced = c.sync.status === "synced";
      const state = states.get(c.channelId);
      if (!state) {
        // A channel that is here without a sync_state row is one the owner chose not to
        // sync (stored for a search result or a pasted link): left alone.
        if (exists.has(c.channelId)) continue;
        counts.syncStates.added++;
        if (!dryRun)
          await target.insertSyncState({
            channelId: c.channelId,
            uploadsPlaylistId: c.sync.uploadsPlaylistId,
            status: synced ? "synced" : "pending",
            videosSeen: synced ? c.videos : 0,
            lastFullSync: synced ? c.sync.lastFullSync : null,
            lastRefresh: synced ? c.sync.lastRefresh : null,
          });
      } else if (synced && untouchedSeed(state)) {
        const patch = {
          uploadsPlaylistId: c.sync.uploadsPlaylistId,
          lastFullSync: c.sync.lastFullSync,
          lastRefresh: c.sync.lastRefresh,
          videosSeen: c.videos,
        };
        if (dryRun || (await target.markSyncedIfUntouched(c.channelId, patch)))
          counts.syncStates.markedSynced++;
        else counts.syncStates.kept++;
      } else counts.syncStates.kept++;
    }
  };

  const flushVideos = async () => {
    await flushChannels();
    if (pendingVideos.length === 0) return;
    const batch = pendingVideos;
    pendingVideos = [];
    const local = await target.localVideos(batch.map((v) => v.videoId));
    const adds: VideoRow[] = [];
    const updates: VideoRow[] = [];
    for (const v of batch) {
      const d = decideVideo(local.get(v.videoId), v);
      if (d === "add") {
        adds.push(v);
        counts.videos.added++;
        addedByLanguage[languageKey(v.language)]++;
      } else if (d === "update") {
        updates.push(v);
        counts.videos.updated++;
      } else counts.videos[d]++;
    }
    if (!dryRun) {
      // Insert-missing: a row that appeared since the read is left alone, not replaced.
      if (adds.length) await target.upsertVideos(adds, "insert-missing");
      if (updates.length) await target.upsertVideos(updates, "replace");
    }
    opts.onBatch?.({ lines: lineNo, counts });
  };

  for await (const raw of lines) {
    lineNo++;
    const line = raw.trim();
    if (header === null) {
      if (line === "") continue;
      header = parseHeader(line);
      continue;
    }
    if (line === "") continue;
    if (line.length > MAX_LINE_CHARS) {
      report(lineNo, `longer than ${MAX_LINE_CHARS} characters`);
      continue;
    }
    let json: unknown;
    try {
      json = JSON.parse(line);
    } catch {
      report(lineNo, "not valid JSON");
      continue;
    }
    const type = (json as { type?: unknown } | null)?.type;
    if (type === "channel") {
      const p = channelLineSchema.safeParse(json);
      if (!p.success) {
        report(lineNo, `channel: ${problemOf(p.error)}`);
        continue;
      }
      if (seenChannels.has(p.data.channelId)) {
        report(lineNo, `channel ${p.data.channelId} appears twice`);
        continue;
      }
      seenChannels.add(p.data.channelId);
      channelLines++;
      pendingChannels.push(p.data);
      if (pendingChannels.length >= batchSize) await flushChannels();
    } else if (type === "video") {
      const p = videoLineSchema.safeParse(json);
      if (!p.success) {
        report(lineNo, `video: ${problemOf(p.error)}`);
        continue;
      }
      if (seenVideos.has(p.data.videoId)) {
        report(lineNo, `video ${p.data.videoId} appears twice`);
        continue;
      }
      seenVideos.add(p.data.videoId);
      videoLines++;
      pendingVideos.push(videoRowFromLine(p.data));
      if (pendingVideos.length >= batchSize) await flushVideos();
    } else if (type === "header") {
      report(lineNo, "a second header");
    } else {
      report(lineNo, `unknown line type ${JSON.stringify(type ?? null).slice(0, 40)}`);
    }
  }
  if (header === null) throw new CatalogueFormatError("the file is empty");
  await flushVideos();

  const warnings: string[] = [];
  if (channelLines !== header.counts.channels)
    warnings.push(`the header says ${header.counts.channels} channels; read ${channelLines} good`);
  if (videoLines !== header.counts.videos)
    warnings.push(`the header says ${header.counts.videos} videos; read ${videoLines} good`);
  return {
    header,
    dryRun,
    lines: lineNo,
    counts,
    badLines,
    bad,
    warnings,
    addedByLanguage,
  };
}

function parseHeader(line: string): CatalogueHeader {
  let json: unknown;
  try {
    json = JSON.parse(line);
  } catch {
    throw new CatalogueFormatError(
      "the first line isn't JSON: not an Encore catalogue file (or a damaged one)",
    );
  }
  const o = (json ?? {}) as { type?: unknown; format?: unknown; version?: unknown };
  if (o.type !== "header" || o.format !== CATALOGUE_FORMAT)
    throw new CatalogueFormatError(
      `not an Encore catalogue file (the first line should be a "${CATALOGUE_FORMAT}" header)`,
    );
  if (typeof o.version !== "number" || !READABLE_VERSIONS.includes(o.version))
    throw new CatalogueFormatError(
      `this file is ${CATALOGUE_FORMAT} version ${JSON.stringify(o.version)}; this Encore reads version ${READABLE_VERSIONS.join(", ")}. Update Encore, or export again with this version`,
    );
  const p = headerSchema.safeParse(json);
  if (!p.success) throw new CatalogueFormatError(`bad header: ${problemOf(p.error)}`);
  return p.data;
}

/** One-line summaries for the CLI. */
export function describeImport(r: ImportResult): string[] {
  const v = r.counts.videos;
  const would = r.dryRun ? "would be " : "";
  const changes =
    r.counts.channels.added +
    r.counts.syncStates.added +
    r.counts.syncStates.markedSynced +
    v.added +
    v.updated;
  const out = [
    `file: ${CATALOGUE_FORMAT} v${r.header.version}, exported ${r.header.exportedAt}, ${r.header.counts.channels} channels, ${r.header.counts.videos} videos; ${r.lines} lines read`,
    `channels: ${r.counts.channels.added} ${would}added, ${r.counts.channels.kept} already here (left as they are)`,
    `channel sync: ${r.counts.syncStates.added} ${would}added, ${r.counts.syncStates.markedSynced} ${would}marked synced as of the export, ${r.counts.syncStates.kept} left as they are`,
    `videos: ${v.added} ${would}added, ${v.updated} ${would}updated, ${v.unchanged} unchanged, ${v.keptCurated} kept (curated here), ${v.keptNewer} kept (checked here more recently)`,
  ];
  if (v.added)
    out.push(
      `added by language: ${Object.entries(r.addedByLanguage)
        .filter(([, n]) => n > 0)
        .map(([k, n]) => `${k} ${n}`)
        .join(", ")}`,
    );
  if (r.badLines) {
    out.push(`bad lines: ${r.badLines} (skipped)`);
    for (const b of r.bad) out.push(`  line ${b.line}: ${b.problem}`);
    if (r.badLines > r.bad.length) out.push(`  ... and ${r.badLines - r.bad.length} more`);
  }
  for (const w of r.warnings) out.push(`warning: ${w}`);
  out.push(
    r.dryRun
      ? `dry run: nothing written; ${changes} change(s) needed`
      : `done: ${changes} change(s) written`,
  );
  return out;
}
