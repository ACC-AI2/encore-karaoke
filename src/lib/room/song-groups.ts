import { isLibrarySong } from "./ids";
import { normalise } from "./search";
import type { Song } from "./types";

/**
 * Many uploads are the same song: "Hello - Adele" from twenty channels, some
 * parsed (song "Hello", artist "Adele"), some not (song "Adele - Hello", no
 * artist). Grouping lets a phone show one row per song with "N more versions"
 * instead of a wall of near-identical rows.
 *
 * Two songs share a group when their words, ignoring order, karaoke noise and
 * track numbers, are the same set. Deliberately simple and predictable: it
 * won't join spelling variants of an artist (LOSO and เสก โลโซ stay apart),
 * and it never merges two different songs that merely share a title with
 * different known artists.
 */

const NOISE = new Set([
  "karaoke",
  "คาราโอเกะ",
  "version",
  "versions",
  "lyrics",
  "lyric",
  "with",
  "on",
  "screen",
  "official",
  "video",
  "mv",
  "hd",
  "4k",
  "original",
  "the",
  "by",
]);

export function groupKey(song: Pick<Song, "song" | "artist">): string {
  const text = normalise(`${song.song} ${song.artist ?? ""}`).replace(/\bno\s*\d+\b/g, " ");
  const words = new Set(text.split(" ").filter((w) => w && !NOISE.has(w)));
  return [...words].sort().join(" ");
}

export interface SongGroup {
  key: string;
  /**
   * The version to offer first: a playable YouTube version when there is one
   * (the household's rule: YouTube first, its own files second), and among
   * those a starred channel, else the best match.
   */
  best: Song;
  /** Every version, best first: playable YouTube, then files, then YouTube that can't play here; within each, starred channels, then search order. */
  versions: Song[];
  /** Shown as the artist: the best version's, or any version's if it has none. */
  artist: string | null;
}

/**
 * Where a version sorts within its group: 0 a playable YouTube version, 1 a
 * library file, 2 a YouTube version that can't play here (failed in this
 * room, or reported), so a file is offered before it.
 */
export function versionTier(song: Song, unplayable?: ReadonlySet<string>): number {
  if (isLibrarySong(song)) return 1;
  return unplayable?.has(song.videoId) ? 2 : 0;
}

/**
 * Groups songs in their given (ranked) order; groups keep the rank of their
 * first song. `unplayable`: YouTube ids known not to play here, which never
 * outrank a file.
 */
export function groupSongs(songs: Song[], unplayable?: ReadonlySet<string>): SongGroup[] {
  const groups = new Map<string, Song[]>();
  for (const song of songs) {
    const key = groupKey(song);
    const list = groups.get(key);
    if (list) list.push(song);
    else groups.set(key, [song]);
  }
  return [...groups.entries()].map(([key, list]) => {
    const versions = list
      .map((song, rank) => ({ song, rank }))
      .sort(
        (a, b) =>
          versionTier(a.song, unplayable) - versionTier(b.song, unplayable) ||
          Number(b.song.starredChannel) - Number(a.song.starredChannel) ||
          a.rank - b.rank,
      )
      .map((v) => v.song);
    const best = versions[0];
    return {
      key,
      best,
      versions,
      artist: best.artist ?? versions.find((v) => v.artist)?.artist ?? null,
    };
  });
}

/**
 * Enough typed to be worth a catalogue query: three Latin letters or digits,
 * or two Thai characters (a two-letter Latin query matches most of a 30,000
 * song catalogue and is slow for nothing).
 */
export function isSearchable(query: string): boolean {
  const latin = (query.match(/[a-z0-9]/gi) ?? []).length;
  const thai = (query.match(/[ก-๛]/g) ?? []).length;
  return latin >= 3 || thai >= 2;
}
