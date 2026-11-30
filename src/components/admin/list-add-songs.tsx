"use client";
/**
 * "Add songs" on a list's page: search the library (admin_search_catalogue, as the
 * Library page does), tick songs, add them to the end of the list. Songs already in
 * the list are marked and can't be ticked again.
 */
import { useEffect, useRef, useState } from "react";
import {
  addSongsToList,
  searchSongsForList,
  type AdminSongListDetail,
} from "@/lib/admin/actions/lists";
import type { LibraryRow } from "@/lib/admin/types";
import { isLibraryId } from "@/lib/room/ids";
import { formatDuration } from "./format";
import { MAX_LIST_SONGS, plural } from "./lists-shared";
import { AdminThumb, FILE_SOURCE_LABEL, UnplayableMark } from "./media";
import { useAdminAction } from "./use-admin-action";

export function ListAddSongs({
  listId,
  inList,
  count,
  blocked,
  onAdded,
}: {
  listId: string;
  inList: Set<string>;
  /** Songs in the list now. */
  count: number;
  /** Why adding has to wait, if it does. */
  blocked: string | null;
  onAdded: (detail: AdminSongListDetail, added: number, asked: number) => void;
}) {
  const [query, setQuery] = useState("");
  const [playableOnly, setPlayableOnly] = useState(true);
  const [rows, setRows] = useState<LibraryRow[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [loading, setLoading] = useState(true);
  const [selected, setSelected] = useState<Map<string, string>>(new Map());
  const search = useAdminAction();
  const add = useAdminAction();
  const seq = useRef(0);
  const runSearch = search.run;

  // Search as you type, a moment after typing stops; a newer search wins.
  useEffect(() => {
    const mine = ++seq.current;
    const t = setTimeout(
      async () => {
        setLoading(true);
        const r = await runSearch("Search", searchSongsForList, {
          query: query.trim(),
          playableOnly,
          page: 1,
        });
        if (mine !== seq.current) return;
        setLoading(false);
        if (r) {
          setRows(r.rows);
          setTotal(r.total);
          setPage(1);
        }
      },
      query ? 280 : 0,
    );
    return () => clearTimeout(t);
  }, [query, playableOnly, runSearch]);

  async function more() {
    const mine = ++seq.current;
    setLoading(true);
    const r = await runSearch("Search", searchSongsForList, {
      query: query.trim(),
      playableOnly,
      page: page + 1,
    });
    if (mine !== seq.current) return;
    setLoading(false);
    if (r) {
      setRows((rs) => {
        const have = new Set(rs.map((x) => x.videoId));
        return [...rs, ...r.rows.filter((x) => !have.has(x.videoId))];
      });
      setPage(r.page);
    }
  }

  function toggle(row: LibraryRow) {
    setSelected((s) => {
      const next = new Map(s);
      if (next.has(row.videoId)) next.delete(row.videoId);
      else next.set(row.videoId, row.song);
      return next;
    });
  }

  const pickable = rows.filter((r) => !inList.has(r.videoId) && !r.hidden);
  const allPicked = pickable.length > 0 && pickable.every((r) => selected.has(r.videoId));
  const room = MAX_LIST_SONGS - count;
  const ids = [...selected.keys()].filter((id) => !inList.has(id));
  const tooMany = ids.length > room;

  async function addSelected() {
    const r = await add.run("Add to list", addSongsToList, { id: listId, videoIds: ids });
    if (r) {
      setSelected(new Map());
      add.setFlash(null);
      onAdded(r.detail, r.added, ids.length);
    }
  }

  return (
    <section
      className="ad-panel ad-ls-add"
      id="add-songs"
      aria-labelledby="add-songs-h"
      aria-busy={loading}
    >
      <header className="ad-ls-sechead">
        <h2 id="add-songs-h">Add songs</h2>
        <span className="ad-muted" aria-live="polite">
          {loading ? "Searching…" : `${plural(total, "match", "matches")}`}
        </span>
      </header>
      <div className="ad-ls-addbar">
        <input
          className="ad-input ad-search"
          type="search"
          placeholder="Search artist, song or YouTube title"
          aria-label="Search the library to add songs"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        <label className="ad-label">
          <input
            type="checkbox"
            className="ad-check"
            checked={playableOnly}
            onChange={(e) => setPlayableOnly(e.target.checked)}
          />
          Playable only
        </label>
      </div>

      {search.flash && (
        <p className="ad-error ad-ls-pad" role="alert">
          {search.flash.text}
        </p>
      )}

      <div className="ad-ls-results">
        {rows.length === 0 && !loading ? (
          <p className="ad-muted ad-ls-pad">
            {query.trim()
              ? "No songs match. Try fewer words, or untick “Playable only”."
              : "The library is empty."}
          </p>
        ) : (
          <ul aria-label="Search results">
            {rows.map((r) => {
              const already = inList.has(r.videoId);
              const disabled = already || r.hidden;
              return (
                <li key={r.videoId}>
                  <label
                    className="ad-ls-result"
                    data-testid={`result-${r.videoId}`}
                    data-in-list={already}
                    data-selected={selected.has(r.videoId) && !already}
                  >
                    <input
                      type="checkbox"
                      className="ad-check"
                      checked={already || selected.has(r.videoId)}
                      disabled={disabled}
                      onChange={() => toggle(r)}
                      aria-describedby={already ? `inlist-${r.videoId}` : undefined}
                    />
                    <AdminThumb videoId={r.videoId} thumbnailUrl={r.thumbnailUrl} />
                    <span className="ad-ls-songtext">
                      <span className="ad-song">{r.song}</span>
                      <span className={r.artist ? "ad-artist" : "ad-noartist"}>
                        {r.artist ?? "no artist"}
                      </span>
                      <span className="ad-faint ad-ls-resultchannel">
                        {isLibraryId(r.videoId)
                          ? FILE_SOURCE_LABEL
                          : (r.channelTitle ?? "unknown channel")}{" "}
                        · {formatDuration(r.durationSeconds)}
                      </span>
                    </span>
                    <span className="ad-marks">
                      {already && (
                        <span id={`inlist-${r.videoId}`} className="ad-mark ad-mark-manual">
                          In list
                        </span>
                      )}
                      {!r.embeddable && <UnplayableMark videoId={r.videoId} />}
                      {r.hidden && (
                        <span
                          className="ad-mark ad-mark-hidden"
                          title="Hidden in the library: unhide it there to add it"
                        >
                          Hidden
                        </span>
                      )}
                    </span>
                  </label>
                </li>
              );
            })}
          </ul>
        )}
        {rows.length < total && (
          <div className="ad-ls-pad">
            <button className="ad-btn ad-btn-sm" disabled={loading} onClick={() => void more()}>
              {loading
                ? "Loading…"
                : `Show more (${(total - rows.length).toLocaleString("en")} left)`}
            </button>
          </div>
        )}
      </div>

      <footer className="ad-ls-addfoot">
        <button
          className="ad-btn ad-btn-sm ad-btn-ghost"
          disabled={pickable.length === 0}
          onClick={() =>
            setSelected((s) => {
              const next = new Map(s);
              for (const r of pickable) {
                if (allPicked) next.delete(r.videoId);
                else next.set(r.videoId, r.song);
              }
              return next;
            })
          }
        >
          {allPicked ? "Untick all shown" : `Tick all ${pickable.length} shown`}
        </button>
        {ids.length > 0 && (
          <button className="ad-btn ad-btn-sm ad-btn-ghost" onClick={() => setSelected(new Map())}>
            Clear
          </button>
        )}
        <span className="ad-ls-addmsg" role={add.flash || tooMany || blocked ? "alert" : undefined}>
          {add.flash
            ? add.flash.text
            : tooMany
              ? `The list has room for ${plural(Math.max(0, room), "more song")} (at most ${MAX_LIST_SONGS}).`
              : ids.length > 0 && blocked
                ? blocked
                : null}
        </span>
        <button
          className="ad-btn ad-btn-primary"
          disabled={ids.length === 0 || tooMany || !!blocked || !!add.busy}
          onClick={() => void addSelected()}
        >
          {add.busy
            ? "Adding…"
            : ids.length === 0
              ? "Add songs"
              : `Add ${plural(ids.length, "song")}`}
        </button>
      </footer>
    </section>
  );
}
