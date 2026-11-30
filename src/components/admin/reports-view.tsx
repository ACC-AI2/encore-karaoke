"use client";
/**
 * Reported videos, most-reported first: what people said (reasons and their notes),
 * and the curator's decision. Ban hides the video from the library and closes its
 * reports; Dismiss closes them and keeps the video; Reopen puts them back in Open.
 * Ban asks first, in the page. The tabs and paging live in the URL; the server
 * action refreshes the page after a change, so the counts and the nav badge follow.
 *
 * Notes are untrusted guest text: they are rendered as React text only (no HTML, no
 * links), wrapped and clamped.
 */
import Link from "next/link";
import { useRef, useState } from "react";
import {
  resolveSongReports,
  type ReportAction,
  type SongReportCounts,
  type SongReportPage,
  type SongReportRow,
} from "@/lib/admin/actions/reports";
import { libraryHref } from "@/lib/admin/query";
import { isLibraryId } from "@/lib/room/ids";
import { REPORT_REASONS } from "@/lib/room/types";
import { ago, formatDateTime, formatDuration, n } from "./format";
import { AdminThumb, FILE_SOURCE_LABEL, UnplayableMark, youTubeUrl } from "./media";
import { plural } from "./lists-shared";
import {
  REASON_LABEL,
  REPORT_TABS,
  REPORTS_PAGE_SIZE,
  reportsHref,
  type ReportsQuery,
  type ReportTab,
} from "./reports-shared";
import { useAdminAction } from "./use-admin-action";

/**
 * Which decisions each tab offers, as admin_resolve_song_reports acts: "hide" hides
 * the video and moves only its open reports to Banned (so Dismissed offers Reopen,
 * then Ban from Open); "dismiss" moves open reports; "reopen" moves the others back.
 * In Open, Ban also closes the reports of a video that's already hidden.
 */
type Offer = { ban: "always" | "unhidden" | "never"; dismiss: boolean; reopen: boolean };
const OFFERS: Record<ReportTab, Offer> = {
  open: { ban: "always", dismiss: true, reopen: false },
  dismissed: { ban: "never", dismiss: false, reopen: true },
  banned: { ban: "unhidden", dismiss: false, reopen: true },
  all: { ban: "unhidden", dismiss: true, reopen: true },
};

/** Notes longer than this get a "Show all" toggle (they are clamped to three lines). */
const LONG_NOTE = 110;

interface Done {
  text: string;
  /** Channels of banned videos, to check the rest of their videos in the library. */
  channels: { id: string; title: string }[];
}

const quoteSong = (r: SongReportRow) => `“${r.song || r.rawTitle}”`;
const whatOf = (rows: SongReportRow[]) =>
  rows.length === 1 ? quoteSong(rows[0]) : plural(rows.length, "video");

function safeThumb(url: string | null): string | null {
  return url && /^https:\/\//.test(url) ? url.replace("hqdefault", "mqdefault") : null;
}

export function ReportsView({
  page,
  counts,
  query,
  now,
}: {
  page: SongReportPage;
  counts: SongReportCounts;
  query: ReportsQuery;
  /** Server time of this render, for "3 min ago". */
  now: number;
}) {
  // Rows follow the server page; a decision drops them at once (the refresh confirms).
  const [rows, setRows] = useState(page.rows);
  const [seen, setSeen] = useState(page);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  if (seen !== page) {
    setSeen(page);
    setRows(page.rows);
    setSelected((s) => new Set(page.rows.filter((r) => s.has(r.videoId)).map((r) => r.videoId)));
  }
  /** A ban waiting for confirmation: one row's id, or "bulk". */
  const [confirming, setConfirming] = useState<string | null>(null);
  const [done, setDone] = useState<Done | null>(null);
  const { run, busy, flash, setFlash } = useAdminAction();
  const message = useRef<HTMLDivElement>(null);

  const offers = OFFERS[query.tab];
  // A video can have reports in more than one state, so All isn't the sum: it has a
  // count only while it's the page shown.
  const tabCount: Record<ReportTab, number | null> = {
    open: counts.open,
    dismissed: counts.dismissed,
    banned: counts.actioned,
    all: query.tab === "all" ? page.total : null,
  };
  const selectedRows = rows.filter((r) => selected.has(r.videoId));
  const allOnPage = rows.length > 0 && selectedRows.length === rows.length;
  const from = page.total ? (page.page - 1) * REPORTS_PAGE_SIZE + 1 : 0;
  const to = Math.min(page.total, from + rows.length - 1);
  const lastPage = Math.max(1, Math.ceil(page.total / REPORTS_PAGE_SIZE));

  async function decide(action: ReportAction, targets: SongReportRow[]) {
    setConfirming(null);
    setDone(null);
    setFlash(null);
    const label = action === "hide" ? "Ban" : action === "dismiss" ? "Dismiss" : "Reopen";
    const r = await run(label, resolveSongReports, {
      videoIds: targets.map((t) => t.videoId),
      action,
    });
    if (!r) {
      message.current?.focus();
      return;
    }
    const ids = new Set(r.videoIds);
    const what = whatOf(targets);
    const many = targets.length > 1;
    setSelected((s) => new Set([...s].filter((id) => !ids.has(id))));
    if (action !== "hide" && r.changed === 0) {
      // Someone (another tab, another admin) got there first; the refresh shows where.
      setDone({
        text:
          action === "dismiss"
            ? `Nothing to dismiss: ${what} had no open reports.`
            : `Nothing to reopen: ${what} had no dismissed or banned reports.`,
        channels: [],
      });
      message.current?.focus();
      return;
    }
    // Rows leave the tab at once (the refresh that follows confirms it), except in All,
    // and a ban in Banned, where the reports stay put and only the video changes.
    if (query.tab !== "all" && !(query.tab === "banned" && action === "hide"))
      setRows((rs) => rs.filter((x) => !ids.has(x.videoId)));
    else if (action === "hide")
      setRows((rs) => rs.map((x) => (ids.has(x.videoId) ? { ...x, hidden: true } : x)));

    if (action === "hide") {
      const channels = new Map<string, string>();
      for (const t of targets)
        if (t.channelId) channels.set(t.channelId, t.channelTitle ?? "this channel");
      setDone({
        text: `Banned ${what}. Hidden from search and lists. Songs already in a queue will still play.`,
        channels: [...channels].slice(0, 5).map(([id, title]) => ({ id, title })),
      });
    } else if (action === "dismiss") {
      setDone({
        text: `Dismissed the reports on ${what}. ${many ? "They stay" : "It stays"} in the library.`,
        channels: [],
      });
    } else {
      const wasHidden = targets.some((t) => t.hidden);
      setDone({
        text: `Reopened the reports on ${what}: back in Open.${
          wasHidden
            ? many
              ? " Reopening doesn't unhide videos: unhide any that should be found again in the Library."
              : " Reopening doesn't unhide it: if it should be found in search again, unhide it in the Library."
            : ""
        }`,
        channels: [],
      });
    }
    message.current?.focus();
  }

  function toggle(id: string) {
    setSelected((s) => {
      const next = new Set(s);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  const canBan = (r: SongReportRow) =>
    offers.ban === "always" || (offers.ban === "unhidden" && !r.hidden);
  const bulkBan = selectedRows.filter(canBan);

  return (
    <>
      <div className="ad-head ad-ls-head">
        <h1 className="ad-h1">Reports</h1>
        <span className="ad-sub">
          Videos guests and hosts said are wrong, most-reported first. Ban hides a video from search
          and lists; Dismiss keeps it.
        </span>
      </div>

      <nav className="ad-rp-tabs" aria-label="Report state">
        {REPORT_TABS.map((t) => (
          <Link
            key={t.tab}
            href={reportsHref({ tab: t.tab, page: 1 })}
            aria-current={t.tab === query.tab ? "page" : undefined}
          >
            {t.label}
            {tabCount[t.tab] !== null && (
              <span className="ad-rp-tabcount">{n(tabCount[t.tab]!)}</span>
            )}
          </Link>
        ))}
      </nav>

      <div ref={message} tabIndex={-1} className="ad-rp-message">
        {flash ? (
          <p className="ad-ls-flash ad-error" role="alert">
            <span>{flash.text}</span>
            <button className="ad-btn ad-btn-sm ad-btn-ghost" onClick={() => setFlash(null)}>
              Dismiss message
            </button>
          </p>
        ) : done ? (
          <div className="ad-ls-flash ad-okbox" role="status">
            <span>
              {done.text}
              {done.channels.length > 0 && (
                <>
                  {" "}
                  Is the whole channel bad?{" "}
                  {done.channels.map((c, i) => (
                    <span key={c.id}>
                      {i > 0 && ", "}
                      <Link
                        href={libraryHref({
                          query: "",
                          channelId: c.id,
                          language: "any",
                          state: "all",
                          page: 1,
                        })}
                      >
                        See {c.title}&apos;s videos in the Library
                      </Link>
                    </span>
                  ))}
                  .
                </>
              )}
            </span>
            <button className="ad-btn ad-btn-sm ad-btn-ghost" onClick={() => setDone(null)}>
              Dismiss message
            </button>
          </div>
        ) : null}
      </div>

      {rows.length > 0 && (
        <div className="ad-toolbar">
          <label className="ad-label">
            <input
              type="checkbox"
              className="ad-check"
              checked={allOnPage}
              onChange={() =>
                setSelected(allOnPage ? new Set() : new Set(rows.map((r) => r.videoId)))
              }
            />
            Select all on this page
          </label>
          <span className="ad-count">
            <b>{n(page.total)}</b> {page.total === 1 ? "video" : "videos"}
          </span>
          {lastPage > 1 && <Pager query={query} from={from} to={to} lastPage={lastPage} />}
        </div>
      )}

      {selectedRows.length > 0 && (
        <div className="ad-bulk" role="region" aria-label="Selected videos">
          <b>{selectedRows.length} selected</b>
          {confirming === "bulk" ? (
            <div className="ad-rp-confirm" role="group" aria-label="Confirm ban">
              <span>
                Ban {plural(bulkBan.length, "video")}? They&apos;ll be hidden from search and lists.
              </span>
              <button
                className="ad-btn ad-btn-sm ad-btn-danger"
                disabled={!!busy}
                onClick={() => void decide("hide", bulkBan)}
                autoFocus
              >
                Ban {plural(bulkBan.length, "video")}
              </button>
              <button className="ad-btn ad-btn-sm" onClick={() => setConfirming(null)}>
                Cancel
              </button>
            </div>
          ) : (
            <>
              {bulkBan.length > 0 && (
                <button
                  className="ad-btn ad-btn-sm ad-btn-danger"
                  disabled={!!busy}
                  onClick={() => setConfirming("bulk")}
                >
                  Ban from library…
                </button>
              )}
              {offers.dismiss && (
                <button
                  className="ad-btn ad-btn-sm"
                  disabled={!!busy}
                  onClick={() => void decide("dismiss", selectedRows)}
                >
                  Dismiss
                </button>
              )}
              {offers.reopen && (
                <button
                  className="ad-btn ad-btn-sm"
                  disabled={!!busy}
                  onClick={() => void decide("reopen", selectedRows)}
                >
                  Reopen
                </button>
              )}
              <button
                className="ad-btn ad-btn-sm ad-btn-ghost"
                onClick={() => setSelected(new Set())}
              >
                Clear selection
              </button>
            </>
          )}
          {busy && <span className="ad-muted">{busy}…</span>}
        </div>
      )}

      {rows.length === 0 ? (
        <div className="ad-panel ad-ls-empty" data-testid="reports-empty">
          {page.page > 1 ? (
            <>
              <h2>Nothing on this page</h2>
              <p>
                <Link href={reportsHref({ tab: query.tab, page: 1 })}>Go to page 1</Link>
              </p>
            </>
          ) : (
            <>
              <h2>{EMPTY[query.tab].title}</h2>
              <p className="ad-note">{EMPTY[query.tab].text}</p>
            </>
          )}
        </div>
      ) : (
        <ul className="ad-panel ad-rp-list" aria-label="Reported videos">
          {rows.map((r) => (
            <ReportRow
              key={r.videoId}
              row={r}
              now={now}
              selected={selected.has(r.videoId)}
              onToggle={() => toggle(r.videoId)}
              confirming={confirming === r.videoId}
              onConfirm={(on) => setConfirming(on ? r.videoId : null)}
              busy={!!busy}
              canBan={canBan(r)}
              canDismiss={offers.dismiss}
              canReopen={offers.reopen}
              onDecide={(a) => void decide(a, [r])}
            />
          ))}
        </ul>
      )}

      {rows.length > 0 && lastPage > 1 && (
        <div className="ad-toolbar ad-rp-foot">
          <Pager query={query} from={from} to={to} lastPage={lastPage} />
        </div>
      )}
    </>
  );
}

const EMPTY: Record<ReportTab, { title: string; text: string }> = {
  open: {
    title: "No open reports",
    text: "When a guest or host reports a video from their phone, it shows up here.",
  },
  dismissed: { title: "Nothing dismissed", text: "Reports you dismiss are kept here." },
  banned: { title: "Nothing banned", text: "Videos you ban from the library are kept here." },
  all: { title: "No reports yet", text: "Nobody has reported a video." },
};

function Pager({
  query,
  from,
  to,
  lastPage,
}: {
  query: ReportsQuery;
  from: number;
  to: number;
  lastPage: number;
}) {
  return (
    <nav className="ad-pager" aria-label="Pages">
      <span className="ad-muted">
        {n(from)}–{n(to)}
      </span>
      {query.page > 1 ? (
        <Link className="ad-btn ad-btn-sm" href={reportsHref({ ...query, page: query.page - 1 })}>
          Previous
        </Link>
      ) : (
        <span className="ad-btn ad-btn-sm" aria-disabled="true" data-disabled="true">
          Previous
        </span>
      )}
      {query.page < lastPage ? (
        <Link className="ad-btn ad-btn-sm" href={reportsHref({ ...query, page: query.page + 1 })}>
          Next
        </Link>
      ) : (
        <span className="ad-btn ad-btn-sm" aria-disabled="true" data-disabled="true">
          Next
        </span>
      )}
    </nav>
  );
}

function ReportRow({
  row: r,
  now,
  selected,
  onToggle,
  confirming,
  onConfirm,
  busy,
  canBan,
  canDismiss,
  canReopen,
  onDecide,
}: {
  row: SongReportRow;
  now: number;
  selected: boolean;
  onToggle: () => void;
  confirming: boolean;
  onConfirm: (on: boolean) => void;
  busy: boolean;
  canBan: boolean;
  canDismiss: boolean;
  canReopen: boolean;
  onDecide: (a: ReportAction) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const file = isLibraryId(r.videoId);
  const thumb = file ? null : safeThumb(r.thumbnailUrl);
  const title = r.song || r.rawTitle;
  const reasons = REPORT_REASONS.filter((k) => r.reasons[k] > 0).sort(
    (a, b) => r.reasons[b] - r.reasons[a],
  );
  const longNotes = r.notes.some((x) => x.note.length > LONG_NOTE);
  const notesId = `notes-${r.videoId}`;

  return (
    <li
      className="ad-rp-row"
      data-testid={`report-${r.videoId}`}
      data-selected={selected}
      data-hidden={r.hidden}
    >
      <div className="ad-rp-check">
        <input
          type="checkbox"
          className="ad-check"
          aria-label={`Select ${title}`}
          checked={selected}
          onChange={onToggle}
        />
      </div>
      <div className="ad-rp-thumb">
        {file ? (
          <AdminThumb videoId={r.videoId} thumbnailUrl={null} />
        ) : thumb ? (
          // eslint-disable-next-line @next/next/no-img-element -- YouTube thumbnails; next/image needs remote config outside this area
          <img className="ad-thumb" src={thumb} alt="" loading="lazy" />
        ) : (
          <span className="ad-thumb" />
        )}
      </div>

      <div className="ad-rp-song">
        <div className="ad-song">{title}</div>
        <div className={r.artist ? "ad-artist" : "ad-noartist"}>{r.artist ?? "no artist"}</div>
        <div className="ad-muted ad-rp-meta">
          {file
            ? FILE_SOURCE_LABEL
            : (r.channelTitle ?? <span className="ad-faint">unknown channel</span>)}
          {" · "}
          <span title="Length">{formatDuration(r.durationSeconds)}</span>
        </div>
        {(r.hidden || !r.embeddable) && (
          <div className="ad-marks ad-rp-marks">
            {r.hidden && (
              <span
                className="ad-mark ad-mark-hidden"
                title="Guests can't find it in search or lists"
              >
                Hidden
              </span>
            )}
            {!r.embeddable && <UnplayableMark videoId={r.videoId} />}
          </div>
        )}
      </div>

      <div className="ad-rp-reasons">
        <div className="ad-rp-total">
          <b>{n(r.reportCount)}</b> {r.reportCount === 1 ? "report" : "reports"}
        </div>
        {reasons.length > 0 && (
          <ul className="ad-rp-chips" aria-label="Reasons">
            {reasons.map((k) => (
              <li key={k} className="ad-rp-chip" data-reason={k}>
                {REASON_LABEL[k]} <b>{n(r.reasons[k])}</b>
              </li>
            ))}
          </ul>
        )}
        <div className="ad-rp-when ad-muted">
          First{" "}
          <time dateTime={r.firstReportedAt ?? undefined} title={formatDateTime(r.firstReportedAt)}>
            {ago(r.firstReportedAt, now)}
          </time>
          {r.lastReportedAt && r.lastReportedAt !== r.firstReportedAt && (
            <>
              {" · "}last{" "}
              <time dateTime={r.lastReportedAt} title={formatDateTime(r.lastReportedAt)}>
                {ago(r.lastReportedAt, now)}
              </time>
            </>
          )}
        </div>
      </div>

      <div className="ad-rp-notes">
        {r.notes.length === 0 ? (
          <span className="ad-faint">No notes</span>
        ) : (
          <>
            <ul id={notesId} aria-label="Latest notes" data-expanded={expanded}>
              {r.notes.map((x, i) => (
                <li key={i}>
                  <span className="ad-tag">{REASON_LABEL[x.reason]}</span>{" "}
                  <span className="ad-rp-notetext">{x.note}</span>
                  {x.at && (
                    <span className="ad-faint ad-rp-noteat" title={formatDateTime(x.at)}>
                      {" "}
                      {ago(x.at, now)}
                    </span>
                  )}
                </li>
              ))}
            </ul>
            {longNotes && (
              <button
                className="ad-btn ad-btn-sm ad-btn-ghost ad-rp-more"
                aria-expanded={expanded}
                aria-controls={notesId}
                onClick={() => setExpanded((e) => !e)}
              >
                {expanded ? "Show less" : "Show all"}
              </button>
            )}
          </>
        )}
      </div>

      <div className="ad-rp-actions">
        {!file && (
          <a
            className="ad-btn ad-btn-sm"
            href={youTubeUrl(r.videoId)!}
            target="_blank"
            rel="noopener noreferrer"
          >
            Watch on YouTube
            <span className="ad-visually-hidden">: {title} (opens in a new tab)</span>
          </a>
        )}
        {!confirming && canBan && (
          <button
            className="ad-btn ad-btn-sm ad-btn-danger"
            disabled={busy}
            onClick={() => onConfirm(true)}
            aria-label={`Ban ${title} from the library`}
          >
            Ban from library
          </button>
        )}
        {!confirming && canDismiss && (
          <button
            className="ad-btn ad-btn-sm"
            disabled={busy}
            onClick={() => onDecide("dismiss")}
            aria-label={`Dismiss the reports on ${title}`}
          >
            Dismiss
          </button>
        )}
        {!confirming && canReopen && (
          <button
            className="ad-btn ad-btn-sm"
            disabled={busy}
            onClick={() => onDecide("reopen")}
            aria-label={`Reopen the reports on ${title}`}
          >
            Reopen
          </button>
        )}
      </div>

      {confirming && (
        <div className="ad-rp-confirm ad-rp-rowconfirm" role="group" aria-label="Confirm ban">
          <span>
            Ban “{title}” from the library?{" "}
            {r.hidden
              ? "It's already hidden; its reports move to Banned."
              : "It'll be hidden from search and lists. Songs already in a queue will still play."}
          </span>
          <button
            className="ad-btn ad-btn-sm ad-btn-danger"
            disabled={busy}
            onClick={() => onDecide("hide")}
            autoFocus
          >
            Ban it
          </button>
          <button className="ad-btn ad-btn-sm" onClick={() => onConfirm(false)}>
            Cancel
          </button>
        </div>
      )}
    </li>
  );
}
