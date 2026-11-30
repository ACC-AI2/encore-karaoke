/**
 * The worker's side of library scans (worker/main.ts):
 *   - every tick: if no scan has run for SCAN_INTERVAL_MS, request one ("worker");
 *   - claim the waiting scan (the admin's "scan now", or that one), or take over a
 *     running scan whose heartbeat is older than STALE_SCAN_MS (its worker died), and
 *     run it from its cursor;
 *   - record it: done, or failed (folder not available, or an error); a scan stopped
 *     by the worker shutting down stays 'running' with its cursor, its heartbeat set to
 *     the epoch so the next worker takes it over at once and resumes.
 * The library_scans row is the scan's lock (one running at a time, by the database), so
 * it never waits for, or blocks, the channel sync's lock.
 */
import type { LibraryOrder } from "./parse-file-name";
import { randomBytes } from "node:crypto";
import { hostname } from "node:os";
import { scanLibrary, type ScanSummary } from "./scan";
import type { LibraryScan, LibraryStore } from "./store";

export const SCAN_INTERVAL_MS = 15 * 60_000;
export const STALE_SCAN_MS = 5 * 60_000;

export interface LibraryRunnerDeps {
  store: LibraryStore;
  libraryDir: string;
  cacheDir: string;
  order?: LibraryOrder;
  publishedAt?: "mtime" | "none";
  now?: () => Date;
  signal?: AbortSignal;
  log?: (line: string) => void;
  intervalMs?: number;
  staleMs?: number;
  /** Candidates per write batch (and cursor step); default scanLibrary's. */
  batchSize?: number;
  /** Who this worker is (default PROCESS_HOLDER). */
  holder?: string;
  heartbeatMs?: number;
}

/** This process, as the holder of the scans it runs (host:pid:random). */
export const PROCESS_HOLDER = `${hostname()}:${process.pid}:${randomBytes(4).toString("hex")}`;

export interface TickResult {
  scan: LibraryScan | null;
  summary: ScanSummary | null;
  /** "lost": another worker took the scan over mid-way; this one stopped and wrote nothing more. */
  status: "idle" | "done" | "failed" | "interrupted" | "lost";
}

export async function libraryTick(d: LibraryRunnerDeps): Promise<TickResult> {
  const now = d.now ?? (() => new Date());
  const interval = d.intervalMs ?? SCAN_INTERVAL_MS;
  const [last] = await d.store.recentScans(1);
  const lastAt = last ? Date.parse(last.finishedAt ?? last.heartbeatAt ?? last.requestedAt) : 0;
  const busy = last && (last.status === "requested" || last.status === "running");
  if (!busy && now().getTime() - lastAt >= interval) await d.store.requestScan("worker");

  const holder = d.holder ?? PROCESS_HOLDER;
  const t = now();
  const scan = await d.store.claimScan(
    t.toISOString(),
    new Date(t.getTime() - (d.staleMs ?? STALE_SCAN_MS)).toISOString(),
    holder,
  );
  if (!scan) return { scan: null, summary: null, status: "idle" };
  if (scan.cursor)
    d.log?.(`library scan ${scan.id}: resuming after ${JSON.stringify(scan.cursor)}`);

  let summary: ScanSummary;
  try {
    summary = await scanLibrary({
      store: d.store,
      libraryDir: d.libraryDir,
      cacheDir: d.cacheDir,
      order: d.order,
      publishedAt: d.publishedAt,
      now,
      signal: d.signal,
      scan,
      log: d.log,
      batchSize: d.batchSize,
      holder,
      heartbeatMs: d.heartbeatMs,
    });
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    await d.store
      .finishScan(scan.id, "failed", { error: message.slice(0, 500) }, now().toISOString(), holder)
      .catch(() => {});
    d.log?.(`library scan ${scan.id} failed: ${message}`);
    return { scan, summary: null, status: "failed" };
  }
  if (summary.lost) return { scan, summary, status: "lost" };
  if (summary.interrupted) {
    await d.store
      .heartbeat(scan.id, new Date(0).toISOString(), summary.cursor, holder)
      .catch(() => false);
    return { scan, summary, status: "interrupted" };
  }
  const status = summary.available ? "done" : "failed";
  await d.store.finishScan(
    scan.id,
    status,
    summary as unknown as Record<string, unknown>,
    now().toISOString(),
    holder,
  );
  return { scan, summary, status };
}

/** One line for the log. */
export function describeScan(s: ScanSummary): string {
  const parts = [
    `${s.dirs} folder(s), ${s.candidates} song file(s)`,
    `${s.added} new, ${s.changed} changed, ${s.unchanged} unchanged`,
    s.settling ? `${s.settling} still being copied` : "",
    `songs +${s.songs.inserted} ~${s.songs.updated}`,
    s.missing.marked ? `${s.missing.marked} gone` : "",
    s.missing.restored ? `${s.missing.restored} back` : "",
    s.missing.heldBack ? `${s.missing.heldBack} gone but HELD BACK (safety valve)` : "",
    s.availability.on || s.availability.off
      ? `playable +${s.availability.on} -${s.availability.off}`
      : "",
    s.reports.checked ? `reports checked ${s.reports.checked} (${s.reports.broken} broken)` : "",
    `cache ${(s.cacheBytes / 1048576).toFixed(1)} MiB`,
    !s.available
      ? "LIBRARY FOLDER NOT AVAILABLE (nothing marked missing)"
      : s.complete
        ? "complete"
        : s.interrupted
          ? `interrupted after ${JSON.stringify(s.cursor)}`
          : "INCOMPLETE (nothing marked missing)",
    s.problemCount ? `${s.problemCount} problem(s)` : "",
    s.notListedDuration ? `${s.notListedDuration} too short or long for search` : "",
    `${(s.durationMs / 1000).toFixed(1)} s`,
  ];
  return parts.filter(Boolean).join("; ");
}
