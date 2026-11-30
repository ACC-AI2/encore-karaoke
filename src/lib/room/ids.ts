/**
 * Catalogue ids. A song is either a YouTube video (11 characters) or one of the
 * household's own MP3+CDG files (`file:` plus 16 base32 characters, derived from
 * the CDG's content by the library scanner). Part of the room contract, like
 * `types.ts`: change it deliberately.
 */
import type { Song } from "./types";

export const YOUTUBE_ID = /^[A-Za-z0-9_-]{11}$/;
export const LIBRARY_ID = /^file:[a-z2-7]{16}$/;
/** Any id the catalogue can hold. */
export const CATALOGUE_ID = /^(?:[A-Za-z0-9_-]{11}|file:[a-z2-7]{16})$/;

export function isLibraryId(id: string): boolean {
  return LIBRARY_ID.test(id);
}

export function isYouTubeId(id: string): boolean {
  return YOUTUBE_ID.test(id);
}

/** True for a song played by the built-in CDG player rather than YouTube. */
export function isLibrarySong(song: Pick<Song, "videoId" | "source">): boolean {
  return song.source === "library" || isLibraryId(song.videoId);
}

/** The built-in catalogue channel every library song belongs to ("My karaoke files"). */
export const LIBRARY_CHANNEL_ID = "encore-library";
