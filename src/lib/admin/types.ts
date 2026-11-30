/** Shapes shared by the admin server code and the admin client components. */
import type { Language, SongSource } from "../room/types";

export type LibraryState =
  "all" | "playable" | "unplayable" | "hidden" | "locked" | "short_or_long" | "pasted";
export const LIBRARY_STATES: { value: LibraryState; label: string }[] = [
  { value: "all", label: "Everything" },
  { value: "playable", label: "Playable" },
  { value: "unplayable", label: "Can't play" },
  { value: "hidden", label: "Hidden" },
  { value: "locked", label: "Hand-edited" },
  { value: "short_or_long", label: "Under 1 min or over 15" },
  { value: "pasted", label: "Pasted by guests" },
];

export type LanguageFilter = Language | "any" | "none";
export const LANGUAGES: { value: Language; label: string }[] = [
  { value: "en", label: "English" },
  { value: "th", label: "Thai" },
  { value: "id", label: "Indonesian" },
  { value: "other", label: "Other" },
];

export interface LibraryRow {
  videoId: string;
  channelId: string | null;
  channelTitle: string | null;
  channelStarred: boolean;
  rawTitle: string;
  artist: string | null;
  song: string;
  versionTags: string[];
  durationSeconds: number | null;
  language: Language | null;
  embeddable: boolean;
  hidden: boolean;
  locked: boolean;
  note: string | null;
  source: SongSource;
  publishedAt: string | null;
  thumbnailUrl: string | null;
  /** Unchecked playback-failure reports from TVs. */
  openReports: number;
}

export interface LibraryQuery {
  query: string;
  channelId: string | null;
  language: LanguageFilter;
  state: LibraryState;
  page: number;
}

export const LIBRARY_PAGE_SIZE = 100;

export interface LibraryPage {
  rows: LibraryRow[];
  total: number;
  query: LibraryQuery;
}

export interface ChannelOption {
  channelId: string;
  title: string;
}

export interface ChannelStat {
  channelId: string;
  title: string | null;
  handle: string | null;
  language: Language | null;
  starred: boolean;
  /** Null: the channel isn't synced (no sync_state row). */
  syncStatus: "pending" | "syncing" | "synced" | "error" | null;
  /** A full sync stopped part way and will resume from a saved page. */
  syncResuming: boolean;
  videosSeen: number | null;
  lastSync: string | null;
  lastError: string | null;
  videos: number;
  playable: number;
  /** Playable, not hidden, and song length (what guests can actually find). */
  usable: number;
  hidden: number;
}

export interface ChannelSample {
  channelId: string;
  title: string | null;
  handle: string | null;
  alreadyKnown: boolean;
  alreadySynced: boolean;
  sampled: number;
  songLength: number;
  playableSongLength: number;
  playable: number;
  examplesPlayable: string[];
  examplesBlocked: string[];
  unitsSpent: number;
}

export type ImportRowStatus =
  "new" | "exists" | "exists_hidden" | "not_embeddable" | "unavailable" | "live";

export interface ImportPreviewRow {
  videoId: string;
  status: ImportRowStatus;
  rawTitle: string | null;
  channelTitle: string | null;
  durationSeconds: number | null;
  artist: string | null;
  song: string | null;
  versionTags: string[];
  thumbnailUrl: string | null;
}

export interface ImportCheck {
  videoIds: string[];
  playlistIds: string[];
  invalid: string[];
  alreadyInLibrary: number;
  /** Units the lookup will cost for the videos (exact). */
  videoUnits: number;
  /** Most units the playlists can cost (2 per 50 items, up to the per-playlist cap). */
  playlistUnitsMax: number;
  unitsToday: number;
  unitsBudget: number;
  maxPlaylistItems: number;
}

export interface ImportPreview {
  token: string;
  rows: ImportPreviewRow[];
  unitsSpent: number;
  playlistTruncated: boolean;
}

export interface UsageStatus {
  day: string;
  units: number;
  unitsBudget: number;
  unitsGoogleLimit: number;
  searches: number;
  searchStop: number;
  searchGoogleLimit: number;
  resetsAt: string;
}

export interface WorkerStatus {
  /** The PM2 process name looked for (ENCORE_WORKER_NAME). */
  name: string;
  /** no_pm2: PM2 has never run here, so the worker's state is unknown (not "stopped"). */
  pm2: "running" | "stopped" | "not_registered" | "no_pm2";
  pid: number | null;
  logUpdatedAt: string | null;
  lastLines: string[];
  lastCatalogueWrite: string | null;
}

export interface CatalogueTotals {
  videos: number;
  playable: number;
  hidden: number;
  locked: number;
  manual: number;
  channels: number;
  syncedChannels: number;
}

export interface LiveRoom {
  id: string;
  code: string;
  themeId: string;
  status: string;
  createdAt: string;
  lastActivityAt: string;
  participants: number;
  waiting: number;
  playing: boolean;
}

export interface StatusReport {
  usage: UsageStatus;
  worker: WorkerStatus;
  totals: CatalogueTotals;
  rooms: LiveRoom[];
}

export interface DuplicateVideo {
  videoId: string;
  channelTitle: string | null;
  /** Joined with ", "; "" for none. */
  versionTags: string;
  rawTitle: string;
  durationSeconds: number | null;
  thumbnailUrl: string | null;
  publishedAt: string | null;
}

export interface DuplicateGroup {
  key: string;
  artist: string | null;
  song: string;
  copies: number;
  /** Starred channel first, then newest (the database's order). */
  videos: DuplicateVideo[];
}
