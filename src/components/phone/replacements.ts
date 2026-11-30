import { isLibrarySong } from "@/lib/room/ids";
import { groupKey, versionTier } from "@/lib/room/song-groups";
import type { Song } from "@/lib/room/types";

/** What to search the catalogue for: "<artist> <song>". */
export function replacementQuery(song: Pick<Song, "song" | "artist">): string {
  return `${song.artist ?? ""} ${song.song}`.trim();
}

/**
 * Same song? The search rows' own folding key (song and artist words,
 * karaoke noise ignored). When only one side knows its artist, the song
 * words alone decide, so "Adele - Hello" parsed without an artist still
 * matches Hello by Adele; two different known artists never match.
 */
export function sameSong(a: Pick<Song, "song" | "artist">, b: Pick<Song, "song" | "artist">) {
  if (a.artist && b.artist) return groupKey(a) === groupKey(b);
  const known = a.artist ?? b.artist;
  // A side without an artist may carry it in its title ("Adele - Hello").
  return (
    groupKey({ song: a.song, artist: null }) === groupKey({ song: b.song, artist: null }) ||
    (known !== null &&
      groupKey({ song: a.song, artist: a.artist ?? known }) ===
        groupKey({ song: b.song, artist: b.artist ?? known }))
  );
}

const tagsKey = (song: Song) =>
  [...song.versionTags]
    .map((t) => t.toLowerCase())
    .sort()
    .join("|");

/**
 * Other playable versions of `original` among catalogue `results`, best
 * first, at most `limit`: never the bad video or anything in `exclude`
 * (reported or failed here). Versions with the same version tags as the
 * original come first (so a plain song is offered a plain version before a
 * "Lower Key" or "Duet" one), then YouTube before the household's files
 * (the household's rule), then starred channels, then search order.
 *
 * Works both ways: a file that failed is offered YouTube versions, and a
 * YouTube video that failed is always offered the file version when there
 * is one (it takes the last place rather than be crowded out by uploads
 * that may be refused for the same reason).
 */
export function pickReplacements(
  original: Song,
  results: Song[],
  exclude: ReadonlySet<string> = new Set(),
  limit = 3,
): Song[] {
  const want = tagsKey(original);
  const seen = new Set<string>();
  const ranked = results
    .map((song, rank) => ({ song, rank }))
    .filter(({ song }) => {
      if (song.videoId === original.videoId || exclude.has(song.videoId)) return false;
      if (seen.has(song.videoId)) return false;
      seen.add(song.videoId);
      return sameSong(original, song);
    })
    .sort(
      (a, b) =>
        Number(tagsKey(a.song) !== want) - Number(tagsKey(b.song) !== want) ||
        versionTier(a.song) - versionTier(b.song) ||
        Number(b.song.starredChannel) - Number(a.song.starredChannel) ||
        a.rank - b.rank,
    )
    .map(({ song }) => song);
  const picked = ranked.slice(0, limit);
  const file = ranked.find(isLibrarySong);
  if (limit > 0 && file && !picked.includes(file)) picked[picked.length - 1] = file;
  return picked;
}
