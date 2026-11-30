/**
 * Parsers for what the room RPCs return, so a drift between the SQL and the
 * contract in ./types.ts fails loudly at the boundary (RoomError "unknown",
 * naming the field) instead of drawing a broken screen.
 *
 *   room_snapshot          jsonb already shaped like RoomSnapshot (camelCase)
 *   peek_room              jsonb {ok, room: RoomPreview | null} or {ok:false, error}
 *   join_room, claim_*     jsonb {ok, participant} or {ok:false, error}
 *   get_membership         setof participants (snake_case table rows)
 *   search_catalogue,
 *   get_songs,
 *   get_song_list          setof songs (snake_case view rows)
 *   get_song_lists         table (id, title, description, theme_id, song_count)
 *   create_room            table (room_id, code, host_key)
 *   reactions (Realtime)   INSERT payload `new`: a reactions table row (snake_case)
 *   POST /api/media/ticket {audioUrl, cdgUrl, expiresAt}: MediaUrls
 */
import { z } from "zod";
import { isSongLanguage } from "./languages";
import {
  REACTION_EMOJI,
  RoomError,
  type MediaUrls,
  type Participant,
  type Language,
  type Reaction,
  type RoomSnapshot,
  type Song,
  type SongList,
  type SongSource,
} from "./types";

const role = z.enum(["tv", "host", "guest"]);
const roomStatus = z.enum(["lobby", "open", "ended"]);
// Tolerant on purpose: a language this build doesn't know (a newer database, a
// newer worker) reads as "other" instead of failing the whole search result or
// room snapshot. The language is display and filter data, nothing to enforce here.
const language = z
  .string()
  .transform((value): Language => (isSongLanguage(value) ? value : "other"));
const SOURCES = [
  "sync",
  "search",
  "link",
  "manual",
  "library",
] as const satisfies readonly SongSource[];
// Fails to compile when types.ts gains a SongSource this list lacks.
const allSources: [Exclude<SongSource, (typeof SOURCES)[number]>] extends [never] ? true : never =
  true;
void allSources;
const source = z.enum(SOURCES);
const tags = z
  .array(z.string())
  .nullable()
  .transform((v) => v ?? []);

const songSchema = z.object({
  videoId: z.string(),
  song: z.string(),
  artist: z.string().nullable(),
  versionTags: tags,
  rawTitle: z.string(),
  channelId: z.string().nullable(),
  channelTitle: z.string().nullable(),
  durationSeconds: z.number().nullable(),
  language: language.nullable(),
  thumbnailUrl: z.string().nullable(),
  source,
  starredChannel: z.boolean(),
});

const participantSchema = z.object({
  id: z.string(),
  roomId: z.string(),
  userId: z.string(),
  displayName: z.string(),
  avatar: z.string(),
  colour: z.string(),
  role,
});

const queueItemSchema = z.object({
  id: z.string(),
  roomId: z.string(),
  song: songSchema,
  participantId: z.string(),
  singerName: z.string(),
  position: z.number(),
  status: z.enum(["queued", "playing", "done", "skipped", "failed", "removed"]),
  createdAt: z.string(),
  startedAt: z.string().nullable(),
  crowdScore: z.number().nullable().default(null),
  ratingCount: z.number().default(0),
  myRating: z.number().nullable().default(null),
  // Migration 0015. Until it is applied: not finished as far as the client knows,
  // no rating (the server's rule isn't known), no singer, no counts.
  finishedAt: z.string().nullable().default(null),
  ratingOpen: z.boolean().default(false),
  singerParticipantId: z.string().nullable().default(null),
  reactionCounts: z.record(z.enum(REACTION_EMOJI), z.number().int().nonnegative()).optional(),
  special: z.enum(["everyone", "closing_carol", "midnight"]).nullable().default(null),
});

const snapshotSchema = z.object({
  room: z.object({
    id: z.string(),
    code: z.string(),
    themeId: z.string(),
    status: roomStatus,
    locked: z.boolean(),
    currentItemId: z.string().nullable(),
    playback: z.enum(["idle", "playing", "paused"]),
    restartNonce: z.number(),
    // Migration 0015; null until applied, and in rooms whose key never changed.
    hostKeyRotatedAt: z.string().nullable().default(null),
  }),
  me: participantSchema,
  participants: z.array(participantSchema),
  queue: z.array(queueItemSchema),
  history: z.array(queueItemSchema),
});

const previewSchema = z.object({
  code: z.string(),
  themeId: z.string(),
  status: roomStatus,
  locked: z.boolean(),
});

/** A refusal document: the caller maps `error` to a RoomError. */
export type Refused = { ok: false; error: unknown };

const refusedSchema = z.object({ ok: z.literal(false), error: z.unknown() });

const joinResultSchema = z.union([
  z.object({ ok: z.literal(true), participant: participantSchema }),
  refusedSchema,
]);

const peekResultSchema = z.union([
  z.object({ ok: z.literal(true), room: previewSchema.nullable() }),
  refusedSchema,
]);

const songRowSchema = z
  .object({
    video_id: z.string(),
    song: z.string(),
    artist: z.string().nullable(),
    version_tags: tags,
    raw_title: z.string(),
    channel_id: z.string().nullable(),
    channel_title: z.string().nullable(),
    duration_seconds: z.number().nullable(),
    language: language.nullable(),
    thumbnail_url: z.string().nullable(),
    source,
    starred_channel: z.boolean().nullable(),
  })
  .transform((r): Song => ({
    videoId: r.video_id,
    song: r.song,
    artist: r.artist,
    versionTags: r.version_tags,
    rawTitle: r.raw_title,
    channelId: r.channel_id,
    channelTitle: r.channel_title,
    durationSeconds: r.duration_seconds,
    language: r.language,
    thumbnailUrl: r.thumbnail_url,
    source: r.source,
    starredChannel: r.starred_channel ?? false,
  }));

const participantRowSchema = z
  .object({
    id: z.string(),
    room_id: z.string(),
    user_id: z.string(),
    display_name: z.string(),
    avatar: z.string(),
    colour: z.string(),
    role,
  })
  .transform((r): Participant => ({
    id: r.id,
    roomId: r.room_id,
    userId: r.user_id,
    displayName: r.display_name,
    avatar: r.avatar,
    colour: r.colour,
    role: r.role,
  }));

const songListRowSchema = z
  .object({
    id: z.string(),
    title: z.string(),
    description: z.string().nullable(),
    theme_id: z.string().nullable(),
    song_count: z.number().int().nonnegative(),
  })
  .transform((r): SongList => ({
    id: r.id,
    title: r.title,
    description: r.description,
    themeId: r.theme_id,
    songCount: r.song_count,
  }));

const reactionRowSchema = z
  .object({
    id: z.string(),
    participant_id: z.string(),
    item_id: z.string().nullable(),
    emoji: z.enum(REACTION_EMOJI),
    created_at: z.string(),
  })
  .transform((r): Reaction => ({
    id: r.id,
    participantId: r.participant_id,
    emoji: r.emoji,
    itemId: r.item_id,
    createdAt: r.created_at,
  }));

const createdRoomSchema = z.object({
  room_id: z.string(),
  code: z.string(),
  host_key: z.string(),
});

/**
 * A media URL the TV may load: a same-origin path ("/media/...", never "//host", no
 * backslash). Nothing absolute: the server hands out only its own paths, so an answer
 * pointing anywhere else is refused rather than followed.
 */
const mediaUrl = z
  .string()
  .max(4096)
  .refine((v) => /^\/(?![/\\])[^\\\s]*$/.test(v), { message: "not a same-origin path" });

const mediaUrlsSchema = z.object({
  audioUrl: mediaUrl,
  cdgUrl: mediaUrl,
  expiresAt: z.iso.datetime({ offset: true }),
});

function parse<S extends z.ZodType>(schema: S, value: unknown, what: string): z.output<S> {
  const result = schema.safeParse(value);
  if (result.success) return result.data;
  const where = result.error.issues
    .slice(0, 3)
    .map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`)
    .join("; ");
  throw new RoomError("unknown", `unexpected ${what} shape: ${where}`);
}

export const parseSnapshot = (v: unknown): RoomSnapshot =>
  parse(snapshotSchema, v, "room_snapshot");
export const parseJoinResult = (v: unknown) => parse(joinResultSchema, v, "join result");
export const parsePeekResult = (v: unknown) => parse(peekResultSchema, v, "peek_room");
export const parseSongRows = (v: unknown): Song[] => parse(z.array(songRowSchema), v, "songs");
export const parseSongs = (v: unknown): Song[] => parse(z.array(songSchema), v, "songs");
export const parseSong = (v: unknown): Song => parse(songSchema, v, "song");
export const parseSongListRows = (v: unknown): SongList[] =>
  parse(z.array(songListRowSchema), v, "song lists");
export const parseParticipantRows = (v: unknown): Participant[] =>
  parse(z.array(participantRowSchema), v, "participants");
/** A Realtime reactions row, or null when it isn't one (unknown emoji, missing fields): ignored, never fatal. */
export const parseReactionRow = (v: unknown): Reaction | null => {
  const result = reactionRowSchema.safeParse(v);
  return result.success ? result.data : null;
};
/** The media ticket route's answer. Unknown extra fields are dropped. */
export const parseMediaUrls = (v: unknown): MediaUrls => parse(mediaUrlsSchema, v, "media ticket");
export const parseCreatedRoom = (v: unknown) => {
  const rows = parse(z.array(createdRoomSchema).min(1), v, "create_room");
  return rows[0];
};
