/**
 * Channel administration: stats, star/unstar, add (queues a sync for the worker; never
 * syncs inside the request), sample before adding, stop syncing. Server-only.
 */
import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import { isPlayable, MAX_RESULTS_PER_PAGE, type YouTubeClient } from "../youtube/api";
import { starChannel } from "../youtube/channels";
import { SupabaseCatalogueStore } from "../youtube/supabase-store";
import { resolveChannel, uploadsPlaylistFor, type SyncStateRow } from "../youtube/sync";
import type { Language } from "../room/types";
import { AdminActionError } from "./action";
import type { ChannelSample, ChannelStat } from "./types";

type Row = Record<string, unknown>;
const str = (v: unknown): string | null => (typeof v === "string" ? v : null);
const int = (v: unknown): number =>
  typeof v === "number" ? v : typeof v === "string" && v !== "" && !isNaN(+v) ? +v : 0;

/** Search lists 60 to 900 seconds (supabase/README.md); that is "song length" here too. */
export const SONG_MIN_SECONDS = 60;
export const SONG_MAX_SECONDS = 900;
/** Uploads read by "sample before adding": 2 pages, so 1 + 2 + 2 = 5 units. */
export const SAMPLE_PAGES = 2;
export const SAMPLE_UNITS = 1 + 2 * SAMPLE_PAGES;

export async function channelStats(db: SupabaseClient): Promise<ChannelStat[]> {
  const [stats, states] = await Promise.all([
    db.rpc("admin_channel_stats"),
    new SupabaseCatalogueStore(db).listSyncStates(),
  ]);
  if (stats.error) throw new Error(`admin_channel_stats: ${stats.error.message}`);
  const byId = new Map<string, SyncStateRow>(states.map((s) => [s.channelId, s]));
  return ((stats.data ?? []) as Row[]).map((r) => {
    const id = String(r.channel_id);
    const s = byId.get(id) ?? null;
    return {
      channelId: id,
      title: str(r.title),
      handle: str(r.handle),
      language: (str(r.language) as Language | null) ?? null,
      starred: r.starred === true,
      syncStatus:
        r.synced === true ? ((str(r.sync_status) as ChannelStat["syncStatus"]) ?? "pending") : null,
      syncResuming: Boolean(s?.nextPageToken),
      videosSeen: s?.videosSeen ?? null,
      lastSync: latest(str(r.last_refresh), str(r.last_full_sync)),
      lastError: str(r.last_error),
      videos: int(r.videos),
      playable: int(r.playable),
      usable: int(r.usable),
      hidden: int(r.hidden),
    };
  });
}

function latest(a: string | null, b: string | null): string | null {
  if (!a) return b;
  if (!b) return a;
  return a > b ? a : b;
}

export async function setStarred(db: SupabaseClient, channelId: string, starred: boolean) {
  const { data, error } = await db
    .from("channels")
    .update({ starred })
    .eq("channel_id", channelId)
    .select("channel_id");
  if (error) throw new Error(`star: ${error.message}`);
  if (!data?.length) throw new AdminActionError("No such channel.");
}

/** Stop syncing: the channel and its videos stay; the worker no longer refreshes it. */
export async function stopSync(db: SupabaseClient, channelId: string) {
  const { error } = await db.from("sync_state").delete().eq("channel_id", channelId);
  if (error) throw new Error(`stop sync: ${error.message}`);
}

/** Queue a known channel for the worker (free: the uploads playlist id is derived). */
export async function startSync(db: SupabaseClient, channelId: string) {
  const store = new SupabaseCatalogueStore(db);
  if (!(await store.getChannel(channelId))) throw new AdminActionError("No such channel.");
  const s = await store.ensureSyncState(channelId, uploadsPlaylistFor(channelId));
  if (s.status === "error")
    await store.updateSyncState(channelId, { status: "pending", lastError: null });
}

export interface AddChannelInput {
  input: string;
  language: Language | null;
  starred: boolean;
  sync: boolean;
}

/** 1 unit (channels.list). With sync on, the worker picks the channel up on its next pass. */
export async function addChannel(db: SupabaseClient, api: YouTubeClient, a: AddChannelInput) {
  const store = new SupabaseCatalogueStore(db);
  if (a.sync) {
    const c = await starChannel(store, api, a.input, { language: a.language, starred: a.starred });
    return { channelId: c.channelId, title: c.title, syncStatus: c.sync.status };
  }
  const c = await resolveChannel(api, a.input);
  await store.upsertChannel({
    channelId: c.channelId,
    ...(c.title ? { title: c.title } : {}),
    ...(c.handle ? { handle: c.handle } : {}),
    ...(c.thumbnailUrl ? { thumbnailUrl: c.thumbnailUrl } : {}),
    language: a.language,
    starred: a.starred,
  });
  return { channelId: c.channelId, title: c.title, syncStatus: null };
}

/**
 * Look at a channel's newest uploads before adding it: how many are song length, and
 * how many of those YouTube lets us embed. 5 units (channels.list, 2 playlist pages,
 * 2 videos.list batches). Writes nothing.
 */
export async function sampleChannel(
  db: SupabaseClient,
  api: YouTubeClient,
  input: string,
): Promise<ChannelSample> {
  let spent = 0;
  const c = await resolveChannel(api, input);
  spent += 1;
  const uploads = c.uploadsPlaylistId ?? uploadsPlaylistFor(c.channelId);
  if (!uploads) throw new AdminActionError("That channel has no uploads list.");
  const ids: string[] = [];
  let token: string | null = null;
  for (let p = 0; p < SAMPLE_PAGES; p++) {
    const r = await api.playlistItemsList(uploads, token);
    spent += r.cost.units;
    for (const it of r.data.items) if (!ids.includes(it.videoId)) ids.push(it.videoId);
    token = r.data.nextPageToken;
    if (!token) break;
  }
  let songLength = 0;
  let playableSongLength = 0;
  let playable = 0;
  const examplesPlayable: string[] = [];
  const examplesBlocked: string[] = [];
  for (let i = 0; i < ids.length; i += MAX_RESULTS_PER_PAGE) {
    const r = await api.videosList(ids.slice(i, i + MAX_RESULTS_PER_PAGE));
    spent += r.cost.units;
    for (const v of r.data) {
      const ok = isPlayable(v);
      const d = v.durationSeconds;
      const song = d !== null && d >= SONG_MIN_SECONDS && d <= SONG_MAX_SECONDS;
      if (ok) playable++;
      if (song) {
        songLength++;
        if (ok) {
          playableSongLength++;
          if (examplesPlayable.length < 3) examplesPlayable.push(v.title);
        } else if (examplesBlocked.length < 3) examplesBlocked.push(v.title);
      }
    }
  }
  const store = new SupabaseCatalogueStore(db);
  const [known, state] = await Promise.all([
    store.getChannel(c.channelId),
    store.getSyncState(c.channelId),
  ]);
  return {
    channelId: c.channelId,
    title: c.title,
    handle: c.handle,
    alreadyKnown: Boolean(known),
    alreadySynced: Boolean(state),
    sampled: ids.length,
    songLength,
    playableSongLength,
    playable,
    examplesPlayable,
    examplesBlocked,
    unitsSpent: spent,
  };
}
