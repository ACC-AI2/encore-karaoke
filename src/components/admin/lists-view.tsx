"use client";
/**
 * All song lists, in the order guests see them: reorder with the arrows, open one to
 * edit it, make a new one, delete one (with an in-page confirmation).
 */
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useState } from "react";
import {
  deleteSongList,
  reorderSongLists,
  saveSongList,
  type AdminSongList,
} from "@/lib/admin/actions/lists";
import { ago, formatDateTime } from "./format";
import { ListMarks, plural, themeName, type ThemeOption } from "./lists-shared";
import { saveStatusText, useDebouncedSave } from "./use-debounced-save";
import { useAdminAction } from "./use-admin-action";

export function ListsView({
  lists,
  themes,
  now,
}: {
  lists: AdminSongList[];
  themes: ThemeOption[];
  /** Server time of this render, for "3 min ago". */
  now: number;
}) {
  const router = useRouter();
  const [rows, setRows] = useState(lists);
  const [seen, setSeen] = useState(lists);
  if (seen !== lists) {
    setSeen(lists);
    setRows(lists);
  }
  const [creating, setCreating] = useState(false);
  const [title, setTitle] = useState("");
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);
  const [announce, setAnnounce] = useState("");
  const { run, busy, flash, setFlash } = useAdminAction();

  const saveOrder = useCallback(
    async (ids: string[]) => {
      const r = await run("Save order", reorderSongLists, { ids });
      if (!r) router.refresh(); // back to the order the database has
      return Boolean(r);
    },
    [run, router],
  );
  const order = useDebouncedSave(saveOrder);
  // A delete waits for the order to save, so the saved order never names a deleted list.
  const orderUnsaved = order.status === "pending" || order.status === "saving";

  function move(index: number, to: number) {
    if (to < 0 || to >= rows.length || to === index) return;
    const next = rows.slice();
    const [item] = next.splice(index, 1);
    next.splice(to, 0, item);
    setRows(next);
    setAnnounce(`${item.title} moved to position ${to + 1} of ${next.length}.`);
    order.schedule(next.map((l) => l.id));
  }

  async function create(e: React.FormEvent) {
    e.preventDefault();
    const r = await run("Create list", saveSongList, {
      id: null,
      title,
      description: null,
      themeId: null,
      published: false,
    });
    if (r) router.push(`/admin/lists/${r.id}`);
  }

  async function remove(list: AdminSongList) {
    const r = await run("Delete list", deleteSongList, { id: list.id });
    setConfirmDelete(null);
    if (r) {
      setRows((rs) => rs.filter((l) => l.id !== list.id));
      setFlash({
        kind: "ok",
        text: `Deleted “${list.title}”. Its songs are still in the library.`,
      });
    }
  }

  return (
    <>
      <div className="ad-head ad-ls-head">
        <h1 className="ad-h1">Song lists</h1>
        <span className="ad-sub">
          Published lists show on guests&apos; phones and the host&apos;s screen, in this order.
        </span>
        <span className="ad-ls-headright">
          <span className="ad-muted" role="status">
            {saveStatusText(order.status)}
          </span>
          {!creating && (
            <button className="ad-btn ad-btn-primary" onClick={() => setCreating(true)}>
              New list
            </button>
          )}
        </span>
      </div>

      {creating && (
        <form className="ad-panel ad-form ad-ls-new" onSubmit={create} aria-label="New list">
          <label className="ad-label" htmlFor="new-list-title">
            Title
          </label>
          <input
            id="new-list-title"
            className="ad-input"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            placeholder="Christmas, New Year, Dad's favourites…"
            maxLength={80}
            required
            autoFocus
            onKeyDown={(e) => {
              if (e.key === "Escape") setCreating(false);
            }}
          />
          <button
            className="ad-btn ad-btn-primary"
            type="submit"
            disabled={!!busy || !title.trim()}
          >
            {busy === "Create list" ? "Creating…" : "Create"}
          </button>
          <button className="ad-btn" type="button" onClick={() => setCreating(false)}>
            Cancel
          </button>
          <span className="ad-muted">It starts as a draft; add songs, then publish it.</span>
        </form>
      )}

      {flash && (
        <p
          className={`ad-ls-flash ${flash.kind === "ok" ? "ad-okbox" : "ad-error"}`}
          role={flash.kind === "ok" ? "status" : "alert"}
        >
          <span>{flash.text}</span>
          <button className="ad-btn ad-btn-sm ad-btn-ghost" onClick={() => setFlash(null)}>
            Dismiss
          </button>
        </p>
      )}

      <p className="ad-visually-hidden" aria-live="polite">
        {announce}
      </p>

      {rows.length === 0 ? (
        <div className="ad-panel ad-ls-empty">
          <h2>No lists yet</h2>
          <p className="ad-note">
            Make one for an occasion (Christmas, New Year) or a person (Dad&apos;s favourites).
            Guests browse published lists and add songs from them in one tap.
          </p>
          {!creating && (
            <button className="ad-btn ad-btn-primary" onClick={() => setCreating(true)}>
              New list
            </button>
          )}
        </div>
      ) : (
        <div className="ad-panel ad-tablewrap">
          <table className="ad-table ad-ls-table" aria-label="Song lists">
            <thead>
              <tr>
                <th>Order</th>
                <th>List</th>
                <th>Theme</th>
                <th>State</th>
                <th className="num">Songs</th>
                <th className="ad-opt">Updated</th>
                <th aria-label="Actions" />
              </tr>
            </thead>
            <tbody>
              {rows.map((l, i) => (
                <tr key={l.id} className="ad-row" data-testid={`list-${l.id}`}>
                  <td>
                    <div className="ad-ls-order">
                      <span className="ad-ls-pos" aria-hidden="true">
                        {i + 1}
                      </span>
                      <button
                        className="ad-btn ad-btn-sm ad-ls-arrow"
                        aria-label={`Move ${l.title} up`}
                        disabled={i === 0}
                        onClick={() => move(i, i - 1)}
                      >
                        ↑
                      </button>
                      <button
                        className="ad-btn ad-btn-sm ad-ls-arrow"
                        aria-label={`Move ${l.title} down`}
                        disabled={i === rows.length - 1}
                        onClick={() => move(i, i + 1)}
                      >
                        ↓
                      </button>
                    </div>
                  </td>
                  <td className="ad-ls-titlecell">
                    <Link className="ad-song" href={`/admin/lists/${l.id}`}>
                      {l.title}
                    </Link>
                    {l.description && <div className="ad-ls-desc">{l.description}</div>}
                  </td>
                  <td className="ad-nowrap">
                    {themeName(themes, l.themeId) ?? <span className="ad-faint">None</span>}
                  </td>
                  <td>
                    <ListMarks published={l.published} />
                  </td>
                  <td className="num">
                    <div>{plural(l.songCount, "song")}</div>
                    {l.songCount > 0 && (
                      <div
                        className={l.playableCount < l.songCount ? "ad-ls-bad" : "ad-muted"}
                        title="Songs YouTube lets Encore play right now; guests only see these"
                      >
                        {l.playableCount === l.songCount
                          ? "all playable"
                          : `${l.playableCount.toLocaleString("en")} playable`}
                      </div>
                    )}
                  </td>
                  <td className="ad-nowrap ad-muted ad-opt" title={formatDateTime(l.updatedAt)}>
                    {ago(l.updatedAt, now)}
                  </td>
                  <td>
                    {confirmDelete === l.id ? (
                      <div
                        className="ad-actions ad-ls-confirm"
                        role="group"
                        aria-label="Confirm delete"
                      >
                        <span>
                          Delete “{l.title}”
                          {l.songCount ? ` and its ${plural(l.songCount, "song")}` : ""}?
                        </span>
                        <button
                          className="ad-btn ad-btn-sm ad-btn-danger"
                          disabled={!!busy}
                          onClick={() => void remove(l)}
                          autoFocus
                        >
                          Delete list
                        </button>
                        <button className="ad-btn ad-btn-sm" onClick={() => setConfirmDelete(null)}>
                          Keep it
                        </button>
                      </div>
                    ) : (
                      <div className="ad-actions">
                        <Link className="ad-btn ad-btn-sm" href={`/admin/lists/${l.id}`}>
                          Edit
                        </Link>
                        <button
                          className="ad-btn ad-btn-sm ad-btn-ghost"
                          aria-label={`Delete ${l.title}`}
                          disabled={orderUnsaved}
                          title={orderUnsaved ? "Wait for the order to save" : undefined}
                          onClick={() => setConfirmDelete(l.id)}
                        >
                          Delete
                        </button>
                      </div>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}
