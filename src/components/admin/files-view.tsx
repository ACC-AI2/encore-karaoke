"use client";
/**
 * /admin/files: the household's MP3+CDG library. Where the scanner looks, files by
 * status, "Rescan now", the last scans, and the latest scan's problems and the first
 * songs as their file names were read. While a scan waits or runs the page refreshes
 * itself every 10 s (only while the tab is visible).
 */
import { useRouter } from "next/navigation";
import { useEffect } from "react";
import { requestLibraryScan } from "@/lib/admin/actions/scans";
import {
  activeScan,
  formatBytes,
  formatSpan,
  isStale,
  latestReport,
  POLL_MS,
  problemGroups,
  safetyMessage,
  SCAN_STATUS_LABEL,
  scanCounts,
  scanDurationMs,
  unlistedProblems,
  type LibraryFileCounts,
  type LibraryScanView,
} from "./files-model";
import { ago, formatDateTime, formatDuration, n } from "./format";
import { useAdminAction } from "./use-admin-action";

/** Problem kinds with at most this many paths start open. */
const OPEN_UP_TO = 10;
/** At most this many paths per problem kind; the rest are counted. */
const PER_KIND = 50;

export function FilesView({
  scans,
  counts,
  folder,
  now,
}: {
  /** Newest first. */
  scans: LibraryScanView[];
  counts: LibraryFileCounts;
  /** The library folder this server is configured with (ENCORE_LIBRARY_DIR), if known. */
  folder: string | null;
  /** Server time of this render. */
  now: number;
}) {
  const router = useRouter();
  const { run, busy, flash, setFlash } = useAdminAction();
  const active = activeScan(scans);
  const report = latestReport(scans);
  const safety = safetyMessage(report);
  const groups = problemGroups(report);
  const unlisted = unlistedProblems(report);
  const samples = report?.summary.samples ?? [];

  // While a scan waits or runs, look again every 10 s (not in a background tab).
  const activeKey = active ? `${active.id}:${active.status}` : null;
  useEffect(() => {
    if (!activeKey) return;
    const t = setInterval(() => {
      if (document.visibilityState === "visible") router.refresh();
    }, POLL_MS);
    return () => clearInterval(t);
  }, [activeKey, router]);

  async function rescan() {
    const r = await run("Rescan", () => requestLibraryScan(), undefined);
    if (!r) return;
    setFlash({
      kind: "ok",
      text: r.requested
        ? "Scan requested. The worker starts it within about a minute; this page keeps itself up to date."
        : "A scan was already waiting; that one will run.",
    });
    router.refresh();
  }

  return (
    <>
      <div className="ad-head">
        <h1 className="ad-h1">Files</h1>
        <span className="ad-sub">
          The household&apos;s own MP3+CDG karaoke files, found by the library scanner.
        </span>
      </div>

      {flash && (
        <p
          className={flash.kind === "error" ? "ad-error" : "ad-okbox"}
          role={flash.kind === "error" ? "alert" : "status"}
        >
          {flash.text}
        </p>
      )}

      {safety && (
        <div className="ad-warn ad-files-safety" role="alert" data-testid="files-safety">
          <h2>{safety.title}</h2>
          <p>{safety.text}</p>
          {safety.detail && <p className="ad-muted">Scanner: {safety.detail}</p>}
        </div>
      )}

      <div className="ad-grid2">
        <section className="ad-section" aria-labelledby="files-folder">
          <h2 id="files-folder">Library folder</h2>
          <div className="ad-panel ad-files-panel">
            {folder ? (
              <p style={{ margin: 0 }}>
                This server looks for the files in{" "}
                <code className="ad-files-path" data-testid="files-folder">
                  {folder}
                </code>
                . The scanner (the worker) uses its own ENCORE_LIBRARY_DIR; normally the same.
              </p>
            ) : (
              <p style={{ margin: 0 }}>
                The scanner reads the folder set by ENCORE_LIBRARY_DIR on the server (by default the
                encore-library folder in the server user&apos;s home).
              </p>
            )}
            <div className="ad-files-rescan">
              <button
                className="ad-btn ad-btn-primary"
                disabled={!!active || !!busy}
                aria-describedby="files-rescan-note"
                onClick={rescan}
                data-testid="files-rescan"
              >
                {busy ? "Asking…" : "Rescan now"}
              </button>
              <p id="files-rescan-note" className="ad-note" style={{ margin: 0 }}>
                {!active ? (
                  <>
                    The worker also scans by itself every 15 minutes. A rescan finds new, changed
                    and removed files.
                  </>
                ) : active.status === "requested" ? (
                  <>
                    A scan is waiting for the worker, asked for {ago(active.requestedAt, now)}. It
                    starts within about a minute.
                  </>
                ) : isStale(active, now) ? (
                  <span data-testid="files-stale">
                    A scan started {ago(active.startedAt, now)} but has given no sign of life for
                    over 5 minutes: the worker may have stopped. It carries on from where it was
                    when the worker runs again.
                  </span>
                ) : (
                  <>
                    Scanning now{active.cursor ? <>, in {active.cursor}</> : null}. Started{" "}
                    {ago(active.startedAt, now)}.
                  </>
                )}
              </p>
            </div>
          </div>
        </section>

        <section className="ad-section" aria-labelledby="files-counts">
          <h2 id="files-counts">Files</h2>
          {counts.total === 0 ? (
            <div className="ad-panel ad-ls-empty" data-testid="files-empty">
              <h3>No files yet</h3>
              <p className="ad-note">
                Put MP3+CDG pairs (same name, side by side) or zips holding one pair each in the
                library folder, then press Rescan now.
              </p>
            </div>
          ) : (
            <div className="ad-panel ad-stats" data-testid="files-counts">
              <div className="ad-stat">
                <b>{n(counts.ok)}</b>
                <span>playable</span>
              </div>
              <div className="ad-stat">
                <b>{n(counts.missing)}</b>
                <span>missing</span>
              </div>
              <div className="ad-stat">
                <b>{n(counts.error)}</b>
                <span>with errors</span>
              </div>
              <div className="ad-stat">
                <b>{n(counts.total)}</b>
                <span>in all</span>
              </div>
            </div>
          )}
        </section>
      </div>

      <section className="ad-section" aria-labelledby="files-scans">
        <h2 id="files-scans">Recent scans</h2>
        {scans.length === 0 ? (
          <p className="ad-panel ad-form ad-muted" style={{ margin: 0 }}>
            No scan has run yet.
          </p>
        ) : (
          <div className="ad-panel ad-tablewrap">
            <table className="ad-table" aria-label="Recent scans" data-testid="files-scans">
              <thead>
                <tr>
                  <th>When</th>
                  <th>Status</th>
                  <th className="num">Took</th>
                  <th className="num">New</th>
                  <th className="num">Changed</th>
                  <th className="num">Unchanged</th>
                  <th className="num">Missing</th>
                  <th className="num">Restored</th>
                  <th className="num">Problems</th>
                  <th className="num">Cache</th>
                </tr>
              </thead>
              <tbody>
                {scans.map((s) => {
                  const c = scanCounts(s);
                  const cell = (v: number | undefined) => (c ? n(v ?? 0) : "–");
                  return (
                    <tr key={s.id} className="ad-row" data-status={s.status}>
                      <td className="ad-nowrap">
                        <span title={formatDateTime(s.requestedAt)}>
                          {ago(s.startedAt ?? s.requestedAt, now)}
                        </span>
                        {s.requestedBy !== "worker" && (
                          <span className="ad-faint"> · by {s.requestedBy}</span>
                        )}
                      </td>
                      <td className="ad-nowrap">
                        <span
                          className={`ad-mark ${
                            s.status === "done"
                              ? "ad-mark-ok"
                              : s.status === "failed"
                                ? "ad-mark-bad"
                                : "ad-mark-neutral"
                          }`}
                        >
                          {SCAN_STATUS_LABEL[s.status]}
                        </span>
                        {s.summary.dryRun && <span className="ad-faint"> dry run</span>}
                        {s.summary.interrupted && (
                          <span className="ad-faint"> part way, resumes</span>
                        )}
                      </td>
                      <td className="num">{formatSpan(scanDurationMs(s))}</td>
                      <td className="num">{cell(c?.added)}</td>
                      <td className="num">{cell(c?.changed)}</td>
                      <td className="num">{cell(c?.unchanged)}</td>
                      <td className="num">{cell(c?.missing)}</td>
                      <td className="num">{cell(c?.restored)}</td>
                      <td className="num">{cell(c?.problems)}</td>
                      <td className="num">{c ? formatBytes(s.summary.cacheBytes) : "–"}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {report && (
        <section className="ad-section" aria-labelledby="files-problems">
          <h2 id="files-problems">
            Problems in the last scan{" "}
            <span className="ad-sub">
              {formatDateTime(report.finishedAt ?? report.requestedAt)}
            </span>
          </h2>
          {report.summary.error && (
            <p className="ad-error" role="alert">
              The scan failed: {report.summary.error}
            </p>
          )}
          {groups.length === 0 && !report.summary.error ? (
            <p
              className="ad-panel ad-form ad-muted"
              style={{ margin: 0 }}
              data-testid="files-no-problems"
            >
              {safety
                ? "Nothing else to report."
                : "None: every file the scanner saw could be used."}
            </p>
          ) : (
            <div className="ad-files-problems" data-testid="files-problems">
              {groups.map((g) => (
                <details
                  key={g.kind}
                  className="ad-panel ad-files-group"
                  data-kind={g.kind}
                  // Short lists open, so the paths are there to read; long ones fold.
                  open={g.items.length <= OPEN_UP_TO}
                >
                  <summary>
                    <b>{g.title}</b> <span className="ad-muted">{n(g.count)}</span>
                  </summary>
                  {g.note && <p data-testid="files-problem-note">{g.note}</p>}
                  {g.help && <p className="ad-note">{g.help}</p>}
                  <ul>
                    {g.items.slice(0, PER_KIND).map((p, i) => (
                      <li key={`${p.path}-${i}`}>
                        <code className="ad-files-path">{p.path || "(the library folder)"}</code>
                        {p.detail && <span className="ad-muted"> {p.detail}</span>}
                      </li>
                    ))}
                  </ul>
                  {g.items.length > PER_KIND && (
                    <p className="ad-muted">and {n(g.items.length - PER_KIND)} more</p>
                  )}
                </details>
              ))}
              {unlisted > 0 && (
                <p className="ad-muted">
                  {n(unlisted)} more problems weren&apos;t listed in the scan&apos;s report.
                </p>
              )}
            </div>
          )}
        </section>
      )}

      {samples.length > 0 && (
        <section className="ad-section" aria-labelledby="files-samples">
          <h2 id="files-samples">How file names were read</h2>
          <p className="ad-note">
            The first new or changed songs in the last scan, as the scanner read their names. If
            artist and song come out the wrong way round, set ENCORE_LIBRARY_ORDER on the server
            (artist-first or song-first), or edit the song in the Library.
          </p>
          <div className="ad-panel ad-tablewrap">
            <table
              className="ad-table"
              aria-label="Songs as read from their file names"
              data-testid="files-samples"
            >
              <thead>
                <tr>
                  <th>File</th>
                  <th>Artist</th>
                  <th>Song</th>
                  <th>Tags</th>
                  <th className="num">Length</th>
                </tr>
              </thead>
              <tbody>
                {samples.map((x) => (
                  <tr key={x.path} className="ad-row">
                    <td>
                      <code className="ad-files-path">{x.path}</code>
                    </td>
                    <td>{x.artist ?? <span className="ad-faint">none</span>}</td>
                    <td>{x.song}</td>
                    <td>
                      {x.versionTags.map((t) => (
                        <span key={t} className="ad-tag">
                          {t}
                        </span>
                      ))}
                    </td>
                    <td className="num">{formatDuration(x.durationSeconds)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}
    </>
  );
}

/** The database change for library files (migration 14) isn't applied. */
export function FilesNotMigrated() {
  return (
    <div className="ad-panel ad-ls-empty" role="status" data-testid="files-not-migrated">
      <h2>The database change for files isn&apos;t applied yet</h2>
      <p className="ad-note">
        The library of MP3+CDG files needs a database update (migration 14, library files) that
        hasn&apos;t been applied to this Supabase project. Nothing is lost and the rest of the admin
        area works as before. Once the update is in, this page works without a restart.
      </p>
    </div>
  );
}
