/** `ImportStore` on Supabase (service role). Server-only. */
import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Language } from "../room/types";
import { pacificDay, type VideoRow } from "../youtube/sync";
import type { ChannelContext, ExistingVideo, ImportStore } from "./import";

type Row = Record<string, unknown>;
const str = (v: unknown): string | null => (typeof v === "string" ? v : null);

function check<T>(op: string, r: { data: T; error: { message: string } | null }): T {
  if (r.error) throw new Error(`${op}: ${r.error.message}`);
  return r.data;
}

export async function unitsToday(db: SupabaseClient, now = new Date()): Promise<number> {
  const data = check(
    "api_usage",
    await db
      .from("api_usage")
      .select("count")
      .eq("day", pacificDay(now))
      .eq("kind", "units")
      .maybeSingle(),
  );
  return typeof (data as Row | null)?.count === "number" ? ((data as Row).count as number) : 0;
}

export class SupabaseImportStore implements ImportStore {
  constructor(private readonly db: SupabaseClient) {}

  async getExisting(videoIds: string[]) {
    const out = new Map<string, ExistingVideo>();
    for (let i = 0; i < videoIds.length; i += 200) {
      const data = check(
        "getExisting",
        await this.db
          .from("catalogue_videos")
          .select(
            "video_id, hidden, raw_title, artist, song, version_tags, duration_seconds, thumbnail_url, channel_id",
          )
          .in("video_id", videoIds.slice(i, i + 200)),
      ) as Row[];
      const titles = await this.channelTitles(
        data.map((r) => str(r.channel_id)).filter((c): c is string => Boolean(c)),
      );
      for (const r of data)
        out.set(String(r.video_id), {
          hidden: r.hidden === true,
          rawTitle: String(r.raw_title ?? ""),
          artist: str(r.artist),
          song: String(r.song ?? ""),
          versionTags: Array.isArray(r.version_tags) ? (r.version_tags as string[]) : [],
          durationSeconds: typeof r.duration_seconds === "number" ? r.duration_seconds : null,
          channelTitle: titles.get(String(r.channel_id))?.title ?? null,
          thumbnailUrl: str(r.thumbnail_url),
        });
    }
    return out;
  }

  private async channelTitles(ids: string[]) {
    const out = new Map<string, ChannelContext>();
    const unique = [...new Set(ids)];
    if (!unique.length) return out;
    const data = check(
      "channels",
      await this.db.from("channels").select("channel_id, title, language").in("channel_id", unique),
    ) as Row[];
    for (const r of data)
      out.set(String(r.channel_id), {
        title: str(r.title),
        language: (str(r.language) as Language | null) ?? null,
      });
    return out;
  }

  getChannels(channelIds: string[]) {
    return this.channelTitles(channelIds);
  }

  unitsToday() {
    return unitsToday(this.db);
  }

  async insertVideos(rows: (VideoRow & { locked: boolean })[]) {
    const data = check(
      "insertVideos",
      await this.db
        .from("catalogue_videos")
        .upsert(
          rows.map((v) => ({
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
            source: "manual",
            published_at: v.publishedAt,
            last_checked: v.lastChecked,
            locked: v.locked,
          })),
          { onConflict: "video_id", ignoreDuplicates: true },
        )
        .select("video_id"),
    ) as Row[] | null;
    return (data ?? []).map((r) => String(r.video_id));
  }

  async insertChannelsIfAbsent(channels: { channelId: string; title: string | null }[]) {
    check(
      "insertChannelsIfAbsent",
      await this.db.from("channels").upsert(
        channels.map((c) => ({ channel_id: c.channelId, title: c.title, starred: false })),
        { onConflict: "channel_id", ignoreDuplicates: true },
      ),
    );
  }
}
