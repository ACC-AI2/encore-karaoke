/**
 * The room contract. UI code depends on these types and on `RoomClient` only;
 * it never imports Supabase. Two implementations exist: a mock (in-browser,
 * for building and testing screens) and the Supabase one (RPCs + Realtime).
 *
 * Change it deliberately, not ad hoc: both the frontend and the backend
 * build against it. See docs/ARCHITECTURE.md.
 */

export type Role = "tv" | "host" | "guest";
export type RoomStatus = "lobby" | "open" | "ended";
export type Playback = "idle" | "playing" | "paused";
/** `removed` items are never in a snapshot; the status exists so removal is an update, which Realtime can deliver. */
export type QueueStatus = "queued" | "playing" | "done" | "skipped" | "failed" | "removed";
export type Language = "en" | "th" | "id" | "other";
/** `library`: one of the household's own MP3+CDG files, played by the built-in CDG player. */
export type SongSource = "sync" | "search" | "link" | "manual" | "library";

/** A karaoke video from the catalogue (the `songs` view). */
export interface Song {
  /** Catalogue id: a YouTube video id, or `file:…` for a library (MP3+CDG) song. See `ids.ts`. */
  videoId: string;
  /** Parsed song name; falls back to the cleaned raw title. Show this. */
  song: string;
  artist: string | null;
  /** e.g. "Lower Key", "Duet". Never includes plain "Karaoke". */
  versionTags: string[];
  rawTitle: string;
  channelId: string | null;
  channelTitle: string | null;
  durationSeconds: number | null;
  language: Language | null;
  thumbnailUrl: string | null;
  source: SongSource;
  /** True when the channel is starred by the household. */
  starredChannel: boolean;
}

export interface Room {
  id: string;
  /** Four letters, upper case. */
  code: string;
  themeId: string;
  status: RoomStatus;
  /** When locked, guests cannot add songs. */
  locked: boolean;
  currentItemId: string | null;
  playback: Playback;
  /** Bumped by "restart"; the TV seeks to 0 when it changes. */
  restartNonce: number;
  /**
   * When the host key last changed (a rotation or a demotion); null if never. The
   * TV calls getHostKey() again when this changes, so the join QR stays right.
   */
  hostKeyRotatedAt: string | null;
}

export interface Participant {
  id: string;
  roomId: string;
  /** Device identity (Supabase anonymous user id). */
  userId: string;
  displayName: string;
  /** Avatar key from the active theme's avatar set. */
  avatar: string;
  /** CSS colour; also used by lighting cues later. */
  colour: string;
  role: Role;
}

export interface QueueItem {
  id: string;
  roomId: string;
  song: Song;
  /** Who added it. */
  participantId: string;
  singerName: string;
  /** Sort key, ascending. Not contiguous. */
  position: number;
  status: QueueStatus;
  createdAt: string;
  /** When it began playing (server time); null until then. For wait estimates on phones; pauses are not accounted for. */
  startedAt: string | null;
  /** Crowd score: the mean of the room's 1-5 ratings, one decimal; null until someone rates. */
  crowdScore: number | null;
  ratingCount: number;
  /** This device's own rating of the item, if it gave one. */
  myRating: number | null;
  /** When it stopped playing (done, skipped or failed); null until then. */
  finishedAt: string | null;
  /**
   * Whether this device may rate it now (the server's rule, for this caller):
   * false for the tv, for the device that added it and for its singer.
   */
  ratingOpen: boolean;
  /**
   * The participant singing it, when a host or the tv queued it for someone in
   * the room; null for a name typed in, or a guest's own song (then the adder
   * sings). The singer may remove the item, can't rate it, and gets "your turn".
   */
  singerParticipantId: string | null;
  /** Finished items only: how many of each reaction were sent while it played. */
  reactionCounts?: Record<ReactionEmoji, number>;
  /**
   * What the host or TV queued it as (AddToQueueOptions.special), stamped by the
   * server when it was added; null for every other song. The only thing that
   * makes an item the everyone song, the closing carol or the midnight song:
   * never work it out from a name.
   */
  special: QueueSpecial | null;
}

/** The songs the TV treats specially. */
export type QueueSpecial = "everyone" | "closing_carol" | "midnight";

/** Short-lived URLs for one library song: the MP3, and the CDG lyric graphics. */
export interface MediaUrls {
  audioUrl: string;
  cdgUrl: string;
  /** ISO time after which the URLs are refused. */
  expiresAt: string;
}

/** The fixed set of reactions a phone can send. Anything else is refused. */
export const REACTION_EMOJI = ["👏", "🔥", "😍", "😂", "🎉", "🙌"] as const;
export type ReactionEmoji = (typeof REACTION_EMOJI)[number];

/** One tap on a phone. Transient: delivered as an event, never part of a snapshot. */
export interface Reaction {
  id: string;
  participantId: string;
  emoji: ReactionEmoji;
  /** The song playing when it was sent, if any. */
  itemId: string | null;
  createdAt: string;
}

/** Why someone says a video is bad. The admin reviews reports; a report never changes the library by itself. */
export const REPORT_REASONS = [
  "wrong_song", // not the song its title says
  "advert", // an advert or promo instead of, or wrapped around, the song
  "wont_play", // didn't load or stopped
  "bad_quality", // sound or lyrics unusable, out of sync
  "not_karaoke", // original vocals, no lyrics on screen
  "other",
] as const;
export type ReportReason = (typeof REPORT_REASONS)[number];

/** What anyone holding a room code may see before joining. */
export interface RoomPreview {
  code: string;
  themeId: string;
  status: RoomStatus;
  locked: boolean;
}

/** Everything a screen needs to draw a room. Replaced whole on every change. */
export interface RoomSnapshot {
  room: Room;
  /** This device's participant row. */
  me: Participant;
  participants: Participant[];
  /** The playing item (if any) first, then queued items in order. */
  queue: QueueItem[];
  /** Finished items (done, skipped, failed), most recent first. */
  history: QueueItem[];
}

export type ConnectionState = "connecting" | "live" | "reconnecting" | "offline";

export type RoomErrorCode =
  | "not_configured" // no backend available
  | "room_not_found"
  | "room_ended"
  | "room_locked"
  | "room_full" // too many people in the room
  | "queue_full" // this guest, or the room, has too many songs waiting
  | "not_joined"
  | "removed" // the host removed this device from the room; it cannot rejoin
  | "not_allowed" // role lacks permission
  | "bad_host_key"
  | "too_many_attempts" // wrong codes or keys too often; wait a few minutes
  | "too_many_rooms" // this device has created too many rooms
  | "invalid_name"
  | "invalid_profile" // bad avatar or colour
  | "song_not_found"
  | "not_embeddable"
  | "media_unavailable" // a library song's file is missing, or can't be reached from this network
  | "tv_not_trusted" // this room's screen isn't allowed to play library songs (Admin → Files)
  | "already_queued" // same singer, same video, still waiting
  | "too_fast" // reactions are limited to a few a second per phone
  | "rating_closed" // the item can no longer be rated, or it is your own song
  | "too_many_reports" // this device has reported too many videos today
  | "quota_exhausted" // YouTube fallback unavailable today
  | "youtube_unavailable" // no API key, or YouTube failed
  | "network"
  | "unknown";

export class RoomError extends Error {
  constructor(
    public readonly code: RoomErrorCode,
    message?: string,
  ) {
    super(message ?? code);
    this.name = "RoomError";
  }
}

export interface JoinProfile {
  displayName: string;
  avatar: string;
  colour: string;
}

/** A curated song list (made in the admin area). Only published lists reach clients. */
export interface SongList {
  id: string;
  title: string;
  description: string | null;
  /** When set, the list is featured first in rooms wearing this theme. */
  themeId: string | null;
  /** Playable songs only. */
  songCount: number;
}

export interface AddToQueueOptions {
  /**
   * Host and tv only: queue the song for someone else ("Grandma"). Shown as
   * the singer; the item still belongs to the host's participant. Guests
   * passing this are refused with `not_allowed`.
   */
  singerName?: string;
  /**
   * Host and tv only: queue the song for a participant of this room (not
   * removed; `not_allowed` otherwise). Their display name is the singer name
   * unless `singerName` is given too.
   */
  singerParticipantId?: string;
  /**
   * Host and tv only (`not_allowed` for guests): queue it as a special song.
   * "everyone" and "closing_carol": the server names the singer ("Everyone",
   * "Everyone, last song"), so neither singer option may be given
   * (`not_allowed`). "midnight": the singer is the one given (singerName or
   * singerParticipantId, else the adder); the server adds nothing to the name.
   */
  special?: QueueSpecial;
}

export interface SearchOptions {
  language?: Language | "any";
  limit?: number;
}

/** How a song finished on the TV. */
export type AdvanceOutcome = "done" | "failed";

export interface AdvanceOptions {
  /**
   * The midnight song may be the one that starts. The TV sets it by
   * `midnightSongAllowed` (src/themes/midnight.ts); skipSong never does.
   */
  allowMidnightSong?: boolean;
}

/** Actions on a room this device has joined. All reject with `RoomError`. */
export interface RoomActions {
  // Anyone
  /** Resolves with the new item's id. */
  addToQueue(videoId: string, options?: AddToQueueOptions): Promise<{ itemId: string }>;
  /** Guests: items they added or are the singer of. Host and tv: any item. */
  removeFromQueue(itemId: string): Promise<void>;
  /**
   * Tell the curator a video is bad. One report per device per video;
   * reporting again replaces the reason and note. `note` is optional, at
   * most 200 characters. Capped per device per day (`too_many_reports`).
   * The video must be in the catalogue (`song_not_found`).
   */
  reportSong(videoId: string, reason: ReportReason, note?: string): Promise<void>;
  /** Send a reaction to the TV. Rate limited per device (`too_fast`); refused in the lobby or an ended room. */
  react(emoji: ReactionEmoji): Promise<void>;
  /**
   * Rate a song 1-5, once per device per item; rating again replaces it. Open
   * while the item is playing and until the song after it has finished
   * (`rating_closed` otherwise). The device that added the song, its singer,
   * and the tv cannot rate it (`rating_closed`). Skipped and failed songs are
   * not rated. `QueueItem.ratingOpen` says the same for this device.
   */
  rateSong(itemId: string, score: 1 | 2 | 3 | 4 | 5): Promise<void>;

  // Host and tv
  /** Place `itemId` directly before `beforeItemId`, or last when null. */
  moveInQueue(itemId: string, beforeItemId: string | null): Promise<void>;
  setPlayback(state: "playing" | "paused"): Promise<void>;
  restartSong(): Promise<void>;
  /**
   * Pass the item the host sees as playing, so two hosts tapping skip at
   * once skip one song, not two. A no-op when it is no longer current.
   */
  skipSong(expectedItemId?: string): Promise<void>;
  setLocked(locked: boolean): Promise<void>;
  setTheme(themeId: string): Promise<void>;
  /** lobby -> open. */
  openRoom(): Promise<void>;
  endRoom(): Promise<void>;
  /**
   * Remove someone from the room: their waiting songs go, and so do the
   * waiting songs queued for them (singerParticipantId); that device can't
   * rejoin this room (`removed`). Hosts and the tv remove guests; only the tv
   * removes a host; nobody removes the tv (`not_allowed`).
   */
  removeParticipant(participantId: string): Promise<void>;
  /**
   * A new host key; the old one is refused from then on (`bad_host_key`).
   * Hosts already in the room stay hosts. The tv can always do this.
   */
  rotateHostKey(): Promise<{ hostKey: string }>;
  /**
   * Make a host a guest again; the host key rotates so the old key can't make
   * them host again. The tv can demote any host. A host can only step down
   * themselves (another host: `not_allowed`), and not as the last host
   * (`not_allowed`: the tv can). The tv can't be demoted (`not_allowed`); a
   * guest or unknown participant is a no-op.
   */
  demoteHost(participantId: string): Promise<void>;

  // Tv only
  /** The room's current host key (for the join QR); read again when Room.hostKeyRotatedAt changes. */
  getHostKey(): Promise<{ hostKey: string }>;

  // Tv only
  /**
   * Finish `expectedItemId` and start the next queued item. A no-op when
   * `expectedItemId` is no longer current, so repeated calls are safe.
   * Pass null to start playback from an idle room.
   *
   * The midnight song (`special: "midnight"`) is passed over unless
   * `options.allowMidnightSong`: the next other song starts instead, and with
   * only midnight songs waiting the room goes idle (no error; they stay queued).
   */
  advanceQueue(
    expectedItemId: string | null,
    outcome: AdvanceOutcome,
    options?: AdvanceOptions,
  ): Promise<void>;
  /**
   * Where the TV loads a library song from. Only for the room's TV and only for
   * the item playing now (`not_allowed`, `song_not_found`), on a screen the household
   * allowed (`tv_not_trusted`); `media_unavailable` when the file is missing or this
   * network may not fetch it. The URLs are
   * short-lived: ask again after `expiresAt` or when a load fails.
   */
  getMedia(itemId: string): Promise<MediaUrls>;
}

export interface RoomSubscription {
  actions: RoomActions;
  /** Stop listening. Does not leave the room. */
  close(): void;
}

export interface RoomListener {
  onSnapshot(snapshot: RoomSnapshot): void;
  onConnection(state: ConnectionState): void;
  /** Reactions as they arrive, including this device's own. Not replayed after a reconnect. */
  onReaction?(reaction: Reaction): void;
  /** Fatal for this subscription, e.g. the room ended or was not joined. */
  onError(error: RoomError): void;
}

export interface CreatedRoom {
  code: string;
  /** Shown once as the host QR on the TV. The creating device keeps it. */
  hostKey: string;
}

export interface RoomClient {
  /** The creating device becomes the room's `tv`. */
  createRoom(themeId: string): Promise<CreatedRoom>;
  /** Idempotent per device: rejoining updates the profile and keeps the role. */
  joinRoom(code: string, profile: JoinProfile): Promise<void>;
  /** Join (if needed) and upgrade this device to host. */
  claimHost(code: string, hostKey: string, profile: JoinProfile): Promise<void>;
  /**
   * Make this device the room's TV, using the host key. For a TV whose
   * browser lost its identity (some clear storage on power-off): a host
   * phone shows a re-pair link, /tv/CODE?key=... The old TV device becomes a guest.
   */
  claimTv(code: string, hostKey: string): Promise<void>;
  /**
   * Has this device already joined `code`? Lets /room and /host redirect to
   * /join instead of failing. Resolves null when not joined.
   */
  getMembership(code: string): Promise<Participant | null>;
  /**
   * Fetch a snapshot, then stream changes. The implementation refetches on
   * reconnect and on tab focus; the listener always gets a full snapshot.
   */
  open(code: string, listener: RoomListener): RoomSubscription;

  /**
   * Look at a room before joining, so the join screen can wear its theme and
   * reject a wrong code early. Resolves null for an unknown code. Wrong codes
   * count towards `too_many_attempts`.
   */
  peekRoom(code: string): Promise<RoomPreview | null>;

  /** Catalogue songs by video id, in the order given; unknown or unplayable ids are left out. Needs a joined live room. */
  getSongs(videoIds: string[]): Promise<Song[]>;
  /** Published curated lists, the room's theme first. Needs a joined live room. */
  getSongLists(): Promise<SongList[]>;
  /** The playable songs of one list, in the curator's order. Needs a joined live room. */
  getSongList(listId: string): Promise<Song[]>;
  /** Our catalogue. Never spends YouTube quota. */
  searchCatalogue(query: string, options?: SearchOptions): Promise<Song[]>;
  /** The "Search YouTube" fallback. Results are saved to the catalogue. */
  searchYouTube(query: string, options?: SearchOptions): Promise<Song[]>;
  /** A pasted YouTube link or video id -> a catalogue song. */
  resolveLink(urlOrId: string): Promise<Song>;
}
