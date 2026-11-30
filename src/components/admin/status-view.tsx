"use client";
import Link from "next/link";
import { useState } from "react";
import { endLiveRoom } from "@/lib/admin/actions/status";
import type { StatusReport } from "@/lib/admin/types";
import {
  activeScan,
  latestReport,
  SCAN_STATUS_LABEL,
  type LibraryFileCounts,
  type LibraryScanView,
} from "./files-model";
import { ago, formatDateTime, HOME_TIME_ZONE_LABEL, n, percent } from "./format";
import { useAdminAction } from "./use-admin-action";

function Meter({
  label,
  used,
  stop,
  limit,
  unit,
}: {
  label: string;
  used: number;
  stop: number;
  limit: number;
  unit: string;
}) {
  return (
    <div style={{ display: "grid", gap: 4 }}>
      <div>
        <b style={{ fontSize: 20 }}>{n(used)}</b>{" "}
        <span className="ad-muted">
          of {n(stop)} {unit}
        </span>
      </div>
      <div
        className="ad-bar ad-bar-neutral"
        style={{ height: 10 }}
        role="meter"
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={stop}
        aria-valuenow={used}
      >
        <i
          style={{
            width: `${Math.min(100, (used / stop) * 100)}%`,
            background: used >= stop ? "var(--ad-bad)" : undefined,
          }}
        />
      </div>
      <span className="ad-muted">
        {label}. Encore stops at {n(stop)}; Google&apos;s own limit is {n(limit)}.
      </span>
    </div>
  );
}

/**
 * A theme's featured picks ("Picks for Christmas" on the phones) that aren't in
 * the catalogue, or aren't playable: phones silently leave them out.
 */
export interface FeaturedMissing {
  themeId: string;
  themeName: string;
  /** Catalogue ids from the theme's `featured` list: YouTube ids or `file:` ids. */
  videoIds: string[];
}

export function StatusView({
  report,
  library = null,
  featuredMissing = null,
  now,
}: {
  report: StatusReport;
  /** Library files and the last scans; null before the files migration. */
  library?: { files: LibraryFileCounts; scans: LibraryScanView[] } | null;
  /** Themes whose featured ids are missing from the catalogue; null when not checked. */
  featuredMissing?: FeaturedMissing[] | null;
  now: string;
}) {
  const { usage, worker, totals, rooms } = report;
  const [confirm, setConfirm] = useState<string | null>(null);
  const { run, busy, flash } = useAdminAction();
  const nowMs = new Date(now).getTime();

  const workerLine =
    worker.pm2 === "running"
      ? `Running under PM2 (pid ${worker.pid}).`
      : worker.pm2 === "stopped"
        ? "Registered with PM2 but not running. Nothing is syncing or re-checking reported videos."
        : worker.pm2 === "no_pm2"
          ? "Worker status unknown: not run under PM2 on this computer. If you run the worker another way (pnpm worker), check it there; the last catalogue write below shows whether it is working."
          : `Not running: there is no ${worker.name} process in PM2 on this computer. Nothing syncs or re-checks reported videos until it is started (pm2 start ecosystem.config.cjs --only ${worker.name}).`;

  return (
    <>
      <div className="ad-head">
        <h1 className="ad-h1">Status</h1>
        <span className="ad-sub">
          As of {formatDateTime(now)}, {HOME_TIME_ZONE_LABEL}.
        </span>
      </div>
      {flash && (
        <p className="ad-error" role="alert">
          {flash.text}
        </p>
      )}

      <div className="ad-grid2">
        <section className="ad-section">
          <h2>YouTube quota today</h2>
          <div className="ad-panel" style={{ padding: 14, display: "grid", gap: 16 }}>
            <Meter
              label="Units: listing channels and looking up videos"
              used={usage.units}
              stop={usage.unitsBudget}
              limit={usage.unitsGoogleLimit}
              unit="units"
            />
            <Meter
              label="Live searches (guests' “Search YouTube”)"
              used={usage.searches}
              stop={usage.searchStop}
              limit={usage.searchGoogleLimit}
              unit="searches"
            />
            <span className="ad-muted">
              Quota day {usage.day} (Pacific time). Resets {formatDateTime(usage.resetsAt)}{" "}
              {HOME_TIME_ZONE_LABEL}, in{" "}
              {Math.max(0, Math.round((new Date(usage.resetsAt).getTime() - nowMs) / 3_600_000))} h.
            </span>
          </div>
        </section>

        <section className="ad-section">
          <h2>Sync worker</h2>
          <div className="ad-panel" style={{ padding: 14, display: "grid", gap: 8 }}>
            <p
              className={worker.pm2 === "running" ? "ad-okbox" : "ad-warn"}
              style={{ margin: 0 }}
              data-testid="worker-state"
            >
              {workerLine}
            </p>
            <dl className="ad-dl" style={{ padding: 0 }}>
              <dt>Last log line</dt>
              <dd>
                {worker.logUpdatedAt
                  ? `${ago(worker.logUpdatedAt, nowMs)} (${formatDateTime(worker.logUpdatedAt)})`
                  : "no log yet"}
              </dd>
              {library && (
                <>
                  <dt>Last library scan</dt>
                  <dd data-testid="status-last-scan">
                    <LastScan scans={library.scans} now={nowMs} />
                  </dd>
                </>
              )}
              <dt>Last sync progress saved</dt>
              <dd>
                {worker.lastCatalogueWrite
                  ? `${ago(worker.lastCatalogueWrite, nowMs)} (${formatDateTime(worker.lastCatalogueWrite)})`
                  : "never"}
              </dd>
            </dl>
            {worker.lastLines.length > 0 && (
              <pre className="ad-loglines">{worker.lastLines.join("\n")}</pre>
            )}
          </div>
        </section>
      </div>

      <FeaturedMissingPanel themes={featuredMissing} />

      <section className="ad-section">
        <h2>Catalogue</h2>
        <div className="ad-panel ad-stats">
          <div className="ad-stat">
            <b>{n(totals.videos)}</b>
            <span>videos</span>
          </div>
          <div className="ad-stat">
            <b>{n(totals.playable)}</b>
            <span>playable ({percent(totals.playable, totals.videos)})</span>
          </div>
          <div className="ad-stat">
            <b>{n(totals.hidden)}</b>
            <span>hidden</span>
          </div>
          <div className="ad-stat">
            <b>{n(totals.locked)}</b>
            <span>hand-edited</span>
          </div>
          <div className="ad-stat">
            <b>{n(totals.manual)}</b>
            <span>added by hand</span>
          </div>
          <div className="ad-stat">
            <b>{n(totals.channels)}</b>
            <span>channels ({totals.syncedChannels} synced)</span>
          </div>
          {library && (
            <div className="ad-stat" data-testid="status-files">
              <b>{n(library.files.total)}</b>
              <span>
                <Link href="/admin/files">library files</Link>
                {library.files.missing + library.files.error > 0 &&
                  ` (${n(library.files.missing)} missing, ${n(library.files.error)} with errors)`}
              </span>
            </div>
          )}
        </div>
      </section>

      <section className="ad-section">
        <h2>Live rooms</h2>
        <p className="ad-muted" style={{ margin: "0 0 8px" }}>
          People, queues, history and deleting a room: <Link href="/admin/rooms">Rooms</Link>.
        </p>
        {rooms.length === 0 ? (
          <p className="ad-panel ad-form ad-muted" style={{ margin: 0 }}>
            No party is on. A room counts as live until it ends or sits idle for 12 hours.
          </p>
        ) : (
          <div className="ad-panel ad-tablewrap">
            <table className="ad-table" aria-label="Live rooms">
              <thead>
                <tr>
                  <th>Code</th>
                  <th>Theme</th>
                  <th>State</th>
                  <th className="num">People</th>
                  <th className="num">Songs waiting</th>
                  <th>Started</th>
                  <th>Last activity</th>
                  <th aria-label="Actions" />
                </tr>
              </thead>
              <tbody>
                {rooms.map((r) => (
                  <tr key={r.id} className="ad-row">
                    <td>
                      <b style={{ letterSpacing: "0.12em" }}>{r.code}</b>
                    </td>
                    <td>{r.themeId}</td>
                    <td>
                      {r.status === "lobby" ? "In the lobby" : r.playing ? "Playing" : "Open"}
                    </td>
                    <td className="num">{r.participants}</td>
                    <td className="num">{r.waiting}</td>
                    <td className="ad-muted">{formatDateTime(r.createdAt)}</td>
                    <td className="ad-muted">{ago(r.lastActivityAt, nowMs)}</td>
                    <td>
                      <div className="ad-actions">
                        {confirm === r.id ? (
                          <>
                            <button
                              className="ad-btn ad-btn-sm ad-btn-danger"
                              disabled={!!busy}
                              onClick={async () => {
                                await run("End room", endLiveRoom, { roomId: r.id });
                                setConfirm(null);
                              }}
                            >
                              End it for everyone
                            </button>
                            <button
                              className="ad-btn ad-btn-sm ad-btn-ghost"
                              onClick={() => setConfirm(null)}
                            >
                              Keep
                            </button>
                          </>
                        ) : (
                          <button className="ad-btn ad-btn-sm" onClick={() => setConfirm(r.id)}>
                            End room…
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </>
  );
}

/** The newest finished scan, and whether one is waiting or running now. */
function LastScan({ scans, now }: { scans: LibraryScanView[]; now: number }) {
  const done = latestReport(scans);
  const active = activeScan(scans);
  return (
    <>
      {done
        ? `${ago(done.finishedAt ?? done.requestedAt, now)} (${formatDateTime(done.finishedAt ?? done.requestedAt)}), ${SCAN_STATUS_LABEL[done.status].toLowerCase()}`
        : "none yet"}
      {active && `; ${SCAN_STATUS_LABEL[active.status].toLowerCase()} now`}
    </>
  );
}

/** A warning per theme with featured picks the phones can't show. Nothing when all are found. */
function FeaturedMissingPanel({ themes }: { themes: FeaturedMissing[] | null }) {
  const missing = (themes ?? []).filter((t) => t.videoIds.length > 0);
  if (missing.length === 0) return null;
  const total = missing.reduce((sum, t) => sum + t.videoIds.length, 0);
  return (
    <section
      className="ad-section"
      aria-labelledby="featured-missing"
      data-testid="featured-missing"
    >
      <h2 id="featured-missing">Theme picks missing from the catalogue</h2>
      <div className="ad-warn" role="note" style={{ display: "grid", gap: 8 }}>
        <p style={{ margin: 0 }}>
          {total === 1 ? "One featured song" : `${n(total)} featured songs`} in{" "}
          {missing.length === 1 ? "one theme" : `${missing.length} themes`}{" "}
          {total === 1 ? "isn't" : "aren't"} in the catalogue, or can&apos;t play. Phones leave them
          out of the theme&apos;s picks. Add the videos to the catalogue, or take them out of the
          theme&apos;s featured list.
        </p>
        <ul style={{ margin: 0, paddingLeft: 18, display: "grid", gap: 4 }}>
          {missing.map((t) => (
            <li key={t.themeId} data-theme={t.themeId}>
              <b>{t.themeName}</b>{" "}
              <span className="ad-muted">
                ({t.themeId}, {t.videoIds.length} missing):
              </span>{" "}
              {t.videoIds.map((id, i) => (
                <span key={id}>
                  {i > 0 && ", "}
                  <code>{id}</code>
                </span>
              ))}
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
}
