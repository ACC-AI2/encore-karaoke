/**
 * Catalogue sync engine (docs/ARCHITECTURE.md decision 6a).
 *
 * Written against two interfaces, `CatalogueStore` (Supabase in production, in-memory in
 * tests) and `YouTubeClient` (./api), so all of it runs and is tested without a network.
 *
 * - Every API attempt goes through `QuotaGuard.beforeAttempt`, which counts it in
 *   `api_usage` and refuses a call that would take the day past the budget (default
 *   9,000 units, 100 searches). A quotaExceeded from Google pauses that bucket until
 *   midnight Pacific time, when YouTube resets quotas.
 * - Full sync saves `next_page_token` after every page, so a crash or a quota stop
 *   resumes at exactly that page. Re-doing a page is harmless (upserts by video_id).
 * - Unplayable videos (embedding off, private, deleted) are stored with
 *   `embeddable = false` so they are never fetched again; the `songs` view hides them.
 *
 * Uses `import type` and no TS-only runtime syntax so plain Node can run it (worker/).
 */
import {
  isPlayable,
  MAX_IDS_PER_VIDEOS_CALL,
  YouTubeApiError,
  type CallCost,
  type ChannelLookup,
  type QuotaBucket,
  type YouTubeClient,
  type YtChannel,
  type YtPlaylistItem,
  type YtPlaylistPage,
  type YtVideo,
} from "./api";
import { DAILY_UNITS_BUDGET } from "./budget";
import { parseTitle } from "./parse-title";
import { homeTimeZone } from "../time-zone";
import type { Language, SongSource } from "../room/types";
import { isLibraryId } from "../room/ids";

// ---------------------------------------------------------------------------
// Rows (camelCase mirrors of the tables in supabase/migrations/…_households_and_catalogue.sql)

export type SyncStatus = "pending" | "syncing" | "synced" | "error";

export interface ChannelRow {
  channelId: string;
  title: string | null;
  handle: string | null;
  thumbnailUrl: string | null;
  language: Language | null;
  starred: boolean;
  kidsSafe: boolean;
  householdId: string | null;
}

/** Fields the engine writes on a channel. Absent fields are left alone. */
export type ChannelUpsert = Pick<ChannelRow, "channelId"> & Partial<Omit<ChannelRow, "channelId">>;

export interface VideoRow {
  videoId: string;
  channelId: string | null;
  rawTitle: string;
  artist: string | null;
  song: string;
  versionTags: string[];
  durationSeconds: number | null;
  language: Language | null;
  embeddable: boolean;
  thumbnailUrl: string | null;
  source: SongSource;
  publishedAt: string | null;
  lastChecked: string | null;
}

export interface SyncStateRow {
  channelId: string;
  uploadsPlaylistId: string | null;
  nextPageToken: string | null;
  status: SyncStatus;
  videosSeen: number;
  lastFullSync: string | null;
  lastRefresh: string | null;
  lastError: string | null;
}

export interface StoredVideoInfo {
  source: SongSource;
  embeddable: boolean;
  /** A curator removed it from the library (migration 0009). */
  hidden: boolean;
  lastChecked: string | null;
}

/** consume_user_quota kinds (the api_user_usage.kind check). */
export type UserQuotaKind = "search" | "resolve";

/**
 * Fixed ids for app-wide daily counters kept in api_user_usage via consume_user_quota
 * (kind "resolve"), so they need no schema change. user_id there has no foreign key and
 * these are not valid auth user ids (version nibble 0), so they never meet a real user.
 */
export const COUNTER_IDS = {
  /** Key-backed resolves (1 unit each) across all users. */
  keyResolves: "00000000-0000-0000-0000-00000000c001",
  /** Keyless oEmbed resolves across all users. */
  oembedResolves: "00000000-0000-0000-0000-00000000c002",
  /** Units the worker spends re-checking reported videos. */
  recheckUnits: "00000000-0000-0000-0000-00000000c003",
  /** videos.list calls of the nightly rolling re-check (./rolling-recheck.ts). */
  rollingRecheck: "00000000-0000-0000-0000-00000000c004",
} as const;

export interface FailureReport {
  id: string;
  videoId: string;
}

export interface CatalogueStore {
  getChannel(channelId: string): Promise<ChannelRow | null>;
  /** Insert or update; only the given fields change on an existing row. */
  upsertChannel(row: ChannelUpsert): Promise<void>;
  /** Insert only if absent (search/link results from channels we don't track). */
  insertChannelIfAbsent(row: ChannelUpsert): Promise<void>;

  listSyncStates(): Promise<SyncStateRow[]>;
  getSyncState(channelId: string): Promise<SyncStateRow | null>;
  /** Insert a `pending` row if the channel has none; return the row either way. */
  ensureSyncState(channelId: string, uploadsPlaylistId: string | null): Promise<SyncStateRow>;
  updateSyncState(
    channelId: string,
    patch: Partial<Omit<SyncStateRow, "channelId">>,
  ): Promise<void>;

  getStoredVideos(videoIds: string[]): Promise<Map<string, StoredVideoInfo>>;
  /** "replace": insert or overwrite. "insert-missing": leave existing rows untouched. */
  upsertVideos(rows: VideoRow[], mode: "replace" | "insert-missing"): Promise<void>;
  setVideoAvailability(
    updates: { videoId: string; embeddable: boolean; lastChecked: string }[],
  ): Promise<void>;

  /**
   * Oldest first. YouTube videos only: reports on library (MP3+CDG) songs are left
   * unchecked for the library scanner's deep check (src/lib/library/scan.ts).
   */
  listUncheckedReports(limit: number): Promise<FailureReport[]>;
  markReportsChecked(reportIds: string[], checkedAt: string): Promise<void>;

  /**
   * Add `count` to today's total for `kind` and return the new total (SQL:
   * record_api_usage, day in America/Los_Angeles). count = 0 reads.
   */
  recordUsage(kind: QuotaBucket, count: number): Promise<number>;

  /**
   * Atomically add one to today's (Pacific quota day) count for this id and kind, unless
   * it is already at `limit`. Returns the new count, or null when refused (SQL:
   * consume_user_quota). Used per user by the routes and with COUNTER_IDS app-wide.
   */
  consumeUserQuota(userId: string, kind: UserQuotaKind, limit: number): Promise<number | null>;

  /**
   * Cross-process worker lock with expiry. True when `holder` now holds it (taking it
   * free or expired, or renewing its own); false when someone else holds it.
   */
  acquireWorkerLock(holder: string, ttlMs: number): Promise<boolean>;
  /** Release it if `holder` holds it. */
  releaseWorkerLock(holder: string): Promise<void>;
}

// ---------------------------------------------------------------------------
// Pacific-time quota day

const PT = "America/Los_Angeles";
const ptDateFmt = new Intl.DateTimeFormat("en-CA", {
  timeZone: PT,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});
const ptHourFmt = new Intl.DateTimeFormat("en-US", {
  timeZone: PT,
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

/** YouTube's quota day for an instant: "2026-11-28". Same rule as record_api_usage. */
export function pacificDay(at: Date): string {
  return ptDateFmt.format(at);
}

/** The next midnight Pacific time after `at` (when YouTube quotas reset). */
export function nextPacificMidnight(at: Date): Date {
  const [y, m, d] = pacificDay(at).split("-").map(Number);
  // PT is UTC-8 (PST) or UTC-7 (PDT); DST switches at 02:00, so midnight is unambiguous.
  for (const offset of [7, 8]) {
    const t = new Date(Date.UTC(y, m - 1, d + 1, offset));
    if (ptHourFmt.format(t) === "00:00") return t;
  }
  return new Date(Date.UTC(y, m - 1, d + 1, 8));
}

// ---------------------------------------------------------------------------
// Quota guard

/** units: ENCORE_UNITS_BUDGET (./budget, default 9,000); search: Google's 100. */
export const DEFAULT_BUDGETS: Record<QuotaBucket, number> = {
  units: DAILY_UNITS_BUDGET,
  search: 100,
};

/** A call was refused, or Google said the quota is spent. Not an API failure of ours. */
export class QuotaStop extends Error {
  readonly bucket: QuotaBucket;
  readonly until: Date;
  readonly reason: "budget" | "google";
  constructor(bucket: QuotaBucket, until: Date, cause: "budget" | "google") {
    super(
      cause === "budget"
        ? `daily ${bucket} budget reached; paused until ${until.toISOString()} (midnight Pacific)`
        : `YouTube says the ${bucket} quota is spent; paused until ${until.toISOString()} (midnight Pacific)`,
    );
    this.name = "QuotaStop";
    this.bucket = bucket;
    this.until = until;
    this.reason = cause;
  }
}

export interface QuotaGuardOptions {
  store: Pick<CatalogueStore, "recordUsage">;
  budgets?: Partial<Record<QuotaBucket, number>>;
  now?: () => Date;
}

export class QuotaGuard {
  readonly budgets: Record<QuotaBucket, number>;
  private readonly store: Pick<CatalogueStore, "recordUsage">;
  private readonly now: () => Date;
  private readonly paused = new Map<QuotaBucket, QuotaStop>();
  private readonly known = new Map<QuotaBucket, { day: string; total: number }>();

  constructor(opts: QuotaGuardOptions) {
    this.store = opts.store;
    this.budgets = { ...DEFAULT_BUDGETS, ...opts.budgets };
    this.now = opts.now ?? (() => new Date());
  }

  /** Pass as the API client's `beforeAttempt`. Records the attempt, or throws QuotaStop. */
  readonly beforeAttempt = async (cost: CallCost): Promise<void> => {
    const { bucket, units } = cost;
    const stop = this.pausedFor(bucket);
    if (stop) throw stop;
    const day = pacificDay(this.now());
    const budget = this.budgets[bucket];
    let k = this.known.get(bucket);
    if (!k || k.day !== day || k.total + units > budget) {
      // Unknown, a new day, or apparently over: read the real total before refusing.
      k = { day, total: await this.store.recordUsage(bucket, 0) };
      this.known.set(bucket, k);
    }
    if (k.total + units > budget) {
      const s = new QuotaStop(bucket, nextPacificMidnight(this.now()), "budget");
      this.paused.set(bucket, s);
      throw s;
    }
    // Record before the call: Google charges failed requests too. The recorded total is
    // authoritative (another process may have spent since we last looked); if it now
    // passes the budget, refuse. That leaves at most one unmade call in the log.
    const total = await this.store.recordUsage(bucket, units);
    this.known.set(bucket, { day, total });
    if (total > budget) {
      const s = new QuotaStop(bucket, nextPacificMidnight(this.now()), "budget");
      this.paused.set(bucket, s);
      throw s;
    }
  };

  /** Pause a bucket after Google's own quotaExceeded. Returns the stop to throw. */
  pauseForGoogle(bucket: QuotaBucket): QuotaStop {
    const s = new QuotaStop(bucket, nextPacificMidnight(this.now()), "google");
    this.paused.set(bucket, s);
    return s;
  }

  pausedFor(bucket: QuotaBucket): QuotaStop | null {
    const s = this.paused.get(bucket);
    if (!s) return null;
    if (this.now() >= s.until) {
      this.paused.delete(bucket);
      return null;
    }
    return s;
  }

  /** Today's total as last seen by this process (null before the first call today). */
  lastKnown(bucket: QuotaBucket): number | null {
    const k = this.known.get(bucket);
    return k && k.day === pacificDay(this.now()) ? k.total : null;
  }

  async usageToday(bucket: QuotaBucket): Promise<number> {
    const total = await this.store.recordUsage(bucket, 0);
    this.known.set(bucket, { day: pacificDay(this.now()), total });
    return total;
  }
}

/** Convert Google's quotaExceeded into a pause + QuotaStop; rethrow anything else as is. */
export function asQuotaStop(e: unknown, guard: QuotaGuard): unknown {
  if (e instanceof YouTubeApiError && e.kind === "quota_exceeded")
    return guard.pauseForGoogle(e.bucket);
  return e;
}

// ---------------------------------------------------------------------------
// Channel input

export type ChannelInput =
  { by: "id"; value: string } | { by: "handle"; value: string } | { by: "username"; value: string };

const CHANNEL_ID = /^UC[A-Za-z0-9_-]{22}$/;
const HANDLE = /^[A-Za-z0-9._\-À-￿]{3,100}$/;

/** A channel URL, "@handle" or "UC…" id -> what to ask channels.list for. Null if unusable. */
export function parseChannelInput(input: string): ChannelInput | null {
  const s = input.trim();
  if (!s) return null;
  if (CHANNEL_ID.test(s)) return { by: "id", value: s };
  if (s.startsWith("@")) {
    const h = safeDecode(s.slice(1)).split(/[/?#]/)[0];
    return HANDLE.test(h) ? { by: "handle", value: `@${h}` } : null;
  }
  let url: URL;
  try {
    url = new URL(/^[a-z]+:\/\//i.test(s) ? s : `https://${s}`);
  } catch {
    return HANDLE.test(s) ? { by: "handle", value: `@${s}` } : null;
  }
  const host = url.hostname.toLowerCase().replace(/^(www|m)\./, "");
  if (host !== "youtube.com" && host !== "music.youtube.com") {
    return !s.includes("/") && !s.includes(".") && HANDLE.test(s)
      ? { by: "handle", value: `@${s}` }
      : null;
  }
  const parts = url.pathname.split("/").filter(Boolean).map(safeDecode);
  if (parts.length === 0) return null;
  const [first, second] = parts;
  if (first.startsWith("@")) {
    const h = first.slice(1);
    return HANDLE.test(h) ? { by: "handle", value: `@${h}` } : null;
  }
  if (first === "channel" && second && CHANNEL_ID.test(second)) return { by: "id", value: second };
  if (first === "user" && second && HANDLE.test(second)) return { by: "username", value: second };
  // Legacy /c/Name custom URLs: most now equal the handle.
  if (first === "c" && second && HANDLE.test(second)) return { by: "handle", value: `@${second}` };
  return null;
}

function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

export class ChannelNotFound extends Error {
  constructor() {
    super("channel not found");
    this.name = "ChannelNotFound";
  }
}

/** Resolve a URL, @handle or UC id to a channel (1 unit; 2 for a legacy /c/ name). */
export async function resolveChannel(api: YouTubeClient, input: string): Promise<YtChannel> {
  const parsed = parseChannelInput(input);
  if (!parsed) throw new ChannelNotFound();
  const lookup: ChannelLookup =
    parsed.by === "id"
      ? { id: parsed.value }
      : parsed.by === "handle"
        ? { forHandle: parsed.value }
        : { forUsername: parsed.value };
  const first = await api.channelsList(lookup);
  if (first.data[0]) return first.data[0];
  // A /c/Name that isn't a handle may still be a legacy username.
  if (parsed.by === "handle" && /\/c\//.test(input)) {
    const second = await api.channelsList({ forUsername: parsed.value.slice(1) });
    if (second.data[0]) return second.data[0];
  }
  throw new ChannelNotFound();
}

/** Uploads playlist id per YouTube's convention (UC… -> UU…). Used only as a fallback. */
export function uploadsPlaylistFor(channelId: string): string | null {
  return CHANNEL_ID.test(channelId) ? `UU${channelId.slice(2)}` : null;
}

// ---------------------------------------------------------------------------
// Video rows

export function videoRowFromApi(
  v: YtVideo,
  opts: {
    source: SongSource;
    now: Date;
    channel?: Pick<ChannelRow, "title" | "language"> | null;
    fallbackChannelId?: string | null;
  },
): VideoRow {
  const p = parseTitle(v.title, {
    channelId: v.channelId,
    channelTitle: v.channelTitle ?? opts.channel?.title ?? null,
    audioLanguage: v.defaultAudioLanguage,
    channelLanguage: opts.channel?.language ?? null,
  });
  return {
    videoId: v.videoId,
    channelId: v.channelId ?? opts.fallbackChannelId ?? null,
    rawTitle: v.title,
    artist: p.artist,
    song: p.song,
    versionTags: p.versionTags,
    durationSeconds: v.durationSeconds,
    language: p.language,
    embeddable: isPlayable(v),
    thumbnailUrl: v.thumbnailUrl,
    source: opts.source,
    publishedAt: v.publishedAt,
    lastChecked: opts.now.toISOString(),
  };
}

/** A playlist item videos.list didn't return: deleted or private. Stored unplayable. */
function unavailableRow(item: YtPlaylistItem, channelId: string, now: Date): VideoRow {
  const raw = item.title?.trim() || "Unavailable video";
  const p = parseTitle(raw);
  return {
    videoId: item.videoId,
    channelId,
    rawTitle: raw,
    artist: p.artist,
    song: p.song,
    versionTags: p.versionTags,
    durationSeconds: null,
    language: p.language,
    embeddable: false,
    thumbnailUrl: null,
    source: "sync",
    publishedAt: item.publishedAt,
    lastChecked: now.toISOString(),
  };
}

function isUpcoming(v: YtVideo): boolean {
  return v.liveBroadcastContent === "upcoming" || v.liveBroadcastContent === "live";
}

// ---------------------------------------------------------------------------
// Engine

export type SyncAction =
  | {
      kind: "full_sync";
      channelId: string;
      pages: number;
      newVideos: number;
      done: boolean;
      unplayable: number;
    }
  | { kind: "refresh"; channelId: string; pages: number; newVideos: number }
  | {
      kind: "recheck";
      /** Videos asked about (1 unit per 50). */
      videos: number;
      /** Videos checked in the last 24 h, or hidden: stamped without asking YouTube. */
      skippedFresh: number;
      nowUnplayable: number;
      reports: number;
      /** The day's re-check unit cap was reached; the rest wait for tomorrow. */
      capped: boolean;
    }
  | { kind: "quota_paused"; bucket: QuotaBucket; until: string; reason: string }
  | { kind: "channel_error"; channelId: string; error: string }
  | { kind: "transient_error"; channelId: string | null; error: string }
  | { kind: "bad_key"; error: string }
  | { kind: "skipped"; reason: string };

export interface RunResult {
  actions: SyncAction[];
  /** True when there is more to do right now (a full sync hit its per-run page cap). */
  moreWork: boolean;
  unitsToday: number | null;
}

export interface SyncEngineOptions {
  store: CatalogueStore;
  api: YouTubeClient;
  guard: QuotaGuard;
  now?: () => Date;
  /** Playlist pages per runOnce across all full syncs (2 units each). Default 50. */
  maxPagesPerRun?: number;
  /** Refresh stops after this many pages even if no known video was reached. Default 20. */
  maxRefreshPages?: number;
  /** Local hour of the nightly refresh. Default 4 (04:00). */
  refreshHour?: number;
  /** Time zone of `refreshHour`. Default the household's (ENCORE_TZ, else the server's). */
  refreshTimeZone?: string;
  /** After a transient failure, leave the channel alone this long. Default 10 min. */
  transientCooldownMs?: number;
  /** After a bad key, do nothing this long. Default 30 min. */
  badKeyCooldownMs?: number;
  /** Units per Pacific day the failure-report re-check may spend. Default 200. */
  recheckUnitsPerDay?: number;
  /** A reported video checked this recently is not asked about again. Default 24 h. */
  recheckFreshMs?: number;
  /**
   * Hold the cross-process worker lock for each runOnce, so the PM2 worker and a manual
   * `pnpm worker --once` never spend units at the same time. Renewed while working.
   */
  lock?: { holder: string; ttlMs?: number };
  signal?: AbortSignal;
}

/** The worker lock was lost mid-run (expired and taken by another process). */
export class LockLost extends Error {
  constructor() {
    super("worker lock lost to another process");
    this.name = "LockLost";
  }
}

const RECHECK_COOLDOWN_KEY = "\u0000recheck";

/** The wall clock in `timeZone` at `at`: its fields, and its offset from UTC in ms. */
function wallClock(at: number, timeZone: string) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    })
      .formatToParts(at)
      .map((p) => [p.type, p.value]),
  );
  const y = +parts.year;
  const m = +parts.month - 1;
  const d = +parts.day;
  const wallAsUtc = Date.UTC(y, m, d, +parts.hour, +parts.minute, +parts.second);
  return { y, m, d, offset: wallAsUtc - Math.floor(at / 1000) * 1000 };
}

/** `hour`:00 on the local date (y, m, d) in `timeZone`, as an instant: that day's offset. */
function localHourOn(y: number, m: number, d: number, hour: number, timeZone: string): number {
  const wall = Date.UTC(y, m, d, hour);
  const first = wall - wallClock(wall, timeZone).offset;
  // The offset at the guess can differ from the offset at the answer near a change.
  return wall - wallClock(first, timeZone).offset;
}

/**
 * Local-time hour boundary at or before `now`, in `timeZone`. Each day's boundary uses
 * that day's own UTC offset, so it stays at `hour` local across daylight-saving changes.
 */
export function lastScheduledAt(now: Date, hour: number, timeZone: string): Date {
  const { y, m, d } = wallClock(now.getTime(), timeZone);
  const today = localHourOn(y, m, d, hour, timeZone);
  if (today <= now.getTime()) return new Date(today);
  const prev = new Date(Date.UTC(y, m, d - 1));
  return new Date(
    localHourOn(prev.getUTCFullYear(), prev.getUTCMonth(), prev.getUTCDate(), hour, timeZone),
  );
}

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

export class SyncEngine {
  private readonly store: CatalogueStore;
  private readonly api: YouTubeClient;
  readonly guard: QuotaGuard;
  private readonly now: () => Date;
  private readonly maxPagesPerRun: number;
  private readonly maxRefreshPages: number;
  private readonly refreshHour: number;
  private readonly refreshTimeZone: string;
  private readonly transientCooldownMs: number;
  private readonly badKeyCooldownMs: number;
  private readonly signal: AbortSignal | undefined;
  private readonly recheckUnitsPerDay: number;
  private readonly recheckFreshMs: number;
  private readonly lock: { holder: string; ttlMs: number } | null;
  private readonly cooldown = new Map<string, number>();
  private badKeyUntil = 0;
  private running = false;
  /** Playlist pages requested in the current runOnce, including ones whose sync then threw. */
  private pagesSpent = 0;
  private lockRenewedAt = 0;

  constructor(opts: SyncEngineOptions) {
    this.store = opts.store;
    this.api = opts.api;
    this.guard = opts.guard;
    this.now = opts.now ?? (() => new Date());
    this.maxPagesPerRun = opts.maxPagesPerRun ?? 50;
    this.maxRefreshPages = opts.maxRefreshPages ?? 20;
    this.refreshHour = opts.refreshHour ?? 4;
    this.refreshTimeZone = opts.refreshTimeZone ?? homeTimeZone();
    this.transientCooldownMs = opts.transientCooldownMs ?? 10 * 60_000;
    this.badKeyCooldownMs = opts.badKeyCooldownMs ?? 30 * 60_000;
    this.recheckUnitsPerDay = opts.recheckUnitsPerDay ?? 200;
    this.recheckFreshMs = opts.recheckFreshMs ?? 24 * 3600_000;
    this.lock = opts.lock
      ? { holder: opts.lock.holder, ttlMs: opts.lock.ttlMs ?? 15 * 60_000 }
      : null;
    this.signal = opts.signal;
  }

  /** Renew the worker lock at most once a minute while working; throws LockLost. */
  private async keepLock(): Promise<void> {
    if (!this.lock) return;
    const now = this.now().getTime();
    if (now - this.lockRenewedAt < 60_000) return;
    if (!(await this.store.acquireWorkerLock(this.lock.holder, this.lock.ttlMs)))
      throw new LockLost();
    this.lockRenewedAt = now;
  }

  // -- enrichment ------------------------------------------------------------

  /** videos.list in batches of 50 -> rows, in playlist order, one per distinct video. */
  private async enrich(
    items: YtPlaylistItem[],
    channel: ChannelRow | null,
    channelId: string,
  ): Promise<VideoRow[]> {
    const firstById = new Map<string, YtPlaylistItem>();
    for (const it of items) if (!firstById.has(it.videoId)) firstById.set(it.videoId, it);
    const ids = [...firstById.keys()];
    const found = new Map<string, YtVideo>();
    for (let i = 0; i < ids.length; i += MAX_IDS_PER_VIDEOS_CALL) {
      const r = await this.api.videosList(ids.slice(i, i + MAX_IDS_PER_VIDEOS_CALL));
      for (const v of r.data) found.set(v.videoId, v);
    }
    const now = this.now();
    const rows: VideoRow[] = [];
    for (const id of ids) {
      const v = found.get(id);
      if (!v) rows.push(unavailableRow(firstById.get(id)!, channelId, now));
      else if (isUpcoming(v))
        continue; // premieres: not playable yet; picked up by a later refresh
      else
        rows.push(
          videoRowFromApi(v, { source: "sync", now, channel, fallbackChannelId: channelId }),
        );
    }
    return rows;
  }

  private async uploadsPlaylist(state: SyncStateRow): Promise<string> {
    if (state.uploadsPlaylistId) return state.uploadsPlaylistId;
    const r = await this.api.channelsList({ id: state.channelId });
    const c = r.data[0];
    if (!c) throw new ChannelNotFound();
    await this.store.upsertChannel({
      channelId: c.channelId,
      ...(c.title ? { title: c.title } : {}),
      ...(c.handle ? { handle: c.handle } : {}),
      ...(c.thumbnailUrl ? { thumbnailUrl: c.thumbnailUrl } : {}),
    });
    const uploads = c.uploadsPlaylistId ?? uploadsPlaylistFor(c.channelId);
    if (!uploads) throw new ChannelNotFound();
    await this.store.updateSyncState(state.channelId, { uploadsPlaylistId: uploads });
    return uploads;
  }

  // -- full sync ---------------------------------------------------------------

  /**
   * Page through the uploads playlist from the saved token. Stops after `maxPages`
   * (returns done: false; call again to continue). Throws QuotaStop, YouTubeApiError.
   */
  async fullSync(
    channelId: string,
    opts: { maxPages?: number } = {},
  ): Promise<Extract<SyncAction, { kind: "full_sync" }>> {
    const maxPages = opts.maxPages ?? Number.POSITIVE_INFINITY;
    const state = await this.store.getSyncState(channelId);
    if (!state) throw new Error(`no sync_state row for ${channelId}`);
    const channel = await this.store.getChannel(channelId);
    const restart = state.status === "synced";
    let token = restart ? null : state.nextPageToken;
    let videosSeen = state.videosSeen;
    await this.store.updateSyncState(channelId, {
      status: "syncing",
      lastError: null,
      ...(restart ? { nextPageToken: null } : {}),
    });
    const uploads = await this.uploadsPlaylist(state);

    let pages = 0;
    let newVideos = 0;
    let unplayable = 0;
    while (pages < maxPages && !this.signal?.aborted) {
      await this.keepLock();
      let page;
      this.pagesSpent++;
      try {
        page = (await this.api.playlistItemsList(uploads, token)).data;
      } catch (e) {
        if (e instanceof YouTubeApiError && e.kind === "bad_request" && token) {
          // A rejected page token: start the channel over rather than stall forever.
          await this.store.updateSyncState(channelId, {
            nextPageToken: null,
            lastError: `page token rejected; restarting (${e.message})`,
          });
        }
        throw e;
      }
      const rows = await this.enrich(page.items, channel, channelId);
      const stored = await this.store.getStoredVideos(rows.map((r) => r.videoId));
      await this.store.upsertVideos(rows, "replace");
      const fresh = rows.filter((r) => !stored.has(r.videoId)).length;
      newVideos += fresh;
      videosSeen += fresh;
      unplayable += rows.filter((r) => !r.embeddable).length;
      pages++;
      token = page.nextPageToken;
      if (!token) {
        const at = this.now().toISOString();
        await this.store.updateSyncState(channelId, {
          status: "synced",
          nextPageToken: null,
          videosSeen,
          lastFullSync: at,
          lastRefresh: at,
          lastError: null,
        });
        return { kind: "full_sync", channelId, pages, newVideos, done: true, unplayable };
      }
      // Persist progress after every page: a crash or quota stop resumes right here.
      await this.store.updateSyncState(channelId, { nextPageToken: token, videosSeen });
    }
    return { kind: "full_sync", channelId, pages, newVideos, done: false, unplayable };
  }

  // -- refresh -----------------------------------------------------------------

  /** Newest uploads only: stop at the first video already stored by a sync. */
  async refresh(channelId: string): Promise<Extract<SyncAction, { kind: "refresh" }>> {
    const state = await this.store.getSyncState(channelId);
    if (!state) throw new Error(`no sync_state row for ${channelId}`);
    const channel = await this.store.getChannel(channelId);
    const uploads = await this.uploadsPlaylist(state);
    let token: string | null = null;
    let pages = 0;
    let newVideos = 0;
    let reachedKnown = false;
    while (pages < this.maxRefreshPages && !this.signal?.aborted) {
      await this.keepLock();
      const page: YtPlaylistPage = (await this.api.playlistItemsList(uploads, token)).data;
      pages++;
      const stored = await this.store.getStoredVideos(page.items.map((i) => i.videoId));
      const unseen: YtPlaylistItem[] = [];
      for (const it of page.items) {
        // A row saved by a search or a pasted link doesn't count as "synced up to here".
        if (stored.get(it.videoId)?.source === "sync") {
          reachedKnown = true;
          break;
        }
        unseen.push(it);
      }
      if (unseen.length) {
        const rows = await this.enrich(unseen, channel, channelId);
        await this.store.upsertVideos(rows, "replace");
        newVideos += rows.filter((r) => !stored.has(r.videoId)).length;
      }
      if (reachedKnown || !page.nextPageToken) {
        reachedKnown = true;
        break;
      }
      token = page.nextPageToken;
    }
    await this.store.updateSyncState(channelId, {
      lastRefresh: this.now().toISOString(),
      videosSeen: state.videosSeen + newVideos,
      lastError: reachedKnown
        ? null
        : `refresh stopped after ${pages} pages without reaching a known video; run a full sync`,
    });
    return { kind: "refresh", channelId, pages, newVideos };
  }

  // -- failure reports ---------------------------------------------------------

  /**
   * Re-check videos the TV reported as failing. YouTube decides: missing from videos.list
   * (removed/private) or not embeddable -> embeddable = false. Still embeddable per the
   * API (the failure was this browser or region) -> stays embeddable.
   *
   * Spending is bounded, since any device can be the TV of its own room and report:
   * a video checked in the last 24 h (by a sync or an earlier report) or hidden by a
   * curator is stamped without asking YouTube; the rest cost 1 unit per 50, within
   * `recheckUnitsPerDay` (default 200) per Pacific day, counted atomically before each
   * call. Reports are stamped per batch, so a quota stop or the cap leaves the rest.
   */
  async recheckReported(limit = 500): Promise<Extract<SyncAction, { kind: "recheck" }> | null> {
    // A library song's id means nothing to YouTube: asking would come back "not found"
    // and turn the song off. Those reports stay unchecked for the library scanner, which
    // checks the file itself. The store leaves them out already; this is the backstop.
    const reports = (await this.store.listUncheckedReports(limit)).filter(
      (r) => !isLibraryId(r.videoId),
    );
    if (reports.length === 0) return null;
    const byVideo = new Map<string, string[]>();
    for (const r of reports) byVideo.set(r.videoId, [...(byVideo.get(r.videoId) ?? []), r.id]);
    const reportsOf = (ids: string[]) => ids.flatMap((id) => byVideo.get(id) ?? []);

    const stored = await this.store.getStoredVideos([...byVideo.keys()]);
    const freshSince = this.now().getTime() - this.recheckFreshMs;
    const fresh: string[] = [];
    const stale: string[] = [];
    for (const id of byVideo.keys()) {
      const v = stored.get(id);
      const recent = v?.lastChecked ? Date.parse(v.lastChecked) >= freshSince : false;
      (v?.hidden || recent ? fresh : stale).push(id);
    }
    if (fresh.length)
      await this.store.markReportsChecked(reportsOf(fresh), this.now().toISOString());

    let nowUnplayable = 0;
    let checked = 0;
    let capped = false;
    for (let i = 0; i < stale.length; i += MAX_IDS_PER_VIDEOS_CALL) {
      const batch = stale.slice(i, i + MAX_IDS_PER_VIDEOS_CALL);
      if (
        (await this.store.consumeUserQuota(
          COUNTER_IDS.recheckUnits,
          "resolve",
          this.recheckUnitsPerDay,
        )) === null
      ) {
        capped = true;
        break;
      }
      const found = new Map((await this.api.videosList(batch)).data.map((v) => [v.videoId, v]));
      const at = this.now().toISOString();
      const updates = batch.map((videoId) => {
        const v = found.get(videoId);
        return { videoId, embeddable: v ? isPlayable(v) : false, lastChecked: at };
      });
      await this.store.setVideoAvailability(updates);
      await this.store.markReportsChecked(reportsOf(batch), at);
      nowUnplayable += updates.filter((u) => !u.embeddable).length;
      checked += batch.length;
    }
    return {
      kind: "recheck",
      videos: checked,
      skippedFresh: fresh.length,
      nowUnplayable,
      reports: reports.length,
      capped,
    };
  }

  // -- the loop body -----------------------------------------------------------

  private isRefreshDue(s: SyncStateRow): boolean {
    if (s.status !== "synced") return false;
    if (!s.lastRefresh) return true;
    return (
      new Date(s.lastRefresh) < lastScheduledAt(this.now(), this.refreshHour, this.refreshTimeZone)
    );
  }

  /**
   * One pass: failure reports, then unfinished full syncs (resuming saved tokens), then
   * channels due their nightly refresh. Idempotent and safe to call every minute; a
   * call while another is running in this process is skipped.
   */
  async runOnce(): Promise<RunResult> {
    if (this.running)
      return {
        actions: [{ kind: "skipped", reason: "previous run still going" }],
        moreWork: false,
        unitsToday: this.guard.lastKnown("units"),
      };
    this.running = true;
    const actions: SyncAction[] = [];
    let moreWork = false;
    let locked = false;
    this.pagesSpent = 0;
    try {
      if (this.lock) {
        locked = await this.store.acquireWorkerLock(this.lock.holder, this.lock.ttlMs);
        if (!locked) {
          actions.push({
            kind: "skipped",
            reason: "another worker process holds the catalogue lock",
          });
          return { actions, moreWork, unitsToday: this.guard.lastKnown("units") };
        }
        this.lockRenewedAt = this.now().getTime();
      }
      const now = this.now().getTime();
      if (now < this.badKeyUntil) {
        actions.push({
          kind: "skipped",
          reason: "YouTube key was refused; waiting before retrying",
        });
        return { actions, moreWork, unitsToday: this.guard.lastKnown("units") };
      }
      const paused = this.guard.pausedFor("units");
      if (paused) {
        actions.push({
          kind: "quota_paused",
          bucket: "units",
          until: paused.until.toISOString(),
          reason: paused.message,
        });
        return { actions, moreWork, unitsToday: this.guard.lastKnown("units") };
      }

      const step = async (
        channelId: string | null,
        fn: () => Promise<SyncAction | null>,
      ): Promise<boolean> => {
        try {
          const a = await fn();
          if (a) actions.push(a);
          return true;
        } catch (raw) {
          const e = asQuotaStop(raw, this.guard);
          if (e instanceof QuotaStop) {
            actions.push({
              kind: "quota_paused",
              bucket: e.bucket,
              until: e.until.toISOString(),
              reason: e.message,
            });
            if (channelId)
              await this.store.updateSyncState(channelId, { lastError: `paused: ${e.message}` });
            return false;
          }
          if (e instanceof YouTubeApiError && e.kind === "bad_key") {
            this.badKeyUntil = this.now().getTime() + this.badKeyCooldownMs;
            actions.push({ kind: "bad_key", error: e.message });
            return false;
          }
          if (e instanceof YouTubeApiError && e.kind === "transient") {
            // Channels and the report re-check each cool down, so an outage costs a few
            // units every 10 minutes rather than every minute.
            this.cooldown.set(
              channelId ?? RECHECK_COOLDOWN_KEY,
              this.now().getTime() + this.transientCooldownMs,
            );
            if (channelId) {
              await this.store.updateSyncState(channelId, {
                lastError: `will retry: ${e.message}`,
              });
            }
            actions.push({ kind: "transient_error", channelId, error: e.message });
            return true;
          }
          if (channelId && (e instanceof ChannelNotFound || e instanceof YouTubeApiError)) {
            await this.store.updateSyncState(channelId, { status: "error", lastError: errMsg(e) });
            actions.push({ kind: "channel_error", channelId, error: errMsg(e) });
            return true;
          }
          throw e; // store failures and bugs: let the caller log and back off
        }
      };

      const cooling = (id: string) => (this.cooldown.get(id) ?? 0) > this.now().getTime();
      if (!cooling(RECHECK_COOLDOWN_KEY) && !(await step(null, () => this.recheckReported())))
        return { actions, moreWork, unitsToday: this.guard.lastKnown("units") };

      const states = await this.store.listSyncStates();
      const rank = (s: SyncStateRow) => (s.status === "syncing" ? 0 : 1);
      const unfinished = states
        .filter((s) => (s.status === "pending" || s.status === "syncing") && !cooling(s.channelId))
        .sort((a, b) => rank(a) - rank(b) || a.channelId.localeCompare(b.channelId));

      for (const s of unfinished) {
        // pagesSpent counts every page requested, also by a sync that then threw.
        const pageBudget = this.maxPagesPerRun - this.pagesSpent;
        if (pageBudget <= 0 || this.signal?.aborted) {
          moreWork = true;
          break;
        }
        const ok = await step(s.channelId, async () => {
          const r = await this.fullSync(s.channelId, { maxPages: pageBudget });
          if (!r.done) moreWork = true;
          return r;
        });
        if (!ok) return { actions, moreWork: false, unitsToday: this.guard.lastKnown("units") };
      }

      for (const s of states.filter((x) => this.isRefreshDue(x) && !cooling(x.channelId))) {
        if (this.signal?.aborted) break;
        if (!(await step(s.channelId, () => this.refresh(s.channelId)))) break;
      }
      return { actions, moreWork, unitsToday: this.guard.lastKnown("units") };
    } finally {
      this.running = false;
      if (locked && this.lock) await this.store.releaseWorkerLock(this.lock.holder).catch(() => {});
    }
  }
}

/**
 * Units a first full sync costs: one playlistItems.list and one videos.list per 50
 * videos, plus one channels.list when the uploads playlist id isn't stored yet.
 * (A 5,000-video channel is about 200.)
 */
export function fullSyncUnits(videoCount: number, uploadsKnown: boolean): number {
  const pages = Math.max(1, Math.ceil(videoCount / 50));
  return 2 * pages + (uploadsKnown ? 0 : 1);
}
