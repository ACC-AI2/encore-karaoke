"use client";
/**
 * The library: one dense, keyboard-driven table over the whole catalogue. Filters
 * live in the URL (the server page searches with admin_search_catalogue); edits go
 * through server actions and patch the rows in place.
 */
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useMemo, useRef, useState, useTransition } from "react";
import {
  reparseFromTitle,
  saveVideoEdit,
  setVideosHidden,
  setVideosLanguage,
  addPastedToLibrary,
} from "@/lib/admin/actions/library";
import { libraryHref } from "@/lib/admin/query";
import {
  LANGUAGES,
  LIBRARY_PAGE_SIZE,
  LIBRARY_STATES,
  type ChannelOption,
  type LibraryPage,
  type LibraryQuery,
  type LibraryRow,
} from "@/lib/admin/types";
import { isLibraryId } from "@/lib/room/ids";
import type { Language } from "@/lib/room/types";
import { AddToList } from "./add-to-list";
import { formatDate, formatDuration, LANGUAGE_LABEL, n } from "./format";
import { AdminThumb, FILE_SOURCE_LABEL, PlayableMark, youTubeUrl } from "./media";
import { PreviewPanel } from "./preview-panel";
import { RawTitle } from "./raw-title";
import { useAdminAction } from "./use-admin-action";

function typing(e: KeyboardEvent): boolean {
  const t = e.target as HTMLElement | null;
  return Boolean(t?.closest("input, textarea, select, [contenteditable=true]"));
}

export function LibraryTable({ page, channels }: { page: LibraryPage; channels: ChannelOption[] }) {
  const router = useRouter();
  const [navigating, startNav] = useTransition();
  const q = page.query;

  // Rows follow the server page, and are patched locally after edits.
  const [rows, setRows] = useState(page.rows);
  const [seenPage, setSeenPage] = useState(page);
  const [cursor, setCursor] = useState(0);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  if (seenPage !== page) {
    setSeenPage(page);
    setRows(page.rows);
    setCursor(0);
    setSelected(new Set());
  }

  const [search, setSearch] = useState(q.query);
  const [editing, setEditing] = useState<string | null>(null);
  const [preview, setPreview] = useState<LibraryRow | null>(null);
  const [bulkLang, setBulkLang] = useState<string>("en");
  const lastClicked = useRef<number | null>(null);
  const searchBox = useRef<HTMLInputElement>(null);
  const { run, busy, flash, setFlash } = useAdminAction();

  const go = useCallback(
    (patch: Partial<LibraryQuery>) => {
      const next = { ...q, page: 1, ...patch };
      startNav(() => router.replace(libraryHref(next), { scroll: false }));
    },
    [q, router],
  );

  // Search as you type, a moment after typing stops.
  useEffect(() => {
    if (search.trim() === q.query.trim()) return;
    const t = setTimeout(() => go({ query: search.trim() }), 280);
    return () => clearTimeout(t);
  }, [search, q.query, go]);

  const patchRows = useCallback((updated: LibraryRow[]) => {
    const byId = new Map(updated.map((r) => [r.videoId, r]));
    setRows((rs) => rs.map((r) => byId.get(r.videoId) ?? r));
    setPreview((p) => (p && byId.has(p.videoId) ? byId.get(p.videoId)! : p));
  }, []);

  /** Apply the same change to the given rows (bulk writes return a count, not rows). */
  const patchIds = useCallback((ids: string[], patch: Partial<LibraryRow>) => {
    const set = new Set(ids);
    setRows((rs) => rs.map((r) => (set.has(r.videoId) ? { ...r, ...patch } : r)));
    setPreview((p) => (p && set.has(p.videoId) ? { ...p, ...patch } : p));
  }, []);

  const hide = useCallback(
    async (ids: string[], hidden: boolean) => {
      const r = await run(hidden ? "Hide" : "Unhide", setVideosHidden, { videoIds: ids, hidden });
      if (r) {
        patchIds(r.videoIds, { hidden });
        setFlash({
          kind: "ok",
          text: `${hidden ? "Hidden" : "Unhidden"}: ${r.changed} song${r.changed === 1 ? "" : "s"}.`,
        });
      }
    },
    [run, patchIds, setFlash],
  );

  const promote = useCallback(
    async (ids: string[]) => {
      const r = await run("Add to library", addPastedToLibrary, { videoIds: ids });
      if (r) {
        patchIds(r.videoIds, { source: "manual" });
        setFlash({
          kind: "ok",
          text: r.videoIds.length
            ? `Added ${r.videoIds.length} pasted song${r.videoIds.length === 1 ? "" : "s"} to the library: guests can find ${r.videoIds.length === 1 ? "it" : "them"} in search now.`
            : "None of those were pasted by guests; nothing changed.",
        });
      }
    },
    [run, patchIds, setFlash],
  );

  const reparse = useCallback(
    async (id: string) => {
      const r = await run("Re-parse", reparseFromTitle, { videoId: id });
      if (r) {
        patchRows([r]);
        setFlash({ kind: "ok", text: `Re-parsed from the title and unlocked: ${r.song}.` });
      }
    },
    [run, patchRows, setFlash],
  );

  const toggleSelect = useCallback(
    (index: number, shift: boolean) => {
      setSelected((prev) => {
        const next = new Set(prev);
        const id = rows[index]?.videoId;
        if (!id) return prev;
        const on = !prev.has(id);
        if (shift && lastClicked.current !== null) {
          const [a, b] = [lastClicked.current, index].sort((x, y) => x - y);
          for (let i = a; i <= b; i++) {
            if (on) next.add(rows[i].videoId);
            else next.delete(rows[i].videoId);
          }
        } else if (on) next.add(id);
        else next.delete(id);
        lastClicked.current = index;
        return next;
      });
    },
    [rows],
  );

  // Keyboard: / search, j k move, e edit, p preview, h hide, x select, o YouTube, r re-parse.
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (typing(e)) {
        if (e.key === "Escape" && e.target === searchBox.current) searchBox.current?.blur();
        return;
      }
      const row = rows[cursor];
      switch (e.key) {
        case "/":
          e.preventDefault();
          searchBox.current?.focus();
          searchBox.current?.select();
          return;
        case "j":
        case "ArrowDown":
          e.preventDefault();
          setCursor((c) => Math.min(rows.length - 1, c + 1));
          return;
        case "k":
        case "ArrowUp":
          e.preventDefault();
          setCursor((c) => Math.max(0, c - 1));
          return;
        case "]":
          if (q.page * LIBRARY_PAGE_SIZE < page.total) go({ page: q.page + 1 });
          return;
        case "[":
          if (q.page > 1) go({ page: q.page - 1 });
          return;
        case "Escape":
          if (editing) setEditing(null);
          else if (preview) setPreview(null);
          else setSelected(new Set());
          return;
      }
      if (!row) return;
      switch (e.key) {
        case "e":
        case "Enter":
          e.preventDefault();
          setEditing(row.videoId);
          return;
        case "p":
          setPreview((p) => (p?.videoId === row.videoId ? null : row));
          return;
        case "h":
          void hide([row.videoId], !row.hidden);
          return;
        case "x":
          toggleSelect(cursor, e.shiftKey);
          return;
        case "o": {
          const url = youTubeUrl(row.videoId);
          if (url) window.open(url, "_blank", "noreferrer");
          return;
        }
        case "r":
          void reparse(row.videoId);
          return;
      }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [rows, cursor, editing, preview, q.page, page.total, go, hide, reparse, toggleSelect]);

  // Keep the cursor row in view.
  useEffect(() => {
    document
      .querySelector(`[data-row-index="${cursor}"]`)
      ?.scrollIntoView({ block: "nearest", behavior: "auto" });
  }, [cursor]);

  const selectedIds = useMemo(
    () => rows.filter((r) => selected.has(r.videoId)).map((r) => r.videoId),
    [rows, selected],
  );
  const allOnPage = rows.length > 0 && selectedIds.length === rows.length;
  const from = page.total ? (q.page - 1) * LIBRARY_PAGE_SIZE + 1 : 0;
  const to = Math.min(page.total, q.page * LIBRARY_PAGE_SIZE);
  const lastPage = Math.max(1, Math.ceil(page.total / LIBRARY_PAGE_SIZE));

  return (
    <>
      <div className="ad-toolbar">
        <input
          ref={searchBox}
          className="ad-input ad-search"
          type="search"
          placeholder="Search artist, song or YouTube title"
          aria-label="Search the library"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") go({ query: search.trim() });
            if (e.key === "ArrowDown") {
              e.currentTarget.blur();
              setCursor(0);
            }
          }}
        />
        <select
          className="ad-select"
          aria-label="Channel"
          value={q.channelId ?? ""}
          onChange={(e) => go({ channelId: e.target.value || null })}
        >
          <option value="">All channels</option>
          {channels.map((c) => (
            <option key={c.channelId} value={c.channelId}>
              {c.title}
            </option>
          ))}
        </select>
        <select
          className="ad-select"
          aria-label="Language"
          value={q.language}
          onChange={(e) => go({ language: e.target.value as LibraryQuery["language"] })}
        >
          <option value="any">Any language</option>
          {LANGUAGES.map((l) => (
            <option key={l.value} value={l.value}>
              {l.label}
            </option>
          ))}
          <option value="none">No language set</option>
        </select>
        <select
          className="ad-select"
          aria-label="State"
          value={q.state}
          onChange={(e) => go({ state: e.target.value as LibraryQuery["state"] })}
        >
          {LIBRARY_STATES.map((s) => (
            <option key={s.value} value={s.value}>
              {s.label}
            </option>
          ))}
        </select>
        <span className="ad-count" aria-live="polite">
          {navigating ? (
            "Searching…"
          ) : (
            <>
              <b>{n(page.total)}</b> {page.total === 1 ? "song" : "songs"}
            </>
          )}
        </span>
        <div className="ad-pager">
          <span className="ad-muted">
            {n(from)}–{n(to)}
          </span>
          <button
            className="ad-btn ad-btn-sm"
            disabled={q.page <= 1}
            onClick={() => go({ page: q.page - 1 })}
            aria-label="Previous page"
          >
            Previous
          </button>
          <button
            className="ad-btn ad-btn-sm"
            disabled={q.page >= lastPage}
            onClick={() => go({ page: q.page + 1 })}
            aria-label="Next page"
          >
            Next
          </button>
        </div>
      </div>

      {selectedIds.length > 0 && (
        <div className="ad-bulk" role="region" aria-label="Selected songs">
          <b>{selectedIds.length} selected</b>
          <button
            className="ad-btn ad-btn-sm"
            disabled={!!busy}
            onClick={() => hide(selectedIds, true)}
          >
            Hide
          </button>
          <button
            className="ad-btn ad-btn-sm"
            disabled={!!busy}
            onClick={() => hide(selectedIds, false)}
          >
            Unhide
          </button>
          <span className="ad-label">
            Language
            <select
              className="ad-select"
              style={{ height: 24 }}
              value={bulkLang}
              onChange={(e) => setBulkLang(e.target.value)}
            >
              {LANGUAGES.map((l) => (
                <option key={l.value} value={l.value}>
                  {l.label}
                </option>
              ))}
              <option value="">None</option>
            </select>
          </span>
          <button
            className="ad-btn ad-btn-sm"
            disabled={!!busy}
            onClick={async () => {
              const r = await run("Set language", setVideosLanguage, {
                videoIds: selectedIds,
                language: (bulkLang || null) as Language | null,
              });
              if (r) {
                patchIds(r.videoIds, {
                  language: (bulkLang || null) as Language | null,
                  locked: true,
                });
                setFlash({
                  kind: "ok",
                  text: `Language set on ${r.changed} songs (now hand-edited).`,
                });
              }
            }}
          >
            Set language
          </button>
          <AddToList videoIds={selectedIds} />
          {rows.some((r) => selected.has(r.videoId) && r.source === "link") && (
            <button
              className="ad-btn ad-btn-sm"
              disabled={!!busy}
              onClick={() =>
                promote(
                  rows
                    .filter((r) => selected.has(r.videoId) && r.source === "link")
                    .map((r) => r.videoId),
                )
              }
            >
              Add pasted ones to library
            </button>
          )}
          <button className="ad-btn ad-btn-sm ad-btn-ghost" onClick={() => setSelected(new Set())}>
            Clear selection
          </button>
          {busy && <span className="ad-muted">{busy}…</span>}
        </div>
      )}

      {flash && (
        <p
          className={flash.kind === "ok" ? "ad-okbox" : "ad-error"}
          role={flash.kind === "ok" ? "status" : "alert"}
          style={{ margin: "0 0 8px", display: "flex", gap: 8 }}
        >
          <span style={{ flex: 1 }}>{flash.text}</span>
          <button className="ad-btn ad-btn-sm ad-btn-ghost" onClick={() => setFlash(null)}>
            Dismiss
          </button>
        </p>
      )}

      <div className="ad-split" data-preview={preview ? "true" : "false"}>
        <div className="ad-panel ad-tablewrap" aria-busy={navigating}>
          <table className="ad-table" aria-label="Songs">
            <thead>
              <tr>
                <th style={{ width: 28 }}>
                  <input
                    type="checkbox"
                    className="ad-check"
                    aria-label="Select all on this page"
                    checked={allOnPage}
                    onChange={() =>
                      setSelected(allOnPage ? new Set() : new Set(rows.map((r) => r.videoId)))
                    }
                  />
                </th>
                <th style={{ width: 72 }} className="ad-opt" aria-label="Thumbnail" />
                <th>Song and artist</th>
                <th>
                  <span className="ad-legend">
                    YouTube title, read as <span className="hl-artist">artist</span>
                    <span className="hl-song">song</span>
                  </span>
                </th>
                <th>Channel</th>
                <th className="ad-opt">Lang</th>
                <th className="num">Length</th>
                <th>State</th>
                <th className="ad-opt">Published</th>
                <th aria-label="Actions" />
              </tr>
            </thead>
            <tbody>
              {rows.length === 0 && (
                <tr>
                  <td
                    colSpan={10}
                    className="ad-muted"
                    style={{ padding: 24, textAlign: "center" }}
                  >
                    {q.page > 1 ? (
                      <>
                        Nothing on this page.{" "}
                        <button className="ad-btn ad-btn-sm" onClick={() => go({ page: 1 })}>
                          Go to page 1
                        </button>
                      </>
                    ) : (
                      "No songs match. Try fewer words, another channel or “Everything”."
                    )}
                  </td>
                </tr>
              )}
              {rows.map((r, i) =>
                editing === r.videoId ? (
                  <EditRow
                    key={r.videoId}
                    row={r}
                    onCancel={() => setEditing(null)}
                    onSaved={(u) => {
                      patchRows([u]);
                      setEditing(null);
                      setFlash({
                        kind: "ok",
                        text: u.locked
                          ? `Saved and locked: sync won't change ${u.song} again.`
                          : `Saved ${u.song}.`,
                      });
                    }}
                  />
                ) : (
                  <tr
                    key={r.videoId}
                    className="ad-row"
                    data-row-index={i}
                    data-testid={`row-${r.videoId}`}
                    data-cursor={i === cursor}
                    data-selected={selected.has(r.videoId)}
                    data-hidden={r.hidden}
                    data-previewing={preview?.videoId === r.videoId}
                    onClick={() => setCursor(i)}
                    onDoubleClick={() => setEditing(r.videoId)}
                  >
                    <td>
                      <input
                        type="checkbox"
                        className="ad-check"
                        aria-label={`Select ${r.song}`}
                        checked={selected.has(r.videoId)}
                        onClick={(e) => {
                          e.stopPropagation();
                          toggleSelect(i, e.shiftKey);
                        }}
                        onChange={() => {}}
                      />
                    </td>
                    <td className="ad-opt">
                      <AdminThumb videoId={r.videoId} thumbnailUrl={r.thumbnailUrl} />
                    </td>
                    <td className="ad-songcell">
                      <div className="ad-song">{r.song}</div>
                      <div className={r.artist ? "ad-artist" : "ad-noartist"}>
                        {r.artist ?? "no artist"}
                      </div>
                      {(r.versionTags.length > 0 || r.note) && (
                        <div className="ad-tags">
                          {r.versionTags.map((t) => (
                            <span key={t} className="ad-tag">
                              {t}
                            </span>
                          ))}
                          {r.note && (
                            <span className="ad-tag" title={r.note} style={{ fontStyle: "italic" }}>
                              note: {r.note.length > 40 ? `${r.note.slice(0, 40)}…` : r.note}
                            </span>
                          )}
                        </div>
                      )}
                    </td>
                    <td>
                      <RawTitle raw={r.rawTitle} artist={r.artist} song={r.song} />
                    </td>
                    <td className="ad-nowrap">
                      {isLibraryId(r.videoId)
                        ? FILE_SOURCE_LABEL
                        : (r.channelTitle ?? <span className="ad-faint">unknown</span>)}
                      {r.channelStarred && !isLibraryId(r.videoId) && (
                        <span className="ad-faint" title="Starred channel: ranked first in search">
                          {" "}
                          ★
                        </span>
                      )}
                    </td>
                    <td className="ad-opt">
                      {r.language ? (
                        LANGUAGE_LABEL[r.language]
                      ) : (
                        <span className="ad-faint">–</span>
                      )}
                    </td>
                    <td className="num">{formatDuration(r.durationSeconds)}</td>
                    <td>
                      <Marks row={r} />
                    </td>
                    <td className="ad-nowrap ad-muted ad-opt">{formatDate(r.publishedAt)}</td>
                    <td>
                      <div className="ad-actions">
                        <button
                          className="ad-btn ad-btn-sm"
                          onClick={(e) => {
                            e.stopPropagation();
                            setCursor(i);
                            setPreview((p) => (p?.videoId === r.videoId ? null : r));
                          }}
                        >
                          {preview?.videoId === r.videoId ? "Stop" : "Preview"}
                        </button>
                        <button
                          className="ad-btn ad-btn-sm"
                          onClick={(e) => {
                            e.stopPropagation();
                            setEditing(r.videoId);
                          }}
                        >
                          Edit
                        </button>
                        <button
                          className="ad-btn ad-btn-sm"
                          disabled={!!busy}
                          onClick={(e) => {
                            e.stopPropagation();
                            void hide([r.videoId], !r.hidden);
                          }}
                        >
                          {r.hidden ? "Unhide" : "Hide"}
                        </button>
                        {r.source === "link" && (
                          <button
                            className="ad-btn ad-btn-sm ad-btn-primary"
                            disabled={!!busy}
                            title="A guest pasted this link. Adding it lets everyone find it in search."
                            onClick={(e) => {
                              e.stopPropagation();
                              void promote([r.videoId]);
                            }}
                          >
                            Add to library
                          </button>
                        )}
                        <button
                          className="ad-btn ad-btn-sm ad-btn-ghost ad-opt"
                          hidden={r.source === "link"}
                          disabled={!!busy}
                          title={
                            isLibraryId(r.videoId)
                              ? "Parse artist and song from the file name again, and unlock"
                              : "Parse artist and song from the YouTube title again, and unlock"
                          }
                          onClick={(e) => {
                            e.stopPropagation();
                            void reparse(r.videoId);
                          }}
                        >
                          Re-parse
                        </button>
                        {youTubeUrl(r.videoId) ? (
                          <a
                            className="ad-btn ad-btn-sm ad-btn-ghost ad-opt"
                            href={youTubeUrl(r.videoId)!}
                            target="_blank"
                            rel="noreferrer"
                            aria-label={`Open ${r.song} on YouTube`}
                            onClick={(e) => e.stopPropagation()}
                          >
                            YouTube
                          </a>
                        ) : (
                          <span
                            className="ad-mark ad-opt"
                            title="One of the household's karaoke files"
                          >
                            File
                          </span>
                        )}
                      </div>
                    </td>
                  </tr>
                ),
              )}
            </tbody>
          </table>
        </div>
        {preview && (
          <PreviewPanel
            video={preview}
            onClose={() => setPreview(null)}
            actions={
              <button
                className="ad-btn ad-btn-sm"
                disabled={!!busy}
                onClick={() => hide([preview.videoId], !preview.hidden)}
              >
                {preview.hidden ? "Unhide" : "Hide"}
              </button>
            }
          />
        )}
      </div>

      <div className="ad-help" aria-label="Keyboard shortcuts">
        <span>
          <kbd>/</kbd> search
        </span>
        <span>
          <kbd>j</kbd> <kbd>k</kbd> move
        </span>
        <span>
          <kbd>e</kbd> edit
        </span>
        <span>
          <kbd>p</kbd> preview
        </span>
        <span>
          <kbd>h</kbd> hide or unhide
        </span>
        <span>
          <kbd>x</kbd> select (<kbd>shift</kbd> for a range)
        </span>
        <span>
          <kbd>r</kbd> re-parse
        </span>
        <span>
          <kbd>o</kbd> open on YouTube
        </span>
        <span>
          <kbd>[</kbd> <kbd>]</kbd> page
        </span>
        <span>
          <kbd>esc</kbd> close
        </span>
      </div>
    </>
  );
}

function Marks({ row: r }: { row: LibraryRow }) {
  return (
    <div className="ad-marks">
      <PlayableMark videoId={r.videoId} embeddable={r.embeddable} />
      {r.hidden && <span className="ad-mark ad-mark-hidden">Hidden</span>}
      {r.locked && (
        <span
          className="ad-mark ad-mark-lock"
          title="Hand-edited: sync and re-parse leave it alone"
        >
          Locked
        </span>
      )}
      {r.openReports > 0 && (
        <span
          className="ad-mark ad-mark-report"
          title="TVs reported it failing; the worker hasn't checked yet"
        >
          {r.openReports} report{r.openReports === 1 ? "" : "s"}
        </span>
      )}
      {r.source === "manual" && <span className="ad-mark ad-mark-manual">Added by hand</span>}
      {r.source === "link" && (
        <span
          className="ad-mark ad-mark-lock"
          title="A guest pasted this link; it isn't in search until you add it to the library"
        >
          Pasted by a guest
        </span>
      )}
    </div>
  );
}

function EditRow({
  row,
  onCancel,
  onSaved,
}: {
  row: LibraryRow;
  onCancel: () => void;
  onSaved: (r: LibraryRow) => void;
}) {
  const [song, setSong] = useState(row.song);
  const [artist, setArtist] = useState(row.artist ?? "");
  const [tags, setTags] = useState(row.versionTags.join(", "));
  const [language, setLanguage] = useState<string>(row.language ?? "");
  const [note, setNote] = useState(row.note ?? "");
  const { run, busy, flash } = useAdminAction();

  async function save() {
    const r = await run("Save", saveVideoEdit, {
      videoId: row.videoId,
      song,
      artist,
      versionTags: tags
        .split(",")
        .map((t) => t.trim())
        .filter(Boolean),
      language: language || null,
      note,
    });
    if (r) onSaved(r);
  }

  return (
    <tr className="ad-edit" data-testid={`edit-${row.videoId}`}>
      <td colSpan={10}>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void save();
          }}
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              e.preventDefault();
              onCancel();
            }
          }}
        >
          <div style={{ marginBottom: 6 }}>
            <RawTitle raw={row.rawTitle} artist={artist || null} song={song} />
          </div>
          <div className="ad-editgrid">
            <label>
              Song
              <input
                className="ad-input"
                value={song}
                onChange={(e) => setSong(e.target.value)}
                autoFocus
                required
                maxLength={300}
              />
            </label>
            <label>
              Artist
              <input
                className="ad-input"
                value={artist}
                onChange={(e) => setArtist(e.target.value)}
                maxLength={200}
                placeholder="none"
              />
            </label>
            <label>
              Version tags, comma separated
              <input
                className="ad-input"
                value={tags}
                onChange={(e) => setTags(e.target.value)}
                placeholder="Karaoke Version, Lower Key"
              />
            </label>
            <label>
              Language
              <select
                className="ad-select"
                value={language}
                onChange={(e) => setLanguage(e.target.value)}
              >
                <option value="">None</option>
                {LANGUAGES.map((l) => (
                  <option key={l.value} value={l.value}>
                    {l.label}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Note (only you see it)
              <input
                className="ad-input"
                value={note}
                onChange={(e) => setNote(e.target.value)}
                maxLength={1000}
              />
            </label>
            <div style={{ display: "flex", gap: 6 }}>
              <button className="ad-btn ad-btn-primary" type="submit" disabled={!!busy}>
                {busy ? "Saving…" : "Save"}
              </button>
              <button className="ad-btn" type="button" onClick={onCancel}>
                Cancel
              </button>
            </div>
          </div>
          <p className="ad-muted" style={{ margin: "6px 0 0" }}>
            Changing song, artist, tags or language locks this row, so sync won&apos;t overwrite it.
            Re-parse unlocks it.
          </p>
          {flash && (
            <p className="ad-error" role="alert" style={{ margin: "6px 0 0" }}>
              {flash.text}
            </p>
          )}
        </form>
      </td>
    </tr>
  );
}
