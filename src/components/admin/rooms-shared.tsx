"use client";
import { useRouter } from "next/navigation";
import { useEffect, useState, useTransition } from "react";
import { deleteRoomForGood, endRoomForEveryone } from "@/lib/admin/actions/rooms";
import type {
  AdminRoom,
  NowPlaying,
  RoomSong,
  RoomState,
  SpecialMark,
} from "@/lib/admin/rooms-model";
import { formatDuration, HOME_TIME_ZONE } from "./format";
import { useAdminAction } from "./use-admin-action";

export const AUTO_REFRESH_MS = 15_000;

export const STATE_LABEL: Record<RoomState, string> = {
  lobby: "In the lobby",
  playing: "Playing",
  paused: "Paused",
  open: "Open, nothing playing",
  idle: "Idle (ends at the next sweep)",
  ended: "Ended",
};

const STATE_MARK: Record<RoomState, string> = {
  lobby: "ad-mark-neutral",
  playing: "ad-mark-ok",
  paused: "ad-mark-neutral",
  open: "ad-mark-neutral",
  idle: "ad-mark-hidden",
  ended: "ad-mark-hidden",
};

export function StateMark({ room }: { room: Pick<AdminRoom, "state" | "locked"> }) {
  return (
    <span className="ad-marks" style={{ display: "inline-flex", verticalAlign: "middle" }}>
      <span className={`ad-mark ${STATE_MARK[room.state]}`}>{STATE_LABEL[room.state]}</span>
      {room.locked && room.state !== "ended" && (
        <span
          className="ad-mark ad-mark-lock"
          title="The host locked the queue: guests can't add songs"
        >
          Locked
        </span>
      )}
    </span>
  );
}

export const SPECIAL_LABEL: Record<SpecialMark, string> = {
  everyone: "Everyone sings",
  closing_carol: "Closing carol",
  midnight: "Midnight song",
};

export function SpecialMarkTag({ special }: { special: SpecialMark | null }) {
  if (!special) return null;
  return <span className="ad-mark ad-mark-report">{SPECIAL_LABEL[special]}</span>;
}

/** "Artist – Song", or the video's own title when the catalogue hasn't split it. */
export function songTitle(
  s: Pick<NowPlaying | RoomSong, "artist" | "song" | "rawTitle" | "videoId">,
) {
  if (s.song) return s.artist ? `${s.artist} – ${s.song}` : s.song;
  return s.rawTitle ?? s.videoId;
}

/**
 * "~1:23 of 4:05" from the start time (pauses and restarts aren't counted). Well past
 * the song's length it says so: a TV that went away mid-song leaves it "playing".
 */
export function howFarIn(p: NowPlaying, nowMs: number, paused: boolean): string | null {
  if (!p.startedAt) return null;
  const sec = Math.max(0, Math.round((nowMs - new Date(p.startedAt).getTime()) / 1000));
  const total = p.durationSeconds;
  if (total && sec > total + 60)
    return `started ${formatDuration(sec)} ago, longer than the song (${formatDuration(total)})`;
  const into = total ? Math.min(sec, total) : sec;
  const of = total ? ` of ${formatDuration(total)}` : "";
  return `${paused ? "paused, started " : "~"}${formatDuration(into)}${paused ? " ago" : ""}${of}`;
}

/**
 * Refresh now, and every 15 s while the tab is visible and nothing is being
 * confirmed (`hold`). router.refresh() re-renders the page's server data and keeps
 * what's open on the page.
 */
export function RefreshBar({ asOf, hold = false }: { asOf: string; hold?: boolean }) {
  const router = useRouter();
  const [pending, start] = useTransition();
  const [auto, setAuto] = useState(true);

  useEffect(() => {
    if (!auto || hold) return;
    const t = setInterval(() => {
      if (document.visibilityState === "visible") start(() => router.refresh());
    }, AUTO_REFRESH_MS);
    return () => clearInterval(t);
  }, [auto, hold, router]);

  return (
    <div className="ad-toolbar" style={{ gap: 12, alignItems: "center" }}>
      <button
        className="ad-btn ad-btn-sm"
        disabled={pending}
        onClick={() => start(() => router.refresh())}
      >
        {pending ? "Refreshing…" : "Refresh"}
      </button>
      <label className="ad-label" style={{ whiteSpace: "nowrap" }}>
        <input
          type="checkbox"
          className="ad-check"
          checked={auto}
          onChange={(e) => setAuto(e.target.checked)}
        />
        Every 15 s
      </label>
      <span className="ad-muted" data-testid="rooms-as-of">
        As of{" "}
        {new Intl.DateTimeFormat("en-GB", {
          hour: "2-digit",
          minute: "2-digit",
          second: "2-digit",
          timeZone: HOME_TIME_ZONE,
        }).format(new Date(asOf))}
      </span>
    </div>
  );
}

type Pending = { kind: "end" | "delete" } | null;

/**
 * End and Delete for one room, each behind a confirm that names the room code.
 * `onConfirming` tells the page a confirm is open (so auto-refresh holds off);
 * `onDeleted` runs after a successful delete (the detail page goes back to the list).
 */
export function RoomActions({
  room,
  compact = false,
  onConfirming,
  onDeleted,
}: {
  room: Pick<AdminRoom, "id" | "code" | "status">;
  compact?: boolean;
  onConfirming?: (open: boolean) => void;
  onDeleted?: () => void;
}) {
  const { run, busy, flash, setFlash } = useAdminAction();
  const [pending, setPending] = useState<Pending>(null);
  const live = room.status !== "ended";
  const sm = compact ? " ad-btn-sm" : "";

  const open = (p: Pending) => {
    if (p) setFlash(null); // closing keeps an error from the action on screen
    setPending(p);
    onConfirming?.(p !== null);
  };

  async function end() {
    const r = await run("End the party", endRoomForEveryone, { roomId: room.id });
    open(null);
    if (r) setFlash({ kind: "ok", text: `Party ${room.code} ended.` });
  }

  async function remove() {
    const r = await run("Delete room", deleteRoomForGood, { roomId: room.id });
    open(null);
    if (r) {
      setFlash({ kind: "ok", text: `Room ${room.code} deleted.` });
      onDeleted?.();
    }
  }

  return (
    <div className="ad-actions" style={{ flexWrap: "wrap" }}>
      {pending?.kind === "end" ? (
        <span className="ad-files-confirm" role="group" aria-label={`End party ${room.code}?`}>
          <span>
            End party <b>{room.code}</b> for everyone? The phones and the TV show the end-of-party
            screen, the song playing now counts as sung, and no one can add songs. This can&rsquo;t
            be undone.
          </span>
          <button className={`ad-btn ad-btn-danger${sm}`} disabled={!!busy} onClick={end}>
            {busy ? "Ending…" : `End party ${room.code}`}
          </button>
          <button
            className={`ad-btn ad-btn-ghost${sm}`}
            disabled={!!busy}
            onClick={() => open(null)}
          >
            Keep it going
          </button>
        </span>
      ) : pending?.kind === "delete" ? (
        <span className="ad-files-confirm" role="group" aria-label={`Delete room ${room.code}?`}>
          <span>
            {live ? (
              <>
                Delete room <b>{room.code}</b>? The party ends for everyone first; a few seconds
                later the room, its people, its queue and history, reactions and scores are deleted
                for good. Song reports stay.
              </>
            ) : (
              <>
                Delete room <b>{room.code}</b> for good? Its people, songs, reactions and scores go,
                and its recap with them. Song reports stay.
              </>
            )}
          </span>
          <button className={`ad-btn ad-btn-danger${sm}`} disabled={!!busy} onClick={remove}>
            {busy ? "Deleting…" : `Delete ${room.code}`}
          </button>
          <button
            className={`ad-btn ad-btn-ghost${sm}`}
            disabled={!!busy}
            onClick={() => open(null)}
          >
            Keep it
          </button>
        </span>
      ) : (
        <>
          {live && (
            <button
              className={`ad-btn${sm}`}
              onClick={() => open({ kind: "end" })}
              aria-label={`End party ${room.code}`}
            >
              End party…
            </button>
          )}
          <button
            className={`ad-btn ad-btn-ghost${sm}`}
            onClick={() => open({ kind: "delete" })}
            aria-label={`Delete room ${room.code}`}
          >
            Delete…
          </button>
        </>
      )}
      {flash && (
        <span
          className={flash.kind === "error" ? "ad-error" : "ad-muted"}
          role={flash.kind === "error" ? "alert" : "status"}
        >
          {flash.text}
        </span>
      )}
    </div>
  );
}
