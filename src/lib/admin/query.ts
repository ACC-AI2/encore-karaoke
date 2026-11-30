/** Library filters <-> URL search params (pure; shared by the page and the table). */
import { SONG_LANGUAGES } from "../room/languages";
import type { LanguageFilter, LibraryQuery, LibraryState } from "./types";

const STATES: LibraryState[] = [
  "all",
  "playable",
  "unplayable",
  "hidden",
  "locked",
  "short_or_long",
  "pasted",
];
const LANGS: LanguageFilter[] = ["any", ...SONG_LANGUAGES, "none"];

type Params = Record<string, string | string[] | undefined>;
const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v) ?? "";

export function parseLibraryQuery(sp: Params): LibraryQuery {
  const state = one(sp.state) as LibraryState;
  const language = one(sp.lang) as LanguageFilter;
  const channel = one(sp.channel);
  const page = Math.floor(Number(one(sp.page)));
  return {
    query: one(sp.q).slice(0, 200),
    channelId: /^[A-Za-z0-9_-]{1,64}$/.test(channel) ? channel : null,
    language: LANGS.includes(language) ? language : "any",
    state: STATES.includes(state) ? state : "all",
    page: Number.isFinite(page) && page >= 1 && page <= 1000 ? page : 1,
  };
}

export function libraryHref(q: LibraryQuery): string {
  const p = new URLSearchParams();
  if (q.query) p.set("q", q.query);
  if (q.channelId) p.set("channel", q.channelId);
  if (q.language !== "any") p.set("lang", q.language);
  if (q.state !== "all") p.set("state", q.state);
  if (q.page > 1) p.set("page", String(q.page));
  const s = p.toString();
  return s ? `/admin?${s}` : "/admin";
}
