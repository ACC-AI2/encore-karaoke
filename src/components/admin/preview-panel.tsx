"use client";
/**
 * Plays a video in the real YouTube embedded player (the IFrame API the TV uses), so
 * the curator hears the track and sees the lyrics as a party would. Reports YouTube's
 * player errors in words; 101/150 mean the owner refuses embedding.
 *
 * A library (MP3+CDG) file has no YouTube player: the panel says it plays on the TV
 * only, until the admin has its own media ticket.
 */
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { loadYouTubeApi, YT_ERRORS, type YTPlayer } from "@/components/tv/youtube-api";
import { namedOrigin, noNameAdvice } from "@/lib/install-hosts";
import { isLibraryId } from "@/lib/room/ids";
import { formatDuration } from "./format";
import { FILE_SOURCE_LABEL, youTubeUrl } from "./media";
import { RawTitle } from "./raw-title";

export interface PreviewVideo {
  videoId: string;
  song: string;
  artist: string | null;
  rawTitle: string;
  channelTitle: string | null;
  durationSeconds: number | null;
  hidden?: boolean;
}

function isIpHost(host: string): boolean {
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(":") || host.startsWith("[");
}

const subscribeNoop = () => () => {};

/** True when this page was opened by IP address, where YouTube refuses many embeds. */
export function useOpenedAtIp(): boolean {
  return useSyncExternalStore(
    subscribeNoop,
    () => isIpHost(window.location.hostname),
    () => false,
  );
}

export function IpNotice() {
  const atIp = useOpenedAtIp();
  if (!atIp) return null;
  // This install's name for the address (ENCORE_KNOWN_HOSTS), never one built from
  // whatever host the page is on; without one, the generic advice.
  const named = typeof window === "undefined" ? null : namedOrigin(window.location);
  const href = named ? `${named}${window.location.pathname}${window.location.search}` : null;
  return (
    <p className="ad-warn" role="status" style={{ margin: 0 }}>
      This page is open at an IP address, where YouTube refuses to embed many videos, so a preview
      here can fail even when the TV would play it.{" "}
      {href ? (
        <>
          Open the admin by name instead: <a href={href}>{named!.replace(/^https?:\/\//, "")}</a>{" "}
          (you&apos;ll sign in again there).
        </>
      ) : (
        noNameAdvice(window.location, "the admin")
      )}
    </p>
  );
}

export function PreviewPanel({
  video,
  onClose,
  actions,
}: {
  video: PreviewVideo;
  onClose: () => void;
  actions?: React.ReactNode;
}) {
  const file = isLibraryId(video.videoId);
  const watch = youTubeUrl(video.videoId);
  return (
    <aside className="ad-panel ad-preview" aria-label="Preview">
      <div style={{ display: "flex", alignItems: "start", gap: 8 }}>
        <div style={{ flex: 1, minWidth: 0 }}>
          <div className="ad-song">{video.song}</div>
          <div className={video.artist ? "ad-artist" : "ad-noartist"}>
            {video.artist ?? "no artist"}
          </div>
        </div>
        <button
          className="ad-btn ad-btn-sm ad-btn-ghost"
          onClick={onClose}
          aria-label="Close preview"
        >
          Close
        </button>
      </div>
      {file ? (
        <p className="ad-muted" role="status" style={{ margin: 0 }} data-testid="file-preview">
          A karaoke file from {FILE_SOURCE_LABEL}. Preview plays on the TV only.
        </p>
      ) : (
        <>
          <YouTubeFrame videoId={video.videoId} />
          <IpNotice />
        </>
      )}
      <div>
        <RawTitle raw={video.rawTitle} artist={video.artist} song={video.song} />
      </div>
      <div className="ad-muted">
        {file ? FILE_SOURCE_LABEL : (video.channelTitle ?? "unknown channel")},{" "}
        {formatDuration(video.durationSeconds)}
        {video.hidden ? ", hidden" : ""}
      </div>
      <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
        {actions}
        {watch && (
          <a className="ad-btn ad-btn-sm" href={watch} target="_blank" rel="noreferrer">
            Open on YouTube
          </a>
        )}
      </div>
    </aside>
  );
}

/** The embedded YouTube player and its error, in words. */
function YouTubeFrame({ videoId }: { videoId: string }) {
  const host = useRef<HTMLDivElement>(null);
  const [error, setError] = useState<{ id: string; text: string } | null>(null);

  useEffect(() => {
    let player: YTPlayer | null = null;
    let cancelled = false;
    const el = document.createElement("div");
    host.current?.replaceChildren(el);
    loadYouTubeApi()
      .then((YT) => {
        if (cancelled) return;
        player = new YT.Player(el, {
          videoId: videoId,
          width: "100%",
          height: "100%",
          playerVars: { autoplay: 1, rel: 0, playsinline: 1, modestbranding: 1 },
          events: {
            onError: (e) =>
              setError({
                id: videoId,
                text:
                  e.data === 101 || e.data === 150
                    ? "YouTube won't play this one embedded: the owner has switched off embedding. It can't play in Encore."
                    : `YouTube player error ${e.data}: ${YT_ERRORS[e.data] ?? "unknown"}.`,
              }),
          },
        });
      })
      .catch(() => {
        if (!cancelled)
          setError({ id: videoId, text: "The YouTube player didn't load (offline?)." });
      });
    return () => {
      cancelled = true;
      player?.destroy();
    };
  }, [videoId]);

  const shown = error?.id === videoId ? error.text : null;

  return (
    <>
      <div className="ad-preview-frame" ref={host} />
      {shown && (
        <p className="ad-error" role="alert" style={{ margin: 0 }}>
          {shown}
        </p>
      )}
    </>
  );
}
