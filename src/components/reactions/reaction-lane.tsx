"use client";

import { useEffect, useRef, useState, type CSSProperties } from "react";
import type { Participant, Reaction } from "@/lib/room/types";
import type { ReactionListener } from "@/lib/room/use-room";
import { admit, type Bubble } from "./model";

/** Batches arrive at most this often; one render per batch, not per tap. */
const FLUSH_MS = 160;

/**
 * The TV's reactions lane: a column beside the player where emoji float up,
 * each ringed in its sender's colour. Never over the player: it's its own
 * grid column, and it clips everything inside it. Bursts are coalesced (see
 * `admit`), so there are never more than 20 bubbles on screen.
 */
export function ReactionLane({
  subscribe,
  participants,
  className,
}: {
  subscribe: (listener: ReactionListener) => () => void;
  participants: Participant[];
  className?: string;
}) {
  const [bubbles, setBubbles] = useState<Bubble[]>([]);
  const inbox = useRef<Reaction[]>([]);
  const live = useRef<Bubble[]>([]);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const due = useRef(0);

  useEffect(() => {
    const schedule = (ms: number) => {
      const at = Date.now() + ms;
      // A throttle, not a debounce: steady spam must still flush every FLUSH_MS.
      if (timer.current && due.current <= at) return;
      if (timer.current) clearTimeout(timer.current);
      due.current = at;
      timer.current = setTimeout(flush, ms);
    };
    const flush = () => {
      timer.current = null;
      const batch = inbox.current;
      inbox.current = [];
      const next = admit(live.current, batch, Date.now());
      live.current = next;
      setBubbles(next);
      // Keep ticking while bubbles are alive so expired ones leave the DOM.
      if (next.length > 0) schedule(700);
    };
    const off = subscribe((reaction) => {
      inbox.current.push(reaction);
      if (inbox.current.length > 400) inbox.current.splice(0, inbox.current.length - 400);
      schedule(FLUSH_MS);
    });
    return () => {
      off();
      if (timer.current) clearTimeout(timer.current);
    };
  }, [subscribe]);

  const colourOf = (id: string) => participants.find((p) => p.id === id)?.colour ?? "#ffffff";
  return (
    <div
      className={`reaction-lane ${className ?? ""}`}
      data-testid="reaction-lane"
      aria-hidden="true"
      data-count={bubbles.length}
    >
      <p className="hint">
        <span className="emoji block text-[1.8em] opacity-60">👏</span>
        Cheer from your phone
      </p>
      {bubbles.map((b) => (
        <span
          key={b.id}
          className="reaction-bubble"
          data-testid="reaction-bubble"
          data-emoji={b.emoji}
          style={
            {
              "--x": b.x.toFixed(3),
              "--sway": `${((b.x * 7919) % 1) * 1.2 - 0.6}em`,
              "--who": colourOf(b.participantId),
              animationDuration: `calc(var(--reaction-rise, 3.6s) * ${(0.9 + b.x * 0.2).toFixed(2)})`,
            } as CSSProperties
          }
        >
          <span className="glyph emoji">{b.emoji}</span>
          {b.count > 1 && <span className="count">×{b.count}</span>}
        </span>
      ))}
    </div>
  );
}
