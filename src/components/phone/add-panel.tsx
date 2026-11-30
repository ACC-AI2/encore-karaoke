"use client";

import { useEffect, useId, useMemo, useRef, useState } from "react";
import { getRoomClient } from "@/lib/room";
import {
  errorMessage,
  isYouTubeSearchNotSetUp,
  toRoomError,
  YOUTUBE_SEARCH_OFF_TEXT,
} from "@/lib/room/errors";
import { invalidNameText, SINGER_NAME_PROBLEMS } from "@/lib/room/names";
import { parseYouTubeId } from "@/lib/room/search";
import { groupSongs, isSearchable } from "@/lib/room/song-groups";
import type { RoomActions, RoomSnapshot, Song } from "@/lib/room/types";
import type { Theme } from "@/themes";
import { SingerPicker, effectiveSinger, singerOption } from "../host/singer-picker";
import { roomIsLive, SongLists, useSongLists } from "../host/song-lists";
import { useThemeSongs } from "../host/theme-songs";
import { SongGroupRow } from "../song";
import { LanguageFilter, useSearchLanguage, type SearchLanguage } from "./language-filter";
import { useReported } from "./reported";
import { Button, cx } from "../ui";
import type { ShowFlash } from "./use-flash";

/** "3 Thai songs", "Nothing in our English songs for ...". */
const LANGUAGE_WORD = { any: "", en: "English ", th: "Thai ", id: "Indonesian " } as const;

/**
 * What a phone says when an add is refused. A library song the TV isn't allowed
 * to play: the host is told how to fix it (on the TV, in Admin → Files); a
 * guest just learns it can't be queued here.
 */
export function addErrorText(
  error: unknown,
  isHost: boolean,
  singerName?: string,
  forPerson?: string,
): string {
  const code = toRoomError(error).code;
  if (code === "tv_not_trusted" && !isHost) {
    return "Songs from the household's own files can't be queued on this TV. Pick a YouTube version, or ask the host.";
  }
  // A name the host typed for the singer: say which rule it broke.
  if (code === "invalid_name" && singerName) {
    return invalidNameText(singerName, SINGER_NAME_PROBLEMS, { reservedOk: isHost });
  }
  // Queued for someone in the room whose own name the server won't put on a
  // song (it looks like the carol or midnight marker).
  if (code === "invalid_name" && forPerson) {
    return `“${forPerson}” looks like the carol or midnight name, so a song can't go under it. Type another name for them in Singer.`;
  }
  return errorMessage(error);
}

export function AddPanel({
  snapshot,
  actions,
  theme,
  show,
  isHost,
  initialQuery,
  singer: singerProp,
  onSingerChange,
  singerAlwaysOpen,
  searchRef,
}: {
  snapshot: RoomSnapshot;
  actions: RoomActions;
  theme: Theme;
  show: ShowFlash;
  isHost: boolean;
  /** Start with this search (e.g. "Find another version"). */
  initialQuery?: string;
  /** Host only: who adds go under ("" = the host). Controlled when given. */
  singer?: string;
  onSingerChange?: (name: string) => void;
  singerAlwaysOpen?: boolean;
  searchRef?: React.Ref<HTMLInputElement>;
}) {
  const ids = useId();
  const [query, setQuery] = useState(initialQuery ?? "");
  // All / English / Thai, remembered per phone. Applies to both searches.
  const [language, setLanguage] = useSearchLanguage();
  // Results remember which query (and language) they answer, so an older
  // answer never stands in for a newer question.
  const [results, setResults] = useState<{
    query: string;
    language: SearchLanguage;
    key: string;
    songs: Song[];
  } | null>(null);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [yt, setYt] = useState<{ key: string; songs: Song[] } | null>(null);
  const [ytBusy, setYtBusy] = useState(false);
  const [ytError, setYtError] = useState<string | null>(null);
  // The server has no YouTube key: say so once and stop offering the button.
  const [ytOff, setYtOff] = useState(false);
  const [adding, setAdding] = useState<string | null>(null);
  const [link, setLink] = useState("");
  const [linkBusy, setLinkBusy] = useState(false);
  const [linkError, setLinkError] = useState<string | null>(null);
  const live = roomIsLive(snapshot);
  const featured = useThemeSongs(theme, live);
  const lists = useSongLists(snapshot.room.themeId, live);
  const [openList, setOpenList] = useState<string | null>(null);
  const [ownSinger, setOwnSinger] = useState("");
  const singer = isHost ? (singerProp ?? ownSinger) : "";
  const setSinger = onSingerChange ?? setOwnSinger;
  const singingAs = effectiveSinger(snapshot, singer).trim().toLowerCase();
  const request = useRef(0);
  const locked = snapshot.room.locked && !isHost;
  const trimmed = query.trim();
  // YouTube versions that failed in this room or that this phone reported:
  // they don't count as playable, so a file version is offered before them.
  const reported = useReported();
  const failedHere = snapshot.history
    .filter((i) => i.status === "failed")
    .map((i) => i.song.videoId)
    .join(",");
  const unplayable = useMemo(
    () => new Set([...Object.keys(reported), ...failedHere.split(",").filter(Boolean)]),
    [reported, failedHere],
  );
  const searchable = isSearchable(trimmed);
  const searchKey = `${language}|${trimmed}`;

  // Search as you type: from 3 Latin or 2 Thai characters, 250 ms after the
  // last keystroke. Every keystroke invalidates older requests, so a slow
  // answer to an older query is dropped when it arrives.
  useEffect(() => {
    const id = ++request.current;
    if (!searchable) return;
    const t = setTimeout(() => {
      getRoomClient()
        .searchCatalogue(trimmed, { limit: 40, language })
        .then((songs) => {
          if (id !== request.current) return;
          setResults({ query: trimmed, language, key: `${language}|${trimmed}`, songs });
          setSearchError(null);
        })
        .catch((e) => id === request.current && setSearchError(errorMessage(e)));
    }, 250);
    return () => clearTimeout(t);
  }, [trimmed, searchable, language]);

  // Already waiting from this phone for the current singer (the same rule as already_queued).
  const mine = useMemo(
    () =>
      new Set(
        snapshot.queue
          .filter(
            (i) =>
              i.participantId === snapshot.me.id &&
              i.status === "queued" &&
              i.singerName.trim().toLowerCase() === singingAs,
          )
          .map((i) => i.song.videoId),
      ),
    [snapshot, singingAs],
  );

  const forWhom = () => {
    const picked = isHost ? singerOption(snapshot, singer) : undefined;
    return {
      option: picked?.options,
      typedName: picked?.options.singerName,
      person: picked?.options.singerParticipantId ? picked.name : undefined,
      suffix: picked ? ` for ${picked.name}` : "",
    };
  };

  async function add(song: Song) {
    const { option, suffix, typedName, person } = forWhom();
    setAdding(song.videoId);
    try {
      await actions.addToQueue(song.videoId, option);
      show(`Added ${song.song}${suffix} to the queue.`);
    } catch (e) {
      show(addErrorText(e, isHost, typedName, person), "error");
    }
    setAdding(null);
  }

  async function searchYouTube() {
    setYtBusy(true);
    setYtError(null);
    try {
      const songs = await getRoomClient().searchYouTube(trimmed, { limit: 10, language });
      setYt({ key: `${language}|${trimmed}`, songs });
    } catch (e) {
      if (isYouTubeSearchNotSetUp(e)) setYtOff(true);
      else setYtError(errorMessage(e));
    } finally {
      setYtBusy(false);
    }
  }

  async function addLink(e: React.FormEvent) {
    e.preventDefault();
    if (!link.trim()) return;
    if (!parseYouTubeId(link)) {
      setLinkError("That isn't a YouTube link. In the YouTube app, tap Share, then Copy link.");
      return;
    }
    setLinkBusy(true);
    setLinkError(null);
    try {
      const song = await getRoomClient().resolveLink(link);
      const { option, suffix, typedName, person } = forWhom();
      try {
        await actions.addToQueue(song.videoId, option);
        show(`Added ${song.song}${suffix} to the queue.`);
        setLink("");
      } catch (e) {
        show(addErrorText(e, isHost, typedName, person), "error");
      }
    } catch (err) {
      const error = toRoomError(err);
      setLinkError(
        error.code === "song_not_found"
          ? "YouTube has no public video at that link."
          : errorMessage(error),
      );
    } finally {
      setLinkBusy(false);
    }
  }

  const addButton = (song: Song, label: string) => {
    const queued = mine.has(song.videoId);
    return (
      // Locked: still tappable (aria-disabled), so a tap explains why instead of doing nothing.
      <Button
        variant={queued || locked ? "secondary" : "primary"}
        disabled={queued || adding === song.videoId}
        aria-disabled={locked || undefined}
        busy={adding === song.videoId}
        onClick={() => add(song)}
        aria-label={
          queued
            ? `${song.song} is in your queue`
            : isHost && singer.trim()
              ? `${label} for ${singer.trim()}`
              : label
        }
        className={cx("w-[5.5rem] shrink-0", locked && "opacity-60")}
      >
        {queued ? "Queued" : adding === song.videoId ? "Adding" : "Add"}
      </Button>
    );
  };

  const showingYt = yt && yt.key === searchKey;
  // While a new answer is on its way, keep the last one on screen, dimmed.
  const shownResults = searchable && results ? results.songs : null;
  const stale = Boolean(results && results.key !== searchKey);
  const groups = shownResults ? groupSongs(shownResults, unplayable) : null;
  const featuredGroups = featured.songs ? groupSongs(featured.songs, unplayable) : null;

  return (
    <div className="flex flex-col gap-5" data-testid="add-panel">
      <search>
        <form role="search" onSubmit={(e) => e.preventDefault()} className="flex flex-col gap-2">
          <label htmlFor={`${ids}-q`} className="text-lg font-bold">
            Find a song
          </label>
          <input
            id={`${ids}-q`}
            ref={searchRef}
            type="search"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
            }}
            enterKeyHint="search"
            autoComplete="off"
            placeholder="Song or artist, like Last Christmas"
            className="min-h-14 rounded-xl border-2 border-line bg-surface px-4 text-lg placeholder:text-muted/80"
          />
          <LanguageFilter value={language} onChange={setLanguage} />
        </form>
      </search>

      {isHost && (
        <SingerPicker
          snapshot={snapshot}
          value={singer}
          onChange={setSinger}
          alwaysOpen={singerAlwaysOpen}
        />
      )}

      {searchError && (
        <p role="alert" className="font-bold text-danger">
          {searchError}
        </p>
      )}

      {!trimmed && lists && lists.length > 0 && (
        <SongLists
          lists={lists}
          themeId={snapshot.room.themeId}
          addButton={addButton}
          openId={openList}
          onOpen={setOpenList}
        />
      )}

      {!trimmed && !openList && (
        <section aria-labelledby={`${ids}-featured`}>
          <h2 id={`${ids}-featured`} className="text-lg font-bold">
            Picks for {theme.name}
          </h2>
          {featured.failed ? (
            <div
              className="flex flex-wrap items-center gap-3 py-3"
              role="alert"
              data-testid="picks-failed"
            >
              <p className="text-muted">Couldn&rsquo;t load the picks.</p>
              <Button variant="secondary" onClick={featured.retry}>
                Try again
              </Button>
            </div>
          ) : featuredGroups === null ? (
            <p className="py-3 text-muted">Loading picks...</p>
          ) : featuredGroups.length === 0 ? (
            <p className="py-3 text-muted">No picks for this theme yet. Search for a song above.</p>
          ) : (
            <ul className="divide-y divide-line/60">
              {featuredGroups.map((group) => (
                <SongGroupRow key={group.key} group={group} addButton={addButton} />
              ))}
            </ul>
          )}
        </section>
      )}

      {trimmed && !searchable && (
        <p className="text-muted" data-testid="keep-typing">
          Keep typing: three letters, or two Thai characters, to search.
        </p>
      )}

      {groups && (
        <section aria-labelledby={`${ids}-results`} aria-busy={stale || undefined}>
          <h2 id={`${ids}-results`} className="text-lg font-bold" aria-live="polite">
            {groups.length === 0
              ? `Nothing in our ${LANGUAGE_WORD[results?.language ?? language]}songs for "${results?.query}"`
              : `${groups.length} ${LANGUAGE_WORD[results?.language ?? language]}${groups.length === 1 ? "song" : "songs"}`}
          </h2>
          <ul className={cx("divide-y divide-line/60 transition-opacity", stale && "opacity-60")}>
            {groups.map((group) => (
              <SongGroupRow
                key={group.key}
                group={group}
                addButton={addButton}
                fromYouTube={(song) => song.source === "search"}
              />
            ))}
          </ul>
        </section>
      )}

      {searchable && (
        <section
          aria-labelledby={`${ids}-yt`}
          className="rounded-2xl border border-line bg-surface/80 p-4"
        >
          <h2 id={`${ids}-yt`} className="font-bold">
            Not found?
          </h2>
          {ytOff && !showingYt && <p className="text-muted">{YOUTUBE_SEARCH_OFF_TEXT}</p>}
          {!ytOff && !showingYt && (
            <>
              <p className="mb-3 text-muted">
                Search all of YouTube for karaoke versions of &ldquo;{trimmed}&rdquo;.
              </p>
              <Button
                variant="secondary"
                onClick={searchYouTube}
                disabled={ytBusy}
                busy={ytBusy}
                className="w-full"
              >
                {ytBusy ? "Searching YouTube..." : "Search YouTube"}
              </Button>
            </>
          )}
          {ytError && (
            <p role="alert" className="mt-3 font-bold text-danger">
              {ytError}
            </p>
          )}
          {showingYt && (
            <>
              <p className="text-muted" aria-live="polite">
                {yt.songs.length === 0
                  ? "YouTube had nothing either. Try different words."
                  : "From YouTube. These are saved for next time."}
              </p>
              <ul className="divide-y divide-line/60">
                {groupSongs(yt.songs).map((group) => (
                  <SongGroupRow
                    key={group.key}
                    group={group}
                    addButton={addButton}
                    fromYouTube={() => true}
                  />
                ))}
              </ul>
            </>
          )}
        </section>
      )}

      <details className="group rounded-2xl border border-line bg-surface/80">
        <summary className="flex min-h-14 items-center justify-between px-4 font-bold">
          Paste a YouTube link
          <span aria-hidden="true" className="text-xl transition-transform group-open:rotate-45">
            +
          </span>
        </summary>
        <form onSubmit={addLink} className="flex flex-col gap-2 px-4 pb-4">
          <label htmlFor={`${ids}-link`} className="text-muted">
            Copy the link from the YouTube app&rsquo;s Share button.
          </label>
          <div className="flex gap-2">
            <input
              id={`${ids}-link`}
              type="url"
              inputMode="url"
              value={link}
              onChange={(e) => setLink(e.target.value)}
              placeholder="https://youtu.be/..."
              aria-invalid={linkError ? true : undefined}
              aria-describedby={linkError ? `${ids}-link-err` : undefined}
              className="min-h-11 w-0 flex-1 rounded-xl border-2 border-line bg-bg px-3"
            />
            <Button type="submit" disabled={linkBusy || !link.trim()} busy={linkBusy}>
              Add
            </Button>
          </div>
          {linkError && (
            <p id={`${ids}-link-err`} role="alert" className={cx("font-bold text-danger")}>
              {linkError}
            </p>
          )}
        </form>
      </details>
    </div>
  );
}
