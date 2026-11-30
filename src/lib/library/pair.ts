/**
 * Songs in one directory: an .mp3 and a .cdg with the same base name (compared without
 * case, in Unicode NFC) are a pair; each .zip is a candidate on its own. Pure.
 *
 * Problems: a .cdg with no audio, an .mp3 with no lyrics (plain music files are common:
 * reported, not an error), and an ambiguous group (two files of one kind whose names
 * differ only in case, e.g. "Song.mp3" and "SONG.MP3" on a case-sensitive disk), which is
 * skipped rather than guessed.
 */
import type { WalkFile } from "./walk";

export interface PairCandidate {
  container: "pair";
  /** The .cdg's library-relative path: the file row's identity. */
  path: string;
  mp3: WalkFile;
  cdg: WalkFile;
}

export interface ZipCandidate {
  container: "zip";
  path: string;
  zip: WalkFile;
}

export type Candidate = PairCandidate | ZipCandidate;

export type ProblemKind =
  | "orphan_cdg"
  | "orphan_mp3"
  | "ambiguous"
  | "unreadable"
  | "bad_audio"
  | "bad_cdg"
  | "bad_zip"
  | "duration_mismatch"
  | "directory_unreadable"
  | "library_unavailable"
  | "looks_unmounted"
  | "deep_check_failed"
  | "not_downloaded"
  /** Read failed right now (EACCES, ENOTCONN, ...): kept as it was, tried again. */
  | "not_readable"
  /** The same .cdg as another file but different audio: only one of them plays. */
  | "same_lyrics_different_audio"
  /** Extracting a zip into the cache failed (a full disk...): the cache's trouble. */
  | "cache_failed"
  /** A name the database can't store (a "\", a path over 1,024 characters). */
  | "bad_name"
  /** The database refused this file's row (the rest of the scan went on). */
  | "save_failed"
  /** Plays, but search lists only songs of 60-900 s (or unknown length): guests won't find it. */
  | "not_listed_duration";

export interface Problem {
  kind: ProblemKind;
  path: string;
  detail?: string;
}

export function pairDirectory(files: WalkFile[]): { candidates: Candidate[]; problems: Problem[] } {
  const groups = new Map<string, { mp3: WalkFile[]; cdg: WalkFile[] }>();
  const candidates: Candidate[] = [];
  const problems: Problem[] = [];
  for (const f of files) {
    if (f.ext === ".zip") {
      candidates.push({ container: "zip", path: f.rel, zip: f });
      continue;
    }
    // NFC first: a Mac writes "é" as "e" + U+0301, a PC as one character.
    const key = f.name.slice(0, -4).normalize("NFC").toLowerCase();
    const g = groups.get(key) ?? { mp3: [], cdg: [] };
    (f.ext === ".mp3" ? g.mp3 : g.cdg).push(f);
    groups.set(key, g);
  }
  for (const g of groups.values()) {
    if (g.mp3.length > 1 || g.cdg.length > 1) {
      problems.push({
        kind: "ambiguous",
        path: [...g.mp3, ...g.cdg].map((f) => f.rel).join(", "),
        detail: "several files differ only in case; rename them so one pair remains",
      });
    } else if (g.mp3.length === 1 && g.cdg.length === 1) {
      candidates.push({ container: "pair", path: g.cdg[0].rel, mp3: g.mp3[0], cdg: g.cdg[0] });
    } else if (g.cdg.length === 1) {
      problems.push({
        kind: "orphan_cdg",
        path: g.cdg[0].rel,
        detail: "lyrics with no .mp3 of the same name",
      });
    } else if (g.mp3.length === 1) {
      problems.push({
        kind: "orphan_mp3",
        path: g.mp3[0].rel,
        detail: "audio with no .cdg of the same name",
      });
    }
  }
  candidates.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { candidates, problems };
}
