/**
 * Logic for the YouTube route handlers, as plain `Request -> Response` functions over
 * injected dependencies so they are unit-tested with fakes. The `route.ts` files in
 * src/app/api/ only build the real dependencies (./server.ts) and call these.
 *
 * Contract (for the room client):
 *   POST /api/search/youtube  { query, language?, limit? }  -> 200 Song[]
 *   POST /api/songs/resolve   { input }                     -> 200 Song
 *   Errors: non-2xx with { error: { code: RoomErrorCode, message } }. Messages are our
 *   own fixed text; nothing from YouTube's error bodies reaches the client.
 *   Every call needs `Authorization: Bearer <Supabase access token>`.
 *
 * Who may call: a user (anonymous sessions included) who is a participant of a room that
 * is live (`lobby` or `open`, and active in the last 12 hours), checked server-side with the secret key from the user id
 * Supabase Auth returns for the token.
 *
 * Spending limits (anonymous identities are cheap, so every cap also has a global one):
 *   search:  5 live searches per user per day, and none once the day's search bucket
 *            reaches 90 of Google's 100. A cached search_fallbacks hit is free.
 *   resolve: a video already in the catalogue is free (hidden -> song_not_found, not
 *            embeddable -> not_embeddable, without calling YouTube). Otherwise a
 *            key-backed lookup (1 unit) if the user has had fewer than 30 today, all
 *            users fewer than 300, and the day's unit total is under the routes' stop
 *            (6,000 of 9,000; see ./budget). Past any of those, keyless oEmbed, itself
 *            capped at 30 per user and 500 overall per day -> quota_exhausted.
 * Counters are taken atomically *before* calling YouTube (consume_user_quota), so two
 * concurrent requests can't both slip under a cap. App-wide counters use COUNTER_IDS;
 * the per-user oEmbed counter uses a derived id (scopedCounterId), as api_user_usage
 * only has the kinds "search" and "resolve".
 */
import { z } from "zod";
import { isPlayable, type FetchLike, type YouTubeClient, type YtVideo } from "./api";
import { extractVideoId, fetchOEmbed, OEmbedError } from "./oembed";
import { parseTitle } from "./parse-title";
import { SEARCH_BUCKET_STOP } from "./budget";
import {
  asQuotaStop,
  COUNTER_IDS,
  QuotaStop,
  videoRowFromApi,
  type CatalogueStore,
  type QuotaGuard,
  type VideoRow,
} from "./sync";
import { YOUTUBE_SEARCH_NOT_SET_UP } from "../room/errors";
import { SONG_LANGUAGES } from "../room/languages";
import type { Language, RoomErrorCode, Song } from "../room/types";

export type SearchLanguage = Language | "any";
export type { UserQuotaKind } from "./sync";

export const LIMITS = {
  searchesPerUserPerDay: 5,
  /** Global stop for live search, below Google's 100 a day. */
  searchBucketStop: SEARCH_BUCKET_STOP,
  /** Key-backed (1 unit) resolves per user per day. */
  resolvesPerUserPerDay: 30,
  /** Key-backed resolves across all users per day. */
  keyResolvesPerDay: 300,
  /** Keyless oEmbed resolves per user per day. */
  oembedResolvesPerUserPerDay: 30,
  /** Keyless oEmbed resolves across all users per day. */
  oembedResolvesPerDay: 500,
  maxBodyBytes: 10_000,
} as const;

/**
 * A stable per-user id for a counter that api_user_usage has no kind for: SHA-256 of
 * scope + user id shaped as a uuid with version nibble 0, so it never equals a real
 * (version 4) auth user id.
 */
export async function scopedCounterId(scope: string, userId: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(`encore:${scope}:${userId}`),
  );
  const h = [...new Uint8Array(digest).slice(0, 16)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-0${h.slice(13, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}

export interface RouteStore extends CatalogueStore {
  /**
   * Playable (embeddable, not hidden) catalogue rows as Songs, in the order of
   * `videoIds`. For the caller's own results: it ignores catalogue *search* visibility,
   * so a guest's pasted `link` row is returned to them even before a curator promotes it.
   */
  getSongs(videoIds: string[]): Promise<Song[]>;
  getSearchFallback(
    queryNorm: string,
    language: SearchLanguage,
  ): Promise<{ videoIds: string[]; fetchedAt: string } | null>;
  saveSearchFallback(
    queryNorm: string,
    language: SearchLanguage,
    videoIds: string[],
  ): Promise<void>;
  /** Is this user a participant of a live room: lobby or open, and active in the last 12 hours? */
  isLiveParticipant(userId: string): Promise<boolean>;
}

export interface RouteDeps {
  /** Null when Supabase (URL + secret key) isn't configured. */
  store: RouteStore | null;
  /** Access token -> user id, or null when invalid. Null when Supabase isn't configured. */
  verifyToken: ((token: string) => Promise<string | null>) | null;
  /**
   * Null when there's no YouTube key. Its guard should stop units at ROUTE_UNITS_STOP and
   * search at SEARCH_BUCKET_STOP (./budget), as ./server.ts does.
   */
  youtube: { api: YouTubeClient; guard: QuotaGuard } | null;
  oembedFetch?: FetchLike;
  now?: () => Date;
  log?: (line: string) => void;
}

// ---------------------------------------------------------------------------

/** A refusal with its HTTP status and RoomErrorCode (also used by src/lib/library/media-handlers.ts). */
export class HttpError extends Error {
  readonly status: number;
  readonly code: RoomErrorCode;
  constructor(status: number, code: RoomErrorCode, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export function fail(status: number, code: RoomErrorCode, message: string): never {
  throw new HttpError(status, code, message);
}

const NO_STORE = { "cache-control": "no-store" };

function errorResponse(e: HttpError): Response {
  return Response.json(
    { error: { code: e.code, message: e.message } },
    { status: e.status, headers: NO_STORE },
  );
}

function ok(body: unknown): Response {
  return Response.json(body, { status: 200, headers: NO_STORE });
}

/** Read at most `max` bytes of the body, cancelling the stream as soon as it passes. */
export async function readBodyLimited(req: Request, max: number): Promise<string> {
  const declared = req.headers.get("content-length");
  if (declared !== null && (!/^\d+$/.test(declared) || Number(declared) > max))
    fail(413, "unknown", "request body too large");
  if (!req.body) return "";
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => {});
      fail(413, "unknown", "request body too large");
    }
    chunks.push(value);
  }
  const all = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) {
    all.set(c, at);
    at += c.byteLength;
  }
  return new TextDecoder("utf-8", { fatal: false }).decode(all);
}

export async function readJson<S extends z.ZodType>(req: Request, schema: S): Promise<z.infer<S>> {
  if (!(req.headers.get("content-type") ?? "").toLowerCase().includes("application/json"))
    fail(415, "unknown", "send application/json");
  const text = await readBodyLimited(req, LIMITS.maxBodyBytes);
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    fail(400, "unknown", "body is not valid JSON");
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success)
    fail(
      400,
      "unknown",
      `invalid request: ${parsed.error.issues.map((i) => i.path.join(".") || "body").join(", ")}`,
    );
  return parsed.data;
}

function requireBackend(deps: RouteDeps): {
  store: RouteStore;
  verifyToken: (t: string) => Promise<string | null>;
} {
  if (!deps.store || !deps.verifyToken)
    fail(503, "not_configured", "the catalogue backend is not configured");
  return { store: deps.store, verifyToken: deps.verifyToken };
}

/** Signed in (a valid Supabase access token in `Authorization: Bearer`). Returns the user id. */
export async function requireUser(
  req: Request,
  verifyToken: (t: string) => Promise<string | null>,
): Promise<string> {
  const m = /^Bearer\s+(\S+)$/i.exec(req.headers.get("authorization") ?? "");
  if (!m) fail(401, "not_allowed", "sign in first");
  let uid: string | null = null;
  try {
    uid = await verifyToken(m[1]);
  } catch {
    fail(503, "network", "could not verify the session");
  }
  if (!uid) fail(401, "not_allowed", "session is not valid");
  return uid;
}

/** Signed in, and a participant of a live room. Returns the user id. */
async function requireParticipant(
  req: Request,
  store: RouteStore,
  verifyToken: (t: string) => Promise<string | null>,
): Promise<string> {
  const uid = await requireUser(req, verifyToken);
  if (!(await store.isLiveParticipant(uid))) fail(403, "not_joined", "join a room first");
  return uid;
}

/** Run a handler: HttpError becomes its JSON answer, anything else a logged 500. */
export async function handle(
  deps: { log?: (line: string) => void },
  fn: () => Promise<Response>,
): Promise<Response> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof HttpError) return errorResponse(e);
    // Logged on the server only (YouTube messages are already scrubbed of the key).
    deps.log?.(`api error: ${e instanceof Error ? `${e.name}: ${e.message}` : String(e)}`);
    return errorResponse(new HttpError(500, "unknown", "something went wrong"));
  }
}

const THAI = /[฀-๿]/;

/** Key for search_fallbacks: case, width, punctuation and the word "karaoke" don't matter. */
export function normalizeQuery(q: string): string {
  const base = q
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  const stripped = base
    .replace(/\bkaraoke\b|คาราโอเกะ/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return (stripped || base).slice(0, 200);
}

function songFromRow(row: VideoRow, channelTitle: string | null): Song {
  return {
    videoId: row.videoId,
    song: row.song,
    artist: row.artist,
    versionTags: row.versionTags,
    rawTitle: row.rawTitle,
    channelId: row.channelId,
    channelTitle,
    durationSeconds: row.durationSeconds,
    language: row.language,
    thumbnailUrl: row.thumbnailUrl,
    source: row.source,
    starredChannel: false,
  };
}

async function rememberChannels(
  store: RouteStore,
  videos: { channelId: string | null; channelTitle: string | null }[],
): Promise<void> {
  const seen = new Map<string, string | null>();
  for (const v of videos)
    if (v.channelId && !seen.has(v.channelId)) seen.set(v.channelId, v.channelTitle);
  for (const [channelId, title] of seen)
    await store.insertChannelIfAbsent({ channelId, title, starred: false });
}

// ---------------------------------------------------------------------------
// POST /api/search/youtube

const searchSchema = z.object({
  query: z.string().trim().min(1).max(100),
  language: z.enum([...SONG_LANGUAGES, "any"]).default("any"),
  limit: z.number().int().min(1).max(50).default(20),
});

export function handleSearchYouTube(req: Request, deps: RouteDeps): Promise<Response> {
  return handle(deps, async () => {
    const { store, verifyToken } = requireBackend(deps);
    const userId = await requireParticipant(req, store, verifyToken);
    const { query, language, limit } = await readJson(req, searchSchema);
    const queryNorm = normalizeQuery(query);
    if (!queryNorm) fail(400, "unknown", "type a song or an artist");

    // Paid for before: free, and not counted against anyone.
    const cached = await store.getSearchFallback(queryNorm, language);
    if (cached) {
      const songs = await store.getSongs(cached.videoIds);
      if (songs.length > 0 || cached.videoIds.length === 0) return ok(songs.slice(0, limit));
    }

    // No YouTube key on this server (it's optional): the phone stops offering the button.
    if (!deps.youtube) fail(503, "youtube_unavailable", YOUTUBE_SEARCH_NOT_SET_UP);
    const { api, guard } = deps.youtube;
    if (guard.pausedFor("search"))
      fail(429, "quota_exhausted", "YouTube search is used up for today");
    if ((await store.consumeUserQuota(userId, "search", LIMITS.searchesPerUserPerDay)) === null)
      fail(
        429,
        "quota_exhausted",
        `you've used your ${LIMITS.searchesPerUserPerDay} YouTube searches for today`,
      );

    const now = deps.now?.() ?? new Date();
    const thai = language === "th" || THAI.test(query);
    const q = /karaoke|คาราโอเกะ/i.test(query)
      ? query
      : `${query} ${thai ? "คาราโอเกะ" : "karaoke"}`;

    let results;
    try {
      // The guard counts this in the search bucket and refuses past LIMITS.searchBucketStop.
      results = (
        await api.searchList({
          q,
          maxResults: 25,
          // An ISO 639-1 code (en, th, id); "other" and "any" name no one language.
          relevanceLanguage: language === "other" || language === "any" ? undefined : language,
        })
      ).data;
    } catch (raw) {
      const e = asQuotaStop(raw, guard);
      if (e instanceof QuotaStop)
        fail(
          429,
          "quota_exhausted",
          "YouTube search is used up for today; it resets at midnight Pacific time",
        );
      deps.log?.(`search.list failed: ${e instanceof Error ? e.message : String(e)}`);
      fail(502, "youtube_unavailable", "YouTube is not answering right now");
    }

    let rows: VideoRow[];
    let channels: { channelId: string | null; channelTitle: string | null }[];
    try {
      const videos: YtVideo[] = results.length
        ? (await api.videosList(results.map((r) => r.videoId))).data
        : [];
      const byId = new Map(videos.map((v) => [v.videoId, v]));
      rows = results.flatMap((r) => {
        const v = byId.get(r.videoId);
        return v ? [videoRowFromApi(v, { source: "search", now })] : [];
      });
      channels = videos;
    } catch (e) {
      // The search is paid for; keep its results without details (search.list was
      // filtered to embeddable videos; duration stays unknown).
      asQuotaStop(e, guard);
      deps.log?.(
        `search: videos.list failed, saving results without details (${e instanceof Error ? e.message : String(e)})`,
      );
      rows = results.map((r) => {
        const p = parseTitle(r.title, { channelId: r.channelId, channelTitle: r.channelTitle });
        return {
          videoId: r.videoId,
          channelId: r.channelId,
          rawTitle: r.title,
          artist: p.artist,
          song: p.song,
          versionTags: p.versionTags,
          durationSeconds: null,
          language: p.language,
          embeddable: true,
          thumbnailUrl: r.thumbnailUrl,
          source: "search" as const,
          publishedAt: r.publishedAt,
          lastChecked: null,
        };
      });
      channels = results;
    }

    await rememberChannels(store, channels);
    await store.upsertVideos(rows, "insert-missing");
    const playable = rows.filter((r) => r.embeddable).map((r) => r.videoId);
    await store.saveSearchFallback(queryNorm, language, playable);
    return ok((await store.getSongs(playable)).slice(0, limit));
  });
}

// ---------------------------------------------------------------------------
// POST /api/songs/resolve

const resolveSchema = z.object({ input: z.string().trim().min(1).max(2000) });

export function handleResolveSong(req: Request, deps: RouteDeps): Promise<Response> {
  return handle(deps, async () => {
    const { store, verifyToken } = requireBackend(deps);
    const userId = await requireParticipant(req, store, verifyToken);
    const { input } = await readJson(req, resolveSchema);
    const videoId = extractVideoId(input);
    if (!videoId) fail(400, "song_not_found", "that doesn't look like a YouTube link");

    // Already known: free, and no YouTube call whatever the answer.
    const known = (await store.getStoredVideos([videoId])).get(videoId);
    if (known?.hidden) fail(404, "song_not_found", "that video isn't in the library");
    if (known && !known.embeddable)
      fail(422, "not_embeddable", "this video can't be played on the TV");
    if (known) {
      const [song] = await store.getSongs([videoId]);
      if (!song) fail(404, "song_not_found", "that video isn't in the library");
      return ok(song);
    }

    const now = deps.now?.() ?? new Date();
    const yt = deps.youtube;
    // Per user first, then app-wide: a refused user never uses up the shared count.
    const useKey =
      yt !== null &&
      !yt.guard.pausedFor("units") &&
      (await store.consumeUserQuota(userId, "resolve", LIMITS.resolvesPerUserPerDay)) !== null &&
      (await store.consumeUserQuota(
        COUNTER_IDS.keyResolves,
        "resolve",
        LIMITS.keyResolvesPerDay,
      )) !== null;
    if (yt && useKey) {
      try {
        const [v] = (await yt.api.videosList([videoId])).data;
        if (!v) fail(404, "song_not_found", "video not found, or it's private");
        const row = videoRowFromApi(v, { source: "link", now });
        await rememberChannels(store, [v]);
        await store.upsertVideos([row], "insert-missing");
        if (!isPlayable(v)) fail(422, "not_embeddable", "this video can't be played on the TV");
        const [song] = await store.getSongs([videoId]);
        return ok(song ?? songFromRow(row, v.channelTitle));
      } catch (e) {
        if (e instanceof HttpError) throw e;
        // Quota or YouTube trouble: oEmbed below needs no key and no quota.
        asQuotaStop(e, yt.guard);
        deps.log?.(
          `resolve: videos.list failed, using oEmbed (${e instanceof Error ? e.message : String(e)})`,
        );
      }
    }

    // Keyless, but it still adds a row and calls YouTube: capped per user and overall.
    const mine = await scopedCounterId("oembed", userId);
    if (
      (await store.consumeUserQuota(mine, "resolve", LIMITS.oembedResolvesPerUserPerDay)) === null
    )
      fail(429, "quota_exhausted", "you've added a lot of links today; try again tomorrow");
    if (
      (await store.consumeUserQuota(
        COUNTER_IDS.oembedResolves,
        "resolve",
        LIMITS.oembedResolvesPerDay,
      )) === null
    )
      fail(429, "quota_exhausted", "adding by link is used up for today; try again tomorrow");

    let o;
    try {
      o = await fetchOEmbed(videoId, { fetch: deps.oembedFetch });
    } catch (e) {
      if (e instanceof OEmbedError && e.kind === "not_embeddable")
        fail(422, "not_embeddable", "this video can't be played on the TV");
      if (e instanceof OEmbedError && e.kind === "not_found")
        fail(404, "song_not_found", "video not found, or it's private");
      fail(502, "youtube_unavailable", "YouTube is not answering right now");
    }
    const p = parseTitle(o.title, { channelTitle: o.authorName });
    const row: VideoRow = {
      videoId,
      channelId: null, // oEmbed gives an @handle URL, not a channel id
      rawTitle: o.title,
      artist: p.artist,
      song: p.song,
      versionTags: p.versionTags,
      durationSeconds: null,
      language: p.language,
      embeddable: true,
      thumbnailUrl: o.thumbnailUrl,
      source: "link",
      publishedAt: null,
      lastChecked: now.toISOString(),
    };
    await store.upsertVideos([row], "insert-missing");
    const [song] = await store.getSongs([videoId]);
    return ok(song ?? songFromRow(row, o.authorName));
  });
}
