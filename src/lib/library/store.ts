/**
 * What the library scanner needs from the database, as an interface: the Supabase
 * implementation is ./supabase-store.ts (service role), and MemoryLibraryStore below is
 * the in-memory one for tests and dry runs. Every read is by key or paged, so a scan of
 * tens of thousands of files never loads a whole table.
 */
import type { Language } from "../room/types";

export type FileStatus = "ok" | "missing" | "error";
export type ScanStatus = "requested" | "running" | "done" | "failed" | "aborted";

/** A library_files row (camelCase). */
export interface LibraryFile {
  id: string;
  container: "pair" | "zip";
  path: string;
  audioPath: string;
  cdgPath: string;
  sizeBytes: number;
  /** ISO time. */
  mtime: string;
  audioBytes: number | null;
  cdgBytes: number | null;
  cdgSha256: string;
  videoId: string;
  durationSeconds: number | null;
  status: FileStatus;
  error: string | null;
  missingSince: string | null;
  lastSeenAt: string;
  /** When the row was first written: the oldest ok row of a song is the one that plays. */
  createdAt: string;
}

export type FileWrite = Omit<LibraryFile, "id" | "createdAt">;

/** The catalogue fields the scanner writes for a library song. */
export interface LibrarySong {
  videoId: string;
  rawTitle: string;
  artist: string | null;
  song: string;
  versionTags: string[];
  language: Language | null;
  durationSeconds: number | null;
  publishedAt: string | null;
}

export interface LibraryScan {
  id: string;
  requestedBy: string;
  requestedAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  status: ScanStatus;
  summary: Record<string, unknown>;
  cursor: string | null;
  heartbeatAt: string | null;
  /** The worker running it; only that worker's heartbeats and finish are written. */
  claimedBy: string | null;
}

export interface LibraryStore {
  // -- files ------------------------------------------------------------------
  filesByPath(paths: string[]): Promise<Map<string, LibraryFile>>;
  /** Insert or replace by path. */
  saveFiles(rows: FileWrite[]): Promise<void>;
  /** These rows (by id): last_seen_at = at; a missing one is ok again (missing_since null). */
  markSeen(ids: string[], at: string): Promise<void>;
  /** Files not missing, by id, after `afterId`: to find what a full walk didn't see. */
  listKnownPaths(
    afterId: string | null,
    limit: number,
  ): Promise<{ id: string; path: string; videoId: string }[]>;
  markMissing(ids: string[], at: string): Promise<void>;
  setFileError(ids: string[], error: string): Promise<void>;
  filesForSongs(videoIds: string[]): Promise<LibraryFile[]>;
  countFiles(): Promise<Record<FileStatus, number>>;
  /** Of these zip cache folders, those a library_files row (any status) still points at. */
  cacheDirsInUse(dirs: string[]): Promise<Set<string>>;

  // -- songs (catalogue_videos, source 'library') -----------------------------
  /** Current embeddable flag of the songs that exist. */
  songsById(videoIds: string[]): Promise<Map<string, { embeddable: boolean }>>;
  /**
   * New songs are inserted (channel encore-library, source library, embeddable, no
   * thumbnail). Existing ones get the parsed fields and duration; published_at is kept,
   * and the curation guard keeps a curator's hidden/locked/note and locked fields.
   */
  saveSongs(rows: LibrarySong[], at: string): Promise<{ inserted: number; updated: number }>;
  setSongAvailability(rows: { videoId: string; embeddable: boolean }[], at: string): Promise<void>;
  /**
   * Every library song: embeddable = "has an ok file", where they disagree (both
   * ways). The backstop at the end of every scan for writes that failed halfway.
   */
  reconcileAvailability(): Promise<{ on: number; off: number }>;
  /** Of these names, those that are an artist in the catalogue (as given, compared by artistKey). */
  knownArtists(names: string[]): Promise<Set<string>>;

  // -- failure reports on library songs --------------------------------------
  uncheckedLibraryReports(limit: number): Promise<{ id: string; videoId: string }[]>;
  markReportsChecked(ids: string[], at: string): Promise<void>;

  // -- scans --------------------------------------------------------------------
  /** A requested scan (none if one is already waiting). */
  requestScan(requestedBy: string): Promise<LibraryScan | null>;
  /**
   * Start the waiting scan, or take over a running one whose heartbeat is older than
   * `staleBefore` (its worker died; cursor and started_at are kept so it resumes).
   * Null when there's nothing to do or a live scan is running.
   */
  claimScan(at: string, staleBefore: string, holder: string): Promise<LibraryScan | null>;
  /**
   * Move the heartbeat (and cursor) of a scan `holder` is running. False when the
   * scan isn't running or another worker has taken it over: the caller must stop.
   */
  heartbeat(id: string, at: string, cursor: string | null, holder: string): Promise<boolean>;
  /** Record the outcome; only the holder's finish of a running scan is written. */
  finishScan(
    id: string,
    status: Exclude<ScanStatus, "requested" | "running">,
    summary: Record<string, unknown>,
    at: string,
    holder: string,
  ): Promise<boolean>;
  recentScans(limit: number): Promise<LibraryScan[]>;
}

// ---------------------------------------------------------------------------

let seq = 0;
const nextId = () => `00000000-0000-4000-8000-${String(++seq).padStart(12, "0")}`;

/** In-memory LibraryStore: tests, the scale run and dry runs without a database. */
export class MemoryLibraryStore implements LibraryStore {
  files = new Map<string, LibraryFile>(); // by path
  songs = new Map<
    string,
    LibrarySong & {
      embeddable: boolean;
      hidden: boolean;
      locked: boolean;
      lastChecked: string | null;
    }
  >();
  artists = new Set<string>(); // artistKey of other catalogue artists (YouTube songs)
  reports: { id: string; videoId: string; checkedAt: string | null }[] = [];
  scans: LibraryScan[] = [];
  /** Throw from saveFiles on the Nth call (1-based), to simulate a crash. */
  crashOnSaveFiles: number | null = null;
  saveFilesCalls = 0;
  /** Refuse any saveFiles batch holding such a row (a constraint the database enforces). */
  rejectFile: ((row: FileWrite) => boolean) | null = null;
  private clock = 0;

  private readonly keyOf: (name: string) => string;
  constructor(keyOf: (name: string) => string = (s) => s.toLowerCase()) {
    this.keyOf = keyOf;
  }

  async filesByPath(paths: string[]) {
    const out = new Map<string, LibraryFile>();
    for (const p of paths) {
      const f = this.files.get(p);
      if (f) out.set(p, { ...f });
    }
    return out;
  }
  async saveFiles(rows: FileWrite[]) {
    this.saveFilesCalls++;
    if (this.crashOnSaveFiles === this.saveFilesCalls) throw new Error("simulated crash");
    for (const r of rows) {
      if (!this.songs.has(r.videoId)) throw new Error(`FK: library_files.video_id ${r.videoId}`);
      if (this.rejectFile?.(r)) throw new Error("violates check constraint");
    }
    for (const r of rows) {
      const prev = this.files.get(r.path);
      const createdAt =
        prev?.createdAt ?? new Date(Date.UTC(2026, 0, 1) + ++this.clock).toISOString();
      this.files.set(r.path, { ...r, id: prev?.id ?? nextId(), createdAt });
    }
  }
  async markSeen(ids: string[], at: string) {
    const set = new Set(ids);
    for (const f of this.files.values()) {
      if (!set.has(f.id)) continue;
      f.lastSeenAt = at;
      if (f.status === "missing") {
        f.status = "ok";
        f.missingSince = null;
      }
    }
  }
  async listKnownPaths(afterId: string | null, limit: number) {
    return [...this.files.values()]
      .filter((f) => f.status !== "missing" && (afterId === null || f.id > afterId))
      .sort((a, b) => (a.id < b.id ? -1 : 1))
      .slice(0, limit)
      .map((f) => ({ id: f.id, path: f.path, videoId: f.videoId }));
  }
  async markMissing(ids: string[], at: string) {
    const set = new Set(ids);
    for (const f of this.files.values())
      if (set.has(f.id)) Object.assign(f, { status: "missing", missingSince: at, error: null });
  }
  async setFileError(ids: string[], error: string) {
    const set = new Set(ids);
    for (const f of this.files.values())
      if (set.has(f.id)) Object.assign(f, { status: "error", error, missingSince: null });
  }
  async filesForSongs(videoIds: string[]) {
    const set = new Set(videoIds);
    return [...this.files.values()].filter((f) => set.has(f.videoId)).map((f) => ({ ...f }));
  }
  async countFiles() {
    const out: Record<FileStatus, number> = { ok: 0, missing: 0, error: 0 };
    for (const f of this.files.values()) out[f.status]++;
    return out;
  }

  async cacheDirsInUse(dirs: string[]) {
    const used = new Set(
      [...this.files.values()]
        .filter((f) => f.container === "zip")
        .map((f) => f.audioPath.split("/")[0]),
    );
    return new Set(dirs.filter((d) => used.has(d)));
  }

  async songsById(ids: string[]) {
    const out = new Map<string, { embeddable: boolean }>();
    for (const id of ids) {
      const s = this.songs.get(id);
      if (s) out.set(id, { embeddable: s.embeddable });
    }
    return out;
  }
  async saveSongs(rows: LibrarySong[], at: string) {
    let inserted = 0;
    let updated = 0;
    for (const r of rows) {
      const prev = this.songs.get(r.videoId);
      if (!prev) {
        this.songs.set(r.videoId, {
          ...r,
          // Not playable until its ok file row is saved (the scanner turns it on).
          embeddable: false,
          hidden: false,
          locked: false,
          lastChecked: at,
        });
        inserted++;
        continue;
      }
      updated++;
      Object.assign(prev, {
        rawTitle: r.rawTitle,
        durationSeconds: r.durationSeconds,
        // The curation guard: a locked row keeps its parsed fields.
        ...(prev.locked
          ? {}
          : { artist: r.artist, song: r.song, versionTags: r.versionTags, language: r.language }),
      });
    }
    return { inserted, updated };
  }
  async setSongAvailability(rows: { videoId: string; embeddable: boolean }[], at: string) {
    if (this.failSetSongAvailability > 0) {
      this.failSetSongAvailability--;
      throw new Error("simulated blip");
    }
    for (const r of rows) {
      const s = this.songs.get(r.videoId);
      if (s) Object.assign(s, { embeddable: r.embeddable, lastChecked: at });
    }
  }
  /** Fails the next N calls (to test a write lost halfway). */
  failSetSongAvailability = 0;
  async reconcileAvailability() {
    const ok = new Set(
      [...this.files.values()].filter((f) => f.status === "ok").map((f) => f.videoId),
    );
    let on = 0;
    let off = 0;
    for (const [id, s] of this.songs) {
      const want = ok.has(id);
      if (s.embeddable === want) continue;
      s.embeddable = want;
      if (want) on++;
      else off++;
    }
    return { on, off };
  }
  async knownArtists(names: string[]) {
    const all = new Set([
      ...this.artists,
      ...[...this.songs.values()].flatMap((s) => (s.artist ? [this.keyOf(s.artist)] : [])),
    ]);
    return new Set(names.filter((n) => all.has(this.keyOf(n))));
  }

  async uncheckedLibraryReports(limit: number) {
    return this.reports
      .filter((r) => !r.checkedAt && r.videoId.startsWith("file:"))
      .slice(0, limit)
      .map(({ id, videoId }) => ({ id, videoId }));
  }
  async markReportsChecked(ids: string[], at: string) {
    for (const r of this.reports) if (ids.includes(r.id)) r.checkedAt = at;
  }

  async requestScan(requestedBy: string) {
    if (this.scans.some((s) => s.status === "requested")) return null;
    const scan: LibraryScan = {
      id: nextId(),
      requestedBy,
      requestedAt: new Date().toISOString(),
      startedAt: null,
      finishedAt: null,
      status: "requested",
      summary: {},
      cursor: null,
      heartbeatAt: null,
      claimedBy: null,
    };
    this.scans.push(scan);
    return { ...scan };
  }
  async claimScan(at: string, staleBefore: string, holder: string) {
    const running = this.scans.find((s) => s.status === "running");
    if (running) {
      if ((running.heartbeatAt ?? running.startedAt ?? "") >= staleBefore) return null;
      Object.assign(running, { heartbeatAt: at, claimedBy: holder });
      return { ...running };
    }
    const waiting = this.scans.find((s) => s.status === "requested");
    if (!waiting) return null;
    Object.assign(waiting, {
      status: "running",
      startedAt: at,
      heartbeatAt: at,
      claimedBy: holder,
    });
    return { ...waiting };
  }
  async heartbeat(id: string, at: string, cursor: string | null, holder: string) {
    const s = this.scans.find(
      (x) => x.id === id && x.status === "running" && x.claimedBy === holder,
    );
    if (!s) return false;
    Object.assign(s, { heartbeatAt: at, cursor });
    return true;
  }
  async finishScan(
    id: string,
    status: Exclude<ScanStatus, "requested" | "running">,
    summary: Record<string, unknown>,
    at: string,
    holder: string,
  ) {
    const s = this.scans.find(
      (x) => x.id === id && x.status === "running" && x.claimedBy === holder,
    );
    if (!s) return false;
    Object.assign(s, { status, summary, finishedAt: at, heartbeatAt: at });
    return true;
  }
  async recentScans(limit: number) {
    return [...this.scans]
      .sort((a, b) => (a.requestedAt < b.requestedAt ? 1 : -1))
      .slice(0, limit)
      .map((s) => ({ ...s }));
  }
}
