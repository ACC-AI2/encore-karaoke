/**
 * Made-up library scans for the /admin/files tests (and screenshots). Shapes as
 * src/lib/admin/library-scans.ts returns them; nothing here is real data.
 */
import type { LibraryFileCounts, LibraryScanView } from "./files-model";

export const FILES_NOW = Date.parse("2026-11-29T12:00:00Z");
const at = (minutesAgo: number) => new Date(FILES_NOW - minutesAgo * 60_000).toISOString();

export const FILE_COUNTS: LibraryFileCounts = { ok: 1204, missing: 3, error: 2, total: 1209 };
export const NO_FILES: LibraryFileCounts = { ok: 0, missing: 0, error: 0, total: 0 };

type Summary = LibraryScanView["summary"];

const baseSummary = (patch: Partial<Summary> = {}): Summary => ({
  complete: true,
  interrupted: false,
  available: true,
  dryRun: false,
  resumedFrom: null,
  cursor: null,
  dirs: 41,
  candidates: 1212,
  unchanged: 1190,
  added: 12,
  changed: 2,
  settling: 0,
  notDownloaded: 2,
  reextracted: 0,
  cacheRemoved: 0,
  songs: { inserted: 12, updated: 2 },
  missing: { marked: 3, restored: 1, heldBack: 0 },
  availability: { on: 1, off: 3 },
  fileErrors: 2,
  reports: { checked: 0, broken: 0 },
  skipped: { symlinks: 0, ignored: 4 },
  files: { ok: 1204, missing: 3, error: 2 },
  cacheBytes: 734_000_000,
  durationMs: 83_400,
  problemCount: 7,
  problems: [
    { kind: "orphan_mp3", path: "Abba/Gold/07 - Fernando.mp3", detail: "no matching .cdg" },
    { kind: "orphan_cdg", path: "Queen/Bohemian Rhapsody.cdg" },
    {
      kind: "not_downloaded",
      path: "Christmas/SC8245-03 - Wham - Last Christmas.zip",
      detail: "a cloud placeholder (0 bytes)",
    },
    { kind: "not_downloaded", path: "Christmas/SC8245-04 - Mariah Carey - All I Want.zip" },
    { kind: "bad_zip", path: "Old Discs/broken.zip", detail: "invalid zip" },
    {
      kind: "duration_mismatch",
      path: "Duets/Shallow.cdg",
      detail: "mp3 3:35, cdg 4:10",
    },
    { kind: "ambiguous", path: "Pop/hello.mp3, Pop/Hello.mp3, Pop/Hello.cdg" },
  ],
  samples: [
    {
      path: "Christmas/SC8245-01 - Wham - Last Christmas.zip",
      videoId: "file:aaaaaaaaaaaaaaaa",
      artist: "Wham",
      song: "Last Christmas",
      versionTags: [],
      durationSeconds: 262,
      status: "ok",
    },
    {
      path: "Adele/03 - Hello (Duet).cdg",
      videoId: "file:bbbbbbbbbbbbbbbb",
      artist: "Adele",
      song: "Hello",
      versionTags: ["Duet"],
      durationSeconds: 295,
      status: "ok",
    },
  ],
  ...patch,
});

let nextId = 0;

export const scan = (
  status: LibraryScanView["status"],
  patch: Partial<LibraryScanView> = {},
  summary: Partial<Summary> | null = {},
): LibraryScanView => ({
  id: `scan-${status}-${++nextId}`,
  requestedBy: "worker",
  requestedAt: at(120),
  startedAt: status === "requested" ? null : at(119),
  finishedAt: status === "requested" || status === "running" ? null : at(118),
  heartbeatAt: status === "running" ? at(0.2) : null,
  status,
  cursor: null,
  summary: summary === null ? {} : baseSummary(summary),
  ...patch,
});

/** A typical page: an earlier clean scan and the latest one with problems. */
export const SCANS: LibraryScanView[] = [
  scan("done", {
    requestedBy: "admin",
    requestedAt: at(30),
    startedAt: at(29),
    finishedAt: at(28),
  }),
  scan(
    "done",
    { requestedAt: at(200), startedAt: at(199), finishedAt: at(198) },
    { problems: [], problemCount: 0, added: 0, changed: 0, samples: [] },
  ),
];

export { at as minutesAgo };
