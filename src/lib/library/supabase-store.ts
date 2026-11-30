/**
 * The LibraryStore over Supabase (service role: the worker and the admin server). Tables
 * from migration 14: library_files, library_scans; library songs in catalogue_videos
 * (source 'library', channel 'encore-library'). Every read is by key, in chunks, or
 * paged; every call has a deadline.
 *
 * Paths and artist names go to text[] RPCs in the request body (library_files_by_paths,
 * library_known_artists), so any character works, a double quote included; other `.in()`
 * lists are ids and fixed-shape names, chunked because they travel in the URL. Known
 * artists are matched by exact spelling, then folded.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { artistKey } from "./parse-file-name";
import type {
  FileStatus,
  FileWrite,
  LibraryFile,
  LibraryScan,
  LibrarySong,
  LibraryStore,
  ScanStatus,
} from "./store";

export const LIBRARY_CHANNEL = "encore-library";
const TIMEOUT_MS = 15_000;
const PATH_CHUNK = 50;
/** Paths or names per text[] RPC call (in the body, so not limited by the URL). */
const RPC_CHUNK = 500;
const ID_CHUNK = 200;
const WRITE_CHUNK = 500;
/** Finished scans are kept this long (the admin's history). */
const SCAN_HISTORY_DAYS = 30;

type Row = Record<string, unknown>;

class LibraryStoreError extends Error {
  constructor(op: string, message: string) {
    super(`supabase ${op}: ${message}`);
    this.name = "LibraryStoreError";
  }
}

function check<T>(op: string, r: { data: T; error: { message: string; code?: string } | null }): T {
  if (r.error) throw new LibraryStoreError(op, r.error.message);
  return r.data;
}

const chunks = <T>(xs: T[], n: number): T[][] => {
  const out: T[][] = [];
  for (let i = 0; i < xs.length; i += n) out.push(xs.slice(i, i + n));
  return out;
};

const timeout = () => AbortSignal.timeout(TIMEOUT_MS);
const str = (v: unknown) => (typeof v === "string" ? v : null);
const num = (v: unknown) => (typeof v === "number" ? v : v == null ? null : Number(v));

export const FILE_COLUMNS =
  "id, container, path, audio_path, cdg_path, size_bytes, mtime, audio_bytes, cdg_bytes, cdg_sha256, video_id, duration_seconds, status, error, missing_since, last_seen_at, created_at";

export function fileFromDb(r: Row): LibraryFile {
  return {
    id: String(r.id),
    container: r.container === "zip" ? "zip" : "pair",
    path: String(r.path),
    audioPath: String(r.audio_path),
    cdgPath: String(r.cdg_path),
    sizeBytes: Number(r.size_bytes),
    mtime: new Date(String(r.mtime)).toISOString(),
    audioBytes: num(r.audio_bytes),
    cdgBytes: num(r.cdg_bytes),
    cdgSha256: String(r.cdg_sha256),
    videoId: String(r.video_id),
    durationSeconds: num(r.duration_seconds),
    status: (r.status as FileStatus) ?? "ok",
    error: str(r.error),
    missingSince: str(r.missing_since),
    lastSeenAt: new Date(String(r.last_seen_at)).toISOString(),
    createdAt: new Date(String(r.created_at ?? r.last_seen_at)).toISOString(),
  };
}

const fileToDb = (f: FileWrite) => ({
  container: f.container,
  path: f.path,
  audio_path: f.audioPath,
  cdg_path: f.cdgPath,
  size_bytes: f.sizeBytes,
  mtime: f.mtime,
  audio_bytes: f.audioBytes,
  cdg_bytes: f.cdgBytes,
  cdg_sha256: f.cdgSha256,
  video_id: f.videoId,
  duration_seconds: f.durationSeconds,
  status: f.status,
  error: f.error,
  missing_since: f.missingSince,
  last_seen_at: f.lastSeenAt,
});

export function scanFromDb(r: Row): LibraryScan {
  return {
    id: String(r.id),
    requestedBy: String(r.requested_by),
    requestedAt: String(r.requested_at),
    startedAt: str(r.started_at),
    finishedAt: str(r.finished_at),
    status: r.status as ScanStatus,
    summary: (r.summary as Record<string, unknown>) ?? {},
    cursor: str(r.cursor),
    heartbeatAt: str(r.heartbeat_at),
    claimedBy: str(r.claimed_by),
  };
}

export class SupabaseLibraryStore implements LibraryStore {
  private readonly db: SupabaseClient;
  constructor(db: SupabaseClient) {
    this.db = db;
  }

  private files() {
    return this.db.from("library_files");
  }

  async filesByPath(paths: string[]) {
    const out = new Map<string, LibraryFile>();
    for (const part of chunks(paths, RPC_CHUNK)) {
      const data = check(
        "filesByPath",
        await this.db.rpc("library_files_by_paths", { p_paths: part }).abortSignal(timeout()),
      );
      for (const r of (data ?? []) as Row[]) out.set(String(r.path), fileFromDb(r));
    }
    return out;
  }

  async saveFiles(rows: FileWrite[]) {
    for (const part of chunks(rows, WRITE_CHUNK))
      check(
        "saveFiles",
        await this.files()
          .upsert(part.map(fileToDb), { onConflict: "path" })
          .abortSignal(timeout()),
      );
  }

  async markSeen(ids: string[], at: string) {
    for (const part of chunks(ids, ID_CHUNK)) {
      check(
        "markSeen",
        await this.files().update({ last_seen_at: at }).in("id", part).abortSignal(timeout()),
      );
      check(
        "markSeen (restore)",
        await this.files()
          .update({ status: "ok", missing_since: null })
          .in("id", part)
          .eq("status", "missing")
          .abortSignal(timeout()),
      );
    }
  }

  async listKnownPaths(afterId: string | null, limit: number) {
    let q = this.files()
      .select("id, path, video_id")
      .neq("status", "missing")
      .order("id")
      .limit(limit);
    if (afterId) q = q.gt("id", afterId);
    const data = check("listKnownPaths", await q.abortSignal(timeout()));
    return ((data ?? []) as Row[]).map((r) => ({
      id: String(r.id),
      path: String(r.path),
      videoId: String(r.video_id),
    }));
  }

  async markMissing(ids: string[], at: string) {
    for (const part of chunks(ids, ID_CHUNK))
      check(
        "markMissing",
        await this.files()
          .update({ status: "missing", missing_since: at, error: null })
          .in("id", part)
          .abortSignal(timeout()),
      );
  }

  async setFileError(ids: string[], error: string) {
    for (const part of chunks(ids, ID_CHUNK))
      check(
        "setFileError",
        await this.files()
          .update({ status: "error", error: error.slice(0, 500) || "error", missing_since: null })
          .in("id", part)
          .abortSignal(timeout()),
      );
  }

  async filesForSongs(videoIds: string[]) {
    const out: LibraryFile[] = [];
    for (const part of chunks(videoIds, ID_CHUNK)) {
      const data = check(
        "filesForSongs",
        await this.files().select(FILE_COLUMNS).in("video_id", part).abortSignal(timeout()),
      );
      out.push(...((data ?? []) as Row[]).map(fileFromDb));
    }
    return out;
  }

  async countFiles() {
    const out: Record<FileStatus, number> = { ok: 0, missing: 0, error: 0 };
    for (const status of ["ok", "missing", "error"] as const) {
      const r = await this.files()
        .select("id", { count: "exact", head: true })
        .eq("status", status)
        .abortSignal(timeout());
      if (r.error) throw new LibraryStoreError("countFiles", r.error.message);
      out[status] = r.count ?? 0;
    }
    return out;
  }

  async cacheDirsInUse(dirs: string[]) {
    const used = new Set<string>();
    for (const part of chunks(dirs, PATH_CHUNK)) {
      const data = check(
        "cacheDirsInUse",
        await this.files()
          .select("audio_path")
          .eq("container", "zip")
          .in(
            "audio_path",
            part.map((d) => `${d}/audio.mp3`),
          )
          .abortSignal(timeout()),
      );
      for (const r of (data ?? []) as Row[]) used.add(String(r.audio_path).split("/")[0]);
    }
    return used;
  }

  async songsById(videoIds: string[]) {
    const out = new Map<string, { embeddable: boolean }>();
    for (const part of chunks(videoIds, ID_CHUNK)) {
      const data = check(
        "songsById",
        await this.db
          .from("catalogue_videos")
          .select("video_id, embeddable")
          .in("video_id", part)
          .abortSignal(timeout()),
      );
      for (const r of (data ?? []) as Row[])
        out.set(String(r.video_id), { embeddable: r.embeddable === true });
    }
    return out;
  }

  async saveSongs(rows: LibrarySong[], at: string) {
    const existing = await this.songsById(rows.map((r) => r.videoId));
    const fresh = rows.filter((r) => !existing.has(r.videoId));
    const old = rows.filter((r) => existing.has(r.videoId));
    for (const part of chunks(fresh, WRITE_CHUNK))
      check(
        "saveSongs (insert)",
        await this.db
          .from("catalogue_videos")
          .upsert(
            part.map((r) => ({
              video_id: r.videoId,
              channel_id: LIBRARY_CHANNEL,
              source: "library",
              raw_title: r.rawTitle,
              artist: r.artist,
              song: r.song,
              version_tags: r.versionTags,
              language: r.language,
              duration_seconds: r.durationSeconds,
              published_at: r.publishedAt,
              // Not playable until its ok file row is saved (the scanner turns it on).
              embeddable: false,
              thumbnail_url: null,
              last_checked: at,
            })),
            { onConflict: "video_id", ignoreDuplicates: true },
          )
          .abortSignal(timeout()),
      );
    // Existing songs: the parsed fields and duration only (published_at and embeddable
    // stay; the curation guard keeps a curator's locked fields, hidden and note).
    const queue = [...old];
    const worker = async () => {
      for (let r = queue.shift(); r; r = queue.shift())
        check(
          "saveSongs (update)",
          await this.db
            .from("catalogue_videos")
            .update({
              raw_title: r.rawTitle,
              artist: r.artist,
              song: r.song,
              version_tags: r.versionTags,
              language: r.language,
              duration_seconds: r.durationSeconds,
            })
            .eq("video_id", r.videoId)
            .eq("source", "library")
            .abortSignal(timeout()),
        );
    };
    await Promise.all(Array.from({ length: 8 }, worker));
    return { inserted: fresh.length, updated: old.length };
  }

  async setSongAvailability(rows: { videoId: string; embeddable: boolean }[], at: string) {
    for (const embeddable of [true, false]) {
      const ids = rows.filter((r) => r.embeddable === embeddable).map((r) => r.videoId);
      for (const part of chunks(ids, ID_CHUNK))
        check(
          "setSongAvailability",
          await this.db
            .from("catalogue_videos")
            .update({ embeddable, last_checked: at })
            .in("video_id", part)
            .eq("source", "library")
            .abortSignal(timeout()),
        );
    }
  }

  async reconcileAvailability() {
    const data = check(
      "reconcileAvailability",
      await this.db.rpc("library_reconcile_availability").abortSignal(timeout()),
    ) as Row[] | Row | null;
    const r = (Array.isArray(data) ? data[0] : data) ?? {};
    return { on: Number(r.turned_on ?? 0), off: Number(r.turned_off ?? 0) };
  }

  async knownArtists(names: string[]) {
    const found = new Set<string>();
    for (const part of chunks(names.filter(Boolean), RPC_CHUNK)) {
      const data = check(
        "knownArtists",
        await this.db.rpc("library_known_artists", { p_names: part }).abortSignal(timeout()),
      );
      for (const r of (data ?? []) as Row[])
        if (typeof r.artist === "string") found.add(artistKey(r.artist));
    }
    return new Set(names.filter((n) => found.has(artistKey(n))));
  }

  async uncheckedLibraryReports(limit: number) {
    const data = check(
      "uncheckedLibraryReports",
      await this.db
        .from("video_failure_reports")
        .select("id, video_id")
        .is("checked_at", null)
        .like("video_id", "file:%")
        .order("reported_at")
        .limit(limit)
        .abortSignal(timeout()),
    );
    return ((data ?? []) as Row[]).map((r) => ({ id: String(r.id), videoId: String(r.video_id) }));
  }

  async markReportsChecked(ids: string[], at: string) {
    for (const part of chunks(ids, ID_CHUNK))
      check(
        "markReportsChecked",
        await this.db
          .from("video_failure_reports")
          .update({ checked_at: at })
          .in("id", part)
          .abortSignal(timeout()),
      );
  }

  async requestScan(requestedBy: string) {
    const r = await this.db
      .from("library_scans")
      .insert({ requested_by: requestedBy.slice(0, 100) })
      .select("*")
      .abortSignal(timeout());
    if (r.error?.code === "23505") return null; // one is already waiting
    const data = check("requestScan", r);
    const row = (data as Row[] | null)?.[0];
    return row ? scanFromDb(row) : null;
  }

  async claimScan(at: string, staleBefore: string, holder: string) {
    const running = check(
      "claimScan",
      await this.db
        .from("library_scans")
        .select("*")
        .eq("status", "running")
        .limit(1)
        .abortSignal(timeout()),
    ) as Row[];
    if (running.length) {
      const scan = scanFromDb(running[0]);
      const beat = scan.heartbeatAt ?? scan.startedAt ?? "";
      if (beat && new Date(beat) >= new Date(staleBefore)) return null;
      // Take over a dead worker's scan; the heartbeat it had is the compare-and-set.
      let q = this.db
        .from("library_scans")
        .update({ heartbeat_at: at, claimed_by: holder })
        .eq("id", scan.id)
        .eq("status", "running");
      q = scan.heartbeatAt ? q.eq("heartbeat_at", scan.heartbeatAt) : q.is("heartbeat_at", null);
      const taken = check(
        "claimScan (take over)",
        await q.select("*").abortSignal(timeout()),
      ) as Row[];
      return taken.length ? scanFromDb(taken[0]) : null;
    }
    const waiting = check(
      "claimScan",
      await this.db
        .from("library_scans")
        .select("id")
        .eq("status", "requested")
        .order("requested_at")
        .limit(1)
        .abortSignal(timeout()),
    ) as Row[];
    if (!waiting.length) return null;
    const r = await this.db
      .from("library_scans")
      .update({ status: "running", started_at: at, heartbeat_at: at, claimed_by: holder })
      .eq("id", String(waiting[0].id))
      .eq("status", "requested")
      .select("*")
      .abortSignal(timeout());
    if (r.error?.code === "23505") return null; // another worker started one meanwhile
    const rows = check("claimScan (start)", r) as Row[];
    return rows.length ? scanFromDb(rows[0]) : null;
  }

  async heartbeat(id: string, at: string, cursor: string | null, holder: string) {
    const rows = check(
      "heartbeat",
      await this.db
        .from("library_scans")
        .update({ heartbeat_at: at, cursor })
        .eq("id", id)
        .eq("status", "running")
        .eq("claimed_by", holder)
        .select("id")
        .abortSignal(timeout()),
    ) as Row[];
    return rows.length > 0;
  }

  async finishScan(
    id: string,
    status: Exclude<ScanStatus, "requested" | "running">,
    summary: Record<string, unknown>,
    at: string,
    holder: string,
  ) {
    const rows = check(
      "finishScan",
      await this.db
        .from("library_scans")
        .update({ status, summary, finished_at: at, heartbeat_at: at })
        .eq("id", id)
        .eq("status", "running")
        .eq("claimed_by", holder)
        .select("id")
        .abortSignal(timeout()),
    ) as Row[];
    const cutoff = new Date(Date.parse(at) - SCAN_HISTORY_DAYS * 86_400_000).toISOString();
    check(
      "finishScan (prune)",
      await this.db.from("library_scans").delete().lt("finished_at", cutoff).abortSignal(timeout()),
    );
    return rows.length > 0;
  }

  async recentScans(limit: number) {
    const data = check(
      "recentScans",
      await this.db
        .from("library_scans")
        .select("*")
        .order("requested_at", { ascending: false })
        .limit(limit)
        .abortSignal(timeout()),
    );
    return ((data ?? []) as Row[]).map(scanFromDb);
  }
}
