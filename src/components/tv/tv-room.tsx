"use client";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { use, useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { browser } from "react-dom";
import { getRoomClient } from "@/lib/room";
import {
  hostKeyHash,
  readHostKeyFromUrl,
  saveHostKey,
  stripHostKeyFromUrl,
} from "@/lib/room/device";
import { useHostKey } from "@/lib/room/use-host-key";
import { useFreshHostKey } from "./use-fresh-host-key";
import { errorMessage, toRoomError } from "@/lib/room/errors";
import { isLibrarySong } from "@/lib/room/ids";
import { currentItem, singerFor } from "@/lib/room/queue";
import type {
  ConnectionState,
  MediaUrls,
  QueueItem,
  RoomError,
  RoomSnapshot,
} from "@/lib/room/types";
import { useRoom } from "@/lib/room/use-room";
import { getTheme, type Theme } from "@/themes";
import {
  applySoundsParam,
  playThemeSound,
  setMediaAudible,
  unlockThemeSounds,
} from "@/themes/sounds";
import { Avatar } from "../avatar";
import { Qr, appBaseUrl } from "../qr";
import { ThemeRoot } from "../theme-root";
import { Button, cx } from "../ui";
import { hasScore, ReactionTally, scoreText, topReactions, votesText } from "../reactions/model";
import { Recap } from "../recap/recap";
import { ReactionLane } from "../reactions/reaction-lane";
import type { ReactionListener } from "@/lib/room/use-room";
import { savedForMidnight } from "@/themes/midnight";
import {
  finishedClosingCarol,
  isClosingCarol,
  isEveryone,
  MISSED_CLOSING_CAROL,
  missedClosingCarol,
  singerShown,
} from "@/themes/specials";
import { CdgPlayer } from "./cdg-player";
import { MidnightOverlay } from "./midnight-screens";
import { SoundToggle } from "./sound-toggle";
import { Interstitial, type PreviousSong } from "./interstitials";
import {
  FakePlayer,
  isEmbedRefusal,
  PLAYER_ERRORS,
  YouTubePlayer,
  type PlayerProps,
} from "./players";
import {
  CodeLetters,
  HostHereLink,
  IpOriginWarning,
  isNumericHost,
  JoinCard,
  nameScale,
  RunningOrder,
  ThemeSpecial,
} from "./tv-parts";
import { useTvLoop } from "./use-tv-loop";
import { useWakeLock } from "./use-wake-lock";

/**
 * Test seam and tuning, read from the TV URL (see players.tsx FakePlayer).
 * `?player=fake` fakes every song; `?player=fake-youtube` fakes only YouTube,
 * so library (MP3+CDG) songs still play in the real CdgPlayer.
 */
function useTvOptions() {
  const search = useSearchParams();
  const list = (key: string) => (search.get(key) ?? "").split(",").filter(Boolean);
  const num = (key: string, fallback: number) => {
    const v = Number(search.get(key));
    return Number.isFinite(v) && v > 0 ? v : fallback;
  };
  const player = search.get("player");
  const sounds = search.get("sounds");
  // `?sounds=off|on` sets the TV's sound switch (and it is remembered).
  useEffect(() => applySoundsParam(sounds), [sounds]);
  return {
    fakeYouTube: player === "fake" || player === "fake-youtube",
    fakeFiles: player === "fake",
    fakeSeconds: num("fakeSeconds", 1),
    fakeFail: list("fakeFail"),
    fakeHang: list("fakeHang"),
    fakeStall: list("fakeStall"),
    interstitialMs: num("interstitialSeconds", 8) * 1000,
    // Test seam: shrink every watchdog limit to N seconds.
    watchdog: search.get("watchdogSeconds")
      ? {
          readyMs: num("watchdogSeconds", 15) * 1000,
          stallMs: num("watchdogSeconds", 20) * 1000,
          startMs: num("watchdogSeconds", 60) * 1000,
        }
      : undefined,
  };
}

/**
 * /tv/CODE. With `#key=` (the host phone's "Re-pair the TV" link) this screen
 * first becomes the room's TV, for a TV browser that lost its identity.
 */
export function TvScreen({ code }: { code: string }) {
  use(browser("The TV keeps its host key and device identity in browser storage."));
  const [key, setKey] = useState(() => readHostKeyFromUrl(window.location));
  const [error, setError] = useState<RoomError | null>(null);

  // A pasted link that only changes the fragment doesn't reload the page.
  useEffect(() => {
    const onHash = () => {
      const next = readHostKeyFromUrl(window.location);
      if (next) setKey(next);
    };
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);

  useEffect(() => {
    if (!key) return;
    let cancelled = false;
    const client = getRoomClient();
    client
      .getMembership(code)
      .then((me) => (me?.role === "tv" ? undefined : client.claimTv(code, key)))
      .then(() => {
        if (cancelled) return;
        saveHostKey(code, key);
        stripHostKeyFromUrl();
        setKey(null);
      })
      .catch((e) => !cancelled && setError(toRoomError(e)));
    return () => {
      cancelled = true;
    };
  }, [code, key]);

  if (error) return <TvProblem code={code} message={errorMessage(error)} kind={error.code} />;
  if (key) {
    return (
      <ThemeRoot theme={getTheme(null)} decor="none" className="tv-scale">
        <p className="tv-stage grid place-items-center text-[2em] text-muted">
          Pairing this screen...
        </p>
      </ThemeRoot>
    );
  }
  return <TvRoom code={code} />;
}

function TvRoom({ code }: { code: string }) {
  const options = useTvOptions();
  const { snapshot, connection, error, actions, subscribeReactions } = useRoom(code, undefined, {
    reactions: true,
  });
  // Reactions per song, counted here from the stream for the interstitial.
  const [tally] = useState(() => new ReactionTally());
  useEffect(() => subscribeReactions((r) => tally.add(r)), [subscribeReactions, tally]);
  // The song before the current one, seen on this page load: the interstitial
  // shows how the room took it. After an idle gap there's no "previous".
  const current = snapshot?.room.currentItemId ?? null;
  const [seen, setSeen] = useState<{ current: string | null; previous: string | null }>({
    current: null,
    previous: null,
  });
  if (snapshot && current !== seen.current) setSeen({ current, previous: seen.current });
  const [unlocked, setUnlocked] = useState(false);
  // Did this page load see the lobby? Then a phone started the party, rather
  // than this screen reloading in the middle of one ("Carry on the party").
  const [sawLobby, setSawLobby] = useState(false);
  if (snapshot?.room.status === "lobby" && !sawLobby) setSawLobby(true);
  const [elapsed, setElapsed] = useState<number | undefined>(undefined);
  // The host QR's key: this browser's copy, which the effect below refreshes
  // from the room when the key changes anywhere (a host's "New host code", a
  // demotion), and which a key made in this browser updates at once.
  const hostKey = useHostKey(code);
  useFreshHostKey(code, snapshot, hostKey, actions);
  const [startError, setStartError] = useState<string | null>(null);
  // A refused video is never silent: a card for a few seconds, and after two in
  // a row on a number address, a standing explanation with the fix.
  const [refused, setRefused] = useState<{
    item: QueueItem;
    at: number;
    reason: RefusedReason;
  } | null>(null);
  const [refusedInARow, setRefusedInARow] = useState(0);
  const theme = getTheme(snapshot?.room.themeId);
  useEffect(() => {
    if (!refused) return;
    const t = setTimeout(() => setRefused(null), REFUSED_CARD_MS);
    return () => clearTimeout(t);
  }, [refused]);
  const numericRefusals = refusedInARow >= 2 && isNumericHost(window.location.hostname);
  const missedCarol =
    snapshot && snapshot.room.status === "open" ? missedClosingCarol(snapshot) : null;

  const onAdvance = useCallback(
    (outcome: "done" | "failed") => {
      setElapsed(undefined);
      // The song has stopped: theme sounds may play now.
      setMediaAudible(false);
      if (outcome === "done") playThemeSound(theme, "applause");
    },
    [theme],
  );
  // Keep the device awake while this screen is the live party's TV.
  useWakeLock(Boolean(snapshot && snapshot.me.role === "tv" && snapshot.room.status !== "ended"));
  // The playback loop, and New Year's countdown, hold and midnight song.
  const { midnight, phase, finish } = useTvLoop({
    snapshot,
    actions,
    theme,
    unlocked,
    interstitialMs: options.interstitialMs,
    onAdvance,
    connection,
  });
  const midnightScreen = useRef("none");
  const screenNow = midnight?.screen ?? "none";
  useEffect(() => {
    midnightScreen.current = screenNow;
  }, [screenNow]);

  // Christmas: when the closing carol has been sung, the TV ends the night
  // itself (the TV may end the room), so the host's phone can be asleep. One
  // that failed or was skipped leaves the night on (missedClosingCarol).
  const closingDoneId =
    snapshot?.me.role === "tv" && snapshot.room.status === "open"
      ? (finishedClosingCarol(snapshot.history)?.id ?? null)
      : null;
  const [endRetry, setEndRetry] = useState(0);
  const endingFor = useRef<string | null>(null);
  useEffect(() => {
    if (!closingDoneId || endingFor.current === closingDoneId) return;
    endingFor.current = closingDoneId;
    actions.endRoom().catch(() => {
      endingFor.current = null; // try again shortly
      setTimeout(() => setEndRetry((n) => n + 1), 5000);
    });
  }, [closingDoneId, actions, endRetry]);

  // Theme sounds never play over a song: the gate follows what's audible.
  const audible = phase.kind === "playing" && snapshot?.room.playback === "playing";
  useEffect(() => setMediaAudible(audible), [audible]);
  // The theme's sting as the next singer's card comes up (after the applause has had a moment).
  const introFor = phase.kind === "interstitial" ? phase.itemId : null;
  useEffect(() => {
    if (!introFor) return;
    const t = setTimeout(
      () => {
        // Not over the midnight screens: that song waits for after midnight.
        if (midnightScreen.current === "none") playThemeSound(theme, "sting");
      },
      Math.min(1500, options.interstitialMs / 2),
    );
    return () => clearTimeout(t);
    // Once per item: not again when the theme object or timing changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [introFor]);

  function unlock() {
    unlockThemeSounds(); // inside the click, so the browser lets audio start
    setUnlocked(true);
  }

  async function start() {
    unlock();
    setStartError(null);
    try {
      await actions.openRoom();
    } catch (e) {
      setStartError(errorMessage(e));
    }
  }

  if (error && !snapshot) {
    return <TvProblem code={code} message={errorMessage(error)} kind={error.code} />;
  }
  // The room was deleted (Admin → Rooms) while this screen showed it: drop the stale
  // stage, and its player, rather than keep playing a party that no longer exists.
  if (error?.code === "room_not_found") {
    return <TvProblem code={code} message="This party has been closed." kind={error.code} />;
  }
  // Another screen was re-paired as this party's TV (or a phone opened /tv/CODE).
  if (snapshot && snapshot.me.role !== "tv" && snapshot.room.status !== "ended") {
    return <TvProblem code={code} message="" kind="not_joined" />;
  }

  return (
    <ThemeRoot theme={theme} decor="full" className="tv-scale">
      <main className="tv-stage" data-testid="tv" data-phase={phase.kind}>
        {phase.kind === "loading" && (
          <p className="grid h-full place-items-center text-[2em] text-muted">
            Opening the room...
          </p>
        )}
        {phase.kind === "lobby" && snapshot && (
          <Lobby
            snapshot={snapshot}
            theme={theme}
            hostKey={hostKey}
            onStart={start}
            error={startError}
          />
        )}
        {phase.kind === "needs-start" && snapshot && (
          <NeedsStart snapshot={snapshot} onStart={unlock} startedElsewhere={sawLobby} />
        )}
        {refused && snapshot && (
          <RefusedCard
            item={refused.item}
            reason={refused.reason}
            snapshot={snapshot}
            alert={
              numericRefusals ? (
                <IpOriginWarning code={code} hostKey={hostKey} refusals={refusedInARow} />
              ) : null
            }
          />
        )}
        {!refused && phase.kind === "interstitial" && snapshot && (
          <Interstitial
            item={currentItem(snapshot)!}
            singer={singerFor(snapshot, currentItem(snapshot)!)}
            theme={theme}
            durationMs={options.interstitialMs}
            previous={previousSong(snapshot, seen.previous, tally)}
          />
        )}
        {!refused && phase.kind === "playing" && snapshot && currentItem(snapshot) && (
          <Stage
            snapshot={snapshot}
            theme={theme}
            hostKey={hostKey}
            alert={
              numericRefusals ? (
                <IpOriginWarning code={code} hostKey={hostKey} refusals={refusedInARow} />
              ) : missedCarol ? (
                <MissedCarol />
              ) : null
            }
            elapsed={elapsed}
            player={{
              videoId: currentItem(snapshot)!.song.videoId,
              title: currentItem(snapshot)!.song.song,
              // While a midnight screen is up the player is paused here, whatever
              // the room says: holding the song must not depend on the TV's pause
              // call reaching the server (flaky Wi-Fi, a host tapping resume).
              playback: screenNow !== "none" ? "paused" : snapshot.room.playback,
              restartNonce: snapshot.room.restartNonce,
              onEnded: () => {
                setRefusedInARow(0);
                finish(phase.itemId, "done");
              },
              onError: (code, reason) => {
                console.warn(`[encore] video failed (${code}: ${reason}), moving on`);
                const item = currentItem(snapshot);
                const embedRefused = isEmbedRefusal(code);
                if (item) {
                  setRefused({
                    item,
                    at: Date.now(),
                    reason:
                      code === PLAYER_ERRORS.NOT_TRUSTED
                        ? "untrusted"
                        : isLibrarySong(item.song)
                          ? "file"
                          : embedRefused
                            ? "refused"
                            : "not-loaded",
                  });
                }
                // Only YouTube's own refusals point at the address problem.
                setRefusedInARow((n) => (embedRefused ? n + 1 : 0));
                finish(phase.itemId, "failed");
              },
              onProgress: (s) => {
                if (s > 0.5) setRefusedInARow(0);
                setElapsed((prev) => (prev === undefined || Math.abs(prev - s) >= 5 ? s : prev));
              },
            }}
            itemId={phase.itemId}
            loadMedia={() => actions.getMedia(phase.itemId)}
            options={options}
            subscribeReactions={subscribeReactions}
          />
        )}
        {!refused && phase.kind === "idle" && snapshot && (
          <Idle
            snapshot={snapshot}
            theme={theme}
            hostKey={hostKey}
            missedCarol={missedCarol !== null}
            alert={
              numericRefusals ? (
                <IpOriginWarning code={code} hostKey={hostKey} refusals={refusedInARow} />
              ) : null
            }
          />
        )}
        {phase.kind === "ended" && snapshot && <Recap snapshot={snapshot} />}
        {/* Visual only, so it shows before the click too (after a reload); sound needs the click. */}
        {midnight && midnight.screen !== "none" && (
          <MidnightOverlay decision={midnight} theme={theme} onUnlock={unlocked ? null : unlock} />
        )}
        <ConnectionPill state={connection} />
      </main>
    </ThemeRoot>
  );
}

const REFUSED_CARD_MS = 5000;

/** YouTube refused it; it never loaded or stalled; or a library song's file failed. */
type RefusedReason = "refused" | "not-loaded" | "file" | "untrusted";

const REFUSED_TITLES: Record<RefusedReason, string> = {
  refused: "YouTube wouldn’t let this video play here",
  "not-loaded": "The video didn’t load",
  file: "This song’s file couldn’t be played",
  untrusted: "This screen isn’t allowed to play your own karaoke files yet",
};

function previousSong(
  snapshot: RoomSnapshot,
  previousId: string | null,
  tally: ReactionTally,
): PreviousSong | null {
  if (!previousId) return null;
  const item = snapshot.history.find((i) => i.id === previousId);
  if (!item || item.status !== "done") return null;
  return {
    item,
    singer: singerFor(snapshot, item),
    // The server's count once the song has finished; this TV's own tally
    // (from the live stream) for a song without one.
    reactions: topReactions(item, 3) ?? tally.top(item.id, 3),
  };
}

/** Shown in place of the player when a song can't play: the song is never silently lost. */
function RefusedCard({
  item,
  reason,
  snapshot,
  alert,
}: {
  item: QueueItem;
  reason: RefusedReason;
  snapshot: RoomSnapshot;
  alert: ReactNode;
}) {
  const singer = singerFor(snapshot, item);
  const next = snapshot.queue.find((i) => i.status === "playing" && i.id !== item.id);
  return (
    <section
      role="status"
      className="grid h-full place-items-center px-[4em] pt-[2.6em] pb-[2em]"
      data-testid="tv-refused"
      data-reason={reason}
    >
      <div className="flex max-w-[56em] flex-col items-start gap-[1em] rounded-[1em] border-[0.12em] border-danger bg-surface p-[2.2em]">
        <p className="text-[2.4em] leading-tight font-bold">{REFUSED_TITLES[reason]}</p>
        <div className="flex items-center gap-[1em]">
          <Avatar
            avatar={singer?.avatar ?? "mic"}
            colour={singer?.colour ?? "#fff"}
            size="lg"
            className="size-[3.4em]! text-[1.6em]!"
          />
          <p className="text-[1.6em]">
            <span className="font-bold">{item.song.song}</span>
            {item.song.artist && <span className="text-muted">, {item.song.artist}</span>}
            <br />
            <span className="text-muted">for {singerShown(item)}</span>
          </p>
        </div>
        {reason === "untrusted" && (
          <p className="text-[1.3em] text-muted" data-testid="tv-refused-hint">
            To allow it, sign in to Admin on this screen and open Files.
          </p>
        )}
        <p className="text-[1.4em] text-spotlight">
          {next
            ? `Skipping to the next song: ${next.song.song} for ${singerShown(next)}.`
            : "Skipping it. The queue is empty now."}
        </p>
        {alert}
      </div>
    </section>
  );
}

/* --------------------------------- lobby --------------------------------- */

/**
 * With the real client every tab in a browser is one identity, so "Host from
 * this device" makes the TV itself the host: its participant keeps the tv role
 * and takes the name entered in the host tab. A TV still called "TV" with the
 * TV avatar hasn't done that.
 */
export function hostingFromThisDevice(snapshot: RoomSnapshot): boolean {
  const me = snapshot.me;
  return me.role === "tv" && (me.displayName !== "TV" || me.avatar !== "tv");
}

function HostCard({ snapshot, hostKey }: { snapshot: RoomSnapshot; hostKey: string | null }) {
  const host = snapshot.participants.find((p) => p.role === "host");
  if (!host && hostingFromThisDevice(snapshot)) {
    return (
      <p className="flex items-center gap-[0.6em] text-[1.1em]" data-testid="tv-host-here">
        <Avatar
          avatar={snapshot.me.avatar}
          colour={snapshot.me.colour}
          size="sm"
          className="size-[1.8em]! text-[1.1em]!"
        />
        <span>
          Hosting from this device as <span className="font-bold">{snapshot.me.displayName}</span>
        </span>
      </p>
    );
  }
  if (host) {
    return (
      <p className="flex items-center gap-[0.6em] text-[1.1em]" data-testid="tv-host-joined">
        <Avatar
          avatar={host.avatar}
          colour={host.colour}
          size="sm"
          className="size-[1.8em]! text-[1.1em]!"
        />
        <span>
          <span className="font-bold">{host.displayName}</span> is hosting
        </span>
        <span className="ml-auto">
          <HostHereLink
            code={snapshot.room.code}
            hostKey={hostKey}
            variant="quiet"
            label="Host from this device too"
          />
        </span>
      </p>
    );
  }
  if (!hostKey) {
    return (
      <p className="text-[1em] text-muted">
        The host code is on the screen that started this party.
      </p>
    );
  }
  const url = `${appBaseUrl()}/host/${snapshot.room.code}${hostKeyHash(hostKey)}`;
  return (
    <div
      className="flex items-center gap-[1em] rounded-[0.8em] border border-line p-[0.8em]"
      data-testid="tv-host-qr"
    >
      <Qr value={url} label="QR code for the host's phone" className="size-[6em] shrink-0" />
      <div className="flex flex-col gap-[0.5em]">
        <p className="text-[1.1em] font-bold">Hosting? Scan this with your phone</p>
        <p className="text-[0.95em] text-muted">
          It gives you the controls: pause, skip, reorder, lock. On this computer instead? Open the
          host controls in a new tab.
        </p>
        <HostHereLink code={snapshot.room.code} hostKey={hostKey} variant="button" />
      </div>
    </div>
  );
}

function Lobby({
  snapshot,
  theme,
  hostKey,
  onStart,
  error,
}: {
  snapshot: RoomSnapshot;
  theme: Theme;
  hostKey: string | null;
  onStart: () => void;
  error: string | null;
}) {
  const people = snapshot.participants.filter((p) => p.role !== "tv");
  const queued = snapshot.queue.length;
  return (
    <div className="grid h-full grid-cols-[minmax(0,1.25fr)_minmax(0,1fr)] gap-[3em] px-[3.5em] pt-[3.5em] pb-[2.5em]">
      <section className="flex flex-col justify-center gap-[1.5em]" aria-labelledby="lobby-title">
        <h1 id="lobby-title" className="display display-case text-[4.5em] leading-none">
          {theme.name} night
        </h1>
        <JoinCard code={snapshot.room.code} />
        <ThemeSpecial theme={theme} />
        <IpOriginWarning code={snapshot.room.code} hostKey={hostKey} />
      </section>
      <section
        className="flex min-h-0 flex-col gap-[1.4em] rounded-[1.2em] bg-surface/90 p-[1.8em]"
        aria-labelledby="whos-here"
        data-testid="lobby-panel"
      >
        <h2 id="whos-here" className="text-[1.5em] font-bold">
          {people.length === 0 ? "Waiting for the first guest" : `${people.length} here so far`}
        </h2>
        <ul
          className="grid min-h-0 flex-1 auto-rows-min grid-cols-2 gap-x-[1em] gap-y-[0.8em] overflow-hidden"
          data-testid="tv-guests"
        >
          {people.map((p) => (
            <li key={p.id} className="rise-in flex min-w-0 items-center gap-[0.6em]">
              <Avatar
                avatar={p.avatar}
                colour={p.colour}
                size="md"
                className="size-[2.2em]! text-[1.4em]!"
              />
              <span className="truncate text-[1.3em] font-bold">{p.displayName}</span>
            </li>
          ))}
        </ul>
        <HostCard snapshot={snapshot} hostKey={hostKey} />
        <div className="flex flex-col gap-[0.6em]">
          <p className="text-[1.1em]" data-testid="lobby-next">
            Guests can join and add songs now. Nothing plays until you start the party.
          </p>
          <Button
            onClick={onStart}
            className="min-h-[2.6em] w-full rounded-[0.6em] text-[1.6em]"
            data-testid="start-party"
          >
            Start the party
          </Button>
          <SoundToggle />
          <p className="text-[1em] text-muted">
            {queued === 0
              ? "Once it has started, a song plays as soon as someone adds one."
              : `${queued} ${queued === 1 ? "song is" : "songs are"} waiting. The first one plays when you start.`}
          </p>
          {error && (
            <p role="alert" className="text-[1.1em] font-bold text-danger">
              {error}
            </p>
          )}
        </div>
      </section>
    </div>
  );
}

/**
 * One click before the TV can play sound. `startedElsewhere`: this page saw
 * the lobby, so a phone started the party; otherwise the page was opened (or
 * reloaded) on a party already going.
 */
function NeedsStart({
  snapshot,
  onStart,
  startedElsewhere,
}: {
  snapshot: RoomSnapshot;
  onStart: () => void;
  startedElsewhere: boolean;
}) {
  return (
    <div className="grid h-full place-items-center text-center" data-testid="tv-needs-start">
      <div className="flex flex-col items-center gap-[1.2em]">
        <CodeLetters code={snapshot.room.code} className="text-[5em] text-spotlight" />
        <h1 className="text-[2.4em] font-bold">
          {startedElsewhere ? "The party has started" : "The party is still on"}
        </h1>
        <p className="max-w-[34ch] text-[1.3em] text-muted">
          {startedElsewhere
            ? "It was started from a phone, so this screen needs one click before the browser lets it play sound."
            : "This screen was opened or reloaded during the party, so the browser needs one click before it can play sound."}
        </p>
        <Button
          onClick={onStart}
          className="min-h-[2.6em] px-[1.5em] text-[1.6em]"
          data-testid="resume-party"
        >
          Carry on the party
        </Button>
        <SoundToggle className="self-center" />
      </div>
    </div>
  );
}

/* --------------------------------- stage --------------------------------- */

function Stage({
  snapshot,
  theme,
  hostKey,
  alert,
  elapsed,
  player,
  itemId,
  loadMedia,
  options,
  subscribeReactions,
}: {
  snapshot: RoomSnapshot;
  theme: Theme;
  hostKey: string | null;
  alert: ReactNode;
  elapsed: number | undefined;
  player: PlayerProps;
  itemId: string;
  loadMedia: () => Promise<MediaUrls>;
  options: ReturnType<typeof useTvOptions>;
  subscribeReactions: (listener: ReactionListener) => () => void;
}) {
  const item = currentItem(snapshot)!;
  const singer = singerFor(snapshot, item);
  const file = isLibrarySong(item.song);
  const everyone = isEveryone(item);
  return (
    // Three columns: the player (and who's singing), the reactions lane, the
    // rail. The lane is its own column so nothing ever floats over the video.
    //
    // A library song's CD+G picture is drawn at a whole-number scale, and
    // 288 x 4 needs exactly 48em of the 80em stage (24 px an em at 1080p).
    // So for files only, the side margins give up half an em each: the player
    // column becomes 48em (4x at 1080p, 8x at 4K) and its frame 3:2, the
    // picture's own shape, with a slightly smaller gap above "Singing now" so
    // the 32em frame fits. The lane and the rail keep their sizes.
    <div
      className={cx(
        "grid h-full grid-cols-[minmax(0,1fr)_5.5em_21em] gap-[1.25em] pt-[2.6em] pb-[1.6em]",
        file ? "px-[1.5em]" : "px-[2em]",
      )}
      data-layout={file ? "file" : "video"}
    >
      <div className={cx("flex min-h-0 flex-col", file ? "gap-[0.8em]" : "gap-[1.1em]")}>
        {/* The player area: nothing is ever drawn on top of it. */}
        <div
          className={cx(
            "w-full overflow-hidden bg-black",
            // shrink-0: the 3:2 frame (32em) never gives up height to the
            // "Singing now" block below it, or the picture drops to 3x.
            // Square corners: at 4x the picture fills the frame edge to edge,
            // and rounding would clip its corner pixels.
            file ? "aspect-[3/2] shrink-0" : "aspect-video max-h-[30em] rounded-[0.5em]",
          )}
          data-testid="player-frame"
        >
          {isLibrarySong(item.song) && !options.fakeFiles ? (
            <CdgPlayer key={itemId} {...player} loadMedia={loadMedia} watchdog={options.watchdog} />
          ) : options.fakeYouTube ? (
            <FakePlayer
              key={itemId}
              {...player}
              seconds={options.fakeSeconds}
              failIds={options.fakeFail}
              hangIds={options.fakeHang}
              stallIds={options.fakeStall}
              watchdog={options.watchdog}
            />
          ) : (
            <YouTubePlayer key={itemId} {...player} watchdog={options.watchdog} />
          )}
        </div>
        <section
          className="flex min-w-0 items-center gap-[1.2em]"
          aria-labelledby="singing-now"
          data-testid="tv-now-singing"
        >
          {!everyone && (
            <Avatar
              avatar={singer?.avatar ?? "mic"}
              colour={singer?.colour ?? "#fff"}
              size="lg"
              className="size-[1.75em]! text-[2.8em]! border-[0.07em]!"
            />
          )}
          <div className="min-w-0">
            <p id="singing-now" className="text-[1.2em] font-bold text-muted">
              {snapshot.room.playback === "paused"
                ? "Paused"
                : everyone
                  ? "Everyone sings"
                  : "Singing now"}
            </p>
            <p
              className="display display-case truncate text-spotlight"
              style={{ fontSize: `${4.2 * Math.max(nameScale(singerShown(item)), 0.62)}em` }}
            >
              {everyone
                ? isClosingCarol(item)
                  ? "The last song"
                  : "Carol round"
                : singerShown(item)}
            </p>
            <p className="truncate text-[1.4em]">
              {item.song.song}
              {item.song.artist && <span className="text-muted">, {item.song.artist}</span>}
            </p>
          </div>
        </section>
      </div>
      <ReactionLane subscribe={subscribeReactions} participants={snapshot.participants} />
      <aside className="flex min-h-0 flex-col gap-[1.2em] rounded-[1em] bg-surface/90 p-[1.4em]">
        {alert ?? <ThemeSpecial theme={theme} />}
        <div className="min-h-0 flex-1 overflow-hidden">
          <RunningOrder snapshot={snapshot} elapsed={elapsed} limit={4} />
        </div>
        <JoinCard code={snapshot.room.code} compact />
        <HostHereLink code={snapshot.room.code} hostKey={hostKey} variant="quiet" />
      </aside>
    </div>
  );
}

/* ---------------------------------- idle --------------------------------- */

/** The night is still on after a closing carol that didn't play. */
function MissedCarol() {
  return (
    <p
      role="status"
      className="rounded-[0.6em] border-[0.1em] border-spotlight p-[0.8em] text-[1.2em] font-bold"
      data-testid="tv-missed-carol"
    >
      {MISSED_CLOSING_CAROL}
    </p>
  );
}

function Idle({
  snapshot,
  theme,
  hostKey,
  alert,
  missedCarol,
}: {
  snapshot: RoomSnapshot;
  theme: Theme;
  hostKey: string | null;
  alert: ReactNode;
  missedCarol: boolean;
}) {
  const last = snapshot.history.find((i) => i.status === "done");
  const saved = savedForMidnight(snapshot);
  const hasHost =
    snapshot.participants.some((p) => p.role === "host") || hostingFromThisDevice(snapshot);
  return (
    <div
      className="grid h-full grid-cols-[minmax(0,1fr)_auto] items-center gap-[4em] px-[4em] pt-[3em] pb-[2em]"
      data-testid="tv-idle"
    >
      <section className="flex flex-col gap-[1.2em]">
        {saved ? (
          <>
            <h1
              className="display display-case max-w-[13em] text-[4.8em]"
              data-testid="tv-saved-for-midnight"
            >
              Saved for midnight
            </h1>
            <p className="max-w-[36ch] text-[1.5em] text-muted">
              <span className="font-bold text-ink">{saved.song.song}</span> for {singerShown(saved)}{" "}
              plays straight after the countdown. Add a song from your phone to keep singing until
              then.
            </p>
          </>
        ) : (
          <>
            <h1 className="display display-case max-w-[13em] text-[4.8em]">
              Add a song from your phone
            </h1>
            <p className="max-w-[36ch] text-[1.5em] text-muted">
              The queue is empty. The next song starts the moment someone adds one.
            </p>
          </>
        )}
        {missedCarol && <MissedCarol />}
        <HostHereLink
          code={snapshot.room.code}
          hostKey={hostKey}
          variant="button"
          label="Or host and add songs from this device"
        />
        {last && (
          <p className="text-[1.3em]" data-testid="tv-idle-last">
            Last up: <span className="font-bold">{singerShown(last)}</span> with {last.song.song}
            {hasScore(last) && (
              <span className="text-muted">
                . <span className="font-bold text-spotlight">{scoreText(last.crowdScore)} ★</span>{" "}
                from {votesText(last.ratingCount)}
              </span>
            )}
          </p>
        )}
        {alert ?? <ThemeSpecial theme={theme} />}
      </section>
      <section className="flex w-[40em] shrink-0 flex-col gap-[1.5em] rounded-[1.2em] bg-surface/90 p-[2em]">
        <JoinCard code={snapshot.room.code} />
        {!hasHost && <HostCard snapshot={snapshot} hostKey={hostKey} />}
      </section>
    </div>
  );
}

/* --------------------------------- status -------------------------------- */

function ConnectionPill({ state }: { state: ConnectionState }) {
  if (state === "live" || state === "connecting") return null;
  return (
    <p
      role="status"
      className="absolute bottom-[1em] left-[1em] rounded-full bg-raised px-[1em] py-[0.4em] text-[1em] font-bold"
    >
      {state === "offline" ? "Offline: waiting for the Wi-Fi" : "Reconnecting..."}
    </p>
  );
}

function TvProblem({ code, message, kind }: { code: string; message: string; kind: string }) {
  return (
    <ThemeRoot theme={getTheme("classic")} decor="background" className="tv-scale">
      <main className="tv-stage grid place-items-center px-[4em] text-center">
        <div className="flex max-w-[40em] flex-col items-center gap-[1em]">
          <CodeLetters code={code} className="text-[5em] text-spotlight" />
          <h1 className="text-[2.2em] font-bold">
            {kind === "not_joined" ? "This screen isn't the TV for this party" : message}
          </h1>
          <p className="text-[1.3em] text-muted">
            {kind === "not_joined"
              ? "Only the party's TV plays its songs. To make this screen the TV again, open the host phone's Host tab and use Re-pair the TV. Or start a new party here."
              : "Start a new party on this screen."}
          </p>
          <Link
            href="/tv"
            className="mt-[0.5em] rounded-[0.6em] bg-accent px-[1.4em] py-[0.6em] text-[1.4em] font-bold text-on-accent"
          >
            Start a new party
          </Link>
        </div>
      </main>
    </ThemeRoot>
  );
}
