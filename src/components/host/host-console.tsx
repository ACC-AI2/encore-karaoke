"use client";

import { useRef, useState, type ReactNode } from "react";
import { currentItem, nextUp, singerFor, singsHere } from "@/lib/room/queue";
import { clockNow } from "@/themes/clock";
import { midnightQueueOptions, savedForMidnight } from "@/themes/midnight";
import type { ConnectionState, RoomSnapshot } from "@/lib/room/types";
import type { UseRoom } from "@/lib/room/use-room";
import type { Theme } from "@/themes";
import { Avatar } from "../avatar";
import { AddPanel } from "../phone/add-panel";
import { QueuePanel } from "../phone/queue-panel";
import { ReportSong } from "../phone/report-song";
import { useFlash } from "../phone/use-flash";
import { langOf } from "../song";
import { ThemeRoot } from "../theme-root";
import { CodeLetters, nameScale } from "../tv/tv-parts";
import { cx } from "../ui";
import { CarolRound } from "./carol-round";
import { MidnightSong } from "./midnight-song";
import { EndNight, LockControl, OpenRoom, ThemePicker, Transport } from "./controls";
import { LiveBand } from "../reactions/live-band";
import { ReactionBar, reactionsOpen } from "../reactions/reaction-bar";
import { FlashToast } from "./flash-toast";
import { HistoryPanel } from "./history-panel";
import { HostLink, InviteCard, RepairTv } from "./invite-panel";
import { PeoplePanel } from "./people-panel";
import { singerShown } from "@/themes/specials";

/**
 * The host console: /host/CODE on a laptop or iPad. One desk, no tabs: the
 * now-playing strip with the transport across the top, then the add pane,
 * the queue, and the room (people, invite, history, theme, end) side by side.
 *
 *   >= 1280px   add | queue | room          three columns, each scrolls
 *   768-1279px  add | queue + room          two columns (iPad portrait, small laptops)
 *
 * Every control is the same component the phone's Host tab uses.
 */
export function HostConsole({
  room,
  snapshot,
  theme,
}: {
  room: UseRoom;
  snapshot: RoomSnapshot;
  theme: Theme;
}) {
  const [flash, show] = useFlash();
  const [singer, setSinger] = useState("");
  const search = useRef<HTMLInputElement>(null);
  const addPane = useRef<HTMLElement>(null);
  const { actions } = room;

  const addFor = (name: string) => {
    setSinger(name);
    addPane.current?.scrollTo({ top: 0 });
    search.current?.focus();
  };

  return (
    <ThemeRoot theme={theme} decor="background">
      <div
        className="flex h-dvh flex-col overflow-hidden pr-[var(--safe-right)] pl-[var(--safe-left)]"
        data-testid="host-console"
      >
        <TopBar snapshot={snapshot} connection={room.connection} />
        <NowStrip snapshot={snapshot} room={room} show={show} />
        <LiveBand
          snapshot={snapshot}
          actions={actions}
          show={show}
          withReactions={false}
          className="border-b border-line/60 bg-surface/40"
        />

        <div className="grid min-h-0 flex-1 grid-cols-[minmax(0,1.1fr)_minmax(0,1fr)] xl:grid-cols-[minmax(0,1.2fr)_minmax(0,1fr)_minmax(19rem,0.8fr)]">
          <Pane label="Add songs" paneRef={addPane} testId="pane-add" className="overflow-y-auto">
            <AddPanel
              snapshot={snapshot}
              actions={actions}
              theme={theme}
              show={show}
              isHost
              singer={singer}
              onSingerChange={setSinger}
              searchRef={search}
            />
          </Pane>

          {/* Two columns: queue and room share one scrolling column. Three: each its own. */}
          <div className="min-h-0 overflow-y-auto border-l border-line/60 xl:contents">
            <Pane
              label="Queue"
              testId="pane-queue"
              className="xl:min-h-0 xl:overflow-y-auto xl:border-l xl:border-line/60"
            >
              <QueuePanel
                snapshot={snapshot}
                actions={actions}
                show={show}
                isHost
                showNowPlaying={false}
                onAdd={() => search.current?.focus()}
              />
            </Pane>
            <Pane
              label="Room"
              testId="pane-room"
              className="flex flex-col gap-6 border-t border-line/60 xl:min-h-0 xl:overflow-y-auto xl:border-t-0 xl:border-l"
            >
              <PeoplePanel snapshot={snapshot} actions={actions} show={show} onAddFor={addFor} />
              <InviteCard code={snapshot.room.code} />
              <HistoryPanel snapshot={snapshot} actions={actions} show={show} />
              <CarolRound snapshot={snapshot} actions={actions} show={show} />
              <MidnightSong snapshot={snapshot} actions={actions} show={show} />
              <section className="rounded-2xl bg-surface p-4" aria-label="Theme">
                <ThemePicker snapshot={snapshot} actions={actions} show={show} />
              </section>
              <HostLink snapshot={snapshot} actions={actions} show={show} />
              <RepairTv code={snapshot.room.code} />
              <EndNight snapshot={snapshot} actions={actions} show={show} />
            </Pane>
          </div>
        </div>

        <div
          aria-live="polite"
          className="pointer-events-none fixed inset-x-0 bottom-[calc(1.25rem+var(--safe-bottom))] z-30 mx-auto flex max-w-lg justify-center px-4"
        >
          <FlashToast flash={flash} />
        </div>
      </div>
    </ThemeRoot>
  );
}

function Pane({
  label,
  testId,
  className,
  paneRef,
  children,
}: {
  label: string;
  testId: string;
  className?: string;
  paneRef?: React.Ref<HTMLElement>;
  children: ReactNode;
}) {
  return (
    <section
      ref={paneRef}
      aria-label={label}
      data-testid={testId}
      className={cx("px-5 pt-4 pb-24", className)}
    >
      {children}
    </section>
  );
}

function TopBar({ snapshot, connection }: { snapshot: RoomSnapshot; connection: ConnectionState }) {
  const { room, me } = snapshot;
  const status =
    room.status === "lobby" ? "In the lobby" : room.locked ? "Queue locked" : "Queue open";
  return (
    <header className="flex flex-wrap items-center gap-x-5 gap-y-1 border-b border-line/60 bg-bg/90 px-5 pt-[calc(0.5rem+var(--safe-top))] pb-2 backdrop-blur-sm">
      <p className="flex items-baseline gap-2 text-sm text-muted">
        Room <CodeLetters code={room.code} className="text-3xl text-ink" />
      </p>
      <p
        className={cx(
          "rounded-full border px-3 py-0.5 text-sm font-bold",
          room.locked ? "border-accent text-accent" : "border-line text-muted",
        )}
        data-testid="console-status"
      >
        {status}
      </p>
      {connection !== "live" && connection !== "connecting" && (
        <p role="status" data-testid="connection-banner" className="text-sm font-bold">
          {connection === "offline"
            ? "Offline. The desk catches up when the Wi-Fi is back."
            : "Reconnecting to the party..."}
        </p>
      )}
      <p className="ml-auto flex min-w-0 items-center gap-2">
        <span className="truncate font-bold">{me.displayName}</span>
        <span className="rounded-full bg-raised px-2 py-0.5 text-sm font-bold">Host</span>
        <Avatar avatar={me.avatar} colour={me.colour} size="sm" />
      </p>
    </header>
  );
}

/**
 * What the room hears now, in the marquee face, with the transport beside it.
 * The one loud thing on the desk.
 */
function NowStrip({
  snapshot,
  room,
  show,
}: {
  snapshot: RoomSnapshot;
  room: UseRoom;
  show: ReturnType<typeof useFlash>[1];
}) {
  const playing = currentItem(snapshot);
  // A midnight song kept back for midnight isn't next.
  const next = nextUp(snapshot, midnightQueueOptions(snapshot.room.themeId, clockNow()));
  const saved = savedForMidnight(snapshot);
  const paused = snapshot.room.playback === "paused";
  const singer = playing ? singerFor(snapshot, playing) : undefined;
  const mine = Boolean(playing && singsHere(snapshot, playing));

  let body: ReactNode;
  if (snapshot.room.status === "lobby") {
    body = (
      <div className="min-w-0">
        <p className="display display-case text-4xl leading-none">The TV is in the lobby</p>
        <p className="mt-1 text-muted">
          Press &ldquo;Start the party&rdquo; here or on the TV. The TV asks for one click to turn
          the sound on.
        </p>
      </div>
    );
  } else if (playing) {
    body = (
      <div className="flex min-w-0 items-center gap-4">
        <Avatar avatar={singer?.avatar ?? "mic"} colour={singer?.colour ?? "#ffffff"} size="lg" />
        <div className="min-w-0">
          <p className="text-sm font-bold text-muted" data-testid="console-now-state">
            {paused ? "Paused" : mine ? "You're singing now" : "Singing now"}
          </p>
          <p
            className="display display-case truncate leading-none"
            style={{ fontSize: `${2.75 * Math.max(nameScale(singerShown(playing)), 0.62)}rem` }}
            data-testid="console-now-singer"
          >
            {singerShown(playing)}
          </p>
          <p className="truncate text-lg" lang={langOf(playing.song)}>
            <span className="font-bold">{playing.song.song}</span>
            {playing.song.artist && <span className="text-muted">, {playing.song.artist}</span>}
          </p>
        </div>
      </div>
    );
  } else {
    body = (
      <div className="min-w-0">
        <p className="display display-case text-4xl leading-none">
          {saved ? "Saved for midnight" : "Nothing playing"}
        </p>
        <p
          className="mt-1 text-muted"
          data-testid={saved ? "console-saved-for-midnight" : undefined}
        >
          {saved
            ? `${saved.song.song} for ${singerShown(saved)} plays straight after the countdown. Add a song to keep singing until then.`
            : "The next song starts on the TV as soon as one is added."}
        </p>
      </div>
    );
  }

  return (
    <section
      aria-label="On the TV"
      className="flex flex-wrap items-center gap-x-6 gap-y-3 border-b border-line/60 bg-surface/70 px-5 py-3"
      data-testid="console-now"
    >
      <div className="min-w-0 flex-1 basis-[22rem]">
        {body}
        {snapshot.room.status !== "lobby" && (next || playing) && (
          <div className="mt-1 flex min-w-0 items-center gap-4">
            {next && (
              <p className="min-w-0 truncate text-sm text-muted" data-testid="console-next">
                Next up: <span className="font-bold text-ink">{singerShown(next)}</span> with{" "}
                {next.song.song}
              </p>
            )}
            {playing && (
              <ReportSong
                song={playing.song}
                item={playing}
                snapshot={snapshot}
                actions={room.actions}
                show={show}
                isHost
                className="-my-2 shrink-0"
              />
            )}
          </div>
        )}
      </div>
      <div className="flex flex-col items-start gap-3 lg:items-end">
        <div className="flex flex-wrap items-center gap-2">
          {snapshot.room.status === "lobby" ? (
            <OpenRoom actions={room.actions} show={show} />
          ) : (
            <Transport snapshot={snapshot} actions={room.actions} show={show} compact />
          )}
          <span aria-hidden="true" className="mx-1 hidden h-10 w-px bg-line/70 sm:block" />
          <LockControl snapshot={snapshot} actions={room.actions} show={show} compact />
        </div>
        {/* Reactions sit in the space under the transport: no extra row on the desk. */}
        {reactionsOpen(snapshot) && (
          <div className="flex items-center gap-3" data-testid="console-reactions">
            <p className="text-sm font-bold text-muted" aria-hidden="true">
              Cheer on the TV
            </p>
            <ReactionBar actions={room.actions} show={show} variant="band" />
          </div>
        )}
      </div>
    </section>
  );
}
