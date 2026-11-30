/**
 * What /admin/files says about library scans, in plain words. Pure, so it is
 * unit-tested; files-view.tsx renders it. Scan shapes: src/lib/admin/library-scans.ts
 * and ScanSummary in src/lib/library/scan.ts.
 */
import type { LibraryFileCounts, LibraryScanView } from "@/lib/admin/library-scans";
import type { Problem, ProblemKind } from "@/lib/library/pair";
import type { ScanStatus } from "@/lib/library/store";

export type { LibraryFileCounts, LibraryScanView };

export const SCAN_STATUS_LABEL: Record<ScanStatus, string> = {
  requested: "Waiting for the worker",
  running: "Scanning",
  done: "Done",
  failed: "Failed",
  aborted: "Stopped",
};

/**
 * A running scan with no sign of life for this long has probably lost its worker
 * (the runner's STALE_SCAN_MS in src/lib/library/runner.ts).
 */
export const STALE_SCAN_MS = 5 * 60_000;

/** How often the page refreshes itself while a scan waits or runs. */
export const POLL_MS = 10_000;

/** The scan waiting for or held by the worker, if any (newest first, as listed). */
export function activeScan(scans: LibraryScanView[]): LibraryScanView | null {
  return scans.find((s) => s.status === "requested" || s.status === "running") ?? null;
}

/** The newest scan that has finished one way or another: its report is the one to show. */
export function latestReport(scans: LibraryScanView[]): LibraryScanView | null {
  return (
    scans.find((s) => s.status === "done" || s.status === "failed" || s.status === "aborted") ??
    null
  );
}

/** Running, but silent for longer than STALE_SCAN_MS. */
export function isStale(scan: LibraryScanView, now: number): boolean {
  if (scan.status !== "running") return false;
  const last = scan.heartbeatAt ?? scan.startedAt ?? scan.requestedAt;
  return now - new Date(last).getTime() > STALE_SCAN_MS;
}

export function scanDurationMs(scan: LibraryScanView): number | null {
  if (typeof scan.summary.durationMs === "number") return scan.summary.durationMs;
  if (scan.startedAt && scan.finishedAt)
    return new Date(scan.finishedAt).getTime() - new Date(scan.startedAt).getTime();
  return null;
}

/** "45 s", "3 min 05 s", "1 h 02 min". */
export function formatSpan(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms) || ms < 0) return "–";
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s} s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} min ${String(s % 60).padStart(2, "0")} s`;
  return `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, "0")} min`;
}

/** "0 B", "912 KB", "4.2 GB" (1000s, as file managers show them). */
export function formatBytes(bytes: number | null | undefined): string {
  if (bytes == null || !Number.isFinite(bytes) || bytes < 0) return "–";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let v = bytes;
  let i = 0;
  while (v >= 1000 && i < units.length - 1) {
    v /= 1000;
    i++;
  }
  return `${i === 0 || v >= 100 ? Math.round(v) : v.toFixed(1)} ${units[i]}`;
}

export interface ScanCounts {
  added: number;
  changed: number;
  unchanged: number;
  missing: number;
  restored: number;
  problems: number;
}

/** The row of numbers for a scan, or null while it has no report yet. */
export function scanCounts(scan: LibraryScanView): ScanCounts | null {
  const s = scan.summary;
  if (typeof s.unchanged !== "number" && typeof s.added !== "number") return null;
  return {
    added: s.added ?? 0,
    changed: s.changed ?? 0,
    unchanged: s.unchanged ?? 0,
    missing: s.missing?.marked ?? 0,
    restored: s.missing?.restored ?? 0,
    problems: s.problemCount ?? s.problems?.length ?? 0,
  };
}

export interface SafetyMessage {
  title: string;
  text: string;
  detail: string | null;
}

/**
 * The scanner's safety valves, which must not be missed: the folder couldn't be
 * opened, or it looks empty or unmounted (so nothing was marked missing).
 */
export function safetyMessage(scan: LibraryScanView | null): SafetyMessage | null {
  if (!scan) return null;
  const problems = scan.summary.problems ?? [];
  const unmounted = problems.find((p) => p.kind === "looks_unmounted");
  if (unmounted) {
    const held = scan.summary.missing?.heldBack;
    return {
      title: "The library folder looks empty or unmounted",
      text: `${held ? `${held.toLocaleString("en")} or more of the known files` : "Many known files"} weren't there, so the scanner marked nothing missing and every song stays as it was. Check that the drive is connected and the folder is where it should be, then rescan.`,
      detail: unmounted.detail ?? null,
    };
  }
  const unavailable = problems.find((p) => p.kind === "library_unavailable");
  if (unavailable || scan.summary.available === false) {
    return {
      title: "The library folder couldn't be opened",
      text: "The scanner couldn't read the folder at all, so it changed nothing. Check that the drive is connected and the folder exists, then rescan.",
      detail: unavailable?.detail ?? null,
    };
  }
  return null;
}

const SAFETY_KINDS: ProblemKind[] = ["looks_unmounted", "library_unavailable"];

export const PROBLEM_TEXT: Record<ProblemKind, { title: string; help: string }> = {
  not_downloaded: {
    title: "Not downloaded yet",
    help: "Cloud-drive placeholders with nothing on this computer yet. They're left as they were; once the files download, the next scan picks them up.",
  },
  orphan_mp3: {
    title: "Songs without lyrics",
    help: "An .mp3 with no .cdg of the same name next to it. Add the .cdg, or rename one so the names match.",
  },
  orphan_cdg: {
    title: "Lyrics without a song",
    help: "A .cdg with no .mp3 of the same name next to it. Add the .mp3, or rename one so the names match.",
  },
  ambiguous: {
    title: "Possible mix-ups: names that differ only in case",
    help: "Several files have the same name apart from capital letters, so it isn't clear which belong together. Rename them so one pair remains.",
  },
  duration_mismatch: {
    title: "Possible mis-pairs: lyrics and song of different lengths",
    help: "The .mp3 and the .cdg in a pair don't last the same time, so they may not belong together. Play it on the TV to check.",
  },
  bad_zip: {
    title: "Zips that can't be opened",
    help: "Damaged, or not holding exactly one .mp3 and one .cdg.",
  },
  bad_audio: {
    title: "Songs that can't be read",
    help: "The .mp3 is damaged or isn't an MP3.",
  },
  bad_cdg: {
    title: "Lyrics files that can't be read",
    help: "The .cdg is damaged, empty or the wrong size.",
  },
  unreadable: {
    title: "Files that can't be read",
    help: "The scanner couldn't open these (permissions, or a damaged disk).",
  },
  directory_unreadable: {
    title: "Folders that can't be read",
    help: "The scanner couldn't look inside these folders, so their songs were left as they were.",
  },
  deep_check_failed: {
    title: "Failed a playback check",
    help: "A TV reported trouble with these, and checking the file found a fault.",
  },
  not_readable: {
    title: "Files that can't be read right now",
    help: "The disk or share refused them for the moment (permissions, a network drive gone away, a file in use). They're left as they were and tried again on the next scan.",
  },
  same_lyrics_different_audio: {
    title: "Same lyrics, different audio",
    help: "These files have the same .cdg as another song file but a different .mp3. They count as one song; the first one found plays and these aren't used. Delete or rename the copy you don't want.",
  },
  cache_failed: {
    title: "Zips that couldn't be unpacked",
    help: "Unpacking into the cache folder failed (often a full disk). The zips themselves are fine; free some space and the next scan tries again.",
  },
  bad_name: {
    title: "Names that can't be used",
    help: "A file name with a backslash, or a folder path over 1,024 characters. Rename or move the file.",
  },
  save_failed: {
    title: "Files that couldn't be saved",
    help: "The database refused these entries; the rest of the scan went on. The server log has the details.",
  },
  not_listed_duration: {
    title: "Songs guests won't find in search",
    help: "Shorter than 1 minute or longer than 15 minutes, so it won't show in search. The song plays and stays as it is; trim or replace the file if guests should find it.",
  },
  library_unavailable: { title: "Library folder not available", help: "" },
  looks_unmounted: { title: "Library folder looks empty or unmounted", help: "" },
};

const ORDER: ProblemKind[] = [
  "duration_mismatch",
  "ambiguous",
  "orphan_mp3",
  "orphan_cdg",
  "not_downloaded",
  "bad_zip",
  "bad_audio",
  "bad_cdg",
  "same_lyrics_different_audio",
  "not_listed_duration",
  "deep_check_failed",
  "bad_name",
  "not_readable",
  "cache_failed",
  "save_failed",
  "unreadable",
  "directory_unreadable",
];

export interface ProblemGroup {
  kind: ProblemKind;
  title: string;
  help: string;
  items: Problem[];
  /** How many there were (the scanner lists only the first few songs search won't list). */
  count: number;
  /** A line above the list when it is only the first few. */
  note: string | null;
}

/** The scan's problems by kind, in the order worth reading (safety valves excluded). */
export function problemGroups(scan: LibraryScanView | null): ProblemGroup[] {
  const by = new Map<ProblemKind, Problem[]>();
  for (const p of scan?.summary.problems ?? []) {
    if (SAFETY_KINDS.includes(p.kind)) continue;
    const list = by.get(p.kind) ?? [];
    list.push(p);
    by.set(p.kind, list);
  }
  const kinds = [...by.keys()].sort(
    (a, b) => (ORDER.indexOf(a) + 1 || 99) - (ORDER.indexOf(b) + 1 || 99),
  );
  return kinds.map((kind) => {
    const items = by.get(kind)!;
    const notListed = kind === "not_listed_duration" ? scan?.summary.notListedDuration : undefined;
    const count = typeof notListed === "number" ? Math.max(notListed, items.length) : items.length;
    return {
      kind,
      title: PROBLEM_TEXT[kind]?.title ?? kind,
      help: PROBLEM_TEXT[kind]?.help ?? "",
      items,
      count,
      note:
        kind === "not_listed_duration" && count > items.length
          ? `${count.toLocaleString("en-GB")} songs are too short or too long to show in search. The first ${items.length} are listed.`
          : null,
    };
  });
}

/** Problems the scanner counted but didn't list (it keeps the report short). */
export function unlistedProblems(scan: LibraryScanView | null): number {
  if (!scan) return 0;
  // Scans since notListedDuration count the songs search won't list apart.
  const apart = typeof scan.summary.notListedDuration === "number";
  const listed = (scan.summary.problems ?? []).filter(
    (p) => !(apart && p.kind === "not_listed_duration"),
  ).length;
  return Math.max(0, (scan.summary.problemCount ?? listed) - listed);
}
