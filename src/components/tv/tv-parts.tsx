"use client";

import { useNow } from "@/themes/clock";
import { isNewYearsDay } from "@/themes/midnight";
import { type ComponentType } from "react";
import { estimateWaits, formatWaitShort, singerFor } from "@/lib/room/queue";
import { midnightQueueOptions, singerLabel } from "@/themes/midnight";
import { clockNow } from "@/themes/clock";
import type { QueueItem, RoomSnapshot } from "@/lib/room/types";
import type { SpecialKey, Theme } from "@/themes";
import { Avatar } from "../avatar";
import { langOf } from "../song";
import { Qr, appBaseUrl, displayUrl } from "../qr";
import { roomClientKind } from "@/lib/room";
import { hostKeyHash } from "@/lib/room/device";
import { cx } from "../ui";
import { namedOrigin, noNameAdvice } from "@/lib/install-hosts";

export function joinUrl(code: string) {
  return `${appBaseUrl()}/join/${code}`;
}

/** The room code as four separate letters, read aloud letter by letter. */
export function CodeLetters({ code, className }: { code: string; className?: string }) {
  return (
    <span
      className={cx("display inline-flex gap-[0.12em]", className)}
      aria-label={`Room code ${code.split("").join(" ")}`}
    >
      {code.split("").map((letter, i) => (
        <span key={i} aria-hidden="true" className="uppercase">
          {letter}
        </span>
      ))}
    </span>
  );
}

/** QR + code + URL, at any size (font-size scales the whole card). */
export function JoinCard({
  code,
  compact,
  className,
}: {
  code: string;
  compact?: boolean;
  className?: string;
}) {
  const url = joinUrl(code);
  const base = displayUrl(appBaseUrl());
  return (
    <div className={cx("flex items-center gap-[1em]", className)} data-testid="join-card">
      <Qr
        value={url}
        label={`QR code to join room ${code}`}
        className={compact ? "size-[5.5em] shrink-0" : "size-[16em] shrink-0"}
      />
      {/* A size container: the code is sized from this column's width, so it can
          never run past it, whatever the face, the letters or the screen. */}
      <div className="@container min-w-0 flex-1">
        <p className={cx("font-bold", compact ? "text-[0.9em]" : "text-[1.3em]")}>
          {compact ? "Join from your phone" : "Scan with your phone camera"}
        </p>
        <CodeLetters
          code={code}
          className={cx(
            "text-spotlight",
            // Four letters of the widest face (W, M in Bodoni) take about 4.6 em.
            compact ? "text-[min(2.6em,20cqi)]" : "text-[min(6em,20cqi)] leading-[0.9]",
          )}
        />
        <p className={cx("text-muted", compact ? "text-[0.8em]" : "text-[1.1em]")}>
          or go to{" "}
          <a
            href={url}
            target="_blank"
            rel="noopener"
            className="font-bold text-ink underline decoration-[0.08em] underline-offset-[0.2em]"
            data-testid="join-link"
          >
            {base}/join
            <span className="sr-only"> (opens a new tab)</span>
          </a>
        </p>
      </div>
    </div>
  );
}

/**
 * Names run up to 30 characters; big display type shrinks for long ones so a
 * name never pushes the song off the screen. Returns a multiplier for em sizes.
 */
export function nameScale(name: string): number {
  const n = name.length;
  if (n <= 12) return 1;
  if (n <= 18) return 0.78;
  if (n <= 24) return 0.62;
  return 0.52;
}

export function SingerLine({
  item,
  snapshot,
  wait,
  place,
}: {
  item: QueueItem;
  snapshot: RoomSnapshot;
  wait: string;
  place: number;
}) {
  const p = singerFor(snapshot, item);
  return (
    <li className="flex items-start gap-[0.8em] py-[0.5em]">
      <span
        className="w-[1.3em] shrink-0 text-right text-[1.4em] font-bold text-muted tabular-nums"
        aria-label={`Number ${place}`}
      >
        {place}
      </span>
      <Avatar
        avatar={p?.avatar ?? "mic"}
        colour={p?.colour ?? "#ffffff"}
        size="md"
        className="text-[1.6em]! size-[1.9em]!"
      />
      <div className="min-w-0 flex-1">
        {/* From the sofa: who's next first, then what they'll sing. */}
        <p className="flex items-baseline gap-[0.5em]">
          <span className="min-w-0 flex-1 truncate text-[1.25em] leading-tight font-bold">
            {singerLabel(item)}
          </span>
          <span className="shrink-0 text-[0.95em] font-bold text-spotlight">{wait}</span>
        </p>
        <p className="line-clamp-1 text-[1.05em] leading-snug" lang={langOf(item.song)}>
          {item.song.song}
        </p>
        {item.song.artist && (
          <p className="truncate text-[0.9em] text-muted" lang={langOf(item.song)}>
            {item.song.artist}
          </p>
        )}
      </div>
    </li>
  );
}

/** "Up next": the next few songs with singers and waits. */
export function RunningOrder({
  snapshot,
  elapsed,
  limit = 4,
}: {
  snapshot: RoomSnapshot;
  elapsed?: number;
  limit?: number;
}) {
  const waits = estimateWaits(
    snapshot.queue,
    elapsed,
    undefined,
    midnightQueueOptions(snapshot.room.themeId, clockNow()),
  );
  const next = snapshot.queue.filter((i) => i.status === "queued");
  const shown = next.slice(0, limit);
  const more = next.length - shown.length;
  return (
    <section aria-labelledby="up-next" data-testid="tv-up-next">
      <h2 id="up-next" className="text-[1.3em] font-bold text-muted">
        Up next
      </h2>
      {shown.length === 0 ? (
        <p className="mt-[0.5em] text-[1.2em]">Nobody yet. Add a song from your phone.</p>
      ) : (
        <ol className="mt-[0.3em] divide-y divide-line/60">
          {shown.map((item, i) => {
            const w = waits.find((x) => x.itemId === item.id)!;
            return (
              <SingerLine
                key={item.id}
                item={item}
                snapshot={snapshot}
                place={i + 1}
                wait={formatWaitShort(w)}
              />
            );
          })}
        </ol>
      )}
      {more > 0 && <p className="mt-[0.3em] text-[1em] text-muted">and {more} more in the queue</p>}
    </section>
  );
}

export { INSTALL_HOSTS, namedOrigin, noNameAdvice } from "@/lib/install-hosts";

export function isNumericHost(hostname: string): boolean {
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(hostname) || hostname.includes(":");
}

/**
 * YouTube refuses many karaoke videos (error 150) when the page is opened at a
 * bare IP address such as 192.168.x.x; opened by name they play. Measured
 * 2026-11-28: 0 of 26 such videos played at a LAN address, 26 of 26 at the same
 * address's nip.io and sslip.io names and at a Tailscale name. The offered name
 * comes only from INSTALL_HOSTS. Offered as one click: before a room exists it just
 * moves this page; in a room it moves the TV with its host key, so it re-pairs
 * (claimTv). With no name to offer it explains the generic fix.
 */
export function IpOriginWarning({
  code,
  hostKey,
  refusals,
}: {
  code?: string;
  hostKey?: string | null;
  /** Set when songs have already been refused here: says so plainly. */
  refusals?: number;
}) {
  if (typeof window === "undefined") return null;
  const host = window.location.hostname;
  if (!isNumericHost(host)) return null;
  const named = namedOrigin(window.location);
  const keep = new URLSearchParams(window.location.search);
  keep.delete("key");
  const mock = roomClientKind() === "mock";
  let href: string | null = null;
  let label = "";
  if (named && !code) {
    href = `${named}/tv${keep.size ? `?${keep}` : ""}`;
    label = `Switch to ${displayUrl(named)}`;
  } else if (named && code && mock) {
    href = `${named}/tv${keep.size ? `?${keep}` : ""}`;
    label = `Start the party again at ${displayUrl(named)}`;
  } else if (named && code && hostKey) {
    href = `${named}/tv/${code}${keep.size ? `?${keep}` : ""}${hostKeyHash(hostKey)}`;
    label = `Move this screen to ${displayUrl(named)}`;
  }
  return (
    <div
      role="note"
      className="flex max-w-[44em] flex-col items-start gap-[0.6em] rounded-[0.6em] border-[0.1em] border-danger bg-surface px-[1em] py-[0.7em] text-[1.05em]"
      data-testid="ip-warning"
    >
      <p>
        <span className="font-bold">
          {refusals
            ? `YouTube refused ${refusals} songs in a row because this screen is open at a number address (${host}).`
            : `This screen is open at a number address (${host}).`}
        </span>{" "}
        {refusals
          ? "Open the same page by name and they play."
          : "YouTube refuses to play many karaoke videos there; opened by name, they play."}
        {mock && code
          ? " With the test backend, rooms stay with the old address, so this starts a new party."
          : ""}
      </p>
      {href ? (
        <a
          href={href}
          className="rounded-[0.5em] bg-accent px-[1em] py-[0.4em] font-bold text-on-accent"
          data-testid="ip-warning-fix"
        >
          {label}
        </a>
      ) : named ? (
        <p className="text-muted">Open Encore on this screen at {displayUrl(named)} instead.</p>
      ) : (
        <p className="text-muted">{noNameAdvice(window.location)}</p>
      )}
    </div>
  );
}

/**
 * For a TV page run from a laptop (cast to the TV): host, or add songs, from
 * this same computer in a new tab. Relative, so the tab shares this origin.
 */
export function HostHereLink({
  code,
  hostKey,
  variant,
  label = "Host from this device",
}: {
  code: string;
  hostKey: string | null;
  variant: "button" | "quiet";
  label?: string;
}) {
  if (!hostKey) return null;
  return (
    <a
      href={`/host/${code}${hostKeyHash(hostKey)}`}
      target="_blank"
      rel="noopener"
      data-testid="host-here"
      className={
        variant === "button"
          ? "inline-flex min-h-[2.2em] items-center justify-center rounded-[0.5em] border-[0.08em] border-line bg-raised px-[1em] text-[1.05em] font-bold text-ink hover:brightness-125"
          : "self-start text-[0.85em] text-muted underline decoration-[0.08em] underline-offset-[0.2em] hover:text-ink"
      }
    >
      {label}
      <span className="sr-only"> (opens a new tab)</span>
    </a>
  );
}

/* ------------------------------ specials ------------------------------- */

/**
 * The New Year theme's line beside the player: days to go, then a clock on the
 * last day, and a greeting on 1 January (not "365 days to New Year").
 */
export function newYearText(now: number): string {
  if (isNewYearsDay(now)) return "Happy New Year!";
  const d = new Date(now);
  const ms = new Date(d.getFullYear() + 1, 0, 1).getTime() - now;
  const days = Math.floor(ms / 86_400_000);
  if (days >= 1) return `${days} ${days === 1 ? "day" : "days"} to New Year`;
  const s = Math.floor(ms / 1000);
  const hh = String(Math.floor(s / 3600)).padStart(2, "0");
  const mm = String(Math.floor((s % 3600) / 60)).padStart(2, "0");
  const ss = String(s % 60).padStart(2, "0");
  return `Midnight in ${hh}:${mm}:${ss}`;
}

function MidnightCountdown() {
  const now = useNow(1000);
  if (now === null) return null;
  return (
    <p
      className="display text-[1.8em] text-spotlight tabular-nums"
      data-special="midnight-countdown"
    >
      {newYearText(now)}
    </p>
  );
}

function CarolRound() {
  return (
    <p className="text-[1.1em] text-muted" data-special="carol-round">
      <span className="font-bold text-ink">Carol round.</span> Tonight opens and closes with
      everyone singing a carol together.
    </p>
  );
}

/** Registry: a theme names its special; screens render the slot without knowing which. */
export const SPECIALS: Record<SpecialKey, ComponentType | null> = {
  none: null,
  "carol-round": CarolRound,
  "midnight-countdown": MidnightCountdown,
};

export function ThemeSpecial({ theme }: { theme: Theme }) {
  const Special = SPECIALS[theme.special];
  return Special ? <Special /> : null;
}
