"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { errorMessage, toRoomError } from "@/lib/room/errors";
import { isLibrarySong } from "@/lib/room/ids";
import { isMySong, myTurn, upcoming } from "@/lib/room/queue";
import type { ConnectionState, RoomActions, RoomError, RoomSnapshot } from "@/lib/room/types";
import { useRoom, type UseRoom } from "@/lib/room/use-room";
import { getTheme, type Theme } from "@/themes";
import { Avatar } from "../avatar";
import { FlashToast } from "../host/flash-toast";
import { HostConsole } from "../host/host-console";
import { useWideLayout } from "../host/use-wide-layout";
import { ThemeRoot } from "../theme-root";
import { Recap } from "../recap/recap";
import { CodeLetters } from "../tv/tv-parts";
import { LiveBand } from "../reactions/live-band";
import { RatingRow } from "../reactions/rating-row";
import { ReactionBar, reactionsOpen, useTyping } from "../reactions/reaction-bar";
import { Button, cx } from "../ui";
import { AddPanel } from "./add-panel";
import { headsUpText, useHeadsUp } from "./heads-up";
import { MidnightBanner } from "./midnight-banner";
import { clockNow } from "@/themes/clock";
import { midnightQueueOptions } from "@/themes/midnight";
import { HostPanel } from "./host-panel";
import { QueuePanel } from "./queue-panel";
import { ReplacementOffer } from "./replacement-offer";
import { useFlash, type ShowFlash } from "./use-flash";

type Tab = "add" | "queue" | "host";

/**
 * The phone remote: /room/CODE for guests and, with the host panel, /host/CODE.
 * Redirects to /join/CODE when this phone hasn't joined. On a laptop or iPad
 * the host gets the console and a guest gets add and queue side by side.
 * A fatal error (ended, removed, not found) replaces the screen once; nothing
 * retries it.
 */
export function Remote({ code, mode }: { code: string; mode: "guest" | "host" }) {
  const router = useRouter();
  const room = useRoom(code);
  const { snapshot, error } = room;

  useEffect(() => {
    if (error?.code === "not_joined") router.replace(`/join/${code}`);
  }, [error, code, router]);

  if (error && error.code !== "room_ended") {
    if (error.code === "not_joined")
      return <Splash theme={getTheme(null)} text="Taking you to the join screen..." />;
    return <Problem code={code} error={error} />;
  }
  if (!snapshot) return <Splash theme={getTheme(null)} text="Finding the party..." />;
  const theme = getTheme(snapshot.room.themeId);
  if (snapshot.room.status === "ended") return <Ended snapshot={snapshot} theme={theme} />;
  return <RemoteBody room={room} snapshot={snapshot} theme={theme} mode={mode} />;
}

type BodyProps = {
  room: UseRoom;
  snapshot: RoomSnapshot;
  theme: Theme;
  mode: "guest" | "host";
};

function RemoteBody(props: BodyProps) {
  const wide = useWideLayout();
  const isHost = props.mode === "host" && props.snapshot.me.role !== "guest";
  if (wide && isHost) return <HostConsole {...props} />;
  if (wide) return <GuestWide {...props} />;
  return <PhoneRemote {...props} />;
}

function PhoneRemote({ room, snapshot, theme, mode }: BodyProps) {
  const [chosen, setTab] = useState<Tab>("add");
  // "Find another version" of a song that couldn't play: opens Add with a search.
  const [seed, setSeed] = useState<{ query: string; n: number } | null>(null);
  const [flash, show] = useFlash();
  const isHost = mode === "host" && snapshot.me.role !== "guest";
  // A host who stepped down (or was demoted) on the Host tab lands on Add.
  const tab: Tab = chosen === "host" && !isHost ? "add" : chosen;
  const queuedCount = upcoming(snapshot).length + (snapshot.room.currentItemId ? 1 : 0);
  // The reactions row joins the tab bar while a song is on. It steps aside
  // while someone types, so the on-screen keyboard never pushes it over the search.
  const typing = useTyping();
  const reacting = reactionsOpen(snapshot) && !typing;
  const tabs: { id: Tab; label: string }[] = [
    { id: "add", label: "Add a song" },
    { id: "queue", label: queuedCount ? `Queue (${queuedCount})` : "Queue" },
    ...(isHost ? [{ id: "host" as const, label: "Host" }] : []),
  ];

  return (
    <ThemeRoot theme={theme} decor="background">
      <div
        className="mx-auto flex min-h-dvh max-w-[30rem] flex-col pr-[var(--safe-right)] pb-[calc(var(--dock)+var(--safe-bottom))] pl-[var(--safe-left)]"
        style={{ "--dock": reacting ? "10rem" : "5.5rem" } as React.CSSProperties}
        data-testid={`remote-${mode}`}
      >
        <header className="sticky top-0 z-20 border-b border-line/60 bg-bg/95 px-4 pt-[calc(0.75rem+var(--safe-top))] pb-3 backdrop-blur-sm">
          <div className="flex items-center justify-between gap-3">
            <p className="flex items-baseline gap-2 text-sm text-muted">
              Room <CodeLetters code={snapshot.room.code} className="text-2xl text-ink" />
            </p>
            <p className="flex min-w-0 items-center gap-2">
              <span className="truncate font-bold">{snapshot.me.displayName}</span>
              {isHost && (
                <span className="rounded-full bg-raised px-2 py-0.5 text-sm font-bold">Host</span>
              )}
              <Avatar avatar={snapshot.me.avatar} colour={snapshot.me.colour} size="sm" />
            </p>
          </div>
          <ConnectionBanner state={room.connection} />
        </header>

        {mode === "host" && <NoLongerHost snapshot={snapshot} />}
        <TurnBanner snapshot={snapshot} />
        <MidnightBanner theme={theme} />
        <FailedNotice
          snapshot={snapshot}
          actions={room.actions}
          show={show}
          isHost={isHost}
          onFindAnother={(query) => {
            setSeed({ query, n: Date.now() });
            setTab("add");
          }}
        />
        {snapshot.room.locked && !isHost && <LockedBanner />}
        <RatingRow snapshot={snapshot} actions={room.actions} show={show} />

        <div
          className="flex-1 px-4 pt-4"
          role="tabpanel"
          id={`panel-${tab}`}
          aria-labelledby={`tab-${tab}`}
        >
          {tab === "add" && (
            <AddPanel
              key={seed?.n ?? 0}
              initialQuery={seed?.query}
              snapshot={snapshot}
              actions={room.actions}
              theme={theme}
              show={show}
              isHost={isHost}
            />
          )}
          {tab === "queue" && (
            <QueuePanel
              snapshot={snapshot}
              actions={room.actions}
              show={show}
              isHost={isHost}
              onAdd={() => setTab("add")}
            />
          )}
          {tab === "host" && isHost && (
            <HostPanel snapshot={snapshot} actions={room.actions} show={show} />
          )}
        </div>

        <div
          aria-live="polite"
          className="pointer-events-none fixed inset-x-0 bottom-[calc(var(--dock)+var(--safe-bottom))] z-30 mx-auto flex max-w-[30rem] justify-center px-4"
        >
          <FlashToast flash={flash} />
        </div>

        <nav
          className="fixed inset-x-0 bottom-0 z-30 border-t border-line bg-bg/95 pb-[var(--safe-bottom)] pl-[var(--safe-left)] pr-[var(--safe-right)] backdrop-blur-sm"
          aria-label="Remote"
        >
          {reacting && (
            <div className="mx-auto max-w-[30rem] px-2 pt-2">
              <ReactionBar actions={room.actions} show={show} variant="dock" />
            </div>
          )}
          <div
            role="tablist"
            aria-label="Sections"
            className="mx-auto flex max-w-[30rem] gap-1 px-2 py-2"
          >
            {tabs.map((t) => (
              <button
                key={t.id}
                id={`tab-${t.id}`}
                type="button"
                role="tab"
                aria-selected={tab === t.id}
                aria-controls={`panel-${t.id}`}
                onClick={() => setTab(t.id)}
                className={cx(
                  "min-h-14 flex-1 rounded-xl text-base font-bold",
                  tab === t.id
                    ? "bg-raised text-ink underline decoration-spotlight decoration-[3px] underline-offset-[6px]"
                    : "text-muted",
                )}
              >
                {t.label}
              </button>
            ))}
          </div>
        </nav>
      </div>
    </ThemeRoot>
  );
}

/**
 * A guest on a laptop or iPad: add on the left, the queue on the right (it
 * stays in view while the add side scrolls). No tabs.
 */
function GuestWide({ room, snapshot, theme, mode }: BodyProps) {
  const [seed, setSeed] = useState<{ query: string; n: number } | null>(null);
  const [flash, show] = useFlash();
  const search = useRef<HTMLInputElement>(null);
  return (
    <ThemeRoot theme={theme} decor="background">
      <div
        className="mx-auto flex min-h-dvh max-w-6xl flex-col px-6 pr-[max(1.5rem,var(--safe-right))] pl-[max(1.5rem,var(--safe-left))]"
        data-testid="remote-guest"
        data-layout="wide"
      >
        <header className="sticky top-0 z-20 -mx-6 border-b border-line/60 bg-bg/95 px-6 pt-[calc(0.75rem+var(--safe-top))] pb-3 backdrop-blur-sm">
          <div className="flex items-center justify-between gap-3">
            <p className="flex items-baseline gap-2 text-sm text-muted">
              Room <CodeLetters code={snapshot.room.code} className="text-3xl text-ink" />
            </p>
            <p className="flex min-w-0 items-center gap-2">
              <span className="truncate font-bold">{snapshot.me.displayName}</span>
              <Avatar avatar={snapshot.me.avatar} colour={snapshot.me.colour} size="sm" />
            </p>
          </div>
          <ConnectionBanner state={room.connection} />
        </header>
        <div className="-mx-4">
          {mode === "host" && <NoLongerHost snapshot={snapshot} />}
          <TurnBanner snapshot={snapshot} />
          <MidnightBanner theme={theme} />
          <FailedNotice
            snapshot={snapshot}
            actions={room.actions}
            show={show}
            isHost={false}
            onFindAnother={(query) => setSeed({ query, n: Date.now() })}
          />
          {snapshot.room.locked && <LockedBanner />}
        </div>
        <LiveBand
          snapshot={snapshot}
          actions={room.actions}
          show={show}
          className="mt-3 rounded-2xl border border-line/60 bg-surface/70"
        />
        <div className="grid flex-1 grid-cols-[minmax(0,1.2fr)_minmax(0,1fr)] gap-10 pt-5 pb-16">
          <section aria-label="Add a song">
            <AddPanel
              key={seed?.n ?? 0}
              initialQuery={seed?.query}
              snapshot={snapshot}
              actions={room.actions}
              theme={theme}
              show={show}
              isHost={false}
              searchRef={search}
            />
          </section>
          <section
            aria-label="Queue"
            className="sticky top-24 max-h-[calc(100dvh-7rem)] self-start overflow-y-auto rounded-2xl border border-line/60 bg-bg/60 p-4"
          >
            <QueuePanel
              snapshot={snapshot}
              actions={room.actions}
              show={show}
              isHost={false}
              onAdd={() => search.current?.focus()}
            />
          </section>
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

/** On /host/CODE after this device lost its host powers (stepped down, or another host took them). */
function NoLongerHost({ snapshot }: { snapshot: RoomSnapshot }) {
  if (snapshot.me.role !== "guest") return null;
  return (
    <p
      className="mx-4 mt-3 rounded-xl border-2 border-line bg-surface px-4 py-3"
      role="status"
      data-testid="no-longer-host"
    >
      <span className="font-bold">You&rsquo;re a guest now.</span> To host again, scan the host code
      on the TV.
    </p>
  );
}

function LockedBanner() {
  return (
    <p
      className="mx-4 mt-3 rounded-xl border-2 border-line bg-surface px-4 py-3"
      role="status"
      data-testid="locked-banner"
    >
      <span className="font-bold">The queue is locked.</span> The host has paused new songs for now.
    </p>
  );
}

/* ------------------------------- banners -------------------------------- */

function ConnectionBanner({ state }: { state: ConnectionState }) {
  if (state === "live" || state === "connecting") return null;
  return (
    <p
      role="status"
      data-testid="connection-banner"
      className="mt-2 rounded-lg bg-raised px-3 py-2 text-sm font-bold"
    >
      {state === "offline"
        ? "You're offline. The queue will catch up when the Wi-Fi is back."
        : "Reconnecting to the party..."}
    </p>
  );
}

/**
 * "You're up next" / "You're up now": impossible to miss, and it buzzes once.
 * About 30 seconds before the song before should end, "up next" becomes the
 * heads-up and buzzes again (see heads-up.ts for the estimate and fallbacks).
 */
function TurnBanner({ snapshot }: { snapshot: RoomSnapshot }) {
  // A midnight song kept back for midnight doesn't play next.
  const options = midnightQueueOptions(snapshot.room.themeId, clockNow());
  const turn = myTurn(snapshot, options);
  const headsUp = useHeadsUp(snapshot, options);
  const key = turn ? `${turn.kind}:${turn.item.id}` : null;
  const last = useRef<string | null>(null);
  useEffect(() => {
    if (key && key !== last.current && typeof navigator !== "undefined" && "vibrate" in navigator) {
      navigator.vibrate(turn?.kind === "now" ? [300, 120, 300] : [200]);
    }
    last.current = key;
  }, [key, turn?.kind]);
  if (!turn) return null;
  const now = turn.kind === "now";
  const soon = !now && headsUp?.itemId === turn.item.id ? headsUp : null;
  return (
    <section
      role="status"
      data-testid="turn-banner"
      data-turn={soon ? "soon" : turn.kind}
      className={cx(
        "mx-4 mt-3 rounded-2xl bg-spotlight px-5 py-4 text-on-spotlight",
        (now || soon) && "turn-pulse",
      )}
    >
      <p className="display display-case text-4xl leading-none">
        {now
          ? "You're up now!"
          : soon
            ? `You're on in ${headsUpText(soon.secondsLeft)}`
            : "You're up next"}
      </p>
      <p className="mt-2 text-lg font-bold">
        {now ? "Grab the mic: " : "Get ready for "}
        {turn.item.song.song}
      </p>
      {!now && (
        <p className="text-base">
          {soon
            ? "This song is nearly over. Make your way to the microphone."
            : "Head towards the microphone when this song ends."}
        </p>
      )}
    </section>
  );
}

/**
 * "Your song couldn't play": a song YouTube refused on the TV goes to history
 * as failed. Tell its singer instead of letting it vanish. Dismissals last for
 * this tab.
 */
const DISMISSED_KEY = "encore:failed-dismissed";

export function FailedNotice({
  snapshot,
  actions,
  show,
  isHost,
  onFindAnother,
}: {
  snapshot: RoomSnapshot;
  actions: RoomActions;
  show: ShowFlash;
  isHost: boolean;
  onFindAnother: (query: string) => void;
}) {
  const [dismissed, setDismissed] = useState<string[]>(() => {
    try {
      return JSON.parse(sessionStorage.getItem(DISMISSED_KEY) ?? "[]") as string[];
    } catch {
      return [];
    }
  });
  const failed = snapshot.history.filter(
    (i) => i.status === "failed" && isMySong(i, snapshot.me.id) && !dismissed.includes(i.id),
  );
  if (failed.length === 0) return null;
  const dismiss = (id: string) => {
    const next = [...dismissed, id];
    setDismissed(next);
    try {
      sessionStorage.setItem(DISMISSED_KEY, JSON.stringify(next));
    } catch {
      /* fine */
    }
  };
  return (
    <div className="mx-4 mt-3 flex flex-col gap-2">
      {failed.slice(0, 3).map((item) => {
        // A household file: the screen may have lost its approval, so other files (and
        // search for them) won't help. Only a YouTube version can stand in.
        const file = isLibrarySong(item.song);
        return (
          <section
            key={item.id}
            role="alert"
            className="rounded-2xl border-2 border-danger bg-surface p-4"
            data-testid="failed-notice"
            data-file={file || undefined}
          >
            <p className="text-lg font-bold">Your song couldn&rsquo;t play</p>
            <p className="mt-1">
              <span className="font-bold" lang={item.song.language === "th" ? "th" : undefined}>
                {item.song.song}
              </span>{" "}
              {file
                ? "(a karaoke file) couldn’t be played on this TV, so it was skipped."
                : "couldn’t play on the TV, so it was skipped. Another version usually works."}
            </p>
            <ReplacementOffer
              item={item}
              snapshot={snapshot}
              actions={actions}
              show={show}
              isHost={isHost}
              closeable={false}
              onlyYouTube={file}
              className="mt-3"
            />
            <div className="mt-3 flex flex-wrap gap-2">
              {!file && (
                <Button variant="secondary" onClick={() => onFindAnother(item.song.song)}>
                  Search for it
                </Button>
              )}
              <Button variant="secondary" onClick={() => dismiss(item.id)}>
                OK
              </Button>
            </div>
          </section>
        );
      })}
    </div>
  );
}

/* ----------------------------- whole screens ----------------------------- */

export function Splash({ theme, text }: { theme: Theme; text: string }) {
  return (
    <ThemeRoot theme={theme} decor="none">
      <main className="grid min-h-dvh place-items-center px-6 text-center" aria-busy="true">
        <p className="text-xl text-muted">{text}</p>
      </main>
    </ThemeRoot>
  );
}

export function Problem({
  code,
  error,
  action,
}: {
  code: string;
  error: RoomError;
  action?: ReactNode;
}) {
  const kind = toRoomError(error).code;
  return (
    <ThemeRoot theme={getTheme(null)} decor="none">
      <main
        className="mx-auto flex min-h-dvh max-w-md flex-col justify-center gap-5 px-6"
        data-testid="problem"
        data-error={kind}
      >
        <CodeLetters code={code} className="text-6xl text-spotlight" />
        <h1 className="text-3xl font-bold">
          {kind === "room_not_found"
            ? "No party with that code"
            : kind === "removed"
              ? "You're out of this party"
              : "Can't open this party"}
        </h1>
        <p className="text-lg text-muted">{errorMessage(error)}</p>
        {action ?? (
          <Link
            href={kind === "removed" ? "/" : "/join"}
            className="inline-flex min-h-14 items-center justify-center rounded-xl bg-accent px-6 text-lg font-bold text-on-accent"
          >
            {kind === "removed" ? "Back to the start" : "Type a different code"}
          </Link>
        )}
      </main>
    </ThemeRoot>
  );
}

function Ended({ snapshot, theme }: { snapshot: RoomSnapshot; theme: Theme }) {
  return (
    <ThemeRoot theme={theme} decor="background">
      <main
        className="mx-auto flex min-h-dvh max-w-md flex-col gap-6 px-5 py-10"
        data-testid="room-ended"
      >
        <Recap snapshot={snapshot} compact />
        <p className="text-lg text-muted">This party has ended. Thanks for singing!</p>
        <Link
          href="/"
          className="inline-flex min-h-14 items-center justify-center rounded-xl bg-accent px-6 text-lg font-bold text-on-accent"
        >
          Back to the start
        </Link>
      </main>
    </ThemeRoot>
  );
}
