/**
 * A small typed client for the YouTube Data API v3, over an injectable `fetch`.
 *
 * Quota (checked against https://developers.google.com/youtube/v3/determine_quota_cost,
 * Nov 2026): channels.list, playlistItems.list and videos.list cost 1 unit each from the
 * 10,000-unit daily pool; search.list costs 1 call from its own "Search Queries" bucket of
 * 100 a day. Quotas reset at midnight Pacific Time. Google charges for invalid requests
 * too, so every *attempt* (retries included) is reported to `beforeAttempt` before it is
 * sent, which is where the quota guard counts and refuses calls.
 *
 * The API key travels only in the request URL and is never put in an error message,
 * log line or `cause`. Any text that comes back from Google is scrubbed of it as well.
 *
 * Runs in Next route handlers and in the plain-Node worker (native type stripping), so
 * this file uses `import type` for types and no TS-only runtime syntax.
 */
import { z } from "zod";

export type QuotaBucket = "units" | "search";

export interface CallCost {
  bucket: QuotaBucket;
  units: number;
}

export type ApiMethod = "channels.list" | "playlistItems.list" | "videos.list" | "search.list";

/** Cost of one attempt of each method. */
export const METHOD_COST: Record<ApiMethod, CallCost> = {
  "channels.list": { bucket: "units", units: 1 },
  "playlistItems.list": { bucket: "units", units: 1 },
  "videos.list": { bucket: "units", units: 1 },
  "search.list": { bucket: "search", units: 1 },
};

export const MAX_IDS_PER_VIDEOS_CALL = 50;
export const MAX_RESULTS_PER_PAGE = 50;

export type YouTubeErrorKind =
  | "quota_exceeded" // Google says the daily quota is spent (403 quotaExceeded / dailyLimitExceeded)
  | "not_found" // 404 (channelNotFound, playlistNotFound, videoNotFound)
  | "bad_key" // key invalid, expired, API not enabled, or key restrictions refuse us
  | "transient" // 5xx, 429/rate limits, network errors, timeouts: retried, then thrown
  | "bad_request"; // any other 4xx: our bug, not retried

export class YouTubeApiError extends Error {
  readonly kind: YouTubeErrorKind;
  readonly status: number | null;
  readonly reason: string | null;
  readonly method: ApiMethod;
  readonly bucket: QuotaBucket;

  constructor(opts: {
    kind: YouTubeErrorKind;
    method: ApiMethod;
    status: number | null;
    reason: string | null;
    message: string;
  }) {
    super(opts.message);
    this.name = "YouTubeApiError";
    this.kind = opts.kind;
    this.method = opts.method;
    this.status = opts.status;
    this.reason = opts.reason;
    this.bucket = METHOD_COST[opts.method].bucket;
  }
}

export interface ApiResult<T> {
  data: T;
  /** Total cost of this call, all attempts included. */
  cost: CallCost;
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface YouTubeClientOptions {
  apiKey: string;
  fetch?: FetchLike;
  /**
   * Called before every HTTP attempt with that attempt's cost. Throw to refuse the call
   * (the quota guard does this); the error propagates to the caller unchanged.
   */
  beforeAttempt?: (cost: CallCost, method: ApiMethod) => Promise<void> | void;
  /** Per-attempt timeout. Default 10 s. */
  timeoutMs?: number;
  /** Retries after the first attempt, for transient failures only. Default 2. */
  maxRetries?: number;
  /** Base backoff; attempt n waits base * 3^(n-1) plus up to 50% jitter. Default 500 ms. */
  backoffMs?: number;
  sleep?: (ms: number) => Promise<void>;
  baseUrl?: string;
}

// ---------------------------------------------------------------------------
// Response schemas: only the fields we use, everything else is stripped.

const thumbnailSchema = z.object({ url: z.string() });
const thumbnailsSchema = z
  .object({
    default: thumbnailSchema.optional(),
    medium: thumbnailSchema.optional(),
    high: thumbnailSchema.optional(),
    standard: thumbnailSchema.optional(),
    maxres: thumbnailSchema.optional(),
  })
  .optional();

const channelSchema = z.object({
  id: z.string(),
  snippet: z
    .object({
      title: z.string().optional(),
      customUrl: z.string().optional(),
      thumbnails: thumbnailsSchema,
    })
    .optional(),
  contentDetails: z
    .object({
      relatedPlaylists: z.object({ uploads: z.string().optional() }).optional(),
    })
    .optional(),
});

const channelListSchema = z.object({ items: z.array(channelSchema).optional() });

const playlistItemSchema = z.object({
  snippet: z
    .object({
      title: z.string().optional(),
      publishedAt: z.string().optional(),
      videoOwnerChannelId: z.string().optional(),
      resourceId: z.object({ videoId: z.string().optional() }).optional(),
      thumbnails: thumbnailsSchema,
    })
    .optional(),
  contentDetails: z
    .object({ videoId: z.string().optional(), videoPublishedAt: z.string().optional() })
    .optional(),
  status: z.object({ privacyStatus: z.string().optional() }).optional(),
});

const playlistItemListSchema = z.object({
  nextPageToken: z.string().optional(),
  items: z.array(playlistItemSchema).optional(),
  pageInfo: z.object({ totalResults: z.number().optional() }).optional(),
});

const videoSchema = z.object({
  id: z.string(),
  snippet: z
    .object({
      title: z.string().optional(),
      channelId: z.string().optional(),
      channelTitle: z.string().optional(),
      publishedAt: z.string().optional(),
      thumbnails: thumbnailsSchema,
      defaultAudioLanguage: z.string().optional(),
      defaultLanguage: z.string().optional(),
      liveBroadcastContent: z.string().optional(),
    })
    .optional(),
  contentDetails: z.object({ duration: z.string().optional() }).optional(),
  status: z
    .object({
      uploadStatus: z.string().optional(),
      privacyStatus: z.string().optional(),
      embeddable: z.boolean().optional(),
    })
    .optional(),
});

const videoListSchema = z.object({ items: z.array(videoSchema).optional() });

const searchItemSchema = z.object({
  id: z.object({ kind: z.string().optional(), videoId: z.string().optional() }),
  snippet: z
    .object({
      title: z.string().optional(),
      channelId: z.string().optional(),
      channelTitle: z.string().optional(),
      publishedAt: z.string().optional(),
      thumbnails: thumbnailsSchema,
      liveBroadcastContent: z.string().optional(),
    })
    .optional(),
});

const searchListSchema = z.object({ items: z.array(searchItemSchema).optional() });

const errorBodySchema = z.object({
  error: z
    .object({
      code: z.union([z.number(), z.string()]).optional(),
      message: z.string().optional(),
      status: z.string().optional(),
      errors: z.array(z.object({ reason: z.string().optional() })).optional(),
      details: z.array(z.object({ reason: z.string().optional() }).loose()).optional(),
    })
    .optional(),
});

export type Thumbnails = z.infer<typeof thumbnailsSchema>;

// ---------------------------------------------------------------------------
// Public data types

export interface YtChannel {
  channelId: string;
  title: string | null;
  /** `snippet.customUrl`, normally the @handle. */
  handle: string | null;
  thumbnailUrl: string | null;
  uploadsPlaylistId: string | null;
}

export interface YtPlaylistItem {
  videoId: string;
  /** "Deleted video" / "Private video" for those. */
  title: string | null;
  publishedAt: string | null;
  privacyStatus: string | null;
}

export interface YtPlaylistPage {
  items: YtPlaylistItem[];
  nextPageToken: string | null;
  totalResults: number | null;
}

export interface YtVideo {
  videoId: string;
  title: string;
  channelId: string | null;
  channelTitle: string | null;
  publishedAt: string | null;
  durationSeconds: number | null;
  thumbnailUrl: string | null;
  defaultAudioLanguage: string | null;
  embeddable: boolean;
  privacyStatus: string | null;
  uploadStatus: string | null;
  liveBroadcastContent: string | null;
}

export interface YtSearchResult {
  videoId: string;
  title: string;
  channelId: string | null;
  channelTitle: string | null;
  publishedAt: string | null;
  thumbnailUrl: string | null;
}

export type ChannelLookup = { id: string } | { forHandle: string } | { forUsername: string };

export interface SearchParams {
  q: string;
  maxResults?: number;
  /** ISO 639-1, e.g. "th". */
  relevanceLanguage?: string;
  regionCode?: string;
  safeSearch?: "none" | "moderate" | "strict";
}

export interface YouTubeClient {
  channelsList(lookup: ChannelLookup): Promise<ApiResult<YtChannel[]>>;
  playlistItemsList(
    playlistId: string,
    pageToken?: string | null,
  ): Promise<ApiResult<YtPlaylistPage>>;
  /** Up to 50 ids. Missing ids (deleted, private) are simply absent from the result. */
  videosList(ids: string[]): Promise<ApiResult<YtVideo[]>>;
  /** type=video, videoEmbeddable=true. */
  searchList(params: SearchParams): Promise<ApiResult<YtSearchResult[]>>;
}

// ---------------------------------------------------------------------------
// Helpers (exported for tests and for reuse)

export function bestThumbnail(t: Thumbnails | undefined): string | null {
  if (!t) return null;
  return t.high?.url ?? t.medium?.url ?? t.standard?.url ?? t.default?.url ?? t.maxres?.url ?? null;
}

/** ISO 8601 duration as YouTube uses it (PT#M#S, PT#H#M#S, P#DT#H#M#S) to seconds. */
export function parseIsoDuration(iso: string | undefined | null): number | null {
  if (!iso) return null;
  const m = /^P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?)?$/.exec(iso);
  if (!m) return null;
  const [, w, d, h, min, s] = m;
  const total =
    Number(w ?? 0) * 604800 +
    Number(d ?? 0) * 86400 +
    Number(h ?? 0) * 3600 +
    Number(min ?? 0) * 60 +
    Math.round(Number(s ?? 0));
  return Number.isFinite(total) ? total : null;
}

const ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  "#39": "'",
};

/** search.list returns HTML-escaped titles (`&#39;`, `&amp;`); videos.list does not. */
export function decodeHtmlEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, ent: string) => {
    const named = ENTITIES[ent.toLowerCase()];
    if (named) return named;
    if (ent[0] === "#") {
      const code =
        ent[1] === "x" || ent[1] === "X" ? parseInt(ent.slice(2), 16) : parseInt(ent.slice(1), 10);
      if (Number.isFinite(code) && code > 0 && code <= 0x10ffff) return String.fromCodePoint(code);
    }
    return whole;
  });
}

const KEY_REASONS = new Set([
  "keyInvalid",
  "keyExpired",
  "accessNotConfigured",
  "ipRefererBlocked",
  "API_KEY_INVALID",
  "API_KEY_EXPIRED",
  "API_KEY_SERVICE_BLOCKED",
  "API_KEY_HTTP_REFERRER_BLOCKED",
  "API_KEY_IP_ADDRESS_BLOCKED",
  "SERVICE_DISABLED",
]);
const QUOTA_REASONS = new Set(["quotaExceeded", "dailyLimitExceeded", "dailyLimitExceededUnreg"]);
const RATE_REASONS = new Set(["rateLimitExceeded", "userRateLimitExceeded", "RATE_LIMIT_EXCEEDED"]);

/** Map an HTTP error response to our error kind. Exported for tests. */
export function classifyError(
  status: number,
  body: unknown,
): { kind: YouTubeErrorKind; reason: string | null; message: string | null } {
  const parsed = errorBodySchema.safeParse(body);
  const err = parsed.success ? parsed.data.error : undefined;
  const reasons = [
    ...(err?.errors ?? []).map((e) => e.reason),
    ...(err?.details ?? []).map((d) => d.reason),
  ].filter((r): r is string => typeof r === "string");
  const reason = reasons[0] ?? null;
  const message = err?.message ?? null;
  const any = (set: Set<string>) => reasons.some((r) => set.has(r));

  if (any(QUOTA_REASONS)) return { kind: "quota_exceeded", reason, message };
  if (any(RATE_REASONS) || status === 429) return { kind: "transient", reason, message };
  if (any(KEY_REASONS) || (status === 400 && /api key/i.test(message ?? "")))
    return { kind: "bad_key", reason, message };
  if (status === 404) return { kind: "not_found", reason, message };
  if (status >= 500) return { kind: "transient", reason, message };
  if (status === 401 || status === 403) return { kind: "bad_key", reason, message };
  return { kind: "bad_request", reason, message };
}

const realSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------

export function createYouTubeClient(opts: YouTubeClientOptions): YouTubeClient {
  const apiKey = opts.apiKey;
  if (!apiKey) throw new Error("YouTube API key is missing");
  const doFetch: FetchLike = opts.fetch ?? ((input, init) => fetch(input, init));
  const timeoutMs = opts.timeoutMs ?? 10_000;
  const maxRetries = opts.maxRetries ?? 2;
  const backoffMs = opts.backoffMs ?? 500;
  const sleep = opts.sleep ?? realSleep;
  const baseUrl = opts.baseUrl ?? "https://www.googleapis.com/youtube/v3";

  const scrub = (s: string) => s.split(apiKey).join("[redacted]");

  async function call<S extends z.ZodType>(
    method: ApiMethod,
    path: string,
    params: Record<string, string | number | undefined>,
    schema: S,
  ): Promise<ApiResult<z.infer<S>>> {
    const perAttempt = METHOD_COST[method];
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(params))
      if (v !== undefined && v !== "") qs.set(k, String(v));
    qs.set("key", apiKey);
    const url = `${baseUrl}/${path}?${qs.toString()}`;

    let spent = 0;
    for (let attempt = 0; ; attempt++) {
      if (attempt > 0) {
        const wait = backoffMs * 3 ** (attempt - 1);
        await sleep(wait + Math.random() * wait * 0.5);
      }
      await opts.beforeAttempt?.(perAttempt, method);
      spent += perAttempt.units;

      let failure: YouTubeApiError;
      try {
        const res = await doFetch(url, {
          method: "GET",
          headers: { accept: "application/json" },
          signal: AbortSignal.timeout(timeoutMs),
        });
        let body: unknown = null;
        try {
          body = await res.json();
        } catch {
          body = null;
        }
        if (res.ok) {
          const parsed = schema.safeParse(body);
          if (!parsed.success) {
            // A 200 we can't read: treat as transient once or twice, then give up.
            failure = new YouTubeApiError({
              kind: "transient",
              method,
              status: res.status,
              reason: "unexpected_response",
              message: `${method}: unexpected response shape`,
            });
          } else {
            return { data: parsed.data, cost: { bucket: perAttempt.bucket, units: spent } };
          }
        } else {
          const c = classifyError(res.status, body);
          failure = new YouTubeApiError({
            kind: c.kind,
            method,
            status: res.status,
            reason: c.reason,
            message: scrub(
              `${method} failed (${res.status}${c.reason ? ` ${c.reason}` : ""})${c.message ? `: ${c.message}` : ""}`,
            ),
          });
        }
      } catch (e) {
        const name = e instanceof Error ? e.name : "Error";
        const timedOut = name === "TimeoutError" || name === "AbortError";
        failure = new YouTubeApiError({
          kind: "transient",
          method,
          status: null,
          reason: timedOut ? "timeout" : "network",
          message: timedOut
            ? `${method} timed out after ${timeoutMs} ms`
            : `${method} network error (${name})`,
        });
      }
      if (failure.kind !== "transient" || attempt >= maxRetries) throw failure;
    }
  }

  return {
    async channelsList(lookup) {
      const filter: Record<string, string> =
        "id" in lookup
          ? { id: lookup.id }
          : "forHandle" in lookup
            ? { forHandle: lookup.forHandle }
            : { forUsername: lookup.forUsername };
      const r = await call(
        "channels.list",
        "channels",
        { part: "snippet,contentDetails", maxResults: 50, ...filter },
        channelListSchema,
      );
      return {
        cost: r.cost,
        data: (r.data.items ?? []).map((c) => ({
          channelId: c.id,
          title: c.snippet?.title ?? null,
          handle: c.snippet?.customUrl ?? null,
          thumbnailUrl: bestThumbnail(c.snippet?.thumbnails),
          uploadsPlaylistId: c.contentDetails?.relatedPlaylists?.uploads ?? null,
        })),
      };
    },

    async playlistItemsList(playlistId, pageToken) {
      const r = await call(
        "playlistItems.list",
        "playlistItems",
        {
          part: "snippet,contentDetails,status",
          playlistId,
          maxResults: MAX_RESULTS_PER_PAGE,
          pageToken: pageToken ?? undefined,
        },
        playlistItemListSchema,
      );
      const items: YtPlaylistItem[] = [];
      for (const it of r.data.items ?? []) {
        const videoId = it.contentDetails?.videoId ?? it.snippet?.resourceId?.videoId;
        if (!videoId) continue;
        items.push({
          videoId,
          title: it.snippet?.title ?? null,
          publishedAt: it.contentDetails?.videoPublishedAt ?? it.snippet?.publishedAt ?? null,
          privacyStatus: it.status?.privacyStatus ?? null,
        });
      }
      return {
        cost: r.cost,
        data: {
          items,
          nextPageToken: r.data.nextPageToken ?? null,
          totalResults: r.data.pageInfo?.totalResults ?? null,
        },
      };
    },

    async videosList(ids) {
      const unique = [...new Set(ids)];
      if (unique.length === 0) return { data: [], cost: { bucket: "units", units: 0 } };
      if (unique.length > MAX_IDS_PER_VIDEOS_CALL)
        throw new RangeError(`videosList takes at most ${MAX_IDS_PER_VIDEOS_CALL} ids`);
      const r = await call(
        "videos.list",
        "videos",
        { part: "snippet,contentDetails,status", id: unique.join(","), maxResults: 50 },
        videoListSchema,
      );
      return {
        cost: r.cost,
        data: (r.data.items ?? []).map((v) => ({
          videoId: v.id,
          title: v.snippet?.title ?? "",
          channelId: v.snippet?.channelId ?? null,
          channelTitle: v.snippet?.channelTitle ?? null,
          publishedAt: v.snippet?.publishedAt ?? null,
          durationSeconds: parseIsoDuration(v.contentDetails?.duration),
          thumbnailUrl: bestThumbnail(v.snippet?.thumbnails),
          defaultAudioLanguage: v.snippet?.defaultAudioLanguage ?? null,
          embeddable: v.status?.embeddable ?? false,
          privacyStatus: v.status?.privacyStatus ?? null,
          uploadStatus: v.status?.uploadStatus ?? null,
          liveBroadcastContent: v.snippet?.liveBroadcastContent ?? null,
        })),
      };
    },

    async searchList(params) {
      const r = await call(
        "search.list",
        "search",
        {
          part: "snippet",
          type: "video",
          videoEmbeddable: "true",
          q: params.q,
          maxResults: Math.min(Math.max(params.maxResults ?? 25, 1), MAX_RESULTS_PER_PAGE),
          relevanceLanguage: params.relevanceLanguage,
          regionCode: params.regionCode,
          safeSearch: params.safeSearch,
        },
        searchListSchema,
      );
      const out: YtSearchResult[] = [];
      for (const it of r.data.items ?? []) {
        if (!it.id.videoId) continue;
        out.push({
          videoId: it.id.videoId,
          title: decodeHtmlEntities(it.snippet?.title ?? ""),
          channelId: it.snippet?.channelId ?? null,
          channelTitle: it.snippet?.channelTitle
            ? decodeHtmlEntities(it.snippet.channelTitle)
            : null,
          publishedAt: it.snippet?.publishedAt ?? null,
          thumbnailUrl: bestThumbnail(it.snippet?.thumbnails),
        });
      }
      return { data: out, cost: r.cost };
    },
  };
}

/** Is this video playable in our embedded player, per videos.list? */
export function isPlayable(v: YtVideo): boolean {
  return (
    v.embeddable &&
    v.privacyStatus !== "private" &&
    (v.uploadStatus === null || v.uploadStatus === "processed" || v.uploadStatus === "uploaded") &&
    v.liveBroadcastContent !== "live" &&
    v.liveBroadcastContent !== "upcoming"
  );
}
