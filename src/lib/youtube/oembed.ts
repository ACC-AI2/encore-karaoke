/**
 * Keyless lookup of a single YouTube video through oEmbed, plus video-id extraction
 * from anything a guest might paste.
 *
 * Checked against the live endpoint (Nov 2026): 200 with JSON for an embeddable video;
 * 401 "Unauthorized" when the owner has turned embedding off (every Sing King upload we
 * sampled); 404 "Not Found" for a missing or private video; 400 for a malformed URL.
 * oEmbed gives no duration, channel id or language, so a key-backed videos.list is
 * preferred when one exists (see the resolve route).
 */
import type { FetchLike } from "./api";

const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;
const ID_PREFIX = /^([A-Za-z0-9_-]{11})(?![A-Za-z0-9_-])/;

const YT_HOSTS = new Set([
  "youtube.com",
  "m.youtube.com",
  "music.youtube.com",
  "gaming.youtube.com",
  "youtube-nocookie.com",
  "youtube.googleapis.com",
]);

function idFrom(segment: string | null | undefined): string | null {
  if (!segment) return null;
  const m = ID_PREFIX.exec(segment.trim());
  return m ? m[1] : null;
}

/**
 * Video id from a URL (watch, youtu.be, shorts, embed, live, v, music.youtube,
 * attribution links, extra params, missing scheme) or a bare id. Null when none.
 */
export function extractVideoId(input: string, depth = 0): string | null {
  const s = (input ?? "").trim();
  if (!s || s.length > 2000) return null;
  if (VIDEO_ID.test(s)) return s;

  let url: URL;
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(s) ? s : `https://${s.replace(/^\/\//, "")}`);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  const host = url.hostname.toLowerCase().replace(/^www\./, "");
  const parts = url.pathname.split("/").filter(Boolean);

  if (host === "youtu.be") return idFrom(parts[0]);
  if (!YT_HOSTS.has(host)) return null;

  const v = url.searchParams.get("v");
  if (parts[0] === "watch" || (parts.length === 0 && v)) return idFrom(v);
  if (["shorts", "embed", "live", "v", "e"].includes(parts[0] ?? "")) return idFrom(parts[1]);
  if (parts[0] === "attribution_link" && depth < 2) {
    const inner = url.searchParams.get("u");
    return inner
      ? extractVideoId(
          `https://www.youtube.com${inner.startsWith("/") ? "" : "/"}${inner}`,
          depth + 1,
        )
      : null;
  }
  return idFrom(v);
}

export interface OEmbedVideo {
  videoId: string;
  title: string;
  authorName: string | null;
  /** e.g. https://www.youtube.com/@singkingkaraoke (not a channel id). */
  authorUrl: string | null;
  thumbnailUrl: string | null;
}

export type OEmbedErrorKind = "not_embeddable" | "not_found" | "transient";

export class OEmbedError extends Error {
  readonly kind: OEmbedErrorKind;
  readonly status: number | null;
  constructor(kind: OEmbedErrorKind, status: number | null, message: string) {
    super(message);
    this.name = "OEmbedError";
    this.kind = kind;
    this.status = status;
  }
}

export interface OEmbedOptions {
  fetch?: FetchLike;
  timeoutMs?: number;
  /** Retries for transient failures. Default 1. */
  maxRetries?: number;
  sleep?: (ms: number) => Promise<void>;
}

export async function fetchOEmbed(videoId: string, opts: OEmbedOptions = {}): Promise<OEmbedVideo> {
  if (!VIDEO_ID.test(videoId)) throw new OEmbedError("not_found", null, "not a video id");
  const doFetch: FetchLike = opts.fetch ?? ((i, init) => fetch(i, init));
  const sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  const maxRetries = opts.maxRetries ?? 1;
  const qs = new URLSearchParams({
    url: `https://www.youtube.com/watch?v=${videoId}`,
    format: "json",
  });
  const url = `https://www.youtube.com/oembed?${qs.toString()}`;

  for (let attempt = 0; ; attempt++) {
    let err: OEmbedError;
    try {
      const res = await doFetch(url, {
        signal: AbortSignal.timeout(opts.timeoutMs ?? 8000),
        headers: { accept: "application/json" },
      });
      if (res.ok) {
        const j = (await res.json()) as Record<string, unknown>;
        const str = (k: string) =>
          typeof j[k] === "string" && (j[k] as string).trim() ? (j[k] as string) : null;
        const title = str("title");
        if (!title)
          throw new OEmbedError("transient", res.status, "oEmbed: response without a title");
        return {
          videoId,
          title,
          authorName: str("author_name"),
          authorUrl: str("author_url"),
          thumbnailUrl: str("thumbnail_url"),
        };
      }
      if (res.status === 401 || res.status === 403)
        return Promise.reject(
          new OEmbedError("not_embeddable", res.status, "embedding is disabled for this video"),
        );
      if (res.status === 404 || res.status === 400)
        return Promise.reject(
          new OEmbedError("not_found", res.status, "video not found or private"),
        );
      err = new OEmbedError("transient", res.status, `oEmbed failed (${res.status})`);
    } catch (e) {
      if (e instanceof OEmbedError && e.kind !== "transient") throw e;
      err =
        e instanceof OEmbedError
          ? e
          : new OEmbedError(
              "transient",
              null,
              `oEmbed network error (${e instanceof Error ? e.name : "Error"})`,
            );
    }
    if (attempt >= maxRetries) throw err;
    await sleep(400 * (attempt + 1));
  }
}
