/**
 * Artist and song from a karaoke file's name (`Artist - Song.cdg`, `SC8245-03 - Artist -
 * Song.zip`, `Artist/01 - Song.mp3`...). Pure.
 *
 *   1. Underscores become spaces; " _-_ ", "--" and similar become " - ".
 *   2. Leading disc and track ids are dropped: `SC8245-03`, `SF001-01`, `[PHM0603-09]`,
 *      `(MRH10-05)`, then `01 - ` or `01.`. An id needs 3+ digits or a `-NN` track, so
 *      band names like "B52s", "UB40", "U2" or "Blink-182" survive.
 *   3. One part (no " - "): the parent folder is the artist, if it isn't the library
 *      root or a disc id itself.
 *   4. Which side is the artist: ENCORE_LIBRARY_ORDER = artist-first | song-first | auto.
 *      `auto` prefers the side that matches an artist already in the catalogue, else
 *      artist-first (the usual order for karaoke discs).
 *   5. parseTitle does the rest (version tags such as "(Duet)" or "[Karaoke]", clean-up,
 *      language), told the order.
 * The stored raw title is the whole base name, so search still finds the disc id.
 */
import { normalise } from "../room/search";
import type { Language } from "../room/types";
import { parseTitle } from "../youtube/parse-title";

export type LibraryOrder = "auto" | "artist-first" | "song-first";

export interface ParsedFileName {
  rawTitle: string;
  artist: string | null;
  song: string;
  versionTags: string[];
  language: Language;
}

const BRACKETED_ID =
  /^\s*[[(]\s*[A-Za-z]{1,6}\s?\d{2,6}[A-Za-z]?(?:\s*[-_]\s*\d{1,3})?\s*[\])]\s*(?:-\s*|\.\s*)?/;
const DISC_ID =
  /^\s*[A-Za-z]{1,6}(?:\d{3,6}[A-Za-z]?(?:[-_]\d{1,3})?|\d{2}[A-Za-z]?[-_]\d{1,3})(?=[\s.-])\s*(?:-\s+|\.\s*|\s+)/;
const TRACK = /^\s*\d{1,3}\s*(?:-\s+|\.\s*)/;
const WHOLE_DISC_ID =
  /^\s*[[(]?\s*[A-Za-z]{1,6}\s?\d{2,6}[A-Za-z]?(?:\s*[-_]\s*\d{1,3})?\s*[\])]?\s*$/;

export function parseOrder(value: string | undefined): LibraryOrder {
  const v = value?.trim().toLowerCase();
  return v === "artist-first" || v === "song-first" ? v : "auto";
}

/** The file's base name without its extension. */
export function baseName(relPath: string): string {
  const name = relPath.split("/").pop() ?? relPath;
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(0, dot) : name;
}

/** Steps 1 and 2: separators normalised, leading ids dropped. */
export function cleanFileName(base: string): string {
  let t = base
    .normalize("NFC")
    .replace(/_/g, " ")
    .replace(/\s*-{2,}\s*/g, " - ")
    .replace(/\s+-\s*|\s*-\s+/g, " - ")
    .replace(/\s+/g, " ")
    .trim();
  for (let i = 0; i < 2; i++) {
    const before = t;
    t = t.replace(BRACKETED_ID, "").replace(DISC_ID, "").trim();
    if (t === before) break;
  }
  t = t.replace(TRACK, "").trim();
  return t.replace(/^-\s*/, "").trim();
}

export interface ParseFileNameOptions {
  /** Library-relative path of the file (its folder may name the artist). */
  relPath: string;
  order?: LibraryOrder;
  /** Lowercased, normalised artists already in the catalogue (for "auto"). */
  knownArtists?: ReadonlySet<string>;
}

/** Lowercase, accents and punctuation folded: how known artists are compared. */
export const artistKey = (name: string) => normalise(name);

export function parseFileName({
  relPath,
  order = "auto",
  knownArtists,
}: ParseFileNameOptions): ParsedFileName {
  const rawTitle = baseName(relPath);
  let text = cleanFileName(rawTitle) || rawTitle;
  let parts = text.split(" - ").filter((p) => p.trim());
  let side: "artist-first" | "song-first" = order === "song-first" ? "song-first" : "artist-first";

  if (parts.length <= 1) {
    const folders = relPath.split("/").slice(0, -1);
    const parent = folders.at(-1);
    if (parent && !WHOLE_DISC_ID.test(parent)) {
      const artist = cleanFileName(parent);
      if (artist) {
        text = `${artist} - ${text}`;
        parts = [artist, text];
        side = "artist-first";
      }
    }
  } else if (order === "auto" && knownArtists) {
    const first = knownArtists.has(artistKey(parts[0]));
    const last = knownArtists.has(artistKey(parts[parts.length - 1]));
    if (last && !first) side = "song-first";
  }

  const p = parseTitle(text, { channelId: "encore-library", order: side });
  return {
    rawTitle,
    artist: p.artist,
    song: p.song,
    versionTags: p.versionTags,
    language: p.language,
  };
}

/** The artist candidates of a name (both ends), for a knownArtists lookup. */
export function artistCandidates(relPath: string): string[] {
  const parts = cleanFileName(baseName(relPath))
    .split(" - ")
    .filter((p) => p.trim());
  if (parts.length < 2) return [];
  return [parts[0], parts[parts.length - 1]].map((s) => s.trim());
}
