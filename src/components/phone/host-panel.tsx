"use client";

import { currentItem } from "@/lib/room/queue";
import type { RoomActions, RoomSnapshot } from "@/lib/room/types";
import {
  EndNight,
  LockControl,
  LockState,
  OpenRoom,
  ThemePicker,
  Transport,
} from "../host/controls";
import { CarolRound } from "../host/carol-round";
import { MidnightSong } from "../host/midnight-song";
import { HistoryPanel } from "../host/history-panel";
import { HostLink, InviteCard, RepairTv } from "../host/invite-panel";
import { PeoplePanel } from "../host/people-panel";
import type { ShowFlash } from "./use-flash";
import { singerShown } from "@/themes/specials";

/**
 * The phone's Host tab: pause, restart, skip, lock, people, invite, theme,
 * end the night. Destructive ones ask first. The wide console arranges the
 * same controls (src/components/host/) side by side.
 */
export function HostPanel({
  snapshot,
  actions,
  show,
}: {
  snapshot: RoomSnapshot;
  actions: RoomActions;
  show: ShowFlash;
}) {
  const { room } = snapshot;
  const playing = currentItem(snapshot);
  const paused = room.playback === "paused";

  return (
    <div className="flex flex-col gap-6 pb-4" data-testid="host-panel">
      <section aria-labelledby="h-playing" className="rounded-2xl bg-surface p-4">
        <h2 id="h-playing" className="text-lg font-bold">
          On the TV
        </h2>
        {room.status === "lobby" ? (
          <>
            <p className="mt-1 text-muted">
              The TV is in the lobby. Press &ldquo;Start the party&rdquo; here or on the TV.
            </p>
            <div className="mt-3">
              <OpenRoom actions={actions} show={show} />
            </div>
          </>
        ) : playing ? (
          <p className="mt-1">
            <span className="font-bold">{singerShown(playing)}</span>{" "}
            {paused ? "is paused on" : "is singing"} {playing.song.song}
          </p>
        ) : (
          <p className="mt-1 text-muted">
            Nothing is playing. The next song starts as soon as one is added.
          </p>
        )}
        <Transport snapshot={snapshot} actions={actions} show={show} />
      </section>

      <section aria-labelledby="h-lock" className="rounded-2xl bg-surface p-4">
        <h2 id="h-lock" className="text-lg font-bold">
          New songs
        </h2>
        <LockState snapshot={snapshot} />
        <LockControl snapshot={snapshot} actions={actions} show={show} />
      </section>

      <div className="rounded-2xl bg-surface p-4">
        <PeoplePanel snapshot={snapshot} actions={actions} show={show} />
      </div>

      <InviteCard code={room.code} />

      <CarolRound snapshot={snapshot} actions={actions} show={show} />
      <MidnightSong snapshot={snapshot} actions={actions} show={show} />

      <section className="rounded-2xl bg-surface p-4" aria-label="Theme">
        <ThemePicker snapshot={snapshot} actions={actions} show={show} />
      </section>

      <details className="group rounded-2xl bg-surface" data-testid="history-disclosure">
        <summary className="flex min-h-14 items-center justify-between px-4 font-bold">
          Sung tonight ({snapshot.history.length})
          <span aria-hidden="true" className="text-xl transition-transform group-open:rotate-45">
            +
          </span>
        </summary>
        <div className="px-4 pb-4 [&_h2]:sr-only">
          <HistoryPanel snapshot={snapshot} actions={actions} show={show} />
        </div>
      </details>

      <HostLink snapshot={snapshot} actions={actions} show={show} />
      <RepairTv code={room.code} />

      <EndNight snapshot={snapshot} actions={actions} show={show} />
    </div>
  );
}
