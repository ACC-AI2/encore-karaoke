"use client";
/**
 * One song list: its details (title, description, theme, published), its songs in
 * order, and an "Add songs" search over the library.
 *
 * Reordering works three ways, all saving the same full order a moment after the
 * last move: drag the handle (mouse or touch; the handle takes the touch so the page
 * doesn't scroll), focus the handle and press the arrow keys (Home and End for the
 * ends), or tap the arrow and "Top" buttons.
 */
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useMemo, useRef, useState } from "react";
import {
  removeSongsFromList,
  reorderListSongs,
  saveSongList,
  type AdminSongList,
  type AdminSongListDetail,
  type AdminSongListItem,
} from "@/lib/admin/actions/lists";
import { isLibraryId } from "@/lib/room/ids";
import { formatDuration } from "./format";
import { ListAddSongs } from "./list-add-songs";
import { AdminThumb, FILE_SOURCE_LABEL } from "./media";
import { ListMarks, MAX_LIST_SONGS, plural, type ThemeOption } from "./lists-shared";
import { saveStatusText, useDebouncedSave } from "./use-debounced-save";
import { useAdminAction, type Flash } from "./use-admin-action";

function move<T>(xs: T[], from: number, to: number): T[] {
  const next = xs.slice();
  const [x] = next.splice(from, 1);
  next.splice(to, 0, x);
  return next;
}

function FlashBox({ flash, onDismiss }: { flash: Flash | null; onDismiss: () => void }) {
  if (!flash) return null;
  return (
    <p
      className={`ad-ls-flash ${flash.kind === "ok" ? "ad-okbox" : "ad-error"}`}
      role={flash.kind === "ok" ? "status" : "alert"}
    >
      <span>{flash.text}</span>
      <button className="ad-btn ad-btn-sm ad-btn-ghost" onClick={onDismiss}>
        Dismiss
      </button>
    </p>
  );
}

export function ListEditor({
  detail,
  themes,
}: {
  detail: AdminSongListDetail;
  themes: ThemeOption[];
}) {
  const router = useRouter();
  const [list, setList] = useState(detail.list);
  const [items, setItems] = useState(detail.items);
  const [seen, setSeen] = useState(detail);
  if (seen !== detail) {
    setSeen(detail);
    setList(detail.list);
    setItems(detail.items);
  }
  const [announce, setAnnounce] = useState("");
  const { run, busy, flash, setFlash } = useAdminAction();

  const saveOrder = useCallback(
    async (videoIds: string[]) => {
      const r = await run("Save order", reorderListSongs, { id: list.id, videoIds });
      if (!r) router.refresh(); // back to the order the database has
      return Boolean(r);
    },
    [run, router, list.id],
  );
  const order = useDebouncedSave(saveOrder);
  // Adding and removing wait for the order to save, so the two writes never cross.
  const orderUnsaved = order.status === "pending" || order.status === "saving";

  const reorder = useCallback(
    (next: AdminSongListItem[], moved: AdminSongListItem) => {
      setItems(next);
      const at = next.findIndex((x) => x.videoId === moved.videoId);
      setAnnounce(`${moved.song} moved to position ${at + 1} of ${next.length}.`);
      order.schedule(next.map((x) => x.videoId));
    },
    [order],
  );

  async function remove(item: AdminSongListItem) {
    const r = await run("Remove", removeSongsFromList, {
      id: list.id,
      videoIds: [item.videoId],
    });
    if (r) {
      setItems((xs) => xs.filter((x) => x.videoId !== item.videoId));
      setFlash({ kind: "ok", text: `Removed “${item.song}” from the list.` });
    }
  }

  const inList = useMemo(() => new Set(items.map((x) => x.videoId)), [items]);
  const playable = items.filter((x) => x.playable).length;

  return (
    <>
      <nav className="ad-ls-crumbs" aria-label="Breadcrumb">
        <Link href="/admin/lists">Song lists</Link>
        <span aria-hidden="true"> / </span>
        <span aria-current="page">{list.title}</span>
      </nav>
      <div className="ad-head">
        <h1 className="ad-h1">{list.title}</h1>
        <ListMarks published={list.published} />
      </div>

      <DetailsForm
        key={list.id}
        list={list}
        themes={themes}
        playable={playable}
        onSaved={setList}
      />

      <FlashBox flash={flash} onDismiss={() => setFlash(null)} />
      <p className="ad-visually-hidden" aria-live="polite">
        {announce}
      </p>

      <div className="ad-ls-grid">
        <section className="ad-panel ad-ls-songs" aria-labelledby="list-songs-h">
          <header className="ad-ls-sechead">
            <h2 id="list-songs-h">Songs</h2>
            <span className="ad-muted" data-testid="list-counts">
              {plural(items.length, "song")}
              {items.length > 0 && (
                <>
                  {" · "}
                  <span className={playable < items.length ? "ad-ls-bad" : undefined}>
                    {playable === items.length ? "all playable" : `${playable} playable`}
                  </span>
                </>
              )}
              {items.length >= MAX_LIST_SONGS * 0.9 && ` · at most ${MAX_LIST_SONGS}`}
            </span>
            <span className="ad-muted ad-ls-saving" role="status">
              {saveStatusText(order.status)}
            </span>
            <a className="ad-btn ad-btn-sm ad-ls-jump" href="#add-songs">
              Add songs
            </a>
          </header>
          {items.length === 0 ? (
            <p className="ad-note ad-ls-pad">
              No songs yet. Search the library under <a href="#add-songs">Add songs</a>, tick the
              ones you want, and add them.
            </p>
          ) : (
            <>
              <p className="ad-muted ad-ls-pad ad-ls-hint">
                Guests see this order. Drag <span aria-hidden="true">⠿</span> to move a song, or
                focus it and use the arrow keys. Songs marked “Can&apos;t play” stay in the list but
                guests don&apos;t see them until YouTube allows them again.
              </p>
              <SongRows
                items={items}
                onReorder={reorder}
                onRemove={(x) => void remove(x)}
                removing={busy === "Remove"}
                orderUnsaved={orderUnsaved}
              />
            </>
          )}
        </section>

        <ListAddSongs
          listId={list.id}
          inList={inList}
          count={items.length}
          blocked={orderUnsaved ? "Wait for the order to save." : null}
          onAdded={(d, added, asked) => {
            setItems(d.items);
            setList(d.list);
            setFlash({
              kind: "ok",
              text:
                added === asked
                  ? `Added ${plural(added, "song")} to the end of the list.`
                  : `Added ${plural(added, "song")}; ${asked - added} ${asked - added === 1 ? "was" : "were"} already in it or over the limit.`,
            });
          }}
        />
      </div>
    </>
  );
}

function DetailsForm({
  list,
  themes,
  playable,
  onSaved,
}: {
  list: AdminSongList;
  themes: ThemeOption[];
  playable: number;
  onSaved: (l: AdminSongList) => void;
}) {
  const [title, setTitle] = useState(list.title);
  const [description, setDescription] = useState(list.description ?? "");
  const [themeId, setThemeId] = useState(list.themeId ?? "");
  const [published, setPublished] = useState(list.published);
  const { run, busy, flash, setFlash } = useAdminAction();
  const dirty =
    title !== list.title ||
    description !== (list.description ?? "") ||
    themeId !== (list.themeId ?? "") ||
    published !== list.published;

  async function save(e: React.FormEvent) {
    e.preventDefault();
    const r = await run("Save", saveSongList, {
      id: list.id,
      title,
      description,
      themeId: themeId || null,
      published,
    });
    if (r) {
      setFlash({ kind: "ok", text: "Saved." });
      onSaved({
        ...list,
        title: title.replace(/\s+/g, " ").trim(),
        description: description.trim() || null,
        themeId: themeId || null,
        published,
      });
    }
  }

  return (
    <form className="ad-panel ad-ls-details" onSubmit={save} aria-label="List details">
      <label className="ad-ls-field ad-ls-field-title">
        Title
        <input
          className="ad-input"
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          maxLength={80}
          required
        />
      </label>
      <label className="ad-ls-field">
        Theme
        <select className="ad-select" value={themeId} onChange={(e) => setThemeId(e.target.value)}>
          <option value="">No theme</option>
          {themes.map((t) => (
            <option key={t.id} value={t.id}>
              {t.name}
            </option>
          ))}
        </select>
      </label>
      <label className="ad-ls-field ad-ls-publish">
        <span>
          <input
            type="checkbox"
            className="ad-check"
            checked={published}
            onChange={(e) => setPublished(e.target.checked)}
          />{" "}
          Published
        </span>
        <span className="ad-ls-help">Guests and the host can browse it.</span>
      </label>
      <label className="ad-ls-field ad-ls-field-desc">
        Description (guests see it)
        <textarea
          className="ad-textarea"
          rows={2}
          value={description}
          onChange={(e) => setDescription(e.target.value)}
          maxLength={300}
          placeholder="Optional: a line about the list"
        />
      </label>
      <div className="ad-ls-formfoot">
        <span className="ad-ls-help">
          {themeId
            ? `Rooms using this theme show this list first. The theme's first published list with songs also replaces the theme's own picks on the phones${themeId === "christmas" ? ", and the carols offered for the carol round and the closing carol" : ""}.`
            : "With a theme, rooms using that theme show this list first, and it can replace the theme's own picks (and, for Christmas, the carols)."}
        </span>
        {published && playable === 0 && (
          <span className="ad-ls-bad">Nothing in it can play yet: guests will see it empty.</span>
        )}
        {flash && (
          <span
            className={flash.kind === "ok" ? "ad-ls-ok" : "ad-ls-bad"}
            role={flash.kind === "ok" ? "status" : "alert"}
          >
            {flash.text}
          </span>
        )}
        <button
          className="ad-btn ad-btn-primary"
          type="submit"
          disabled={!!busy || !dirty || !title.trim()}
        >
          {busy ? "Saving…" : "Save details"}
        </button>
      </div>
    </form>
  );
}

function SongRows({
  items,
  onReorder,
  onRemove,
  removing,
  orderUnsaved,
}: {
  items: AdminSongListItem[];
  onReorder: (next: AdminSongListItem[], moved: AdminSongListItem) => void;
  onRemove: (item: AdminSongListItem) => void;
  removing: boolean;
  orderUnsaved: boolean;
}) {
  const listRef = useRef<HTMLOListElement>(null);
  // The drag lives in a ref (pointer events can outrun renders) mirrored into state
  // for drawing: while dragging, rows show the live order; it's committed on release.
  const dragRef = useRef<{ id: string; items: AdminSongListItem[] } | null>(null);
  const [drag, setDragState] = useState<{ id: string; items: AdminSongListItem[] } | null>(null);
  const setDrag = (d: typeof drag) => {
    dragRef.current = d;
    setDragState(d);
  };
  const shown = drag?.items ?? items;

  function moveTo(from: number, to: number) {
    const clamped = Math.max(0, Math.min(items.length - 1, to));
    if (clamped === from) return;
    onReorder(move(items, from, clamped), items[from]);
  }

  function onPointerDown(e: React.PointerEvent<HTMLButtonElement>, id: string) {
    if (e.button !== 0) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    setDrag({ id, items });
  }

  function onPointerMove(e: React.PointerEvent<HTMLButtonElement>) {
    const d = dragRef.current;
    if (!d || !listRef.current) return;
    if (e.clientY < 72) window.scrollBy(0, -14);
    else if (e.clientY > window.innerHeight - 72) window.scrollBy(0, 14);
    const rows = Array.from(listRef.current.children) as HTMLElement[];
    const from = d.items.findIndex((x) => x.videoId === d.id);
    let to = rows.length - 1;
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i].getBoundingClientRect();
      if (e.clientY < r.top + r.height / 2) {
        to = i > from ? i - 1 : i;
        break;
      }
    }
    if (to !== from) setDrag({ id: d.id, items: move(d.items, from, to) });
  }

  function endDrag(commit: boolean) {
    const d = dragRef.current;
    if (!d) return;
    setDrag(null);
    const moved = d.items.find((x) => x.videoId === d.id);
    const changed = d.items.some((x, i) => x.videoId !== items[i]?.videoId);
    if (commit && changed && moved) onReorder(d.items, moved);
  }

  return (
    <ol
      className="ad-ls-rows"
      ref={listRef}
      aria-label="Songs in this list"
      data-dragging={drag ? "true" : undefined}
    >
      {shown.map((x, i) => (
        <li
          key={x.videoId}
          className="ad-ls-row"
          data-testid={`item-${x.videoId}`}
          data-dragging={drag?.id === x.videoId}
          data-playable={x.playable}
        >
          <button
            type="button"
            className="ad-ls-handle"
            aria-label={`Reorder ${x.song}, position ${i + 1} of ${shown.length}. Arrow keys move it.`}
            aria-keyshortcuts="ArrowUp ArrowDown Home End"
            onPointerDown={(e) => onPointerDown(e, x.videoId)}
            onPointerMove={onPointerMove}
            onPointerUp={() => endDrag(true)}
            onPointerCancel={() => endDrag(false)}
            onKeyDown={(e) => {
              const to =
                e.key === "ArrowUp"
                  ? i - 1
                  : e.key === "ArrowDown"
                    ? i + 1
                    : e.key === "Home"
                      ? 0
                      : e.key === "End"
                        ? items.length - 1
                        : null;
              if (to === null) return;
              e.preventDefault();
              moveTo(i, to);
            }}
          >
            <span aria-hidden="true">⠿</span>
          </button>
          <span className="ad-ls-pos" aria-hidden="true">
            {i + 1}
          </span>
          <AdminThumb videoId={x.videoId} thumbnailUrl={x.thumbnailUrl} />
          <div className="ad-ls-songtext">
            <div className="ad-song">{x.song}</div>
            <div className={x.artist ? "ad-artist" : "ad-noartist"}>{x.artist ?? "no artist"}</div>
          </div>
          <div className="ad-ls-channel ad-muted">
            {isLibraryId(x.videoId)
              ? FILE_SOURCE_LABEL
              : (x.channelTitle ?? <span className="ad-faint">unknown channel</span>)}
          </div>
          <div className="ad-ls-dur">{formatDuration(x.durationSeconds)}</div>
          <div className="ad-ls-mark">
            {!x.playable &&
              (isLibraryId(x.videoId) ? (
                <span
                  className="ad-mark ad-mark-bad"
                  title="The file is missing or hidden in the library; guests don't see it"
                >
                  File missing
                </span>
              ) : (
                <span
                  className="ad-mark ad-mark-bad"
                  title="YouTube won't let Encore play it now; guests don't see it"
                >
                  Can&apos;t play
                </span>
              ))}
          </div>
          <div className="ad-actions ad-ls-rowactions">
            <button
              className="ad-btn ad-btn-sm ad-ls-arrow"
              aria-label={`Move ${x.song} up`}
              disabled={i === 0 || !!drag}
              onClick={() => moveTo(i, i - 1)}
            >
              ↑
            </button>
            <button
              className="ad-btn ad-btn-sm ad-ls-arrow"
              aria-label={`Move ${x.song} down`}
              disabled={i === shown.length - 1 || !!drag}
              onClick={() => moveTo(i, i + 1)}
            >
              ↓
            </button>
            <button
              className="ad-btn ad-btn-sm"
              aria-label={`Move ${x.song} to the top`}
              disabled={i === 0 || !!drag}
              onClick={() => moveTo(i, 0)}
            >
              Top
            </button>
            <button
              className="ad-btn ad-btn-sm ad-btn-danger"
              aria-label={`Remove ${x.song} from the list`}
              disabled={removing || orderUnsaved || !!drag}
              onClick={() => onRemove(x)}
            >
              Remove
            </button>
          </div>
        </li>
      ))}
    </ol>
  );
}
