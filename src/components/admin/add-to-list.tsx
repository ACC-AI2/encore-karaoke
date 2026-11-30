"use client";
/**
 * "Add to list…" in the library's selection bar: pick a list, add the selected songs
 * to its end. The lists load when the picker opens, so the library page itself
 * doesn't depend on them.
 */
import Link from "next/link";
import { useState } from "react";
import { addSongsToList, getSongLists, type AdminSongList } from "@/lib/admin/actions/lists";
import { plural } from "./lists-shared";
import { useAdminAction } from "./use-admin-action";

type Lists = { state: "loading" } | { state: "ok"; lists: AdminSongList[] };

export function AddToList({ videoIds }: { videoIds: string[] }) {
  const [open, setOpen] = useState(false);
  const [lists, setLists] = useState<Lists>({ state: "loading" });
  const [listId, setListId] = useState("");
  const [done, setDone] = useState<{ id: string; text: string } | null>(null);
  const { run, busy, flash, setFlash } = useAdminAction();

  async function openPicker() {
    setOpen(true);
    setDone(null);
    setFlash(null);
    setLists({ state: "loading" });
    const r = await run("Load lists", getSongLists, undefined);
    if (!r) return setOpen(false);
    setLists({ state: "ok", lists: r.data });
    setListId((cur) => (r.data.some((l) => l.id === cur) ? cur : (r.data[0]?.id ?? "")));
  }

  async function add() {
    const r = await run("Add to list", addSongsToList, { id: listId, videoIds });
    if (r) {
      setOpen(false);
      const skipped = videoIds.length - r.added;
      setDone({
        id: listId,
        text: `Added ${plural(r.added, "song")} to “${r.detail.list.title}”${skipped ? ` (${skipped} already in it)` : ""}.`,
      });
    }
  }

  if (!open)
    return (
      <>
        <button className="ad-btn ad-btn-sm" disabled={!!busy} onClick={() => void openPicker()}>
          Add to list…
        </button>
        {done && (
          <span className="ad-ls-ok" role="status">
            {done.text} <Link href={`/admin/lists/${done.id}`}>Open the list</Link>
          </span>
        )}
        {flash && (
          <span className="ad-ls-bad" role="alert">
            {flash.text}
          </span>
        )}
      </>
    );

  return (
    <span className="ad-ls-picker" role="group" aria-label="Add the selected songs to a list">
      {lists.state === "loading" ? (
        <span className="ad-muted">Loading lists…</span>
      ) : lists.lists.length === 0 ? (
        <span className="ad-muted">
          No lists yet. <Link href="/admin/lists">Make one</Link>
        </span>
      ) : (
        <>
          <select
            className="ad-select ad-ls-pickselect"
            aria-label="List"
            value={listId}
            onChange={(e) => setListId(e.target.value)}
          >
            {lists.lists.map((l) => (
              <option key={l.id} value={l.id}>
                {l.title}
                {l.published ? "" : " (draft)"} · {plural(l.songCount, "song")}
              </option>
            ))}
          </select>
          <button
            className="ad-btn ad-btn-sm ad-btn-primary"
            disabled={!listId || !!busy}
            onClick={() => void add()}
          >
            {busy === "Add to list" ? "Adding…" : `Add ${plural(videoIds.length, "song")}`}
          </button>
        </>
      )}
      <button className="ad-btn ad-btn-sm ad-btn-ghost" onClick={() => setOpen(false)}>
        Cancel
      </button>
      {flash && (
        <span className="ad-ls-bad" role="alert">
          {flash.text}
        </span>
      )}
    </span>
  );
}
