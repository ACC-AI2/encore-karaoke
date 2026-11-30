/**
 * Library scans for the admin area (/admin/files): ask for a rescan, the last scans with
 * their summaries, and library files by status. Server-only: service-role client, through
 * the same SupabaseLibraryStore the worker uses. The worker runs the scan; a request is
 * just a 'requested' row it picks up on its next tick (within a minute).
 *
 * Until migration 14 is applied the tables don't exist: reads answer
 * `{ state: "not_migrated" }` so a page can say so plainly.
 */
import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { ScanSummary } from "../library/scan";
import type { FileStatus, LibraryScan, ScanStatus } from "../library/store";
import { SupabaseLibraryStore } from "../library/supabase-store";

export type Read<T> = { state: "ok"; data: T } | { state: "not_migrated" };

export interface LibraryScanView {
  id: string;
  requestedBy: string;
  requestedAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  /** The worker's last sign of life while running (an epoch time: stopped, will resume). */
  heartbeatAt: string | null;
  status: ScanStatus;
  /** Where a running or interrupted scan has got to (library-relative folder). */
  cursor: string | null;
  /** The scan's report; empty while it runs. `error` is set when it failed outright. */
  summary: Partial<ScanSummary> & { error?: string };
}

export type LibraryFileCounts = Record<FileStatus, number> & { total: number };

export interface RescanResult {
  /** False when a scan was already waiting: that one will run. */
  requested: boolean;
  /** The waiting scan (new or earlier). */
  scan: LibraryScanView | null;
}

export const SCAN_LIST_MAX = 100;

/** The table doesn't exist yet (PostgREST's "not in the schema cache", or Postgres'). */
export function isMissingTable(error: unknown): boolean {
  const e = error as { code?: string; message?: string } | null;
  if (!e) return false;
  return (
    e.code === "PGRST205" ||
    e.code === "42P01" ||
    /could not find the table|relation .* does not exist/i.test(e.message ?? "")
  );
}

const view = (s: LibraryScan): LibraryScanView => ({
  id: s.id,
  requestedBy: s.requestedBy,
  requestedAt: s.requestedAt,
  startedAt: s.startedAt,
  finishedAt: s.finishedAt,
  heartbeatAt: s.heartbeatAt,
  status: s.status,
  cursor: s.cursor,
  summary: s.summary as LibraryScanView["summary"],
});

async function read<T>(fn: () => Promise<T>): Promise<Read<T>> {
  try {
    return { state: "ok", data: await fn() };
  } catch (e) {
    if (isMissingTable(e) || isMissingTable({ message: (e as Error)?.message }))
      return { state: "not_migrated" };
    throw e;
  }
}

/** Ask the worker for a scan. A scan already waiting is reused (one waits at a time). */
export async function requestRescan(
  db: SupabaseClient,
  requestedBy = "admin",
): Promise<RescanResult> {
  const store = new SupabaseLibraryStore(db);
  const scan = await store.requestScan(requestedBy);
  if (scan) return { requested: true, scan: view(scan) };
  const waiting = (await store.recentScans(5)).find((s) => s.status === "requested");
  return { requested: false, scan: waiting ? view(waiting) : null };
}

/** The last `limit` scans (1-100), newest first. */
export function recentLibraryScans(
  db: SupabaseClient,
  limit = 20,
): Promise<Read<LibraryScanView[]>> {
  const n = Math.min(Math.max(Math.floor(limit) || 20, 1), SCAN_LIST_MAX);
  return read(async () => (await new SupabaseLibraryStore(db).recentScans(n)).map(view));
}

/** Library files by status (ok, missing, error) and in all. */
export function libraryFileCounts(db: SupabaseClient): Promise<Read<LibraryFileCounts>> {
  return read(async () => {
    const c = await new SupabaseLibraryStore(db).countFiles();
    return { ...c, total: c.ok + c.missing + c.error };
  });
}
