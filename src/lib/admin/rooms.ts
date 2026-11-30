/**
 * Admin → Rooms: reads every not-ended room (and the ones ended this week) with the
 * service-role client, one room's people and songs, and the delete. Server-only.
 *
 * Reads go in chunks of room ids (a long `in (...)` list would overflow the request
 * URL) and in pages (PostgREST returns at most 1000 rows per request), so a busy night
 * with hundreds of rooms is counted in full rather than cut off silently.
 *
 * Never selected: room_secrets (host keys) and participants' auth user ids.
 */
import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import { AdminActionError } from "./action";
import {
  ACTIVE_LIMIT,
  ENDED_LIMIT,
  ENDED_WINDOW_DAYS,
  sortPeople,
  splitQueue,
  tallyPeople,
  tallySongs,
  toAdminRoom,
  toPerson,
  totals,
  videoMap,
  type AdminRoom,
  type RoomDetail,
  type RoomsOverview,
} from "./rooms-model";
import { endRoom } from "./status";

type Row = Record<string, unknown>;

export const ID_CHUNK = 100;
export const PAGE_ROWS = 1000;

const ROOM_COLUMNS =
  "id, code, theme_id, status, locked, playback, current_item_id, created_at, opened_at, ended_at, last_activity_at";
const VIDEO_COLUMNS = "video_id, artist, song, raw_title, duration_seconds";
const ITEM_COLUMNS =
  "id, room_id, video_id, participant_id, singer_name, position, status, special, crowd_score, rating_count, created_at, started_at, ended_at";

// The PostgREST builder's types don't survive being passed around generically.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Query = any;

/**
 * Every row of `table` whose `column` is one of `values`, `narrow` applied to each
 * request. Chunks the values and pages each chunk, ordered by `id` so pages don't
 * overlap.
 */
export async function selectIn(
  db: SupabaseClient,
  table: string,
  columns: string,
  column: string,
  values: string[],
  narrow: (q: Query) => Query = (q) => q,
): Promise<Row[]> {
  const unique = [...new Set(values)];
  const out: Row[] = [];
  for (let i = 0; i < unique.length; i += ID_CHUNK) {
    const chunk = unique.slice(i, i + ID_CHUNK);
    for (let from = 0; ; from += PAGE_ROWS) {
      const q = narrow(db.from(table).select(columns).in(column, chunk));
      const { data, error } = await q.order("id").range(from, from + PAGE_ROWS - 1);
      if (error) throw new Error(`${table}: ${error.message}`);
      const rows = (data ?? []) as Row[];
      out.push(...rows);
      if (rows.length < PAGE_ROWS) break;
    }
  }
  return out;
}

/**
 * Catalogue titles for the given ids (YouTube ids and `file:` ids alike). One row
 * per id, so a chunk never exceeds a page.
 */
async function selectVideos(db: SupabaseClient, ids: string[]) {
  const unique = [...new Set(ids)].filter(Boolean);
  const out: Row[] = [];
  for (let i = 0; i < unique.length; i += ID_CHUNK) {
    const { data, error } = await db
      .from("catalogue_videos")
      .select(VIDEO_COLUMNS)
      .in("video_id", unique.slice(i, i + ID_CHUNK));
    if (error) throw new Error(`catalogue_videos: ${error.message}`);
    out.push(...((data ?? []) as Row[]));
  }
  return videoMap(out);
}

/** Rooms rows → AdminRoom, with their people, song counts and what's playing. */
async function describeRooms(db: SupabaseClient, rooms: Row[], now: Date): Promise<AdminRoom[]> {
  if (!rooms.length) return [];
  const ids = rooms.map((r) => String(r.id));
  const currentIds = rooms.map((r) => r.current_item_id).filter((v): v is string => !!v);
  const [people, songs, current] = await Promise.all([
    selectIn(db, "participants", "id, room_id, role, removed_at", "room_id", ids),
    selectIn(db, "queue_items", "id, room_id, status", "room_id", ids, (q) =>
      q.in("status", ["queued", "done"]),
    ),
    selectIn(
      db,
      "queue_items",
      "id, room_id, video_id, singer_name, special, started_at",
      "id",
      currentIds,
    ),
  ]);
  const vids = await selectVideos(
    db,
    current.map((r) => String(r.video_id)),
  );
  const ctx = {
    people: tallyPeople(people),
    songs: tallySongs(songs),
    current: new Map(current.map((r) => [String(r.id), r])),
    videos: vids,
    now,
  };
  return rooms.map((r) => toAdminRoom(r, ctx));
}

export async function roomsOverview(db: SupabaseClient, now = new Date()): Promise<RoomsOverview> {
  const since = new Date(now.getTime() - ENDED_WINDOW_DAYS * 86_400_000).toISOString();
  const [live, ended] = await Promise.all([
    db
      .from("rooms")
      .select(ROOM_COLUMNS)
      .in("status", ["lobby", "open"])
      .order("last_activity_at", { ascending: false })
      .limit(ACTIVE_LIMIT + 1),
    db
      .from("rooms")
      .select(ROOM_COLUMNS)
      .eq("status", "ended")
      .gte("ended_at", since)
      .order("ended_at", { ascending: false })
      .limit(ENDED_LIMIT + 1),
  ]);
  if (live.error) throw new Error(`rooms: ${live.error.message}`);
  if (ended.error) throw new Error(`rooms: ${ended.error.message}`);
  const liveRows = (live.data ?? []) as Row[];
  const endedRows = (ended.data ?? []) as Row[];
  const [active, done] = await Promise.all([
    describeRooms(db, liveRows.slice(0, ACTIVE_LIMIT), now),
    describeRooms(db, endedRows.slice(0, ENDED_LIMIT), now),
  ]);
  return {
    active,
    ended: done,
    totals: totals(active),
    activeTruncated: liveRows.length > ACTIVE_LIMIT,
    endedTruncated: endedRows.length > ENDED_LIMIT,
  };
}

/** One room with its people, queue and history; null when there's no such room. */
export async function roomDetail(
  db: SupabaseClient,
  roomId: string,
  now = new Date(),
): Promise<RoomDetail | null> {
  const { data, error } = await db
    .from("rooms")
    .select(ROOM_COLUMNS)
    .eq("id", roomId)
    .maybeSingle();
  if (error) throw new Error(`rooms: ${error.message}`);
  if (!data) return null;
  const [peopleRows, items] = await Promise.all([
    selectIn(
      db,
      "participants",
      "id, room_id, display_name, role, joined_at, updated_at, removed_at",
      "room_id",
      [roomId],
    ),
    selectIn(db, "queue_items", ITEM_COLUMNS, "room_id", [roomId]),
  ]);
  const vids = await selectVideos(
    db,
    items.map((r) => String(r.video_id)),
  );
  const room = toAdminRoom(data as Row, {
    people: tallyPeople(peopleRows),
    songs: tallySongs(items),
    current: new Map(items.map((r) => [String(r.id), r])),
    videos: vids,
    now,
  });
  const names = new Map(peopleRows.map((p) => [String(p.id), String(p.display_name)]));
  return {
    room,
    people: sortPeople(peopleRows.map(toPerson)),
    ...splitQueue(items, names, vids),
  };
}

/**
 * How long a live room stays ended before its rows go: long enough for the TV and
 * the phones to receive the "ended" change and fetch the final snapshot, so they
 * show the party's end screen rather than "no party with that code".
 */
export const DELETE_GRACE_MS = 3000;

export interface DeleteOptions {
  graceMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

/**
 * Delete a room and everything hanging off it.
 *
 * A room that isn't ended is first ended exactly as the host's End does
 * (admin_end_room → private.end_room_now: the playing song recorded as done,
 * current_item_id cleared, playback idle, locked), which also tells every phone and
 * the TV over realtime. After a short grace the row is deleted; the foreign keys
 * cascade (see docs/ADMIN-GUIDE.md, "Rooms"). Song and failure reports keep their
 * rows with room_id set to null.
 */
export async function deleteRoom(
  db: SupabaseClient,
  roomId: string,
  {
    graceMs = DELETE_GRACE_MS,
    sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  }: DeleteOptions = {},
): Promise<{ code: string; wasLive: boolean }> {
  const { data, error } = await db
    .from("rooms")
    .select("id, code, status")
    .eq("id", roomId)
    .maybeSingle();
  if (error) throw new Error(`rooms: ${error.message}`);
  if (!data) throw new AdminActionError("That room no longer exists.");
  const code = String(data.code);
  const wasLive = data.status !== "ended";
  if (wasLive) {
    await endRoom(db, roomId);
    if (graceMs > 0) await sleep(graceMs);
  }
  // Only an ended room is deleted: its current_item_id is null (a check constraint),
  // so nothing points into the queue rows the cascade removes.
  const del = await db.from("rooms").delete().eq("id", roomId).eq("status", "ended").select("id");
  if (del.error) throw new Error(`rooms delete: ${del.error.message}`);
  if (!del.data?.length)
    throw new AdminActionError(
      `Room ${code} wasn't deleted (already gone, or not ended). Refresh.`,
    );
  return { code, wasLive };
}
