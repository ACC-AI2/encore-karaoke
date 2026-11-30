"use client";

import { useId, useState, type ReactNode } from "react";
import { isLibrarySong } from "@/lib/room/ids";
import { formatDuration } from "@/lib/room/queue";
import type { SongGroup } from "@/lib/room/song-groups";
import type { Song } from "@/lib/room/types";
import { cx } from "./ui";

/** Thai titles need lang="th" for correct line breaking (Thai has no spaces). */
export function langOf(song: Pick<Song, "language">): string | undefined {
  return song.language === "th" ? "th" : undefined;
}

/**
 * The video's thumbnail: often the quickest way to tell versions apart (a
 * channel's look, a lyric screen, a photo). Decorative for screen readers; the
 * text beside it says everything.
 */
export function Thumb({ song, size = "md" }: { song: Song; size?: "sm" | "md" }) {
  if (isLibrarySong(song)) return <FileThumb size={size} />;
  const src = song.thumbnailUrl ?? `https://i.ytimg.com/vi/${song.videoId}/mqdefault.jpg`;
  return (
    // Small remote thumbnails; next/image would need remotePatterns in next.config.
    // eslint-disable-next-line @next/next/no-img-element
    <img
      src={src}
      alt=""
      loading="lazy"
      decoding="async"
      width={size === "md" ? 96 : 64}
      height={size === "md" ? 54 : 36}
      className={cx(
        "aspect-video shrink-0 rounded-md bg-raised object-cover",
        size === "md" ? "w-24" : "w-16",
      )}
    />
  );
}

/**
 * A library (MP3+CDG) song has no video thumbnail: a disc with a note, drawn
 * here in the theme's colours, so nothing is fetched.
 */
function FileThumb({ size }: { size: "sm" | "md" }) {
  return (
    <svg
      viewBox="0 0 96 54"
      aria-hidden="true"
      focusable="false"
      data-testid="file-thumb"
      width={size === "md" ? 96 : 64}
      height={size === "md" ? 54 : 36}
      className={cx(
        "aspect-video h-auto shrink-0 rounded-md bg-raised",
        size === "md" ? "w-24" : "w-16",
      )}
    >
      <circle cx="48" cy="27" r="19" className="fill-surface stroke-muted" strokeWidth="1.5" />
      <circle cx="48" cy="27" r="12" fill="none" className="stroke-line" strokeWidth="1" />
      <circle cx="48" cy="27" r="3.2" className="fill-raised stroke-muted" strokeWidth="1.2" />
      <path d="M66 12v17.5a4.5 4.5 0 1 1-2.5-4V15.5l9-2.2v3.4z" className="fill-spotlight" />
    </svg>
  );
}

/** How a library (MP3+CDG) song's source reads wherever a channel would. */
export const LIBRARY_LABEL = "My karaoke files";

/** A small disc: marks the household's own files in a version line. Decorative. */
export function DiscMark({ className }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 16 16"
      aria-hidden="true"
      focusable="false"
      className={cx("size-[1.05em] shrink-0", className)}
    >
      <circle cx="8" cy="8" r="6.5" fill="none" stroke="currentColor" strokeWidth="1.5" />
      <circle cx="8" cy="8" r="1.8" className="fill-spotlight" />
    </svg>
  );
}

/** The quiet line: starred channel, channel, length, version tags, "from YouTube". */
export function VersionMeta({ song, fromYouTube }: { song: Song; fromYouTube?: boolean }) {
  const duration = formatDuration(song.durationSeconds);
  return (
    <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-sm text-muted">
      {fromYouTube && (
        <span className="rounded-md border border-spotlight px-1.5 font-bold text-spotlight">
          from YouTube
        </span>
      )}
      {song.versionTags.map((tag) => (
        <span key={tag} className="rounded-md bg-raised px-1.5 font-bold text-ink">
          {tag}
        </span>
      ))}
      {isLibrarySong(song) ? (
        <span className="inline-flex min-w-0 items-center gap-1" data-testid="file-source">
          <DiscMark />
          <span className="truncate">{LIBRARY_LABEL}</span>
        </span>
      ) : (
        song.channelTitle && (
          <span className="min-w-0 truncate">
            {song.starredChannel && (
              <span className="text-spotlight" aria-label="Trusted channel: ">
                ★{" "}
              </span>
            )}
            {song.channelTitle}
          </span>
        )
      )}
      {duration && (
        <span className="tabular-nums">
          <span className="sr-only">Length </span>
          {duration}
        </span>
      )}
    </div>
  );
}

type AddButton = (song: Song, label: string) => ReactNode;

/**
 * One song, however many uploads of it there are: the best version (trusted
 * channel first) with the song as the main line and the artist below, and the
 * other versions folded behind "N more versions".
 */
export function SongGroupRow({
  group,
  addButton,
  fromYouTube,
}: {
  group: SongGroup;
  addButton: AddButton;
  fromYouTube?: (song: Song) => boolean;
}) {
  const [open, setOpen] = useState(false);
  const listId = useId();
  const { best } = group;
  const others = group.versions.slice(1);
  return (
    <li data-testid="song-row" data-video-id={best.videoId} data-versions={group.versions.length}>
      <div className="flex items-start gap-3 py-3">
        <Thumb song={best} />
        <div className="min-w-0 flex-1">
          <p className="line-clamp-2 text-lg leading-snug font-bold" lang={langOf(best)}>
            {best.song}
          </p>
          {group.artist && (
            <p className="truncate text-base" lang={langOf(best)}>
              {group.artist}
            </p>
          )}
          <VersionMeta song={best} fromYouTube={fromYouTube?.(best)} />
        </div>
        {addButton(best, `Add ${best.song}`)}
      </div>
      {others.length > 0 && (
        <div className="pb-2 pl-[6.75rem]">
          <button
            type="button"
            aria-expanded={open}
            aria-controls={listId}
            onClick={() => setOpen((o) => !o)}
            className="min-h-11 text-sm font-bold text-ink underline decoration-2 underline-offset-4"
          >
            {open
              ? "Hide the other versions"
              : `${others.length} more ${others.length === 1 ? "version" : "versions"}`}
          </button>
          <ul id={listId} hidden={!open} className="mt-1 divide-y divide-line/40">
            {others.map((v) => (
              <li
                key={v.videoId}
                className="flex items-center gap-3 py-2"
                data-testid="song-version"
                data-video-id={v.videoId}
              >
                <Thumb song={v} size="sm" />
                <div className="min-w-0 flex-1">
                  {v.song !== best.song && (
                    <p className="truncate text-sm" lang={langOf(v)}>
                      {v.song}
                    </p>
                  )}
                  <VersionMeta song={v} fromYouTube={fromYouTube?.(v)} />
                </div>
                {addButton(v, `Add ${v.song}, ${v.channelTitle ?? "another"} version`)}
              </li>
            ))}
          </ul>
        </div>
      )}
    </li>
  );
}
