/**
 * `CatalogueExportSource` and `CatalogueImportTarget` (./catalogue-transfer.ts) on
 * Supabase, with the secret key (service role: the worker CLI only). Video writes and
 * channel inserts go through SupabaseCatalogueStore, the sync's own writers, so the
 * database treats an import exactly like a sync batch (generated search columns,
 * channel_starred trigger, curation guard). Column names: supabase/migrations/ 0002
 * (channels, catalogue_videos, sync_state), 0009 (hidden, locked), 0015
 * (recheck_missing_since). Plain Node (the worker): no parameter properties.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Language, SongSource } from "../room/types";
import {
  EXPORTED_SOURCES,
  LIBRARY_CHANNEL_ID,
  type CatalogueExportSource,
  type CatalogueImportTarget,
  type ExportChannel,
  type LocalSyncState,
  type LocalVideo,
} from "./catalogue-transfer";
import { SupabaseCatalogueStore } from "./supabase-store";
import type { ChannelUpsert, SyncStateRow, VideoRow } from "./sync";

type Row = Record<string, unknown>;

function check<T>(op: string, r: { data: T; error: { message: string } | null }): T {
  if (r.error) throw new Error(`supabase ${op}: ${r.error.message}`);
  return r.data;
}

const str = (v: unknown): string | null => (typeof v === "string" ? v : null);
const num = (v: unknown): number | null => (typeof v === "number" ? v : null);

/** Reads with `.in()` go in slices this long (the ids travel in the URL). */
const IN_SLICE = 200;

const VIDEO_COLUMNS =
  "video_id, channel_id, raw_title, artist, song, version_tags, duration_seconds, language, embeddable, thumbnail_url, source, published_at, last_checked";

function videoFromDb(r: Row): VideoRow {
  return {
    videoId: String(r.video_id),
    channelId: str(r.channel_id),
    rawTitle: String(r.raw_title),
    artist: str(r.artist),
    song: String(r.song),
    versionTags: Array.isArray(r.version_tags) ? (r.version_tags as string[]) : [],
    durationSeconds: num(r.duration_seconds),
    language: (str(r.language) as Language | null) ?? null,
    embeddable: r.embeddable === true,
    thumbnailUrl: str(r.thumbnail_url),
    source: String(r.source) as SongSource,
    publishedAt: str(r.published_at),
    lastChecked: str(r.last_checked),
  };
}

export class SupabaseCatalogueTransferStore
  implements CatalogueExportSource, CatalogueImportTarget
{
  private readonly db: SupabaseClient;
  private readonly writers: SupabaseCatalogueStore;

  constructor(db: SupabaseClient) {
    this.db = db;
    this.writers = new SupabaseCatalogueStore(db);
  }

  // export --------------------------------------------------------------------

  async listExportChannels(): Promise<ExportChannel[]> {
    const channels = check(
      "listExportChannels",
      await this.db
        .from("channels")
        .select("channel_id, title, handle, thumbnail_url, language, starred, kids_safe")
        .neq("channel_id", LIBRARY_CHANNEL_ID)
        .order("channel_id"),
    ) as Row[];
    const states = check(
      "listExportChannels.sync",
      await this.db
        .from("sync_state")
        .select("channel_id, status, uploads_playlist_id, last_full_sync, last_refresh"),
    ) as Row[];
    const byId = new Map(states.map((s) => [String(s.channel_id), s]));
    return channels.map((c) => {
      const s = byId.get(String(c.channel_id));
      return {
        channelId: String(c.channel_id),
        title: str(c.title),
        handle: str(c.handle),
        thumbnailUrl: str(c.thumbnail_url),
        language: (str(c.language) as Language | null) ?? null,
        starred: c.starred === true,
        kidsSafe: c.kids_safe === true,
        sync: s
          ? {
              status: String(s.status) as SyncStateRow["status"],
              uploadsPlaylistId: str(s.uploads_playlist_id),
              lastFullSync: str(s.last_full_sync),
              lastRefresh: str(s.last_refresh),
            }
          : null,
      };
    });
  }

  async pageExportVideos(after: string | null, limit: number): Promise<VideoRow[]> {
    let q = this.db
      .from("catalogue_videos")
      .select(VIDEO_COLUMNS)
      .in("source", [...EXPORTED_SOURCES])
      .eq("embeddable", true)
      .eq("hidden", false)
      .is("recheck_missing_since", null)
      .order("video_id")
      .limit(limit);
    if (after) q = q.gt("video_id", after);
    return (check("pageExportVideos", await q) as Row[]).map(videoFromDb);
  }

  // import --------------------------------------------------------------------

  async existingChannels(channelIds: string[]): Promise<Set<string>> {
    const out = new Set<string>();
    for (let i = 0; i < channelIds.length; i += IN_SLICE) {
      const data = check(
        "existingChannels",
        await this.db
          .from("channels")
          .select("channel_id")
          .in("channel_id", channelIds.slice(i, i + IN_SLICE)),
      ) as Row[];
      for (const r of data) out.add(String(r.channel_id));
    }
    return out;
  }

  async syncStates(channelIds: string[]): Promise<Map<string, LocalSyncState>> {
    const out = new Map<string, LocalSyncState>();
    for (let i = 0; i < channelIds.length; i += IN_SLICE) {
      const data = check(
        "syncStates",
        await this.db
          .from("sync_state")
          .select("channel_id, status, next_page_token, videos_seen, last_full_sync")
          .in("channel_id", channelIds.slice(i, i + IN_SLICE)),
      ) as Row[];
      for (const r of data)
        out.set(String(r.channel_id), {
          channelId: String(r.channel_id),
          status: String(r.status) as SyncStateRow["status"],
          nextPageToken: str(r.next_page_token),
          videosSeen: num(r.videos_seen) ?? 0,
          lastFullSync: str(r.last_full_sync),
        });
    }
    return out;
  }

  async insertChannel(row: ChannelUpsert): Promise<void> {
    await this.writers.insertChannelIfAbsent(row);
  }

  async insertSyncState(row: Omit<SyncStateRow, "lastError" | "nextPageToken">): Promise<void> {
    check(
      "insertSyncState",
      await this.db.from("sync_state").upsert(
        {
          channel_id: row.channelId,
          uploads_playlist_id: row.uploadsPlaylistId,
          status: row.status,
          videos_seen: row.videosSeen,
          last_full_sync: row.lastFullSync,
          last_refresh: row.lastRefresh,
        },
        { onConflict: "channel_id", ignoreDuplicates: true },
      ),
    );
  }

  async markSyncedIfUntouched(
    channelId: string,
    patch: Pick<SyncStateRow, "uploadsPlaylistId" | "lastFullSync" | "lastRefresh" | "videosSeen">,
  ): Promise<boolean> {
    const data = check(
      "markSyncedIfUntouched",
      await this.db
        .from("sync_state")
        .update({
          status: "synced",
          // Keep a playlist id this database already resolved.
          ...(patch.uploadsPlaylistId ? { uploads_playlist_id: patch.uploadsPlaylistId } : {}),
          last_full_sync: patch.lastFullSync,
          last_refresh: patch.lastRefresh,
          videos_seen: patch.videosSeen,
          last_error: null,
        })
        .eq("channel_id", channelId)
        .eq("status", "pending")
        .is("next_page_token", null)
        .is("last_full_sync", null)
        .eq("videos_seen", 0)
        .select("channel_id"),
    ) as Row[];
    return data.length === 1;
  }

  async localVideos(videoIds: string[]): Promise<Map<string, LocalVideo>> {
    const out = new Map<string, LocalVideo>();
    for (let i = 0; i < videoIds.length; i += IN_SLICE) {
      const data = check(
        "localVideos",
        await this.db
          .from("catalogue_videos")
          .select(`${VIDEO_COLUMNS}, locked, hidden`)
          .in("video_id", videoIds.slice(i, i + IN_SLICE)),
      ) as Row[];
      for (const r of data)
        out.set(String(r.video_id), {
          ...videoFromDb(r),
          locked: r.locked === true,
          hidden: r.hidden === true,
        });
    }
    return out;
  }

  async upsertVideos(rows: VideoRow[], mode: "replace" | "insert-missing"): Promise<void> {
    await this.writers.upsertVideos(rows, mode);
  }
}
