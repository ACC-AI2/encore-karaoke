/**
 * `RouteStore` (and so `CatalogueStore`) and `ReparseStore` on Supabase, with the
 * server-only secret key. Thin: one query per method, column names exactly as in
 * supabase/migrations/ (0002 catalogue, 0003 rooms and failure reports, 0006
 * record_api_usage and consume_user_quota, 0009 hidden/locked). It runs against the real
 * project (the worker synced 30k videos through it); its unit test pins the query shapes
 * with a stubbed client, and the sync and handler logic is tested on ./testing.ts.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import type { QuotaBucket } from "./api";
import type { RouteStore, SearchLanguage } from "./handlers";
import type { ParsedUpdate, ReparseRow, ReparseStore } from "./reparse";
import type {
  ChannelRow,
  ChannelUpsert,
  FailureReport,
  StoredVideoInfo,
  SyncStateRow,
  UserQuotaKind,
  VideoRow,
} from "./sync";
import type { Language, Song, SongSource } from "../room/types";

type Row = Record<string, unknown>;

class StoreError extends Error {
  constructor(op: string, message: string) {
    super(`supabase ${op}: ${message}`);
    this.name = "StoreError";
  }
}

function check<T>(op: string, r: { data: T; error: { message: string } | null }): T {
  if (r.error) throw new StoreError(op, r.error.message);
  return r.data;
}

const str = (v: unknown): string | null => (typeof v === "string" ? v : null);
const num = (v: unknown): number | null => (typeof v === "number" ? v : null);

function channelFromDb(r: Row): ChannelRow {
  return {
    channelId: String(r.channel_id),
    title: str(r.title),
    handle: str(r.handle),
    thumbnailUrl: str(r.thumbnail_url),
    language: (str(r.language) as Language | null) ?? null,
    starred: r.starred === true,
    kidsSafe: r.kids_safe === true,
    householdId: str(r.household_id),
  };
}

function channelToDb(c: ChannelUpsert): Row {
  const out: Row = { channel_id: c.channelId };
  if (c.title !== undefined) out.title = c.title;
  if (c.handle !== undefined) out.handle = c.handle;
  if (c.thumbnailUrl !== undefined) out.thumbnail_url = c.thumbnailUrl;
  if (c.language !== undefined) out.language = c.language;
  if (c.starred !== undefined) out.starred = c.starred;
  if (c.kidsSafe !== undefined) out.kids_safe = c.kidsSafe;
  if (c.householdId !== undefined && c.householdId !== null) out.household_id = c.householdId;
  return out;
}

function syncFromDb(r: Row): SyncStateRow {
  return {
    channelId: String(r.channel_id),
    uploadsPlaylistId: str(r.uploads_playlist_id),
    nextPageToken: str(r.next_page_token),
    status: String(r.status) as SyncStateRow["status"],
    videosSeen: num(r.videos_seen) ?? 0,
    lastFullSync: str(r.last_full_sync),
    lastRefresh: str(r.last_refresh),
    lastError: str(r.last_error),
  };
}

const SYNC_COLUMNS: Record<keyof Omit<SyncStateRow, "channelId">, string> = {
  uploadsPlaylistId: "uploads_playlist_id",
  nextPageToken: "next_page_token",
  status: "status",
  videosSeen: "videos_seen",
  lastFullSync: "last_full_sync",
  lastRefresh: "last_refresh",
  lastError: "last_error",
};

function videoToDb(v: VideoRow): Row {
  return {
    video_id: v.videoId,
    channel_id: v.channelId,
    raw_title: v.rawTitle,
    artist: v.artist,
    song: v.song,
    version_tags: v.versionTags,
    duration_seconds: v.durationSeconds,
    language: v.language,
    embeddable: v.embeddable,
    thumbnail_url: v.thumbnailUrl,
    source: v.source,
    published_at: v.publishedAt,
    last_checked: v.lastChecked,
  };
}

function songFromDb(r: Row): Song {
  return {
    videoId: String(r.video_id),
    song: String(r.song),
    artist: str(r.artist),
    versionTags: Array.isArray(r.version_tags) ? (r.version_tags as string[]) : [],
    rawTitle: String(r.raw_title),
    channelId: str(r.channel_id),
    channelTitle: str(r.channel_title),
    durationSeconds: num(r.duration_seconds),
    language: (str(r.language) as Language | null) ?? null,
    thumbnailUrl: str(r.thumbnail_url),
    source: String(r.source) as SongSource,
    starredChannel: r.starred_channel === true,
  };
}

/** A room with no activity for this long counts as ended (migration 0005, private.room_is_live). */
export const ROOM_IDLE_MS = 12 * 60 * 60 * 1000;

/**
 * The worker lock lives in a reserved search_fallbacks row (no schema change):
 * video_ids[0] is the holder, fetched_at the expiry. normalizeQuery() strips "_", so no
 * real search can ever have this key. A dedicated table would be cleaner (see report).
 */
export const WORKER_LOCK_KEY = "__encore_worker_lock__";

const PLAYABLE_COLUMNS =
  "video_id, song, artist, version_tags, raw_title, channel_id, duration_seconds, language, thumbnail_url, source";

export class SupabaseCatalogueStore implements RouteStore, ReparseStore {
  private readonly db: SupabaseClient;
  private readonly now: () => Date;

  constructor(db: SupabaseClient, options: { now?: () => Date } = {}) {
    this.db = db;
    this.now = options.now ?? (() => new Date());
  }

  // channels ------------------------------------------------------------------

  async getChannel(channelId: string) {
    const data = check(
      "getChannel",
      await this.db.from("channels").select("*").eq("channel_id", channelId).maybeSingle(),
    );
    return data ? channelFromDb(data as Row) : null;
  }

  async upsertChannel(row: ChannelUpsert) {
    check(
      "upsertChannel",
      await this.db.from("channels").upsert(channelToDb(row), { onConflict: "channel_id" }),
    );
  }

  async insertChannelIfAbsent(row: ChannelUpsert) {
    check(
      "insertChannelIfAbsent",
      await this.db
        .from("channels")
        .upsert(channelToDb(row), { onConflict: "channel_id", ignoreDuplicates: true }),
    );
  }

  // sync_state ----------------------------------------------------------------

  async listSyncStates() {
    const data = check(
      "listSyncStates",
      await this.db.from("sync_state").select("*").order("channel_id"),
    );
    return (data as Row[]).map(syncFromDb);
  }

  async getSyncState(channelId: string) {
    const data = check(
      "getSyncState",
      await this.db.from("sync_state").select("*").eq("channel_id", channelId).maybeSingle(),
    );
    return data ? syncFromDb(data as Row) : null;
  }

  async ensureSyncState(channelId: string, uploadsPlaylistId: string | null) {
    check(
      "ensureSyncState",
      await this.db
        .from("sync_state")
        .upsert(
          { channel_id: channelId, uploads_playlist_id: uploadsPlaylistId, status: "pending" },
          { onConflict: "channel_id", ignoreDuplicates: true },
        ),
    );
    const s = await this.getSyncState(channelId);
    if (!s) throw new StoreError("ensureSyncState", "row missing after insert");
    if (!s.uploadsPlaylistId && uploadsPlaylistId) {
      await this.updateSyncState(channelId, { uploadsPlaylistId });
      return { ...s, uploadsPlaylistId };
    }
    return s;
  }

  async updateSyncState(channelId: string, patch: Partial<Omit<SyncStateRow, "channelId">>) {
    const row: Row = {};
    for (const [k, v] of Object.entries(patch))
      if (v !== undefined) row[SYNC_COLUMNS[k as keyof typeof SYNC_COLUMNS]] = v;
    if (Object.keys(row).length === 0) return;
    check(
      "updateSyncState",
      await this.db.from("sync_state").update(row).eq("channel_id", channelId),
    );
  }

  // catalogue_videos ------------------------------------------------------------

  async getStoredVideos(videoIds: string[]) {
    const out = new Map<string, StoredVideoInfo>();
    if (videoIds.length === 0) return out;
    const data = check(
      "getStoredVideos",
      await this.db
        .from("catalogue_videos")
        .select("video_id, source, embeddable, hidden, last_checked")
        .in("video_id", [...new Set(videoIds)]),
    );
    for (const r of data as Row[])
      out.set(String(r.video_id), {
        source: String(r.source) as SongSource,
        embeddable: r.embeddable === true,
        hidden: r.hidden === true,
        lastChecked: str(r.last_checked),
      });
    return out;
  }

  // The rolling re-check (./rolling-recheck.ts): YouTube songs, playable, not hidden.

  async countRecheckable(): Promise<number> {
    const r = await this.db
      .from("catalogue_videos")
      .select("video_id", { count: "exact", head: true })
      .neq("source", "library")
      .not("video_id", "like", "file:%")
      .eq("embeddable", true)
      .eq("hidden", false);
    if (r.error) throw new Error(`countRecheckable: ${r.error.message}`);
    return r.count ?? 0;
  }

  async listOldestChecked(limit: number) {
    const data = check(
      "listOldestChecked",
      await this.db
        .from("catalogue_videos")
        .select("video_id, last_checked, recheck_missing_since")
        .neq("source", "library")
        .not("video_id", "like", "file:%")
        .eq("embeddable", true)
        .eq("hidden", false)
        // Missing on the last check first (descending puts the non-nulls first).
        .order("recheck_missing_since", { ascending: false, nullsFirst: false })
        .order("last_checked", { ascending: true, nullsFirst: true })
        .order("video_id")
        .limit(limit),
    );
    return (data as Row[]).map((r) => ({
      videoId: String(r.video_id),
      lastChecked: str(r.last_checked),
      missingSince: str(r.recheck_missing_since),
    }));
  }

  /** One update per distinct outcome (playable, off, missing once), never touching curated fields. */
  async setRecheckResults(
    updates: {
      videoId: string;
      embeddable: boolean;
      lastChecked: string;
      missingSince: string | null;
    }[],
  ) {
    const groups = new Map<string, typeof updates>();
    for (const u of updates) {
      const k = `${u.embeddable}|${u.missingSince ?? ""}|${u.lastChecked}`;
      groups.set(k, [...(groups.get(k) ?? []), u]);
    }
    for (const g of groups.values())
      check(
        "setRecheckResults",
        await this.db
          .from("catalogue_videos")
          .update({
            embeddable: g[0].embeddable,
            last_checked: g[0].lastChecked,
            recheck_missing_since: g[0].missingSince,
          })
          .in(
            "video_id",
            g.map((u) => u.videoId),
          )
          .neq("source", "library"),
      );
  }

  async upsertVideos(rows: VideoRow[], mode: "replace" | "insert-missing") {
    if (rows.length === 0) return;
    const unique = [...new Map(rows.map((r) => [r.videoId, r])).values()];
    check(
      "upsertVideos",
      await this.db.from("catalogue_videos").upsert(unique.map(videoToDb), {
        onConflict: "video_id",
        ignoreDuplicates: mode === "insert-missing",
      }),
    );
  }

  async setVideoAvailability(
    updates: { videoId: string; embeddable: boolean; lastChecked: string }[],
  ) {
    // Two updates (playable / not) instead of one per video; all share one timestamp per batch.
    for (const embeddable of [true, false]) {
      const group = updates.filter((u) => u.embeddable === embeddable);
      if (group.length === 0) continue;
      check(
        "setVideoAvailability",
        await this.db
          .from("catalogue_videos")
          .update({ embeddable, last_checked: group[0].lastChecked })
          .in(
            "video_id",
            group.map((u) => u.videoId),
          ),
      );
    }
  }

  // video_failure_reports ---------------------------------------------------------

  async listUncheckedReports(limit: number): Promise<FailureReport[]> {
    const data = check(
      "listUncheckedReports",
      await this.db
        .from("video_failure_reports")
        .select("id, video_id")
        .is("checked_at", null)
        // Library songs are the scanner's (see CatalogueStore.listUncheckedReports).
        .not("video_id", "like", "file:%")
        .order("reported_at")
        .limit(limit),
    );
    return (data as Row[]).map((r) => ({ id: String(r.id), videoId: String(r.video_id) }));
  }

  async markReportsChecked(reportIds: string[], checkedAt: string) {
    if (reportIds.length === 0) return;
    for (let i = 0; i < reportIds.length; i += 200)
      check(
        "markReportsChecked",
        await this.db
          .from("video_failure_reports")
          .update({ checked_at: checkedAt })
          .in("id", reportIds.slice(i, i + 200)),
      );
  }

  // api_usage -----------------------------------------------------------------------

  async recordUsage(kind: QuotaBucket, count: number) {
    const data = check(
      "recordUsage",
      await this.db.rpc("record_api_usage", { p_kind: kind, p_count: count }),
    );
    if (typeof data !== "number")
      throw new StoreError("recordUsage", "record_api_usage returned no number");
    return data;
  }

  // route-only ----------------------------------------------------------------------

  /**
   * Playable rows by id for the caller's own results: catalogue_videos where embeddable
   * and not hidden, plus channel title and star from channels (two queries: there is no
   * foreign key to embed on). Not the `songs` view, which may hide rows from *search*
   * (e.g. unpromoted guest links) that their owner must still get back.
   */
  async getSongs(videoIds: string[]) {
    if (videoIds.length === 0) return [];
    const data = check(
      "getSongs",
      await this.db
        .from("catalogue_videos")
        .select(PLAYABLE_COLUMNS)
        .in("video_id", [...new Set(videoIds)])
        .eq("embeddable", true)
        .eq("hidden", false),
    ) as Row[];
    const channelIds = [
      ...new Set(data.map((r) => str(r.channel_id)).filter((c): c is string => !!c)),
    ];
    const channels = new Map<string, Row>();
    if (channelIds.length) {
      const cs = check(
        "getSongs.channels",
        await this.db
          .from("channels")
          .select("channel_id, title, starred")
          .in("channel_id", channelIds),
      ) as Row[];
      for (const c of cs) channels.set(String(c.channel_id), c);
    }
    const byId = new Map(
      data.map((r) => {
        const c = channels.get(String(r.channel_id));
        return [
          String(r.video_id),
          songFromDb({
            ...r,
            channel_title: c?.title ?? null,
            starred_channel: c?.starred === true,
          }),
        ];
      }),
    );
    return videoIds.flatMap((id) => (byId.has(id) ? [byId.get(id)!] : []));
  }

  async getSearchFallback(queryNorm: string, language: SearchLanguage) {
    const data = check(
      "getSearchFallback",
      await this.db
        .from("search_fallbacks")
        .select("video_ids, fetched_at")
        .eq("query_norm", queryNorm)
        .eq("language", language)
        .maybeSingle(),
    );
    if (!data) return null;
    const r = data as Row;
    return {
      videoIds: Array.isArray(r.video_ids) ? (r.video_ids as string[]) : [],
      fetchedAt: String(r.fetched_at),
    };
  }

  async saveSearchFallback(queryNorm: string, language: SearchLanguage, videoIds: string[]) {
    check(
      "saveSearchFallback",
      await this.db.from("search_fallbacks").upsert(
        {
          query_norm: queryNorm,
          language,
          video_ids: videoIds,
          fetched_at: new Date().toISOString(),
        },
        { onConflict: "query_norm,language" },
      ),
    );
  }

  /**
   * Participant of a room that is still live, and not removed from it by the host. The
   * rule lives in one place, the database (`is_live_participant`, migration 0011, over
   * private.in_live_room, which search_catalogue and get_songs use too).
   */
  async isLiveParticipant(userId: string) {
    return (
      check("isLiveParticipant", await this.db.rpc("is_live_participant", { p_user: userId })) ===
      true
    );
  }

  /** Atomic daily counter per id and kind (SQL consume_user_quota, migration 0006). */
  async consumeUserQuota(userId: string, kind: UserQuotaKind, limit: number) {
    const data = check(
      "consumeUserQuota",
      await this.db.rpc("consume_user_quota", { p_user: userId, p_kind: kind, p_limit: limit }),
    );
    return typeof data === "number" ? data : null;
  }

  // worker lock -------------------------------------------------------------------

  async acquireWorkerLock(holder: string, ttlMs: number): Promise<boolean> {
    const now = this.now().getTime();
    const until = new Date(now + ttlMs).toISOString();
    const row = {
      query_norm: WORKER_LOCK_KEY,
      language: "any",
      video_ids: [holder],
      fetched_at: until,
    };
    for (let attempt = 0; attempt < 2; attempt++) {
      const ins = await this.db.from("search_fallbacks").insert(row);
      if (!ins.error) return true;
      if (ins.error.code !== "23505") throw new StoreError("acquireWorkerLock", ins.error.message);
      const cur = check(
        "acquireWorkerLock.read",
        await this.db
          .from("search_fallbacks")
          .select("video_ids, fetched_at")
          .eq("query_norm", WORKER_LOCK_KEY)
          .eq("language", "any")
          .maybeSingle(),
      ) as Row | null;
      if (!cur) continue; // released between our insert and read: try the insert again
      const curHolder = Array.isArray(cur.video_ids) ? cur.video_ids[0] : null;
      const expired = Date.parse(String(cur.fetched_at)) <= now;
      if (curHolder !== holder && !expired) return false;
      // Compare-and-swap on the expiry we read: of two racing takers, one wins.
      const upd = check(
        "acquireWorkerLock.swap",
        await this.db
          .from("search_fallbacks")
          .update({ video_ids: [holder], fetched_at: until })
          .eq("query_norm", WORKER_LOCK_KEY)
          .eq("language", "any")
          .eq("fetched_at", String(cur.fetched_at))
          .select("query_norm"),
      ) as Row[];
      return upd.length === 1;
    }
    return false;
  }

  async releaseWorkerLock(holder: string): Promise<void> {
    check(
      "releaseWorkerLock",
      await this.db
        .from("search_fallbacks")
        .delete()
        .eq("query_norm", WORKER_LOCK_KEY)
        .eq("language", "any")
        .contains("video_ids", [holder]),
    );
  }

  // re-parse ----------------------------------------------------------------------

  async listChannels(): Promise<ChannelRow[]> {
    const data = check("listChannels", await this.db.from("channels").select("*"));
    return (data as Row[]).map(channelFromDb);
  }

  /**
   * Unlocked YouTube rows after `afterVideoId`, by video_id. Locked rows and library
   * songs are never read or written.
   */
  async listForReparse(afterVideoId: string | null, limit: number): Promise<ReparseRow[]> {
    let q = this.db
      .from("catalogue_videos")
      .select("video_id, channel_id, raw_title, artist, song, version_tags, language")
      .eq("locked", false)
      // Library songs are parsed from file names by the scanner, not from YouTube titles.
      .neq("source", "library")
      .order("video_id")
      .limit(limit);
    if (afterVideoId) q = q.gt("video_id", afterVideoId);
    const data = check("listForReparse", await q) as Row[];
    return data.map((r) => ({
      videoId: String(r.video_id),
      channelId: str(r.channel_id),
      rawTitle: String(r.raw_title),
      artist: str(r.artist),
      song: String(r.song),
      versionTags: Array.isArray(r.version_tags) ? (r.version_tags as string[]) : [],
      language: (str(r.language) as Language | null) ?? null,
    }));
  }

  /** One update per row, never on a locked row (the database also guards locked fields). */
  async updateParsed(updates: ParsedUpdate[]): Promise<void> {
    const queue = [...updates];
    const worker = async () => {
      for (let u = queue.shift(); u; u = queue.shift())
        check(
          "updateParsed",
          await this.db
            .from("catalogue_videos")
            .update({
              artist: u.artist,
              song: u.song,
              version_tags: u.versionTags,
              language: u.language,
            })
            .eq("video_id", u.videoId)
            .eq("locked", false),
        );
    };
    await Promise.all(Array.from({ length: 8 }, worker));
  }
}
