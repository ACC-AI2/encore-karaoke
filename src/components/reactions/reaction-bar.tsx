"use client";

import { useEffect, useRef, useState } from "react";
import { errorMessage, toRoomError } from "@/lib/room/errors";
import {
  REACTION_EMOJI,
  type ReactionEmoji,
  type RoomActions,
  type RoomSnapshot,
} from "@/lib/room/types";
import type { ShowFlash } from "../phone/use-flash";
import { cx } from "../ui";
import { REACTION_LABELS } from "./model";

/** Reactions are refused in the lobby and an ended room; they make sense while a song is on. */
export function reactionsOpen(snapshot: RoomSnapshot): boolean {
  return snapshot.room.status === "open" && snapshot.room.currentItemId !== null;
}

type Pop = { id: number; emoji: ReactionEmoji; slot: number };
const POP_MS = 750;
const DIM_MS = 900;

/**
 * Six big emoji buttons that send a reaction to the TV. Each tap answers at
 * once (the emoji pops up from the button) before the server does. Going over
 * the rate limit only dims the bar for a moment: no message, it's not a
 * mistake worth a word. Other failures use the flash.
 */
export function ReactionBar({
  actions,
  show,
  variant,
}: {
  actions: Pick<RoomActions, "react">;
  show: ShowFlash;
  /** dock: the phone's bottom bar. band: a row on wide screens. */
  variant: "dock" | "band";
}) {
  const [pops, setPops] = useState<Pop[]>([]);
  const [dimmed, setDimmed] = useState(false);
  const seq = useRef(0);
  const timers = useRef(new Set<ReturnType<typeof setTimeout>>());
  useEffect(() => {
    const pending = timers.current;
    return () => {
      for (const t of pending) clearTimeout(t);
      pending.clear();
    };
  }, []);
  const later = (fn: () => void, ms: number) => {
    const t = setTimeout(() => {
      timers.current.delete(t);
      fn();
    }, ms);
    timers.current.add(t);
  };
  const dimUntil = useRef(0);

  function send(emoji: ReactionEmoji, slot: number) {
    const id = ++seq.current;
    setPops((list) => [...list.slice(-7), { id, emoji, slot }]);
    later(() => setPops((list) => list.filter((p) => p.id !== id)), POP_MS);
    if (typeof navigator !== "undefined" && "vibrate" in navigator) navigator.vibrate(8);
    actions.react(emoji).catch((error) => {
      if (toRoomError(error).code === "too_fast") {
        setDimmed(true);
        dimUntil.current = Date.now() + DIM_MS;
        later(() => {
          if (Date.now() >= dimUntil.current) setDimmed(false);
        }, DIM_MS);
        return;
      }
      show(errorMessage(error), "error");
    });
  }

  const band = variant === "band";
  return (
    <div
      role="group"
      aria-label="Send a reaction to the TV"
      data-testid="reaction-bar"
      data-dimmed={dimmed || undefined}
      className={cx(
        "reaction-bar relative flex transition-opacity duration-300",
        band ? "gap-2" : "gap-1.5",
        dimmed && "opacity-45",
      )}
    >
      {REACTION_EMOJI.map((emoji, slot) => (
        <button
          key={emoji}
          type="button"
          onClick={() => send(emoji, slot)}
          aria-label={REACTION_LABELS[emoji]}
          title={REACTION_LABELS[emoji]}
          data-testid="react"
          data-emoji={emoji}
          className={cx(
            "reaction-key relative grid place-items-center rounded-xl border border-line/70 bg-raised/70 leading-none select-none",
            band ? "size-12 text-[1.6rem]" : "min-h-14 flex-1 text-[1.9rem]",
          )}
        >
          <span aria-hidden="true" className="emoji">
            {emoji}
          </span>
          {pops
            .filter((p) => p.slot === slot)
            .map((p) => (
              <span key={p.id} aria-hidden="true" className="reaction-pop emoji">
                {p.emoji}
              </span>
            ))}
        </button>
      ))}
    </div>
  );
}

/** True while a text field has focus (the on-screen keyboard is likely up). */
export function useTyping(): boolean {
  const [typing, setTyping] = useState(false);
  useEffect(() => {
    const isField = (el: EventTarget | null) =>
      el instanceof HTMLElement &&
      (el.isContentEditable ||
        el instanceof HTMLTextAreaElement ||
        (el instanceof HTMLInputElement &&
          !["button", "checkbox", "radio", "range", "submit", "reset", "file", "color"].includes(
            el.type,
          )));
    const onIn = (e: FocusEvent) => setTyping(isField(e.target));
    const onOut = (e: FocusEvent) => setTyping(isField(e.relatedTarget));
    document.addEventListener("focusin", onIn);
    document.addEventListener("focusout", onOut);
    return () => {
      document.removeEventListener("focusin", onIn);
      document.removeEventListener("focusout", onOut);
    };
  }, []);
  return typing;
}
