"use client";

import { useEffect, useState, type ReactNode } from "react";
import { getRoomClient } from "@/lib/room";
import { errorMessage } from "@/lib/room/errors";
import { shownListDescription } from "@/lib/room/list-description";
import type { RoomSnapshot, Song, SongList } from "@/lib/room/types";
import type { SongGroup } from "@/lib/room/song-groups";
import { THEMES } from "@/themes";
import { SongGroupRow } from "../song";
import { Button, cx } from "../ui";

/** Room reads (lists, featured songs, carols) are refused once the night has ended. */
export const roomIsLive = (snapshot: Pick<RoomSnapshot, "room">) =>
  snapshot.room.status !== "ended";

/**
 * Published song lists, the room's theme first. Null while loading; [] hides "Lists"
 * entirely. Fetched only while `live`: an ended room refuses reads (not_joined).
 */
export function useSongLists(themeId: string, live: boolean): SongList[] | null {
  const [lists, setLists] = useState<SongList[] | null>(null);
  useEffect(() => {
    if (!live) return;
    let cancelled = false;
    getRoomClient()
      .getSongLists()
      .catch(() => [] as SongList[])
      .then((found) => !cancelled && setLists(found));
    return () => {
      cancelled = true;
    };
    // The order depends on the room's theme, so a theme change refetches.
  }, [themeId, live]);
  return lists;
}

/** A list keeps the curator's versions: one row per song, no folding. */
function single(song: Song): SongGroup {
  return { key: song.videoId, best: song, versions: [song], artist: song.artist };
}

type AddButton = (song: Song, label: string) => ReactNode;

/**
 * "Lists" in the add flow: cards for each list, then one list's songs with the
 * same rows and Add buttons as search.
 */
export function SongLists({
  lists,
  themeId,
  addButton,
  openId,
  onOpen,
}: {
  lists: SongList[];
  themeId: string;
  addButton: AddButton;
  openId: string | null;
  onOpen: (id: string | null) => void;
}) {
  const open = lists.find((l) => l.id === openId) ?? null;
  if (open) {
    return <OpenList list={open} addButton={addButton} onBack={() => onOpen(null)} />;
  }
  return (
    <section aria-labelledby="h-lists" data-testid="song-lists" className="@container">
      <h2 id="h-lists" className="text-lg font-bold">
        Song lists
      </h2>
      {/* A row that scrolls sideways in a narrow column; a grid where there's room. */}
      <ul className="-mx-1 mt-2 flex snap-x gap-2 overflow-x-auto px-1 pb-2 @xl:grid @xl:grid-cols-[repeat(auto-fill,minmax(13rem,1fr))] @xl:overflow-visible @xl:pb-0">
        {lists.map((list) => {
          const theme = list.themeId ? THEMES.find((t) => t.id === list.themeId) : null;
          const featured = list.themeId === themeId;
          const description = shownListDescription(list.description);
          return (
            <li key={list.id} className="w-[13.5rem] shrink-0 snap-start @xl:w-auto">
              <button
                type="button"
                onClick={() => onOpen(list.id)}
                className={cx(
                  "flex h-full min-h-20 w-full flex-col items-start gap-1 rounded-xl border-2 p-3 text-left",
                  featured ? "border-spotlight bg-raised" : "border-line bg-surface",
                )}
                data-testid="song-list-card"
                data-list-id={list.id}
              >
                <span className="text-lg leading-snug font-bold">{list.title}</span>
                {description && (
                  <span className="line-clamp-2 text-sm text-muted">{description}</span>
                )}
                <span className="mt-auto pt-1 text-sm font-bold">
                  {list.songCount} {list.songCount === 1 ? "song" : "songs"}
                  {theme && <span className="font-normal text-muted"> for {theme.name}</span>}
                </span>
              </button>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

function OpenList({
  list,
  addButton,
  onBack,
}: {
  list: SongList;
  addButton: AddButton;
  onBack: () => void;
}) {
  const [state, setState] = useState<
    { id: string; songs: Song[] } | { id: string; error: string } | null
  >(null);
  useEffect(() => {
    let cancelled = false;
    getRoomClient()
      .getSongList(list.id)
      .then(
        (songs) => !cancelled && setState({ id: list.id, songs }),
        (e) => !cancelled && setState({ id: list.id, error: errorMessage(e) }),
      );
    return () => {
      cancelled = true;
    };
  }, [list.id]);
  const current = state?.id === list.id ? state : null;
  const description = shownListDescription(list.description);

  return (
    <section aria-labelledby="h-list" data-testid="song-list-open" data-list-id={list.id}>
      <Button variant="quiet" onClick={onBack} className="-ml-1 px-1">
        <span aria-hidden="true">&larr;</span> All song lists
      </Button>
      <h2 id="h-list" className="mt-1 text-2xl font-bold">
        {list.title}
      </h2>
      {description && <p className="text-muted">{description}</p>}
      {!current ? (
        <p className="py-3 text-muted">Loading the list...</p>
      ) : "error" in current ? (
        <p role="alert" className="py-3 font-bold text-danger">
          {current.error}
        </p>
      ) : current.songs.length === 0 ? (
        <p className="py-3 text-muted">This list has no songs that can play right now.</p>
      ) : (
        <ul className="divide-y divide-line/60">
          {current.songs.map((song) => (
            <SongGroupRow key={song.videoId} group={single(song)} addButton={addButton} />
          ))}
        </ul>
      )}
    </section>
  );
}
