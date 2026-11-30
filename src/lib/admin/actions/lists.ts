"use server";
/**
 * Song lists ("Christmas", "Dad's favourites"): the admin side. Every export runs
 * through adminAction (session first), validates its input with zod, and reaches the
 * database only through the admin_*_song_list RPCs (migration
 * 20261128130000_song_lists_and_host_tools.sql).
 *
 * Until that migration is applied the RPCs don't exist. Reads then answer
 * `{ state: "not_migrated" }` so a page can say so plainly; writes fail with a
 * message that says the same.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { z } from "zod";
import { CATALOGUE_ID } from "@/lib/room/ids";
import { THEMES } from "@/themes";
import { adminAction, AdminActionError, parseInput } from "../action";
import { searchLibrary } from "../catalogue";
import type { LibraryRow } from "../types";

export interface AdminSongList {
  id: string;
  title: string;
  description: string | null;
  themeId: string | null;
  published: boolean;
  position: number;
  songCount: number;
  playableCount: number;
  updatedAt: string | null;
}

export interface AdminSongListItem {
  videoId: string;
  position: number;
  song: string;
  artist: string | null;
  rawTitle: string;
  channelTitle: string | null;
  durationSeconds: number | null;
  thumbnailUrl: string | null;
  playable: boolean;
}

export interface AdminSongListDetail {
  list: AdminSongList;
  items: AdminSongListItem[];
}

/** What a read of the lists answers: the data, or (one list) that it doesn't exist. */
export type ListsRead<T> = { state: "ok"; data: T } | { state: "missing" };

export interface ListSearchPage {
  rows: LibraryRow[];
  total: number;
  page: number;
}

type Row = Record<string, unknown>;
type DbError = { message: string; code?: string; details?: string | null; hint?: string | null };

/** Most songs one list holds (the database enforces it too). */
const MAX_LIST_SONGS = 500;
const MAX_LISTS = 1000;
/** As admin_upsert_song_list checks them. */
const MAX_TITLE = 80;
const MAX_DESCRIPTION = 300;

const str = (v: unknown): string | null => (typeof v === "string" ? v : null);
const num = (v: unknown): number | null =>
  typeof v === "number" ? v : typeof v === "string" && v !== "" && !isNaN(+v) ? +v : null;

/**
 * The list functions raise 'list_not_found', or 'invalid_edit' with a detail, as the
 * message; anything else goes to the server log behind a reference.
 */
function fail(op: string, error: DbError | null): void {
  if (!error) return;
  if (error.message === "list_not_found")
    throw new AdminActionError("That list doesn't exist any more. It may have been deleted.");
  if (error.message === "invalid_edit") {
    if (/500 songs/.test(error.details ?? ""))
      throw new AdminActionError(
        `A list holds at most ${MAX_LIST_SONGS} songs, so nothing was added. Remove some first.`,
      );
    throw new AdminActionError(`That was refused: ${error.details ?? "invalid"}.`);
  }
  throw new Error(`${op}: ${error.message}${error.details ? ` (${error.details})` : ""}`);
}

function listFromDb(r: Row): AdminSongList {
  return {
    id: String(r.id),
    title: String(r.title ?? ""),
    description: str(r.description),
    themeId: str(r.theme_id),
    published: r.published === true,
    position: num(r.position) ?? 0,
    songCount: num(r.song_count) ?? 0,
    playableCount: num(r.playable_count) ?? 0,
    updatedAt: str(r.updated_at),
  };
}

function itemFromDb(r: Row): AdminSongListItem {
  return {
    videoId: String(r.video_id),
    position: num(r.position) ?? 0,
    song: String(r.song ?? ""),
    artist: str(r.artist),
    rawTitle: String(r.raw_title ?? ""),
    channelTitle: str(r.channel_title),
    durationSeconds: num(r.duration_seconds),
    thumbnailUrl: str(r.thumbnail_url),
    playable: r.playable === true,
  };
}

async function fetchList(db: SupabaseClient, id: string): Promise<AdminSongListDetail | null> {
  const { data, error } = await db.rpc("admin_get_song_list", { p_id: id });
  if (error?.message === "list_not_found") return null;
  fail("admin_get_song_list", error);
  const d = data as { list?: Row | null; items?: Row[] | null } | null;
  if (!d?.list) return null;
  const items = (Array.isArray(d.items) ? d.items : []).map(itemFromDb);
  items.sort((a, b) => a.position - b.position);
  return { list: listFromDb(d.list), items };
}

// -- input ------------------------------------------------------------------------

const listId = z.uuid("not a list id");
/** A list holds catalogue songs: YouTube videos and the household's files. */
const videoId = z.string().regex(CATALOGUE_ID, "not a video id");
const distinct = <T>(a: T[]) => new Set(a).size === a.length;
const videoIds = z.array(videoId).min(1).max(MAX_LIST_SONGS);
const oneLine = (max: number) =>
  z
    .string()
    .max(max)
    .transform((s) => s.replace(/\s+/g, " ").trim());
const themeId = z
  .string()
  .nullable()
  .transform((s) => s || null)
  .refine((s) => s === null || THEMES.some((t) => t.id === s), "not a theme");

const SaveInput = z.object({
  id: listId.nullable(),
  title: oneLine(400).pipe(
    z.string().min(1, "the title can't be empty").max(MAX_TITLE, `at most ${MAX_TITLE} characters`),
  ),
  description: z
    .string()
    .max(MAX_DESCRIPTION * 2)
    .transform((s) => s.replace(/\r\n?/g, "\n").trim() || null)
    .refine(
      (s) => s === null || s.length <= MAX_DESCRIPTION,
      `at most ${MAX_DESCRIPTION} characters`,
    )
    .nullable()
    .default(null),
  themeId,
  published: z.boolean(),
});

const SearchInput = z.object({
  query: oneLine(200),
  playableOnly: z.boolean().default(true),
  page: z.number().int().min(1).max(1000).default(1),
});

// -- reads --------------------------------------------------------------------------

/** Every list, in the order guests see them. */
export async function getSongLists() {
  return adminAction("Load lists", (db) =>
    (async (): Promise<{ state: "ok"; data: AdminSongList[] }> => {
      const { data, error } = await db.rpc("admin_list_song_lists");
      fail("admin_list_song_lists", error);
      const lists = ((data ?? []) as Row[]).map(listFromDb);
      lists.sort((a, b) => a.position - b.position);
      return { state: "ok", data: lists };
    })(),
  );
}

/** One list with its songs in order. */
export async function getSongList(input: unknown) {
  return adminAction("Load list", (db) => {
    const { id } = parseInput(z.object({ id: listId }), input);
    return (async (): Promise<ListsRead<AdminSongListDetail>> => {
      const detail = await fetchList(db, id);
      return detail ? { state: "ok", data: detail } : { state: "missing" };
    })();
  });
}

/** Library search for the "Add songs" panel (admin_search_catalogue, 100 a page). */
export async function searchSongsForList(input: unknown) {
  return adminAction("Search", async (db): Promise<ListSearchPage> => {
    const s = parseInput(SearchInput, input);
    const page = await searchLibrary(db, {
      query: s.query,
      channelId: null,
      language: "any",
      state: s.playableOnly ? "playable" : "all",
      page: s.page,
    });
    return { rows: page.rows, total: page.total, page: s.page };
  });
}

// -- writes -------------------------------------------------------------------------

/** Create (id null) or update a list. Answers the list's id. */
export async function saveSongList(input: unknown) {
  return adminAction("Save list", (db) => {
    const s = parseInput(SaveInput, input);
    return (async () => {
      const { data, error } = await db.rpc("admin_upsert_song_list", {
        p_id: s.id,
        p_title: s.title,
        p_description: s.description,
        p_theme_id: s.themeId,
        p_published: s.published,
      });
      fail("admin_upsert_song_list", error);
      const id = typeof data === "string" ? data : s.id;
      if (!id) throw new Error("admin_upsert_song_list: no id returned");
      return { id };
    })();
  });
}

export async function deleteSongList(input: unknown) {
  return adminAction("Delete list", (db) => {
    const { id } = parseInput(z.object({ id: listId }), input);
    return (async () => {
      const { error } = await db.rpc("admin_delete_song_list", { p_id: id });
      fail("admin_delete_song_list", error);
      return { id };
    })();
  });
}

/** The full order of the lists, first one first. */
export async function reorderSongLists(input: unknown) {
  return adminAction("Save order", (db) => {
    const { ids } = parseInput(
      z.object({
        ids: z.array(listId).min(1).max(MAX_LISTS).refine(distinct, "a list appears twice"),
      }),
      input,
    );
    return (async () => {
      const { error } = await db.rpc("admin_reorder_song_lists", { p_ids: ids });
      fail("admin_reorder_song_lists", error);
      return { count: ids.length };
    })();
  });
}

/** Add songs at the end of a list (ones already in it are skipped). Answers the list after. */
export async function addSongsToList(input: unknown) {
  return adminAction("Add to list", (db) => {
    const r = parseInput(
      z.object({ id: listId, videoIds: videoIds.refine(distinct, "a song appears twice") }),
      input,
    );
    return (async () => {
      const { data, error } = await db.rpc("admin_add_to_song_list", {
        p_id: r.id,
        p_video_ids: r.videoIds,
      });
      fail("admin_add_to_song_list", error);
      const detail = await fetchList(db, r.id);
      if (!detail) throw new AdminActionError("That list doesn't exist any more.");
      return { added: num(data) ?? 0, detail };
    })();
  });
}

export async function removeSongsFromList(input: unknown) {
  return adminAction("Remove from list", (db) => {
    const r = parseInput(z.object({ id: listId, videoIds }), input);
    return (async () => {
      const { data, error } = await db.rpc("admin_remove_from_song_list", {
        p_id: r.id,
        p_video_ids: r.videoIds,
      });
      fail("admin_remove_from_song_list", error);
      return { removed: num(data) ?? 0, videoIds: r.videoIds };
    })();
  });
}

/** The full order of a list's songs, first one first. */
export async function reorderListSongs(input: unknown) {
  return adminAction("Save order", (db) => {
    const r = parseInput(
      z.object({ id: listId, videoIds: videoIds.refine(distinct, "a song appears twice") }),
      input,
    );
    return (async () => {
      const { error } = await db.rpc("admin_reorder_song_list", {
        p_id: r.id,
        p_video_ids: r.videoIds,
      });
      fail("admin_reorder_song_list", error);
      return { count: r.videoIds.length };
    })();
  });
}
