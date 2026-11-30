/**
 * Admin → Rooms: the shapes the page shows and the pure functions that build them
 * from database rows. No I/O here (see ./rooms.ts for the reads and the delete), so
 * the client components can import the types and the tests can feed plain rows.
 *
 * What is deliberately never in these shapes: room secrets and host keys (the reads
 * never select room_secrets), and people's auth user ids.
 */

type Row = Record<string, unknown>;

/** How the admin sees a room. "idle": not ended, but quiet past the 12-hour rule. */
export type RoomState = "lobby" | "playing" | "paused" | "open" | "idle" | "ended";

export type SpecialMark = "everyone" | "closing_carol" | "midnight";

export interface NowPlaying {
  itemId: string;
  videoId: string;
  song: string | null;
  artist: string | null;
  /** The video's own title, for songs the catalogue hasn't split into artist and song. */
  rawTitle: string | null;
  singer: string;
  special: SpecialMark | null;
  /** When the song started. Pauses and restarts don't move it, so "how far in" is approximate. */
  startedAt: string | null;
  durationSeconds: number | null;
}

export interface AdminRoom {
  id: string;
  code: string;
  themeId: string;
  status: "lobby" | "open" | "ended";
  state: RoomState;
  locked: boolean;
  createdAt: string;
  openedAt: string | null;
  endedAt: string | null;
  lastActivityAt: string;
  /** A TV has been paired with the room. Whether it's connected right now isn't stored. */
  tvPaired: boolean;
  /** Hosts and guests still in the room (not the TV, not guests the host removed). */
  people: number;
  waiting: number;
  /** Songs that finished ("done"). */
  sung: number;
  nowPlaying: NowPlaying | null;
}

export interface RoomsOverview {
  active: AdminRoom[];
  /** Ended in the last ENDED_WINDOW_DAYS days, newest first. */
  ended: AdminRoom[];
  totals: { rooms: number; people: number; waiting: number };
  /** More not-ended rooms exist than the page loads (ACTIVE_LIMIT). */
  activeTruncated: boolean;
  endedTruncated: boolean;
}

export interface RoomPerson {
  id: string;
  name: string;
  role: "host" | "guest" | "tv";
  joinedAt: string;
  /** The row's last change (profile edit, role change, removal). Not a "last seen". */
  updatedAt: string;
  removedAt: string | null;
}

export type ItemStatus = "queued" | "playing" | "done" | "skipped" | "failed" | "removed";

export interface RoomSong {
  id: string;
  videoId: string;
  song: string | null;
  artist: string | null;
  rawTitle: string | null;
  singer: string;
  /** The display name of whoever added it ("someone who left" if their row is gone). */
  addedBy: string | null;
  special: SpecialMark | null;
  status: ItemStatus;
  createdAt: string;
  startedAt: string | null;
  endedAt: string | null;
  crowdScore: number | null;
  ratingCount: number;
}

export interface RoomDetail {
  room: AdminRoom;
  people: RoomPerson[];
  /** Waiting songs in play order. */
  queue: RoomSong[];
  /** The song playing now, if any (also in room.nowPlaying). */
  playing: RoomSong | null;
  /** Finished, skipped, failed and removed songs, most recent first. */
  history: RoomSong[];
}

export const ACTIVE_LIMIT = 500;
export const ENDED_LIMIT = 200;
export const ENDED_WINDOW_DAYS = 7;
/** Same rule as private.room_is_live and the worker's sweep. */
export const ROOM_IDLE_HOURS = 12;

const str = (v: unknown): string => (typeof v === "string" ? v : v == null ? "" : String(v));
const strOrNull = (v: unknown): string | null => (typeof v === "string" && v ? v : null);
const numOrNull = (v: unknown): number | null => {
  if (v === null || v === undefined || v === "") return null;
  const x = Number(v);
  return Number.isFinite(x) ? x : null;
};
const SPECIALS: readonly string[] = ["everyone", "closing_carol", "midnight"];
const special = (v: unknown): SpecialMark | null =>
  typeof v === "string" && SPECIALS.includes(v) ? (v as SpecialMark) : null;
const ROOM_STATUSES = ["lobby", "open", "ended"] as const;
const roomStatus = (v: unknown): AdminRoom["status"] =>
  (ROOM_STATUSES as readonly unknown[]).includes(v) ? (v as AdminRoom["status"]) : "open";

export function roomState(
  r: { status: string; playback: string; currentItemId: string | null; lastActivityAt: string },
  now: Date,
): RoomState {
  if (r.status === "ended") return "ended";
  const idleSince = now.getTime() - ROOM_IDLE_HOURS * 3_600_000;
  if (new Date(r.lastActivityAt).getTime() <= idleSince) return "idle";
  if (r.status === "lobby") return "lobby";
  if (r.currentItemId && r.playback === "paused") return "paused";
  if (r.currentItemId) return "playing";
  return "open";
}

/** Per room: people present, TV paired. Participant rows: room_id, role, removed_at. */
export function tallyPeople(rows: Row[]): Map<string, { people: number; tv: boolean }> {
  const m = new Map<string, { people: number; tv: boolean }>();
  for (const r of rows) {
    const id = str(r.room_id);
    const t = m.get(id) ?? { people: 0, tv: false };
    if (r.role === "tv") t.tv = true;
    else if (r.removed_at == null) t.people += 1;
    m.set(id, t);
  }
  return m;
}

/** Per room: waiting and sung songs. Queue rows: room_id, status. */
export function tallySongs(rows: Row[]): Map<string, { waiting: number; sung: number }> {
  const m = new Map<string, { waiting: number; sung: number }>();
  for (const r of rows) {
    const id = str(r.room_id);
    const t = m.get(id) ?? { waiting: 0, sung: 0 };
    if (r.status === "queued") t.waiting += 1;
    else if (r.status === "done") t.sung += 1;
    m.set(id, t);
  }
  return m;
}

export interface VideoInfo {
  song: string | null;
  artist: string | null;
  rawTitle: string | null;
  durationSeconds: number | null;
}

export function videoMap(rows: Row[]): Map<string, VideoInfo> {
  return new Map(
    rows.map((v) => [
      str(v.video_id),
      {
        song: strOrNull(v.song),
        artist: strOrNull(v.artist),
        rawTitle: strOrNull(v.raw_title),
        durationSeconds: numOrNull(v.duration_seconds),
      },
    ]),
  );
}

export function nowPlaying(
  item: Row | undefined,
  videos: Map<string, VideoInfo>,
): NowPlaying | null {
  if (!item) return null;
  const v = videos.get(str(item.video_id));
  return {
    itemId: str(item.id),
    videoId: str(item.video_id),
    song: v?.song ?? null,
    artist: v?.artist ?? null,
    rawTitle: v?.rawTitle ?? null,
    singer: str(item.singer_name),
    special: special(item.special),
    startedAt: strOrNull(item.started_at),
    durationSeconds: v?.durationSeconds ?? null,
  };
}

export function toAdminRoom(
  r: Row,
  ctx: {
    people: Map<string, { people: number; tv: boolean }>;
    songs: Map<string, { waiting: number; sung: number }>;
    current: Map<string, Row>;
    videos: Map<string, VideoInfo>;
    now: Date;
  },
): AdminRoom {
  const id = str(r.id);
  const currentItemId = strOrNull(r.current_item_id);
  const lastActivityAt = str(r.last_activity_at);
  const status = roomStatus(r.status);
  const p = ctx.people.get(id);
  const s = ctx.songs.get(id);
  return {
    id,
    code: str(r.code),
    themeId: str(r.theme_id),
    status,
    state: roomState({ status, playback: str(r.playback), currentItemId, lastActivityAt }, ctx.now),
    locked: r.locked === true,
    createdAt: str(r.created_at),
    openedAt: strOrNull(r.opened_at),
    endedAt: strOrNull(r.ended_at),
    lastActivityAt,
    tvPaired: p?.tv ?? false,
    people: p?.people ?? 0,
    waiting: s?.waiting ?? 0,
    sung: s?.sung ?? 0,
    nowPlaying: currentItemId ? nowPlaying(ctx.current.get(currentItemId), ctx.videos) : null,
  };
}

export function totals(active: AdminRoom[]): RoomsOverview["totals"] {
  return {
    rooms: active.length,
    people: active.reduce((a, r) => a + r.people, 0),
    waiting: active.reduce((a, r) => a + r.waiting, 0),
  };
}

const ROLES = ["host", "guest", "tv"] as const;

export function toPerson(r: Row): RoomPerson {
  return {
    id: str(r.id),
    name: str(r.display_name),
    role: (ROLES as readonly unknown[]).includes(r.role) ? (r.role as RoomPerson["role"]) : "guest",
    joinedAt: str(r.joined_at),
    updatedAt: str(r.updated_at),
    removedAt: strOrNull(r.removed_at),
  };
}

/** TV first, then hosts, then guests; within a role, by when they joined. */
export function sortPeople(people: RoomPerson[]): RoomPerson[] {
  const rank = { tv: 0, host: 1, guest: 2 } as const;
  return [...people].sort(
    (a, b) => rank[a.role] - rank[b.role] || a.joinedAt.localeCompare(b.joinedAt),
  );
}

const ITEM_STATUSES = ["queued", "playing", "done", "skipped", "failed", "removed"] as const;

export function toSong(
  r: Row,
  names: Map<string, string>,
  videos: Map<string, VideoInfo>,
): RoomSong {
  const v = videos.get(str(r.video_id));
  return {
    id: str(r.id),
    videoId: str(r.video_id),
    song: v?.song ?? null,
    artist: v?.artist ?? null,
    rawTitle: v?.rawTitle ?? null,
    singer: str(r.singer_name),
    addedBy: names.get(str(r.participant_id)) ?? null,
    special: special(r.special),
    status: (ITEM_STATUSES as readonly unknown[]).includes(r.status)
      ? (r.status as ItemStatus)
      : "done",
    createdAt: str(r.created_at),
    startedAt: strOrNull(r.started_at),
    endedAt: strOrNull(r.ended_at),
    crowdScore: numOrNull(r.crowd_score),
    ratingCount: numOrNull(r.rating_count) ?? 0,
  };
}

/** Split a room's queue rows into waiting (play order), playing, and history (latest first). */
export function splitQueue(
  rows: Row[],
  names: Map<string, string>,
  videos: Map<string, VideoInfo>,
): Pick<RoomDetail, "queue" | "playing" | "history"> {
  const waiting = rows
    .filter((r) => r.status === "queued")
    .sort((a, b) => Number(a.position) - Number(b.position));
  const playing = rows.find((r) => r.status === "playing");
  const history = rows
    .filter((r) => r.status !== "queued" && r.status !== "playing")
    .sort((a, b) => str(b.ended_at ?? b.created_at).localeCompare(str(a.ended_at ?? a.created_at)));
  return {
    queue: waiting.map((r) => toSong(r, names, videos)),
    playing: playing ? toSong(playing, names, videos) : null,
    history: history.map((r) => toSong(r, names, videos)),
  };
}
