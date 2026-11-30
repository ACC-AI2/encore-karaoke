/**
 * In-browser RoomClient for building and testing screens without Supabase.
 *
 * - Room state lives in localStorage (one key per room), so it survives a refresh.
 * - Changes are announced over BroadcastChannel (and the `storage` event as a
 *   fallback), so a TV tab, a host tab and guest tabs in one browser profile
 *   stay in sync.
 * - Each tab is its own "device": the identity is kept in sessionStorage, so
 *   several phones can coexist in one browser.
 * - It enforces the rules the real backend will (roles, locked room, own-songs
 *   removal, already_queued, idempotent advanceQueue (refused in the lobby), skipSong(expected), per-room failure reports,
 *   10 wrong codes or host keys per 10 minutes, 20 rooms per device per day
 *   (a new room ends the device's others), 50 people per room, 10 waiting songs
 *   per guest and 200 per room, claimTv re-pairing, a host removing a guest
 *   for good, a host queuing for a named singer, reactions limited to 4 in any
 *   2 seconds per device and 20 a second per room, the rating window, 3
 *   rating changes in any 3 seconds per device, song reports: one per device per
 *   video, 20 new videos per device per 24 hours) and rejects with the same
 *   RoomError codes.
 * - Reactions are not stored in the room: they go out on the same bus as room
 *   changes and reach every open subscription of that room, in every tab,
 *   the sender's included.
 * - Three published song lists (and one unpublished one) are seeded from the
 *   mock catalogue, like the admin area would make them.
 *
 * - Library (MP3+CDG) songs: `getMedia` (the room's TV, the item playing now)
 *   answers with blob URLs of synthetic media from src/lib/library/fixtures.ts
 *   (a silent MP3 and a CD+G seconds counter, as long as the song). It keeps
 *   the newest two sets of URLs for the item playing and revokes the rest.
 *   Test seam: localStorage `encore:mock:media-fail` (MOCK_MEDIA_FAIL_KEY) is
 *   JSON `{ "<videoId>" | "*": MockMediaFailure }`: "unavailable" makes
 *   getMedia reject with media_unavailable; "broken" answers with URLs whose
 *   audio does not decode and whose CDG is empty (a load failure);
 *   "broken-audio" and "broken-cdg" break only that one. Each "broken" mode
 *   has a "-once" form: only the first getMedia for a queue item is broken,
 *   and asking again (the TV's retry) gets working media.
 *   `setMockMediaFailure(localStorage, videoId, mode | null)` writes it.
 *
 * Debug hook (browser only): `window.__encoreMock.setConnection("reconnecting")`
 * forces a connection state for screenshots; `"live"` returns to normal.
 */
import { cdgFixture, silentAudio } from "../library/fixtures";
import { YOUTUBE_SEARCH_NOT_SET_UP } from "./errors";
import { isLibrarySong } from "./ids";
import { cleanName as cleanNameRule, isReservedName, nameUnfit } from "./name-rules";
import { MOCK_CATALOGUE, MOCK_MEDIA_SECONDS, MOCK_YOUTUBE_RESULTS } from "./mock-catalogue";
import { listedBySearch, parseYouTubeId, searchSongs } from "./search";
import {
  RoomError,
  type AddToQueueOptions,
  type AdvanceOutcome,
  REACTION_EMOJI,
  REPORT_REASONS,
  type ConnectionState,
  type CreatedRoom,
  type JoinProfile,
  type MediaUrls,
  type Participant,
  type QueueItem,
  type QueueStatus,
  type Reaction,
  type ReactionEmoji,
  type ReportReason,
  type RoomActions,
  type RoomClient,
  type RoomListener,
  type RoomPreview,
  type RoomSnapshot,
  type RoomSubscription,
  type SearchOptions,
  type Song,
  type SongList,
  type Room,
} from "./types";

const ROOM_PREFIX = "encore:mock:room:";
const EXTRAS_KEY = "encore:mock:catalogue-extras";
const MISSES_PREFIX = "encore:mock:misses:";
const DEVICE_KEY = "encore:mock:device";
const CHANNEL_NAME = "encore:mock";

/** The backend's set: no I, L or O. */
const CODE_LETTERS = "ABCDEFGHJKMNPQRSTUVWXYZ";
/** Test seam: the next createRoom uses this code (if free), e.g. "MWMW" for layout tests. */
const NEXT_CODE_KEY = "encore:mock:next-code";
const MISS_LIMIT = 10;
const MISS_WINDOW_MS = 10 * 60_000;
const ROOMS_PER_DAY = 20;
const PEOPLE_PER_ROOM = 50;
const WAITING_PER_GUEST = 10;
const WAITING_PER_ROOM = 200;
/** Reactions: at most this many per device in any window (the backend's send_reaction). */
const REACTION_BURST = 4;
const REACTION_WINDOW_MS = 2_000;
const REACTIONS_PREFIX = "encore:mock:reactions:";
/** And at most this many per room per second, whoever sends them (a backstop). */
const ROOM_REACTIONS_PER_SECOND = 20;
const ROOM_REACTIONS_PREFIX = "encore:mock:room-reactions:";
/** Rating changes: at most this many per device in any window, across songs (the backend's rating_events). */
const RATING_BURST = 3;
const RATING_WINDOW_MS = 3_000;
const RATINGS_PREFIX = "encore:mock:rating-changes:";
/** A finished song with nothing after it stays rateable this long (the backend's rate_song). */
const RATING_GRACE_MS = 10 * 60_000;
/** Song reports (the backend's song_reports): one per device per video. */
const REPORTS_KEY = "encore:mock:reports";
const REPORTS_PER_DAY = 20;
const MAX_NOTE = 200;
/** Test seam: library songs whose media fails (see the header). */
export const MOCK_MEDIA_FAIL_KEY = "encore:mock:media-fail";
/**
 * Test seam: "1" here makes the room's screen untrusted, as a TV not allowed in Admin ->
 * Files: getMedia and adding a library song refuse with tv_not_trusted. Unset (the
 * default) means trusted. Read by src/lib/library/screen-status.ts as well.
 */
export const MOCK_SCREEN_UNTRUSTED_KEY = "encore:mock:screen-untrusted";
/** How long getMedia's URLs are said to last (blob URLs don't expire by themselves). */
const MEDIA_TTL_MS = 30 * 60_000;
/** Per room: item id -> how many of each reaction were sent while it played (the backend's queue_item_reactions). */
/** The singer names the backend gives the everyone songs (add_to_queue, p_special). */
const EVERYONE_NAME = "Everyone";
const CLOSING_CAROL_NAME = "Everyone, last song";
const ITEM_REACTIONS_PREFIX = "encore:mock:item-reactions:";

/**
 * "unavailable": getMedia refuses. "broken": it answers, but neither URL loads;
 * "broken-audio" / "broken-cdg": only that one fails. "-once": only the first
 * answer for a queue item is broken.
 */
export const MOCK_MEDIA_FAILURES = [
  "unavailable",
  "broken",
  "broken-audio",
  "broken-cdg",
  "broken-once",
  "broken-audio-once",
  "broken-cdg-once",
] as const;
export type MockMediaFailure = (typeof MOCK_MEDIA_FAILURES)[number];

/** Exposed for tests: what the admin area would review. */
export interface MockSongReport {
  videoId: string;
  deviceId: string;
  roomId: string;
  reason: ReportReason;
  note: string | null;
  state: "open" | "dismissed" | "actioned";
  createdAt: string;
  updatedAt: string;
}

/** The rating fields, the singer default and the counts are filled in when a snapshot is built. */
interface StoredItem extends Omit<
  QueueItem,
  | "crowdScore"
  | "ratingCount"
  | "myRating"
  | "ratingOpen"
  | "singerParticipantId"
  | "reactionCounts"
  | "special"
> {
  finishedAt: string | null;
  /** Optional: rooms saved before it existed. */
  special?: QueueItem["special"];
  /** Optional: rooms saved before it existed. */
  singerParticipantId?: string | null;
  /** When it first began playing. `startedAt` moves on restart; this does not (like the backend's started_at). */
  firstStartedAt?: string | null;
  /** participantId -> score 1-5. Optional: rooms saved before ratings existed. */
  ratings?: Record<string, number>;
}

interface StoredRoom {
  room: Room;
  /** Devices the host removed; they cannot rejoin. Optional: rooms saved before it existed. */
  removedDevices?: string[];
  hostKey: string;
  createdBy: string;
  createdAt: string;
  /** Videos this room reported as failing; it can't re-queue them (until the worker checks). */
  failedVideos: string[];
  participants: Participant[];
  items: StoredItem[];
  updatedAt: string;
}

type Message =
  | { type: "room"; code: string }
  | { type: "catalogue" }
  | { type: "reaction"; code: string; reaction: Reaction };

interface SeedList {
  id: string;
  title: string;
  description: string | null;
  themeId: string | null;
  published: boolean;
  /** Song names from the mock catalogue, in the curator's order. */
  songs: string[];
}

/** Like the admin area's lists. The order here is the curator's `position`. */
const SEED_LISTS: SeedList[] = [
  {
    id: "list-crowd-pleasers",
    title: "Crowd pleasers",
    description: "Everyone knows the words.",
    themeId: null,
    published: true,
    songs: [
      "Bohemian Rhapsody",
      "Dancing Queen",
      "I Will Survive",
      "Sweet Caroline",
      "Don't Stop Believin'",
      "Livin' On A Prayer",
      "I Wanna Dance With Somebody",
      "Mr. Brightside",
      "Wannabe",
    ],
  },
  {
    id: "list-christmas",
    title: "Christmas",
    description: "Carols and Christmas pop.",
    themeId: "christmas",
    published: true,
    songs: [
      "All I Want for Christmas Is You",
      "Last Christmas",
      "Rockin' Around The Christmas Tree",
      "Feliz Navidad",
      "Jingle Bells",
      "Santa Tell Me",
      "It's Beginning to Look a Lot Like Christmas",
      "Silent Night",
      "O Holy Night",
      "Hark! The Herald Angels Sing",
      "Joy To The World",
    ],
  },
  {
    id: "list-new-year",
    title: "New Year",
    description: "For the countdown and after.",
    themeId: "new-year",
    published: true,
    songs: [
      "Auld Lang Syne",
      "Celebration",
      "I Gotta Feeling",
      "Happy",
      "Uptown Funk",
      "Shut Up And Dance",
      "Dancing In The Moonlight",
    ],
  },
  {
    // Not published: never reaches a client.
    id: "list-draft",
    title: "Draft",
    description: null,
    themeId: null,
    published: false,
    songs: ["Shallow", "Africa"],
  },
];

export interface MockDeps {
  storage?: Storage;
  session?: Storage;
  /** Fixed device id (tests). Otherwise read from / written to `session`. */
  deviceId?: string;
  /**
   * "tab" (default): every tab is its own device, so one browser can play TV,
   * host and guests. "browser": one identity for all tabs, like the real
   * client (Supabase keeps its session in localStorage).
   */
  identity?: "tab" | "browser";
  /** Artificial latency for actions, in ms. */
  latencyMs?: number;
  /** Delay for the fake YouTube search, in ms. */
  youtubeDelayMs?: number;
  /** null disables cross-tab messages (tests use the in-process bus instead). */
  channel?: { post(msg: Message): void; listen(fn: (msg: Message) => void): () => void } | null;
  now?: () => Date;
  random?: () => number;
  /** Blob URLs for getMedia. Defaults to URL.createObjectURL / revokeObjectURL. */
  objectUrls?: { create(blob: Blob): string; revoke(url: string): void };
  /** Look up an unknown pasted video. Defaults to YouTube oEmbed in browsers. */
  lookupVideo?: (
    videoId: string,
  ) => Promise<{ title: string; channelTitle: string } | "blocked" | null>;
}

/* ----------------------------------------------------------------------------
 * In-process bus: clients sharing a storage object in one JS realm (several
 * "devices" in a unit test, or two hooks in one tab) hear each other directly.
 * BroadcastChannel never delivers to the posting object itself.
 * --------------------------------------------------------------------------*/
const localBus = new Set<(msg: Message) => void>();

function browserChannel(): MockDeps["channel"] {
  if (typeof BroadcastChannel === "undefined") return null;
  const bc = new BroadcastChannel(CHANNEL_NAME);
  return {
    post: (msg) => bc.postMessage(msg),
    listen: (fn) => {
      const handler = (e: MessageEvent<Message>) => fn(e.data);
      bc.addEventListener("message", handler);
      return () => bc.removeEventListener("message", handler);
    },
  };
}

function sleep(ms: number) {
  return ms > 0 ? new Promise<void>((r) => setTimeout(r, ms)) : Promise.resolve();
}

function isOffline(): boolean {
  return typeof navigator !== "undefined" && navigator.onLine === false;
}

async function oEmbedLookup(videoId: string) {
  if (typeof fetch === "undefined") return null;
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 4000);
    const res = await fetch(
      `https://www.youtube.com/oembed?format=json&url=${encodeURIComponent(`https://www.youtube.com/watch?v=${videoId}`)}`,
      { signal: ctrl.signal },
    );
    clearTimeout(timer);
    if (res.status === 401 || res.status === 403) return "blocked" as const;
    if (!res.ok) return null;
    const body = (await res.json()) as { title?: string; author_name?: string };
    return { title: body.title ?? videoId, channelTitle: body.author_name ?? "YouTube" };
  } catch {
    return null;
  }
}

function randomHex(bytes: number): string {
  const buf = new Uint8Array(bytes);
  crypto.getRandomValues(buf);
  return [...buf].map((b) => b.toString(16).padStart(2, "0")).join("");
}

type ItemExtras = (item: StoredItem) => {
  ratingOpen: boolean;
  reactionCounts?: Record<ReactionEmoji, number>;
};

function sortQueue(items: StoredItem[], meId: string, extras: ItemExtras): QueueItem[] {
  const playing = items.filter((i) => i.status === "playing");
  const queued = items
    .filter((i) => i.status === "queued")
    .sort((a, b) => a.position - b.position || a.createdAt.localeCompare(b.createdAt));
  return [...playing, ...queued].map((i) => view(i, meId, extras));
}

/** The item as device `meId` sees it: crowd score is the mean to one decimal (half up, like Postgres round). */
function view(item: StoredItem, meId: string, extras: ItemExtras): QueueItem {
  const { firstStartedAt: _s, ratings, ...rest } = item;
  void _s;
  const scores = Object.values(ratings ?? {});
  const sum = scores.reduce((a, b) => a + b, 0);
  return {
    ...rest,
    singerParticipantId: item.singerParticipantId ?? null,
    special: item.special ?? null, // rooms saved before it existed
    crowdScore: scores.length > 0 ? Math.round((sum * 10) / scores.length) / 10 : null,
    ratingCount: scores.length,
    myRating: ratings?.[meId] ?? null,
    ...extras(item),
  };
}

const zeroCounts = (): Record<ReactionEmoji, number> =>
  Object.fromEntries(REACTION_EMOJI.map((e) => [e, 0])) as Record<ReactionEmoji, number>;

const playedAt = (item: StoredItem): string | null => item.firstStartedAt ?? item.startedAt;

const FINISHED: QueueStatus[] = ["done", "skipped", "failed"];

export function createMockRoomClient(deps: MockDeps = {}): RoomClient & {
  /** For tests and the debug hook. */
  readonly deviceId: string;
  setConnection(state: ConnectionState | null): void;
} {
  const storage = deps.storage ?? globalThis.localStorage;
  const session = deps.session ?? globalThis.sessionStorage;
  const latency = deps.latencyMs ?? 0;
  const youtubeDelay = deps.youtubeDelayMs ?? 700;
  const now = deps.now ?? (() => new Date());
  const random = deps.random ?? Math.random;
  const channel = deps.channel === undefined ? browserChannel() : deps.channel;
  const lookupVideo = deps.lookupVideo ?? oEmbedLookup;

  const uuid = () =>
    typeof crypto !== "undefined" && "randomUUID" in crypto
      ? crypto.randomUUID()
      : `${Date.now().toString(36)}-${Math.floor(random() * 1e12).toString(36)}`;

  const deviceId = (() => {
    if (deps.deviceId) return deps.deviceId;
    const home = deps.identity === "browser" ? storage : session;
    const existing = home.getItem(DEVICE_KEY);
    if (existing) return existing;
    const id = `device-${uuid()}`;
    home.setItem(DEVICE_KEY, id);
    return id;
  })();

  /* ---------------- storage ---------------- */

  const readRoom = (code: string): StoredRoom | null => {
    const raw = storage.getItem(ROOM_PREFIX + code);
    if (!raw) return null;
    try {
      return JSON.parse(raw) as StoredRoom;
    } catch {
      return null;
    }
  };

  const writeRoom = (stored: StoredRoom) => {
    stored.updatedAt = now().toISOString();
    storage.setItem(ROOM_PREFIX + stored.room.code, JSON.stringify(stored));
    announce({ type: "room", code: stored.room.code });
  };

  const readExtras = (): Song[] => {
    try {
      return JSON.parse(storage.getItem(EXTRAS_KEY) ?? "[]") as Song[];
    } catch {
      return [];
    }
  };
  const saveExtras = (songs: Song[]) => {
    const byId = new Map(readExtras().map((s) => [s.videoId, s]));
    for (const s of songs)
      if (!MOCK_CATALOGUE.some((c) => c.videoId === s.videoId)) byId.set(s.videoId, s);
    storage.setItem(EXTRAS_KEY, JSON.stringify([...byId.values()]));
  };
  const allRooms = (): StoredRoom[] => {
    const out: StoredRoom[] = [];
    for (let i = 0; i < storage.length; i++) {
      const key = storage.key(i);
      if (key?.startsWith(ROOM_PREFIX)) {
        const stored = readRoom(key.slice(ROOM_PREFIX.length));
        if (stored) out.push(stored);
      }
    }
    return out;
  };

  const readReports = (): MockSongReport[] => {
    try {
      return JSON.parse(storage.getItem(REPORTS_KEY) ?? "[]") as MockSongReport[];
    } catch {
      return [];
    }
  };

  /* Wrong codes and host keys, per device (the backend's join_attempts). */
  const recentMisses = (): number[] => {
    try {
      const all = JSON.parse(storage.getItem(MISSES_PREFIX + deviceId) ?? "[]") as number[];
      const cutoff = now().getTime() - MISS_WINDOW_MS;
      return all.filter((t) => t > cutoff);
    } catch {
      return [];
    }
  };
  const requireAttemptsLeft = () => {
    if (recentMisses().length >= MISS_LIMIT) throw new RoomError("too_many_attempts");
  };
  const recordMiss = () => {
    storage.setItem(MISSES_PREFIX + deviceId, JSON.stringify([...recentMisses(), now().getTime()]));
  };
  /** Run `fn`; if it rejects the code or key, count a miss and rethrow. */
  const countingMisses = <T>(fn: () => T): T => {
    try {
      return fn();
    } catch (error) {
      const code = (error as RoomError).code;
      if (code === "room_not_found" || code === "room_ended" || code === "bad_host_key")
        recordMiss();
      throw error;
    }
  };

  /** Catalogue: seed plus songs saved from YouTube search and links. */
  const catalogue = (): Song[] => {
    const seen = new Set<string>();
    const out: Song[] = [];
    for (const s of [...MOCK_CATALOGUE, ...readExtras()]) {
      if (seen.has(s.videoId)) continue;
      seen.add(s.videoId);
      out.push(s);
    }
    return out;
  };

  /** Serialise read-modify-write across tabs where the browser can. */
  const withLock = async <T>(fn: () => T): Promise<T> => {
    const locks = typeof navigator !== "undefined" ? navigator.locks : undefined;
    if (locks?.request) return locks.request("encore:mock", async () => fn()) as Promise<T>;
    return fn();
  };

  /* ---------------- notifications ---------------- */

  const subscribers = new Set<(msg: Message) => void>();
  const deliver = (msg: Message) => subscribers.forEach((fn) => fn(msg));
  const busHandler = (msg: Message) => deliver(msg);
  localBus.add(busHandler);
  channel?.listen(deliver);
  if (typeof window !== "undefined" && deps.storage === undefined) {
    window.addEventListener("storage", (e) => {
      if (e.key?.startsWith(ROOM_PREFIX))
        deliver({ type: "room", code: e.key.slice(ROOM_PREFIX.length) });
    });
  }
  function announce(msg: Message) {
    localBus.forEach((fn) => fn(msg));
    channel?.post(msg);
  }

  /* ---------------- library media ---------------- */

  const objectUrls =
    deps.objectUrls ??
    (typeof URL !== "undefined" && typeof URL.createObjectURL === "function"
      ? {
          create: (b: Blob) => URL.createObjectURL(b),
          revoke: (u: string) => URL.revokeObjectURL(u),
        }
      : null);
  /** URL sets handed out, oldest first. */
  let issued: { itemId: string; urls: string[] }[] = [];
  /** Queue items that already had their one broken answer ("-once" modes). */
  const brokenOnce = new Set<string>();
  /** The last song's media, so asking again (expiry, a failed load) doesn't rebuild it. */
  let mediaCache: { videoId: string; blobs: [Blob, Blob] } | null = null;

  const mediaFailure = (videoId: string): MockMediaFailure | null => {
    try {
      const map = JSON.parse(storage.getItem(MOCK_MEDIA_FAIL_KEY) ?? "{}") as Record<
        string,
        unknown
      >;
      const mode = map[videoId] ?? map["*"];
      return (MOCK_MEDIA_FAILURES as readonly unknown[]).includes(mode)
        ? (mode as MockMediaFailure)
        : null;
    } catch {
      return null;
    }
  };

  const mediaBlobs = (song: Song): [Blob, Blob] => {
    if (mediaCache?.videoId === song.videoId) return mediaCache.blobs;
    // The seeded files have short media of their own; any other: the catalogue's length.
    const seconds = Math.max(
      1,
      Math.round(MOCK_MEDIA_SECONDS[song.videoId] ?? song.durationSeconds ?? 30),
    );
    const audio = silentAudio(seconds);
    const blobs: [Blob, Blob] = [
      new Blob([audio.bytes], { type: audio.type }),
      new Blob([cdgFixture(seconds)], { type: "application/octet-stream" }),
    ];
    mediaCache = { videoId: song.videoId, blobs };
    return blobs;
  };

  /**
   * New URLs for `itemId`. Revokes every URL of other items (they are no longer
   * playing) and all but the newest earlier set for this item (the TV may still
   * be reading it while it swaps to the fresh one), so a long party holds at
   * most two sets.
   */
  const issueMedia = (itemId: string, blobs: [Blob, Blob]): [string, string] => {
    if (!objectUrls) throw new RoomError("media_unavailable", "no blob URLs in this environment");
    const keep = issued.filter((set) => set.itemId === itemId);
    const drop = [...issued.filter((set) => set.itemId !== itemId), ...keep.slice(0, -1)];
    for (const set of drop) set.urls.forEach((u) => objectUrls.revoke(u));
    const urls: [string, string] = [objectUrls.create(blobs[0]), objectUrls.create(blobs[1])];
    issued = [...keep.slice(-1), { itemId, urls }];
    return urls;
  };

  let forcedConnection: ConnectionState | null = null;
  const connectionListeners = new Set<(state: ConnectionState | null) => void>();

  /* ---------------- rules ---------------- */

  const normaliseCode = (code: string) => code.trim().toUpperCase();

  const requireRoom = (code: string): StoredRoom => {
    const stored = readRoom(normaliseCode(code));
    if (!stored) throw new RoomError("room_not_found");
    return stored;
  };

  const requireLive = (stored: StoredRoom) => {
    if (stored.room.status === "ended") throw new RoomError("room_ended");
  };

  const isRemoved = (stored: StoredRoom) => (stored.removedDevices ?? []).includes(deviceId);

  const requireMe = (stored: StoredRoom): Participant => {
    const me = stored.participants.find((p) => p.userId === deviceId);
    if (!me) throw new RoomError(isRemoved(stored) ? "removed" : "not_joined");
    return me;
  };

  /** The device's live room, most recently changed first (the backend picks the same way). */
  const myLiveRoom = (): StoredRoom => {
    const mine = allRooms()
      .filter((r) => r.room.status !== "ended" && r.participants.some((p) => p.userId === deviceId))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    if (mine.length === 0) throw new RoomError("not_joined");
    return mine[0];
  };

  /** A list's songs that are in the catalogue, in order. */
  const listSongs = (list: SeedList): Song[] => {
    const byName = new Map(catalogue().map((s) => [s.song, s]));
    return list.songs.flatMap((name) => {
      const song = byName.get(name);
      return song ? [song] : [];
    });
  };

  const requireHost = (me: Participant) => {
    if (me.role === "guest") throw new RoomError("not_allowed");
  };

  /**
   * A display name or singer name given now: the backend's private.clean_name and
   * name_unfit (./name-rules.ts): 1-30 characters, no controls, nothing hidden
   * (emoji joiners and variation selectors are fine), something visible. Names
   * already stored are never re-checked.
   */
  const cleanName = (raw: string): string => {
    const name = cleanNameRule(raw ?? "");
    if (nameUnfit(name)) throw new RoomError("invalid_name");
    return name;
  };

  /** Per item reaction counts for a room (see ITEM_REACTIONS_PREFIX). */
  const readItemReactions = (roomId: string): Record<string, Record<string, number>> => {
    try {
      const v = JSON.parse(storage.getItem(ITEM_REACTIONS_PREFIX + roomId) ?? "{}");
      return v && typeof v === "object" ? v : {};
    } catch {
      return {};
    }
  };

  const cleanProfile = (profile: JoinProfile): JoinProfile => {
    const displayName = cleanName(profile.displayName);
    // Same shapes the backend accepts (private.profile_error).
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/.test(profile.avatar ?? ""))
      throw new RoomError("invalid_profile");
    if (!/^(#[0-9a-f]{3,4}|#[0-9a-f]{6}|#[0-9a-f]{8}|[a-z]{3,20})$/i.test(profile.colour ?? ""))
      throw new RoomError("invalid_profile");
    return { displayName, avatar: profile.avatar, colour: profile.colour };
  };

  const upsertParticipant = (stored: StoredRoom, profile: JoinProfile): Participant => {
    const clean = cleanProfile(profile);
    const existing = stored.participants.find((p) => p.userId === deviceId);
    // The carol and midnight markers ("Everyone…", "… (midnight)") are for the
    // host and the TV only; a guest can't take them as a name.
    if ((existing?.role ?? "guest") === "guest" && isReservedName(clean.displayName)) {
      throw new RoomError(
        "invalid_name",
        "that name is kept for the host's carol and midnight songs",
      );
    }
    if (existing) {
      Object.assign(existing, clean);
      return existing;
    }
    if (stored.participants.filter((p) => p.role !== "tv").length >= PEOPLE_PER_ROOM) {
      throw new RoomError("room_full");
    }
    const participant: Participant = {
      id: `p-${uuid()}`,
      roomId: stored.room.id,
      userId: deviceId,
      role: "guest",
      ...clean,
    };
    stored.participants.push(participant);
    return participant;
  };

  const end = (stored: StoredRoom) => {
    const playing = stored.items.find((i) => i.id === stored.room.currentItemId);
    if (playing && playing.status === "playing") {
      playing.status = "done";
      playing.finishedAt = now().toISOString();
    }
    stored.room.status = "ended";
    stored.room.currentItemId = null;
    stored.room.playback = "idle";
  };

  /**
   * Finish whatever is playing and start the next queued item, if any. Like the
   * backend's start_next (0016), midnight songs are passed over unless
   * `allowMidnight`; with only midnight songs waiting the room goes idle.
   */
  const advance = (stored: StoredRoom, outcome: QueueStatus, allowMidnight = false) => {
    const t = now().toISOString();
    const playing = stored.items.find((i) => i.id === stored.room.currentItemId);
    if (playing && playing.status === "playing") {
      playing.status = outcome;
      playing.finishedAt = t;
    }
    const queued = stored.items
      .filter((i) => i.status === "queued" && (allowMidnight || i.special !== "midnight"))
      .sort((a, b) => a.position - b.position || a.createdAt.localeCompare(b.createdAt));
    // Like the backend's start_next: items this room can't play fail on the way.
    let next: StoredItem | undefined;
    for (const candidate of queued) {
      if (!stored.failedVideos.includes(candidate.song.videoId)) {
        next = candidate;
        break;
      }
      candidate.status = "failed";
      candidate.finishedAt = t;
    }
    if (next) {
      next.status = "playing";
      next.startedAt = t;
      next.firstStartedAt = t;
      stored.room.currentItemId = next.id;
      stored.room.playback = "playing";
    } else {
      stored.room.currentItemId = null;
      stored.room.playback = "idle";
    }
  };

  /**
   * Can `item` still be rated? While it plays; once done, until the song after
   * it (the next one to start) has finished; with nothing after it, for 10
   * minutes. A song that starts after those 10 minutes does not reopen it.
   * Skipped, failed, waiting and removed items: never.
   */
  const ratingOpen = (stored: StoredRoom, item: StoredItem): boolean => {
    if (item.status === "playing") return true;
    if (item.status !== "done" || !item.finishedAt) return false;
    const ended = Date.parse(item.finishedAt);
    const deadline = ended + RATING_GRACE_MS;
    const next = stored.items
      .filter((i) => i.id !== item.id && playedAt(i) !== null && Date.parse(playedAt(i)!) >= ended)
      .sort((a, b) => playedAt(a)!.localeCompare(playedAt(b)!) || a.id.localeCompare(b.id))[0];
    if (!next) return now().getTime() < deadline;
    return next.status === "playing" && Date.parse(playedAt(next)!) < deadline;
  };

  /** Times stored under `key` that are still inside the window (the backend counts its own rows). */
  const recentTimes = (key: string, windowMs: number): number[] => {
    try {
      const all = JSON.parse(storage.getItem(key) ?? "[]") as number[];
      const cutoff = now().getTime() - windowMs;
      return all.filter((t) => t > cutoff);
    } catch {
      return [];
    }
  };

  const buildSnapshot = (stored: StoredRoom): RoomSnapshot => {
    const me = requireMe(stored);
    const counts = readItemReactions(stored.room.id);
    const extras: ItemExtras = (item) => ({
      // The rule rateSong enforces, for this device.
      ratingOpen:
        me.role !== "tv" &&
        item.participantId !== me.id &&
        item.singerParticipantId !== me.id &&
        ratingOpen(stored, item),
      ...(FINISHED.includes(item.status)
        ? { reactionCounts: { ...zeroCounts(), ...(counts[item.id] ?? {}) } }
        : {}),
    });
    const history = stored.items
      .filter((i) => FINISHED.includes(i.status))
      .sort((a, b) => (b.finishedAt ?? "").localeCompare(a.finishedAt ?? ""))
      .map((i) => view(i, me.id, extras));
    return {
      room: { ...stored.room, hostKeyRotatedAt: stored.room.hostKeyRotatedAt ?? null },
      me: { ...me },
      participants: stored.participants.map((p) => ({ ...p })),
      queue: sortQueue(stored.items, me.id, extras),
      history,
    };
  };

  /** Run a write: latency, offline check, lock, read, mutate, write. */
  const mutate = async (
    code: string,
    fn: (stored: StoredRoom, me: Participant) => boolean | void,
  ) => {
    await sleep(latency);
    if (isOffline() || forcedConnection === "offline") throw new RoomError("network");
    await withLock(() => {
      const stored = requireRoom(code);
      requireLive(stored);
      const me = requireMe(stored);
      const changed = fn(stored, me);
      if (changed !== false) writeRoom(stored);
    });
  };

  const actionsFor = (code: string): RoomActions => ({
    addToQueue: async (videoId, options?: AddToQueueOptions) => {
      const itemId = `q-${uuid()}`;
      await mutate(code, (stored, me) => {
        // As the backend's add_to_queue (migration 15).
        const special = options?.special ?? null;
        if (special !== null && !["everyone", "closing_carol", "midnight"].includes(special))
          throw new RoomError("unknown", "not a special song kind");
        if (
          me.role === "guest" &&
          (options?.singerName !== undefined ||
            options?.singerParticipantId !== undefined ||
            special !== null)
        )
          throw new RoomError("not_allowed", "only the host can queue for someone else");
        if (
          (special === "everyone" || special === "closing_carol") &&
          (options?.singerName !== undefined || options?.singerParticipantId !== undefined)
        )
          throw new RoomError("not_allowed", "an everyone song has no other singer");
        let singer: Participant | null = null;
        if (options?.singerParticipantId !== undefined) {
          singer = stored.participants.find((p) => p.id === options.singerParticipantId) ?? null;
          if (!singer) throw new RoomError("not_allowed", "the singer is not in this room");
        }
        let singerName: string;
        if (special === "everyone") singerName = EVERYONE_NAME;
        else if (special === "closing_carol") singerName = CLOSING_CAROL_NAME;
        else if (options?.singerName !== undefined) singerName = cleanName(options.singerName);
        else if (singer) {
          // A guest's display name never stands in for a marker name.
          if (singer.role === "guest" && isReservedName(singer.displayName))
            throw new RoomError("invalid_name", "that name is kept for the host");
          singerName = singer.displayName;
        } else singerName = me.displayName; // stored: never re-checked
        const singerParticipantId = singer?.id ?? null;
        if (stored.room.locked && me.role === "guest") throw new RoomError("room_locked");
        if (stored.failedVideos.includes(videoId)) throw new RoomError("not_embeddable");
        const song = catalogue().find((s) => s.videoId === videoId);
        if (!song) throw new RoomError("song_not_found");
        if (isLibrarySong(song) && storage.getItem(MOCK_SCREEN_UNTRUSTED_KEY) === "1")
          throw new RoomError("tv_not_trusted");
        // Same adder, same video, same singer (case-insensitive), still waiting.
        const dup = stored.items.some(
          (i) =>
            i.participantId === me.id &&
            i.song.videoId === videoId &&
            i.singerName.toLowerCase() === singerName.toLowerCase() &&
            i.status === "queued",
        );
        if (dup) throw new RoomError("already_queued");
        const waiting = stored.items.filter((i) => i.status === "queued");
        if (
          waiting.length >= WAITING_PER_ROOM ||
          (me.role === "guest" &&
            waiting.filter((i) => i.participantId === me.id).length >= WAITING_PER_GUEST)
        ) {
          throw new RoomError("queue_full");
        }
        const last = Math.max(0, ...stored.items.map((i) => i.position));
        stored.items.push({
          id: itemId,
          roomId: stored.room.id,
          song,
          participantId: me.id,
          singerName,
          singerParticipantId,
          special,
          position: last + 1,
          status: "queued",
          createdAt: now().toISOString(),
          startedAt: null,
          finishedAt: null,
        });
      });
      return { itemId };
    },

    removeFromQueue: (itemId) =>
      mutate(code, (stored, me) => {
        const item = stored.items.find((i) => i.id === itemId);
        if (!item || FINISHED.includes(item.status)) throw new RoomError("song_not_found");
        // A guest: songs they added, or are the singer of.
        if (
          me.role === "guest" &&
          item.participantId !== me.id &&
          item.singerParticipantId !== me.id
        )
          throw new RoomError("not_allowed");
        if (item.status === "playing") {
          advance(stored, "skipped");
        } else {
          stored.items = stored.items.filter((i) => i.id !== itemId);
        }
      }),

    moveInQueue: (itemId, beforeItemId) =>
      mutate(code, (stored, me) => {
        requireHost(me);
        const queued = stored.items
          .filter((i) => i.status === "queued")
          .sort((a, b) => a.position - b.position);
        const item = queued.find((i) => i.id === itemId);
        if (!item) throw new RoomError("song_not_found");
        if (beforeItemId === itemId) return false;
        const rest = queued.filter((i) => i.id !== itemId);
        if (beforeItemId === null) {
          item.position = (rest.at(-1)?.position ?? 0) + 1;
          return;
        }
        const index = rest.findIndex((i) => i.id === beforeItemId);
        if (index === -1) throw new RoomError("song_not_found");
        const before = rest[index].position;
        const prev = index > 0 ? rest[index - 1].position : before - 2;
        item.position = (prev + before) / 2;
      }),

    setPlayback: (state) =>
      mutate(code, (stored, me) => {
        requireHost(me);
        if (!stored.room.currentItemId || stored.room.playback === state) return false;
        stored.room.playback = state;
      }),

    restartSong: () =>
      mutate(code, (stored, me) => {
        requireHost(me);
        if (!stored.room.currentItemId) return false;
        stored.room.restartNonce += 1;
        const playing = stored.items.find((i) => i.id === stored.room.currentItemId);
        if (playing) playing.startedAt = now().toISOString();
        stored.room.playback = "playing";
      }),

    skipSong: (expectedItemId?: string) =>
      mutate(code, (stored, me) => {
        requireHost(me);
        if (!stored.room.currentItemId) return false;
        // A stale "skip" (the song already changed) must not skip the next singer.
        if (expectedItemId && expectedItemId !== stored.room.currentItemId) return false;
        advance(stored, "skipped");
      }),

    setLocked: (locked) =>
      mutate(code, (stored, me) => {
        requireHost(me);
        stored.room.locked = locked;
      }),

    setTheme: (themeId) =>
      mutate(code, (stored, me) => {
        requireHost(me);
        if (!themeId.trim()) throw new RoomError("unknown", "theme id required");
        stored.room.themeId = themeId;
      }),

    openRoom: () =>
      mutate(code, (stored, me) => {
        requireHost(me);
        if (stored.room.status !== "lobby") return false;
        stored.room.status = "open";
      }),

    removeParticipant: (participantId) =>
      mutate(code, (stored, me) => {
        requireHost(me);
        const target = stored.participants.find((p) => p.id === participantId);
        if (!target) return false; // already removed, or never here: no-op
        if (target.role === "tv") throw new RoomError("not_allowed", "the tv can't be removed");
        if (target.role === "host" && me.role !== "tv")
          throw new RoomError("not_allowed", "only the TV can remove a host");
        const t = now().toISOString();
        // Their waiting songs go, and those queued for them; a playing one stays.
        for (const item of stored.items) {
          if (
            (item.participantId === target.id || item.singerParticipantId === target.id) &&
            item.status === "queued"
          ) {
            item.status = "removed";
            item.finishedAt = t;
          }
        }
        stored.participants = stored.participants.filter((p) => p.id !== target.id);
        stored.removedDevices = [...(stored.removedDevices ?? []), target.userId];
        if (target.role === "host") {
          // A removed host still knows the key: rotate it, as demoteHost does.
          stored.hostKey = randomHex(16);
          stored.room.hostKeyRotatedAt = now().toISOString();
        }
      }),

    rotateHostKey: async () => {
      const hostKey = randomHex(16);
      await mutate(code, (stored, me) => {
        requireHost(me);
        stored.hostKey = hostKey;
        stored.room.hostKeyRotatedAt = now().toISOString();
      });
      return { hostKey };
    },

    getHostKey: async () => {
      let hostKey = "";
      await mutate(code, (stored, me) => {
        if (me.role !== "tv") throw new RoomError("not_allowed");
        hostKey = stored.hostKey;
        return false;
      });
      return { hostKey };
    },

    demoteHost: (participantId) =>
      mutate(code, (stored, me) => {
        requireHost(me);
        const target = stored.participants.find((p) => p.id === participantId);
        if (!target || target.role === "guest") return false; // no-op
        if (target.role === "tv") throw new RoomError("not_allowed", "the tv can't be demoted");
        if (me.role === "host" && target.id !== me.id)
          throw new RoomError("not_allowed", "only the TV can demote another host");
        const hosts = stored.participants.filter((p) => p.role === "host");
        if (me.role === "host" && hosts.length <= 1)
          throw new RoomError("not_allowed", "the last host can't step down; the TV can");
        target.role = "guest";
        stored.hostKey = randomHex(16); // the key they knew no longer makes them host
        stored.room.hostKeyRotatedAt = now().toISOString();
      }),
    reportSong: (videoId, reason, note) =>
      mutate(code, (stored) => {
        if (!(REPORT_REASONS as readonly string[]).includes(reason))
          throw new RoomError("unknown", "not a report reason");
        if (note !== undefined && note !== null && typeof note !== "string")
          throw new RoomError("unknown", "note must be text");
        const cleanNote = (note ?? "").trim() || null;
        // The backend's rule: at most 200 characters; no control characters other
        // than tab and line breaks, no soft hyphen, zero-width or bidi controls, BOM.
        if (
          cleanNote &&
          ([...cleanNote].length > MAX_NOTE ||
            /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\xad\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/.test(
              cleanNote,
            ))
        )
          throw new RoomError(
            "unknown",
            "note must be at most 200 characters, without control characters",
          );
        if (!catalogue().some((song) => song.videoId === videoId))
          throw new RoomError("song_not_found");
        const reports = readReports();
        const t = now().toISOString();
        const mine = reports.find((r) => r.videoId === videoId && r.deviceId === deviceId);
        if (mine) {
          // Again: replace the reason and note.
          Object.assign(mine, {
            // A dismissed or actioned report opens again only for a new reason.
            state: mine.reason === reason ? mine.state : "open",
            reason,
            note: cleanNote,
            roomId: stored.room.id,
            updatedAt: t,
          });
        } else {
          const dayAgo = now().getTime() - 86_400_000;
          const today = reports.filter(
            (r) => r.deviceId === deviceId && Date.parse(r.createdAt) > dayAgo,
          );
          if (today.length >= REPORTS_PER_DAY) throw new RoomError("too_many_reports");
          reports.push({
            videoId,
            deviceId,
            roomId: stored.room.id,
            reason,
            note: cleanNote,
            state: "open",
            createdAt: t,
            updatedAt: t,
          });
        }
        storage.setItem(REPORTS_KEY, JSON.stringify(reports));
        return false; // a report never changes the room or the song
      }),
    react: async (emoji) => {
      let reaction = null as Reaction | null; // set inside the lock
      await mutate(code, (stored, me) => {
        if (!(REACTION_EMOJI as readonly string[]).includes(emoji))
          throw new RoomError("unknown", "not a reaction emoji");
        if (stored.room.status !== "open")
          throw new RoomError("not_allowed", "open the room first");
        const recent = recentTimes(REACTIONS_PREFIX + me.id, REACTION_WINDOW_MS);
        if (recent.length >= REACTION_BURST) throw new RoomError("too_fast");
        const roomKey = ROOM_REACTIONS_PREFIX + stored.room.id;
        const roomRecent = recentTimes(roomKey, 1_000);
        if (roomRecent.length >= ROOM_REACTIONS_PER_SECOND)
          throw new RoomError("too_fast", "the room is reacting too fast");
        const t = now();
        storage.setItem(REACTIONS_PREFIX + me.id, JSON.stringify([...recent, t.getTime()]));
        storage.setItem(roomKey, JSON.stringify([...roomRecent, t.getTime()]));
        const current = stored.room.currentItemId;
        if (current) {
          const all = readItemReactions(stored.room.id);
          const mine = (all[current] ??= {});
          mine[emoji] = (mine[emoji] ?? 0) + 1;
          storage.setItem(ITEM_REACTIONS_PREFIX + stored.room.id, JSON.stringify(all));
        }
        reaction = {
          id: `r-${uuid()}`,
          participantId: me.id,
          emoji,
          itemId: stored.room.currentItemId,
          createdAt: t.toISOString(),
        };
        return false; // nothing in the room changed
      });
      if (reaction) announce({ type: "reaction", code, reaction });
    },

    rateSong: (itemId, score) =>
      mutate(code, (stored, me) => {
        if (!Number.isInteger(score) || score < 1 || score > 5)
          throw new RoomError("unknown", "score must be 1 to 5");
        if (me.role === "tv") throw new RoomError("rating_closed", "the tv does not rate");
        const item = stored.items.find((i) => i.id === itemId);
        if (!item) throw new RoomError("rating_closed", "no such song in this room");
        if (item.participantId === me.id || item.singerParticipantId === me.id)
          throw new RoomError("rating_closed", "your own song");
        if (!ratingOpen(stored, item)) throw new RoomError("rating_closed");
        const ratings = (item.ratings ??= {});
        if (ratings[me.id] === score) return false; // nothing changes, nothing counted
        const changes = recentTimes(RATINGS_PREFIX + me.id, RATING_WINDOW_MS);
        if (changes.length >= RATING_BURST) throw new RoomError("too_fast");
        storage.setItem(RATINGS_PREFIX + me.id, JSON.stringify([...changes, now().getTime()]));
        ratings[me.id] = score; // rating again replaces it
      }),
    endRoom: () =>
      mutate(code, (stored, me) => {
        requireHost(me);
        end(stored);
      }),

    getMedia: async (itemId): Promise<MediaUrls> => {
      await sleep(latency);
      if (isOffline() || forcedConnection === "offline") throw new RoomError("network");
      const song = await withLock(() => {
        const stored = requireRoom(code);
        requireLive(stored);
        const me = requireMe(stored);
        if (me.role !== "tv") throw new RoomError("not_allowed", "only the room's TV loads media");
        if (storage.getItem(MOCK_SCREEN_UNTRUSTED_KEY) === "1")
          throw new RoomError("tv_not_trusted");
        const item = stored.items.find((i) => i.id === itemId);
        if (!item || item.id !== stored.room.currentItemId || item.status !== "playing")
          throw new RoomError("song_not_found", "not the song playing now");
        if (!isLibrarySong(item.song)) throw new RoomError("song_not_found", "not a library song");
        return item.song;
      });
      let failure = mediaFailure(song.videoId);
      if (failure === "unavailable") throw new RoomError("media_unavailable");
      if (failure?.endsWith("-once")) {
        const first = !brokenOnce.has(itemId);
        brokenOnce.add(itemId);
        failure = first ? (failure.slice(0, -"-once".length) as MockMediaFailure) : null;
      }
      const good = mediaBlobs(song);
      const breakAudio = failure === "broken" || failure === "broken-audio";
      const breakCdg = failure === "broken" || failure === "broken-cdg";
      const blobs: [Blob, Blob] = [
        breakAudio ? new Blob(["not audio"], { type: "audio/mpeg" }) : good[0],
        breakCdg ? new Blob([]) : good[1],
      ];
      const [audioUrl, cdgUrl] = issueMedia(itemId, blobs);
      return {
        audioUrl,
        cdgUrl,
        expiresAt: new Date(now().getTime() + MEDIA_TTL_MS).toISOString(),
      };
    },

    advanceQueue: (expectedItemId, outcome: AdvanceOutcome, options) =>
      mutate(code, (stored, me) => {
        if (me.role !== "tv") throw new RoomError("not_allowed");
        if (stored.room.status !== "open")
          throw new RoomError("not_allowed", "open the room first");
        if (stored.room.currentItemId !== expectedItemId) return false; // stale: no-op
        if (outcome === "failed" && expectedItemId) {
          const item = stored.items.find((i) => i.id === expectedItemId);
          if (item && !stored.failedVideos.includes(item.song.videoId)) {
            stored.failedVideos.push(item.song.videoId); // the backend files a failure report
          }
        }
        advance(stored, outcome, options?.allowMidnightSong === true);
      }),
  });

  const newCode = (): string => {
    const wanted = storage.getItem(NEXT_CODE_KEY);
    if (wanted) {
      storage.removeItem(NEXT_CODE_KEY);
      const existing = readRoom(wanted);
      if (/^[A-Z]{4}$/.test(wanted) && (!existing || existing.room.status === "ended"))
        return wanted;
    }
    for (let attempt = 0; attempt < 200; attempt++) {
      let code = "";
      for (let i = 0; i < 4; i++) code += CODE_LETTERS[Math.floor(random() * CODE_LETTERS.length)];
      const existing = readRoom(code);
      if (!existing || existing.room.status === "ended") return code;
    }
    throw new RoomError("unknown", "no free room code");
  };

  const client = {
    deviceId,

    setConnection(state: ConnectionState | null) {
      forcedConnection = state;
      connectionListeners.forEach((fn) => fn(state));
    },

    async createRoom(themeId: string): Promise<CreatedRoom> {
      await sleep(latency);
      if (isOffline()) throw new RoomError("network");
      return withLock(() => {
        const mine = allRooms().filter((r) => r.createdBy === deviceId);
        const dayAgo = now().getTime() - 86_400_000;
        if (mine.filter((r) => Date.parse(r.createdAt) > dayAgo).length >= ROOMS_PER_DAY) {
          throw new RoomError("too_many_rooms");
        }
        // A screen runs one party at a time: starting a new one ends its others.
        for (const old of mine) {
          if (old.room.status === "ended") continue;
          end(old);
          writeRoom(old);
        }
        const code = newCode();
        const hostKey = randomHex(16); // 128 bits, like the backend
        const roomId = `r-${uuid()}`;
        const stored: StoredRoom = {
          room: {
            id: roomId,
            code,
            themeId,
            status: "lobby",
            locked: false,
            currentItemId: null,
            playback: "idle",
            restartNonce: 0,
            hostKeyRotatedAt: null,
          },
          hostKey,
          createdBy: deviceId,
          createdAt: now().toISOString(),
          failedVideos: [],
          participants: [
            {
              id: `p-${uuid()}`,
              roomId,
              userId: deviceId,
              displayName: "TV",
              avatar: "tv",
              colour: "#ffffff",
              role: "tv",
            },
          ],
          items: [],
          updatedAt: now().toISOString(),
        };
        writeRoom(stored);
        return { code, hostKey };
      });
    },

    async joinRoom(code: string, profile: JoinProfile) {
      await sleep(latency);
      if (isOffline()) throw new RoomError("network");
      await withLock(() => {
        requireAttemptsLeft();
        const stored = countingMisses(() => {
          const found = requireRoom(code);
          requireLive(found);
          return found;
        });
        if (isRemoved(stored)) throw new RoomError("removed");
        upsertParticipant(stored, profile);
        writeRoom(stored);
      });
    },

    async claimHost(code: string, hostKey: string, profile: JoinProfile) {
      await sleep(latency);
      if (isOffline()) throw new RoomError("network");
      await withLock(() => {
        requireAttemptsLeft();
        const stored = countingMisses(() => {
          const found = requireRoom(code);
          requireLive(found);
          if (isRemoved(found)) throw new RoomError("removed"); // not a miss
          if (hostKey !== found.hostKey) throw new RoomError("bad_host_key");
          return found;
        });
        const me = upsertParticipant(stored, profile);
        if (me.role === "guest") me.role = "host";
        writeRoom(stored);
      });
    },

    async claimTv(code: string, hostKey: string) {
      await sleep(latency);
      if (isOffline()) throw new RoomError("network");
      await withLock(() => {
        requireAttemptsLeft();
        const stored = countingMisses(() => {
          const found = requireRoom(code);
          requireLive(found);
          if (isRemoved(found)) throw new RoomError("removed"); // not a miss
          if (hostKey !== found.hostKey) throw new RoomError("bad_host_key");
          return found;
        });
        for (const p of stored.participants) {
          if (p.role === "tv" && p.userId !== deviceId) p.role = "guest";
        }
        const me = stored.participants.find((p) => p.userId === deviceId);
        if (me) me.role = "tv";
        else
          stored.participants.push({
            id: `p-${uuid()}`,
            roomId: stored.room.id,
            userId: deviceId,
            displayName: "TV",
            avatar: "tv",
            colour: "#ffffff",
            role: "tv",
          });
        writeRoom(stored);
      });
    },

    async getMembership(code: string): Promise<Participant | null> {
      // Like the real client: an unknown code is simply "not a member".
      const stored = readRoom(normaliseCode(code));
      if (!stored) return null;
      if (isRemoved(stored)) throw new RoomError("removed");
      const me = stored.participants.find((p) => p.userId === deviceId);
      return me ? { ...me } : null;
    },

    open(code: string, listener: RoomListener): RoomSubscription {
      const roomCode = normaliseCode(code);
      let closed = false;
      let last = "";
      let state: ConnectionState = "connecting";
      // BroadcastChannel plus the in-process bus can deliver one reaction twice.
      const seenReactions = new Set<string>();

      const setState = (next: ConnectionState) => {
        if (closed || next === state) return;
        state = next;
        listener.onConnection(next);
      };

      const refresh = () => {
        if (closed) return;
        const stored = readRoom(roomCode);
        if (!stored) {
          closed = true;
          listener.onError(new RoomError("room_not_found"));
          return;
        }
        let snapshot: RoomSnapshot;
        try {
          snapshot = buildSnapshot(stored);
        } catch (error) {
          closed = true;
          listener.onError(error as RoomError);
          return;
        }
        const key = JSON.stringify(snapshot);
        if (key !== last) {
          last = key;
          listener.onSnapshot(snapshot);
        }
        // Like the real client: an ended room is not an error. Its final
        // snapshot (for the recap) has been delivered; the stream goes quiet.
        if (stored.room.status === "ended") closed = true;
      };

      const onMessage = (msg: Message) => {
        if (msg.type === "room" && msg.code === roomCode && state !== "offline") refresh();
        if (msg.type === "reaction" && msg.code === roomCode && !closed && state !== "offline") {
          if (seenReactions.has(msg.reaction.id)) return;
          seenReactions.add(msg.reaction.id);
          if (seenReactions.size > 500) seenReactions.delete(seenReactions.values().next().value!);
          listener.onReaction?.({ ...msg.reaction });
        }
      };

      let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
      const goOnline = () => {
        setState("reconnecting");
        clearTimeout(reconnectTimer);
        reconnectTimer = setTimeout(() => {
          if (isOffline() || forcedConnection) return;
          refresh();
          setState("live");
        }, 600);
      };
      const goOffline = () => setState("offline");
      const onForced = (forced: ConnectionState | null) => {
        if (forced) setState(forced);
        else goOnline();
      };
      const onVisible = () => {
        if (document.visibilityState === "visible") refresh();
      };

      subscribers.add(onMessage);
      connectionListeners.add(onForced);
      if (typeof window !== "undefined") {
        window.addEventListener("online", goOnline);
        window.addEventListener("offline", goOffline);
        document.addEventListener("visibilitychange", onVisible);
      }

      // Async like a real fetch, so callers can attach state before the first snapshot.
      const start = setTimeout(() => {
        if (closed) return;
        if (isOffline()) {
          setState("offline");
          return;
        }
        refresh();
        if (!closed) setState(forcedConnection ?? "live");
      }, 0);

      return {
        actions: actionsFor(roomCode),
        close() {
          closed = true;
          clearTimeout(start);
          clearTimeout(reconnectTimer);
          subscribers.delete(onMessage);
          connectionListeners.delete(onForced);
          if (typeof window !== "undefined") {
            window.removeEventListener("online", goOnline);
            window.removeEventListener("offline", goOffline);
            document.removeEventListener("visibilitychange", onVisible);
          }
        },
      };
    },

    async peekRoom(code: string): Promise<RoomPreview | null> {
      await sleep(latency);
      if (isOffline()) throw new RoomError("network");
      return withLock(() => {
        requireAttemptsLeft();
        const stored = readRoom(normaliseCode(code));
        if (!stored) {
          recordMiss();
          return null;
        }
        const { room } = stored;
        return { code: room.code, themeId: room.themeId, status: room.status, locked: room.locked };
      });
    },

    async getSongs(videoIds: string[]): Promise<Song[]> {
      await sleep(latency);
      const inLiveRoom = allRooms().some(
        (r) => r.room.status !== "ended" && r.participants.some((p) => p.userId === deviceId),
      );
      if (!inLiveRoom) throw new RoomError("not_joined");
      const byId = new Map(catalogue().map((s) => [s.videoId, s]));
      return videoIds.flatMap((id) => {
        const song = byId.get(id);
        return song ? [song] : [];
      });
    },

    async getSongLists(): Promise<SongList[]> {
      await sleep(latency);
      const { room } = myLiveRoom();
      const lists = SEED_LISTS.filter((l) => l.published)
        .map((l, position) => ({ list: l, position, count: listSongs(l).length }))
        .filter((l) => l.count > 0);
      // The room's theme first, then the curator's order.
      lists.sort(
        (a, b) =>
          Number(b.list.themeId === room.themeId) - Number(a.list.themeId === room.themeId) ||
          a.position - b.position,
      );
      return lists.map(({ list, count }) => ({
        id: list.id,
        title: list.title,
        description: list.description,
        themeId: list.themeId,
        songCount: count,
      }));
    },

    async getSongList(listId: string): Promise<Song[]> {
      await sleep(latency);
      myLiveRoom();
      const list = SEED_LISTS.find((l) => l.id === listId && l.published);
      return list ? listSongs(list) : [];
    },

    async searchCatalogue(query: string, options?: SearchOptions): Promise<Song[]> {
      // As search_catalogue: only songs of 60-900 s (or unknown length) are listed.
      return searchSongs(
        catalogue().filter((s) => listedBySearch(s.durationSeconds)),
        query,
        options,
      );
    },

    async searchYouTube(query: string, options?: SearchOptions): Promise<Song[]> {
      await sleep(youtubeDelay);
      if (isOffline()) throw new RoomError("network");
      // Test switches for the error states.
      if (query.includes("!quota")) throw new RoomError("quota_exhausted");
      if (query.includes("!down")) throw new RoomError("youtube_unavailable");
      // A server with no YouTube key (the phone then stops offering the button).
      if (query.includes("!nokey"))
        throw new RoomError("youtube_unavailable", YOUTUBE_SEARCH_NOT_SET_UP);
      const pool = MOCK_YOUTUBE_RESULTS;
      const matching = searchSongs(pool, query, options);
      const results = (matching.length > 0 ? matching : pool).slice(0, 3);
      saveExtras(results);
      return results;
    },

    async resolveLink(urlOrId: string): Promise<Song> {
      await sleep(latency);
      const videoId = parseYouTubeId(urlOrId);
      if (!videoId) throw new RoomError("song_not_found", "not a YouTube link");
      const known = [...MOCK_CATALOGUE, ...MOCK_YOUTUBE_RESULTS, ...readExtras()].find(
        (s) => s.videoId === videoId,
      );
      if (known) {
        saveExtras([known]);
        return known;
      }
      if (isOffline()) throw new RoomError("network");
      const found = await lookupVideo(videoId);
      if (found === "blocked") throw new RoomError("not_embeddable");
      if (!found) throw new RoomError("song_not_found");
      const cleaned = found.title
        .replace(/\s*[([]?\b(karaoke|instrumental|lyrics?)\b[^)\]]*[)\]]?/gi, " ")
        .trim();
      const [artist, song] = cleaned.includes(" - ") ? cleaned.split(" - ", 2) : [null, cleaned];
      const resolved: Song = {
        videoId,
        song: (song || found.title).trim(),
        artist: artist?.trim() || null,
        versionTags: [],
        rawTitle: found.title,
        channelId: null,
        channelTitle: found.channelTitle,
        durationSeconds: null,
        language: /[฀-๿]/.test(found.title) ? "th" : "en",
        thumbnailUrl: `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
        source: "link",
        starredChannel: false,
      };
      saveExtras([resolved]);
      return resolved;
    },
  };

  return client;
}

/** Exposed for tests that want a clean slate. */
/** Every song report saved by the mock (tests; the admin area would read these). */
export function readMockSongReports(storage: Storage): MockSongReport[] {
  try {
    return JSON.parse(storage.getItem(REPORTS_KEY) ?? "[]") as MockSongReport[];
  } catch {
    return [];
  }
}

/** Make a library song's media fail in the mock (`"*"`: every library song); null clears it. */
export function setMockMediaFailure(
  storage: Storage,
  videoId: string,
  failure: MockMediaFailure | null,
) {
  let map: Record<string, MockMediaFailure> = {};
  try {
    map = JSON.parse(storage.getItem(MOCK_MEDIA_FAIL_KEY) ?? "{}") as Record<
      string,
      MockMediaFailure
    >;
  } catch {
    map = {};
  }
  if (failure) map[videoId] = failure;
  else delete map[videoId];
  storage.setItem(MOCK_MEDIA_FAIL_KEY, JSON.stringify(map));
}

export function clearMockStorage(storage: Storage) {
  const keys: string[] = [];
  for (let i = 0; i < storage.length; i++) {
    const key = storage.key(i);
    if (key?.startsWith("encore:mock:")) keys.push(key);
  }
  keys.forEach((k) => storage.removeItem(k));
}
