import type { Language, Song } from "./types";

/**
 * Search (the server's search_catalogue) lists songs of 60-900 seconds, or of unknown
 * length, compared on whole seconds. A song outside that can still be queued directly
 * (a list, a link), but nobody finds it by searching. The mock's search and the
 * library scanner's report follow the same rule.
 */
export const SEARCH_SECONDS = { min: 60, max: 900 } as const;

export function listedBySearch(durationSeconds: number | null | undefined): boolean {
  if (durationSeconds === null || durationSeconds === undefined) return true;
  if (!Number.isFinite(durationSeconds)) return true;
  const whole = Math.round(durationSeconds);
  return whole >= SEARCH_SECONDS.min && whole <= SEARCH_SECONDS.max;
}

/**
 * Pulls an 11-character YouTube video id out of a pasted link or bare id.
 * Handles watch?v=, youtu.be/, shorts/, embed/, live/ and music.youtube.com.
 */
export function parseYouTubeId(input: string): string | null {
  const text = input.trim();
  if (/^[A-Za-z0-9_-]{11}$/.test(text)) return text;
  let url: URL;
  try {
    url = new URL(/^https?:\/\//i.test(text) ? text : `https://${text}`);
  } catch {
    return null;
  }
  const host = url.hostname.replace(/^(www\.|m\.|music\.)/, "");
  const valid = (id: string | null | undefined) =>
    id && /^[A-Za-z0-9_-]{11}$/.test(id) ? id : null;
  if (host === "youtu.be") return valid(url.pathname.split("/")[1]);
  if (host === "youtube.com" || host === "youtube-nocookie.com") {
    if (url.pathname === "/watch") return valid(url.searchParams.get("v"));
    const [, kind, id] = url.pathname.split("/");
    if (kind && ["shorts", "embed", "live", "v"].includes(kind)) return valid(id);
  }
  return null;
}

/** Lower case, Latin accents and punctuation removed, spaces collapsed. Thai marks are kept. */
export function normalise(text: string): string {
  return text
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/['’`]/g, "")
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, " ")
    .trim();
}

function bigrams(word: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < word.length - 1; i++) out.push(word.slice(i, i + 2));
  return out;
}

/** Dice coefficient over character bigrams: 1 = same, 0 = nothing shared. */
export function similarity(a: string, b: string): number {
  if (a === b) return 1;
  if (a.length < 2 || b.length < 2) return 0;
  const x = bigrams(a);
  const y = bigrams(b);
  const counts = new Map<string, number>();
  for (const g of y) counts.set(g, (counts.get(g) ?? 0) + 1);
  let shared = 0;
  for (const g of x) {
    const n = counts.get(g) ?? 0;
    if (n > 0) {
      shared++;
      counts.set(g, n - 1);
    }
  }
  return (2 * shared) / (x.length + y.length);
}

interface Field {
  text: string;
  words: string[];
  weight: number;
}

function fieldsOf(song: Song): Field[] {
  const make = (value: string | null, weight: number): Field => {
    const text = normalise(value ?? "");
    return { text, words: text.split(" ").filter(Boolean), weight };
  };
  return [
    make(song.song, 3),
    make(song.artist, 2),
    make(song.rawTitle, 1),
    make(song.channelTitle, 0.5),
  ];
}

/**
 * Score a song against a query. Every query word must match somewhere,
 * exactly, as a prefix, or as a close typo; otherwise the song is out (0).
 */
export function scoreSong(song: Song, query: string): number {
  const tokens = normalise(query).split(" ").filter(Boolean);
  if (tokens.length === 0) return 0;
  const fields = fieldsOf(song);
  let score = 0;
  for (const token of tokens) {
    let best = 0;
    for (const field of fields) {
      if (field.words.includes(token)) best = Math.max(best, field.weight * 1.2);
      else if (field.words.some((w) => w.startsWith(token))) best = Math.max(best, field.weight);
      else if (field.text.includes(token)) best = Math.max(best, field.weight * 0.8);
      else if (token.length >= 4) {
        const close = field.words.some((w) => similarity(w, token) >= 0.55);
        if (close) best = Math.max(best, field.weight * 0.5);
      }
    }
    if (best === 0) return 0;
    score += best;
  }
  if (song.starredChannel) score += 0.5;
  return score;
}

export function searchSongs(
  songs: Song[],
  query: string,
  options: { language?: Language | "any"; limit?: number } = {},
): Song[] {
  const language = options.language ?? "any";
  const limit = options.limit ?? 20;
  return songs
    .filter((s) => language === "any" || s.language === language)
    .map((song) => ({ song, score: scoreSong(song, query) }))
    .filter((r) => r.score > 0)
    .sort((a, b) => b.score - a.score || a.song.song.localeCompare(b.song.song))
    .slice(0, limit)
    .map((r) => r.song);
}
