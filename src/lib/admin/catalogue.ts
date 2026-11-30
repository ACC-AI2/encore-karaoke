/**
 * Library reads and curation writes, with the service-role client. Server-only.
 *
 * From supabase/migrations/20261128110000_library_curation.sql: reads go through
 * admin_search_catalogue / admin_duplicate_songs, and every curator edit (artist, song,
 * version_tags, language, note, hidden, locked) goes through admin_update_video. A
 * trigger silently ignores direct UPDATEs of those columns, so this file never writes
 * them any other way.
 */
import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import {
  artistCandidates,
  artistKey,
  parseFileName,
  type ParsedFileName,
} from "../library/parse-file-name";
import { libraryConfig } from "../library/roots";
import { SupabaseLibraryStore } from "../library/supabase-store";
import { isLibraryId } from "../room/ids";
import { parseTitle } from "../youtube/parse-title";
import type { Language, SongSource } from "../room/types";
import { AdminActionError } from "./action";
import {
  LIBRARY_PAGE_SIZE,
  type ChannelOption,
  type DuplicateGroup,
  type LibraryPage,
  type LibraryQuery,
  type LibraryRow,
} from "./types";

type Row = Record<string, unknown>;

const str = (v: unknown): string | null => (typeof v === "string" ? v : null);
const num = (v: unknown): number | null =>
  typeof v === "number" ? v : typeof v === "string" && v !== "" && !isNaN(+v) ? +v : null;

/** Postgres errors from the admin functions carry a code word as the message. */
function fail(op: string, error: { message: string; details?: string | null } | null): void {
  if (!error) return;
  if (error.message === "song_not_found")
    throw new AdminActionError("That video isn't in the library.");
  if (error.message === "invalid_edit")
    throw new AdminActionError(`That edit was refused: ${error.details ?? "invalid"}.`);
  throw new Error(`${op}: ${error.message}${error.details ? ` (${error.details})` : ""}`);
}

export function libraryRowFromDb(r: Row): LibraryRow {
  return {
    videoId: String(r.video_id),
    channelId: str(r.channel_id),
    channelTitle: str(r.channel_title),
    channelStarred: r.channel_starred === true,
    rawTitle: String(r.raw_title ?? ""),
    artist: str(r.artist),
    song: String(r.song ?? ""),
    versionTags: Array.isArray(r.version_tags) ? (r.version_tags as string[]) : [],
    durationSeconds: num(r.duration_seconds),
    language: (str(r.language) as Language | null) ?? null,
    embeddable: r.embeddable === true,
    hidden: r.hidden === true,
    locked: r.locked === true,
    note: str(r.note),
    source: (str(r.source) ?? "sync") as SongSource,
    publishedAt: str(r.published_at),
    thumbnailUrl: str(r.thumbnail_url),
    openReports: num(r.open_reports) ?? 0,
  };
}

export async function searchLibrary(db: SupabaseClient, q: LibraryQuery): Promise<LibraryPage> {
  const { data, error } = await db.rpc("admin_search_catalogue", {
    p_query: q.query,
    p_channel_id: q.channelId,
    p_language: q.language,
    p_state: q.state,
    p_limit: LIBRARY_PAGE_SIZE,
    p_offset: (q.page - 1) * LIBRARY_PAGE_SIZE,
  });
  fail("admin_search_catalogue", error);
  const rows = (data ?? []) as Row[];
  // Every row carries the same total. A page past the end comes back empty with no
  // total; the UI then offers page 1.
  const total = rows.length ? (num(rows[0].total_count) ?? rows.length) : 0;
  return { rows: rows.map(libraryRowFromDb), total, query: q };
}

export async function listChannelOptions(db: SupabaseClient): Promise<ChannelOption[]> {
  const { data, error } = await db
    .from("channels")
    .select("channel_id, title")
    .order("title", { ascending: true })
    .limit(500);
  fail("channels", error);
  return ((data ?? []) as Row[]).map((r) => ({
    channelId: String(r.channel_id),
    title: str(r.title) ?? String(r.channel_id),
  }));
}

export interface VideoChanges {
  artist?: string | null;
  song?: string;
  version_tags?: string[];
  language?: Language | null;
  note?: string | null;
  hidden?: boolean;
  locked?: boolean;
  /** Only "manual", and only on a 'link' or 'search' row (promotion). */
  source?: "manual";
}

/** The one write path for curation. Editing a parsed field locks the row (the database does it). */
export async function updateVideo(
  db: SupabaseClient,
  videoId: string,
  changes: VideoChanges,
): Promise<LibraryRow> {
  const { data, error } = await db.rpc("admin_update_video", {
    p_video_id: videoId,
    p_changes: changes,
  });
  fail("admin_update_video", error);
  const row = ((data ?? []) as Row[])[0];
  if (!row) throw new AdminActionError("That video isn't in the library.");
  return libraryRowFromDb(row);
}

export interface VideoEdit {
  artist: string | null;
  song: string;
  versionTags: string[];
  language: Language | null;
  note: string | null;
}

const sameTags = (a: string[], b: string[]) =>
  a.length === b.length && a.every((t, i) => t === b[i]);

/**
 * Inline edit from the library table. Only fields that differ from the stored row are sent,
 * so saving just a note doesn't lock the row.
 */
export async function editVideo(
  db: SupabaseClient,
  videoId: string,
  edit: VideoEdit,
): Promise<LibraryRow> {
  const before = await getVideo(db, videoId);
  const c: VideoChanges = {};
  if ((before.artist ?? null) !== edit.artist) c.artist = edit.artist;
  if (before.song !== edit.song) c.song = edit.song;
  if (!sameTags(before.versionTags, edit.versionTags)) c.version_tags = edit.versionTags;
  if (before.language !== edit.language) c.language = edit.language;
  if ((before.note ?? null) !== edit.note) c.note = edit.note;
  if (Object.keys(c).length === 0) return before;
  return updateVideo(db, videoId, c);
}

export async function getVideo(db: SupabaseClient, videoId: string): Promise<LibraryRow> {
  // admin_update_video with no changes is a read of exactly the admin row shape.
  return updateVideo(db, videoId, {});
}

/** Run the title parser again on the raw title and unlock the row. Costs no quota. */
export async function reparseVideo(db: SupabaseClient, videoId: string): Promise<LibraryRow> {
  const cur = await getVideo(db, videoId);
  if (isLibraryId(videoId)) {
    const p = await parseLibraryFile(db, cur);
    return updateVideo(db, videoId, {
      artist: p.artist,
      song: p.song,
      version_tags: p.versionTags,
      language: p.language,
      locked: false,
    });
  }
  let channelLanguage: Language | null = null;
  if (cur.channelId) {
    const { data } = await db
      .from("channels")
      .select("language")
      .eq("channel_id", cur.channelId)
      .maybeSingle();
    channelLanguage = (str((data as Row | null)?.language) as Language | null) ?? null;
  }
  const p = parseTitle(cur.rawTitle, {
    channelId: cur.channelId,
    channelTitle: cur.channelTitle,
    channelLanguage,
  });
  return updateVideo(db, videoId, {
    artist: p.artist,
    song: p.song,
    version_tags: p.versionTags,
    language: p.language,
    locked: false,
  });
}

/**
 * A library song's name, read from its file the way the scanner reads it
 * (src/lib/library/scan.ts): parseFileName over the file's library path (its
 * folder can name the artist; disc and track ids are dropped), with the
 * configured ENCORE_LIBRARY_ORDER and, for "auto", the artists already in the
 * catalogue. The YouTube title parser would read "SC8245-03 - Adele - Hello"
 * as artist "SC8245-03". Without a file row (it was removed), the stored raw
 * title (the base name) is parsed alone.
 */
export async function parseLibraryFile(
  db: SupabaseClient,
  cur: Pick<LibraryRow, "videoId" | "rawTitle">,
  env: Record<string, string | undefined> = process.env,
): Promise<ParsedFileName> {
  const { data, error } = await db
    .from("library_files")
    .select("path, status")
    .eq("video_id", cur.videoId)
    .limit(10);
  if (error) throw new Error(`library_files: ${error.message}`);
  const rows = (data ?? []) as Row[];
  const file = rows.find((r) => r.status === "ok") ?? rows[0];
  const relPath = str(file?.path) ?? `${cur.rawTitle}.cdg`;
  const { order } = libraryConfig(env);
  const knownArtists =
    order === "auto"
      ? new Set(
          [...(await new SupabaseLibraryStore(db).knownArtists(artistCandidates(relPath)))].map(
            artistKey,
          ),
        )
      : undefined;
  return parseFileName({ relPath, order, knownArtists });
}

/** Bulk curator edit in one call and one transaction (at most 1,000 ids). */
export async function updateVideos(
  db: SupabaseClient,
  videoIds: string[],
  changes: VideoChanges,
): Promise<number> {
  const { data, error } = await db.rpc("admin_update_videos", {
    p_video_ids: videoIds,
    p_changes: changes,
  });
  fail("admin_update_videos", error);
  return typeof data === "number" ? data : Number(data ?? 0);
}

export function setHidden(db: SupabaseClient, videoIds: string[], hidden: boolean) {
  return updateVideos(db, videoIds, { hidden });
}

/** Bulk language change: a hand edit of a parsed field, so the rows lock. */
export function setLanguage(db: SupabaseClient, videoIds: string[], language: Language | null) {
  return updateVideos(db, videoIds, { language });
}

/**
 * Promote songs guests pasted by link (source 'link') into the library, where search
 * lists them. Only rows that really are 'link' are sent, so a bulk selection that
 * includes synced songs promotes the pasted ones and leaves the rest alone.
 */
export async function promotePasted(db: SupabaseClient, videoIds: string[]): Promise<string[]> {
  const { data, error } = await db
    .from("catalogue_videos")
    .select("video_id")
    .in("video_id", videoIds)
    .eq("source", "link");
  fail("catalogue_videos", error);
  const ids = ((data ?? []) as Row[]).map((r) => String(r.video_id));
  if (ids.length) await updateVideos(db, ids, { source: "manual" });
  return ids;
}

export const DUPLICATE_GROUPS = 100;

/** Songs with more than one playable, visible, song-length version (the database filters). */
export async function listDuplicates(db: SupabaseClient): Promise<DuplicateGroup[]> {
  const { data, error } = await db.rpc("admin_duplicate_songs", { p_limit: DUPLICATE_GROUPS });
  fail("admin_duplicate_songs", error);
  const groups = (data ?? []) as Row[];
  const ids = groups.flatMap((g) => (Array.isArray(g.video_ids) ? (g.video_ids as string[]) : []));
  // Details for every video in the groups (title, duration, thumbnail, raw title).
  const details = new Map<string, Row>();
  for (let i = 0; i < ids.length; i += 200) {
    const { data: rows, error: e } = await db
      .from("catalogue_videos")
      .select("video_id, raw_title, duration_seconds, thumbnail_url, published_at, channel_id")
      .in("video_id", ids.slice(i, i + 200));
    fail("catalogue_videos", e);
    for (const r of (rows ?? []) as Row[]) details.set(String(r.video_id), r);
  }
  return groups.map((g) => {
    const vids = (g.video_ids as string[]) ?? [];
    const channels = (g.channel_titles as string[]) ?? [];
    const tags = (g.version_tags_list as string[]) ?? [];
    return {
      key: String(g.song_key),
      artist: str(g.artist),
      song: String(g.song ?? ""),
      copies: num(g.copies) ?? vids.length,
      videos: vids.map((id, i) => {
        const d = details.get(id);
        return {
          videoId: id,
          channelTitle: channels[i] || null,
          versionTags: tags[i] || "",
          rawTitle: str(d?.raw_title) ?? "",
          durationSeconds: num(d?.duration_seconds),
          thumbnailUrl: str(d?.thumbnail_url),
          publishedAt: str(d?.published_at),
        };
      }),
    };
  });
}
