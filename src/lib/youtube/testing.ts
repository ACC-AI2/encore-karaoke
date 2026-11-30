/**
 * Test doubles: an in-memory `RouteStore` and a fake YouTube Data API behind a `fetch`
 * function, so tests drive the real client (and its cost accounting) end to end.
 * Response shapes follow the captured fixtures in __fixtures__/. Not used at runtime.
 */
import type { FetchLike } from "./api";
import {
  pacificDay,
  type ChannelRow,
  type ChannelUpsert,
  type FailureReport,
  type StoredVideoInfo,
  type SyncStateRow,
  type UserQuotaKind,
  type VideoRow,
} from "./sync";
import type { RouteStore, SearchLanguage } from "./handlers";
import type { ParsedUpdate, ReparseStore } from "./reparse";
import type { Song } from "../room/types";

// ---------------------------------------------------------------------------
// In-memory store

export class MemoryStore implements RouteStore, ReparseStore {
  channels = new Map<string, ChannelRow>();
  videos = new Map<string, VideoRow>();
  syncStates = new Map<string, SyncStateRow>();
  usage = new Map<string, number>(); // `${day}|${kind}`
  reports: (FailureReport & { checkedAt: string | null })[] = [];
  fallbacks = new Map<string, { videoIds: string[]; fetchedAt: string }>();
  /** User ids that are participants of a live room. */
  liveParticipants = new Set<string>();
  /** Videos a curator hid (catalogue_videos.hidden). */
  hidden = new Set<string>();
  /** Videos a curator edited by hand (catalogue_videos.locked): parsed fields frozen. */
  locked = new Set<string>();
  /** The worker lock: holder and expiry (ms). */
  lock: { holder: string; until: number } | null = null;
  userQuota = new Map<string, number>(); // `${day}|${user}|${kind}`
  /** Throw from upsertVideos on the Nth call (1-based) to simulate a crash. */
  crashOnUpsert: number | null = null;
  upsertCalls = 0;

  private readonly now: () => Date;
  constructor(now: () => Date = () => new Date()) {
    this.now = now;
  }

  async getChannel(id: string) {
    return this.channels.get(id) ?? null;
  }
  async upsertChannel(row: ChannelUpsert) {
    const prev = this.channels.get(row.channelId) ?? {
      channelId: row.channelId,
      title: null,
      handle: null,
      thumbnailUrl: null,
      language: null,
      starred: false,
      kidsSafe: false,
      householdId: "00000000-0000-4000-8000-000000000001",
    };
    const defined = Object.fromEntries(Object.entries(row).filter(([, v]) => v !== undefined));
    this.channels.set(row.channelId, { ...prev, ...defined } as ChannelRow);
  }
  async insertChannelIfAbsent(row: ChannelUpsert) {
    if (!this.channels.has(row.channelId)) await this.upsertChannel(row);
  }

  async listSyncStates() {
    return [...this.syncStates.values()].map((s) => ({ ...s }));
  }
  async getSyncState(id: string) {
    const s = this.syncStates.get(id);
    return s ? { ...s } : null;
  }
  async ensureSyncState(channelId: string, uploadsPlaylistId: string | null) {
    if (!this.channels.has(channelId)) throw new Error("FK: sync_state.channel_id -> channels");
    if (!this.syncStates.has(channelId))
      this.syncStates.set(channelId, {
        channelId,
        uploadsPlaylistId,
        nextPageToken: null,
        status: "pending",
        videosSeen: 0,
        lastFullSync: null,
        lastRefresh: null,
        lastError: null,
      });
    return { ...this.syncStates.get(channelId)! };
  }
  async updateSyncState(id: string, patch: Partial<Omit<SyncStateRow, "channelId">>) {
    const s = this.syncStates.get(id);
    if (!s) throw new Error(`no sync_state ${id}`);
    this.syncStates.set(id, { ...s, ...patch });
  }

  async getStoredVideos(ids: string[]) {
    const out = new Map<string, StoredVideoInfo>();
    for (const id of ids) {
      const v = this.videos.get(id);
      if (v)
        out.set(id, {
          source: v.source,
          embeddable: v.embeddable,
          hidden: this.hidden.has(id),
          lastChecked: v.lastChecked,
        });
    }
    return out;
  }
  async upsertVideos(rows: VideoRow[], mode: "replace" | "insert-missing") {
    this.upsertCalls++;
    if (this.crashOnUpsert !== null && this.upsertCalls === this.crashOnUpsert)
      throw new Error("simulated crash");
    for (const r of rows) {
      if (mode === "insert-missing" && this.videos.has(r.videoId)) continue;
      this.videos.set(r.videoId, { ...r });
    }
  }
  async setVideoAvailability(
    updates: { videoId: string; embeddable: boolean; lastChecked: string }[],
  ) {
    for (const u of updates) {
      const v = this.videos.get(u.videoId);
      if (v)
        this.videos.set(u.videoId, { ...v, embeddable: u.embeddable, lastChecked: u.lastChecked });
    }
  }

  private recheckable() {
    return [...this.videos.values()].filter(
      (v) =>
        v.source !== "library" &&
        !v.videoId.startsWith("file:") &&
        v.embeddable &&
        !this.hidden.has(v.videoId),
    );
  }
  async countRecheckable() {
    return this.recheckable().length;
  }
  /** catalogue_videos.recheck_missing_since. */
  missingSince = new Map<string, string>();
  async listOldestChecked(limit: number) {
    const m = (id: string) => (this.missingSince.has(id) ? 0 : 1);
    return this.recheckable()
      .sort(
        (a, b) =>
          m(a.videoId) - m(b.videoId) ||
          (a.lastChecked === null ? -1 : 0) - (b.lastChecked === null ? -1 : 0) ||
          (a.lastChecked ?? "").localeCompare(b.lastChecked ?? "") ||
          a.videoId.localeCompare(b.videoId),
      )
      .slice(0, limit)
      .map((v) => ({
        videoId: v.videoId,
        lastChecked: v.lastChecked,
        missingSince: this.missingSince.get(v.videoId) ?? null,
      }));
  }
  async setRecheckResults(
    updates: {
      videoId: string;
      embeddable: boolean;
      lastChecked: string;
      missingSince: string | null;
    }[],
  ) {
    for (const u of updates) {
      const v = this.videos.get(u.videoId);
      if (!v) continue;
      this.videos.set(u.videoId, { ...v, embeddable: u.embeddable, lastChecked: u.lastChecked });
      if (u.missingSince) this.missingSince.set(u.videoId, u.missingSince);
      else this.missingSince.delete(u.videoId);
    }
  }

  async listUncheckedReports(limit: number) {
    return this.reports
      .filter((r) => !r.checkedAt && !r.videoId.startsWith("file:"))
      .slice(0, limit)
      .map(({ id, videoId }) => ({ id, videoId }));
  }
  async markReportsChecked(ids: string[], at: string) {
    for (const r of this.reports) if (ids.includes(r.id)) r.checkedAt = at;
  }

  async recordUsage(kind: "units" | "search", count: number) {
    if (count < 0) throw new Error("count must be >= 0");
    const key = `${pacificDay(this.now())}|${kind}`;
    const total = (this.usage.get(key) ?? 0) + count;
    this.usage.set(key, total);
    return total;
  }
  usageOn(day: string, kind: "units" | "search") {
    return this.usage.get(`${day}|${kind}`) ?? 0;
  }

  async getSongs(videoIds: string[]): Promise<Song[]> {
    const out: Song[] = [];
    for (const id of videoIds) {
      const v = this.videos.get(id);
      if (!v || !v.embeddable || this.hidden.has(id)) continue;
      const c = v.channelId ? this.channels.get(v.channelId) : undefined;
      out.push({
        videoId: v.videoId,
        song: v.song,
        artist: v.artist,
        versionTags: v.versionTags,
        rawTitle: v.rawTitle,
        channelId: v.channelId,
        channelTitle: c?.title ?? null,
        durationSeconds: v.durationSeconds,
        language: v.language,
        thumbnailUrl: v.thumbnailUrl,
        source: v.source,
        starredChannel: c?.starred ?? false,
      });
    }
    return out;
  }
  async getSearchFallback(q: string, lang: SearchLanguage) {
    return this.fallbacks.get(`${q}|${lang}`) ?? null;
  }
  async saveSearchFallback(q: string, lang: SearchLanguage, videoIds: string[]) {
    this.fallbacks.set(`${q}|${lang}`, { videoIds, fetchedAt: this.now().toISOString() });
  }
  async isLiveParticipant(userId: string) {
    return this.liveParticipants.has(userId);
  }
  async listChannels() {
    return [...this.channels.values()];
  }
  async listForReparse(after: string | null, limit: number) {
    return [...this.videos.values()]
      .filter(
        (v) =>
          !this.locked.has(v.videoId) &&
          v.source !== "library" &&
          (after === null || v.videoId > after),
      )
      .sort((a, b) => (a.videoId < b.videoId ? -1 : 1))
      .slice(0, limit)
      .map((v) => ({
        videoId: v.videoId,
        channelId: v.channelId,
        rawTitle: v.rawTitle,
        artist: v.artist,
        song: v.song,
        versionTags: v.versionTags,
        language: v.language,
      }));
  }
  updateParsedCalls = 0;
  async updateParsed(updates: ParsedUpdate[]) {
    this.updateParsedCalls++;
    for (const u of updates) {
      const v = this.videos.get(u.videoId);
      if (!v || this.locked.has(u.videoId)) continue; // like the curation trigger
      this.videos.set(u.videoId, {
        ...v,
        artist: u.artist,
        song: u.song,
        versionTags: u.versionTags,
        language: u.language,
      });
    }
  }
  async acquireWorkerLock(holder: string, ttlMs: number) {
    const now = this.now().getTime();
    if (this.lock && this.lock.holder !== holder && this.lock.until > now) return false;
    this.lock = { holder, until: now + ttlMs };
    return true;
  }
  async releaseWorkerLock(holder: string) {
    if (this.lock?.holder === holder) this.lock = null;
  }
  async consumeUserQuota(userId: string, kind: UserQuotaKind, limit: number) {
    // Single-threaded JS: read-check-write here is atomic, like the SQL function.
    const key = `${pacificDay(this.now())}|${userId}|${kind}`;
    const n = this.userQuota.get(key) ?? 0;
    if (n >= limit) return null;
    this.userQuota.set(key, n + 1);
    return n + 1;
  }
}

// ---------------------------------------------------------------------------
// Fake YouTube Data API v3

export interface FakeVideo {
  id: string;
  title: string;
  /** Default true. */
  embeddable?: boolean;
  privacy?: "public" | "private" | "unlisted";
  /** Listed in the playlist but absent from videos.list (deleted/private). */
  missing?: boolean;
  live?: "none" | "upcoming" | "live";
  durationIso?: string;
  audioLanguage?: string;
}

export interface FakeChannel {
  id: string;
  title: string;
  handle: string;
  /** Newest first, like a real uploads playlist. */
  videos: FakeVideo[];
  /** Extra items placed at these playlist positions (duplicates across pages). */
  duplicateAt?: { position: number; videoId: string }[];
}

type Override = { status: number; body: unknown };

export class FakeYouTube {
  readonly channels = new Map<string, FakeChannel>();
  readonly calls: { method: string; params: Record<string, string> }[] = [];
  readonly searchResults = new Map<string, FakeVideo[]>();
  /** Next responses per method (consumed in order) override the normal answer. */
  readonly overrides = new Map<string, Override[]>();
  /** Every request whose method matches fails with this, until cleared. */
  failAll: { method: string; override: Override } | null = null;
  /** Keys seen in URLs, so tests can assert the key is only ever sent there. */
  keysSeen = new Set<string>();

  addChannel(c: FakeChannel) {
    this.channels.set(c.id, c);
    return this;
  }

  private video(id: string): (FakeVideo & { channel: FakeChannel }) | null {
    for (const c of this.channels.values()) {
      const v = c.videos.find((x) => x.id === id);
      if (v) return { ...v, channel: c };
    }
    for (const list of this.searchResults.values()) {
      const v = list.find((x) => x.id === id);
      if (v)
        return {
          ...v,
          channel: {
            id: "UCsearchresultchannel0001",
            title: "Some Karaoke",
            handle: "@some",
            videos: [],
          },
        };
    }
    return null;
  }

  private playlistOf(playlistId: string): string[] | null {
    const c = this.channels.get(`UC${playlistId.slice(2)}`);
    if (!c) return null;
    const ids = c.videos.map((v) => v.id);
    for (const d of c.duplicateAt ?? []) ids.splice(d.position, 0, d.videoId);
    return ids;
  }

  count(method: string): number {
    return this.calls.filter((c) => c.method === method).length;
  }

  readonly fetch: FetchLike = async (input) => {
    const url = new URL(input);
    const method = `${url.pathname.split("/").pop()}.list`;
    const params = Object.fromEntries(url.searchParams);
    this.keysSeen.add(params.key);
    delete params.key;
    this.calls.push({ method, params });
    const json = (status: number, body: unknown) =>
      new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json" },
      });

    if (this.failAll && this.failAll.method === method)
      return json(this.failAll.override.status, this.failAll.override.body);
    const queued = this.overrides.get(method);
    if (queued?.length) {
      const o = queued.shift()!;
      return json(o.status, o.body);
    }

    if (method === "channels.list") {
      const c = params.id
        ? this.channels.get(params.id)
        : [...this.channels.values()].find(
            (x) =>
              x.handle.toLowerCase() === (params.forHandle ?? "").toLowerCase() ||
              x.handle.slice(1).toLowerCase() === (params.forUsername ?? "").toLowerCase(),
          );
      if (!c)
        return json(200, {
          kind: "youtube#channelListResponse",
          pageInfo: { totalResults: 0, resultsPerPage: 5 },
        });
      return json(200, {
        items: [
          {
            id: c.id,
            snippet: {
              title: c.title,
              customUrl: c.handle,
              thumbnails: { high: { url: `https://yt3.example/${c.id}=s800` } },
            },
            contentDetails: { relatedPlaylists: { likes: "", uploads: `UU${c.id.slice(2)}` } },
          },
        ],
      });
    }

    if (method === "playlistItems.list") {
      const ids = this.playlistOf(params.playlistId);
      if (!ids)
        return json(404, {
          error: {
            code: 404,
            message:
              "The playlist identified with the request's <code>playlistId</code> parameter cannot be found.",
            errors: [{ reason: "playlistNotFound", domain: "youtube.playlistItem" }],
          },
        });
      const size = Number(params.maxResults ?? 5);
      const offset = params.pageToken ? Number(/^p(\d+)$/.exec(params.pageToken)?.[1] ?? NaN) : 0;
      if (!Number.isFinite(offset))
        return json(400, {
          error: {
            code: 400,
            message: "Invalid page token",
            errors: [{ reason: "invalidPageToken" }],
          },
        });
      const slice = ids.slice(offset, offset + size);
      const next = offset + size < ids.length ? `p${offset + size}` : undefined;
      return json(200, {
        ...(next ? { nextPageToken: next } : {}),
        pageInfo: { totalResults: ids.length, resultsPerPage: size },
        items: slice.map((id) => {
          const v = this.video(id);
          const hidden = v?.missing;
          return {
            snippet: {
              title: hidden
                ? v?.privacy === "private"
                  ? "Private video"
                  : "Deleted video"
                : v?.title,
              resourceId: { videoId: id },
            },
            contentDetails: {
              videoId: id,
              ...(hidden ? {} : { videoPublishedAt: "2026-11-01T00:00:00Z" }),
            },
            status: { privacyStatus: hidden && v?.privacy === "private" ? "private" : "public" },
          };
        }),
      });
    }

    if (method === "videos.list") {
      const ids = (params.id ?? "").split(",").filter(Boolean);
      if (ids.length > 50)
        return json(400, {
          error: { code: 400, message: "too many ids", errors: [{ reason: "badRequest" }] },
        });
      const items = [];
      for (const id of ids) {
        const v = this.video(id);
        if (!v || v.missing) continue;
        items.push({
          id,
          snippet: {
            publishedAt: "2026-11-01T00:00:00Z",
            channelId: v.channel.id,
            title: v.title,
            thumbnails: { high: { url: `https://i.ytimg.com/vi/${id}/hqdefault.jpg` } },
            channelTitle: v.channel.title,
            liveBroadcastContent: v.live ?? "none",
            ...(v.audioLanguage ? { defaultAudioLanguage: v.audioLanguage } : {}),
          },
          contentDetails:
            v.live === "upcoming" ? { duration: "P0D" } : { duration: v.durationIso ?? "PT3M30S" },
          status: {
            uploadStatus: "processed",
            privacyStatus: v.privacy ?? "public",
            embeddable: v.embeddable ?? true,
          },
        });
      }
      return json(200, {
        items,
        pageInfo: { totalResults: items.length, resultsPerPage: items.length },
      });
    }

    if (method === "search.list") {
      const list = this.searchResults.get(params.q) ?? [];
      return json(200, {
        items: list.map((v) => ({
          id: { kind: "youtube#video", videoId: v.id },
          snippet: {
            title: v.title.replace(/&/g, "&amp;").replace(/'/g, "&#39;"),
            channelId: "UCsearchresultchannel0001",
            channelTitle: "Some Karaoke",
            thumbnails: { high: { url: `https://i.ytimg.com/vi/${v.id}/hqdefault.jpg` } },
          },
        })),
      });
    }
    return json(404, { error: { code: 404, message: "unknown method" } });
  };
}

/** Deterministic 11-character video ids. */
export function vid(prefix: string, n: number): string {
  return `${prefix}${String(n).padStart(11 - prefix.length, "0")}`.slice(0, 11);
}

/** A channel id in the real format (UC + 22 chars). */
export function chan(tag: string): string {
  return `UC${tag.padEnd(22, "x")}`.slice(0, 24);
}

export function makeChannel(
  tag: string,
  count: number,
  opts: { title?: string; videoFor?: (i: number) => Partial<FakeVideo> } = {},
): FakeChannel {
  const videos: FakeVideo[] = [];
  for (let i = 0; i < count; i++)
    videos.push({
      id: vid(tag.slice(0, 3), i),
      title: `Artist ${i} - Song ${i} (Karaoke Version)`,
      ...opts.videoFor?.(i),
    });
  return {
    id: chan(tag),
    title: opts.title ?? `${tag} Karaoke`,
    handle: `@${tag.toLowerCase()}`,
    videos,
  };
}

export const quotaExceededBody = {
  error: {
    code: 403,
    message:
      'The request cannot be completed because you have exceeded your <a href="/youtube/v3/getting-started#quota">quota</a>.',
    errors: [{ message: "quota", domain: "youtube.quota", reason: "quotaExceeded" }],
  },
};
