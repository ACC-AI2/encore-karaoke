"use client";

import { useId, useState } from "react";
import type { AddToQueueOptions, Participant, QueueItem, RoomSnapshot } from "@/lib/room/types";
import { nameProblem, SINGER_NAME_PROBLEMS } from "@/lib/room/names";
import { unmarkMidnightName } from "@/themes/midnight";
import { Avatar } from "../avatar";
import { Button, cx } from "../ui";

/** The name a host's adds go under; "" means the host. */
export function effectiveSinger(snapshot: RoomSnapshot, singer: string): string {
  return singer.trim() || snapshot.me.displayName;
}

const fold = (name: string) => name.trim().replace(/\s+/g, " ").toLowerCase();

/** The people a host can queue for by name: everyone in the room but the TV and the host. */
function others(snapshot: RoomSnapshot): Participant[] {
  return snapshot.participants.filter((p) => p.role !== "tv" && p.id !== snapshot.me.id);
}

/**
 * The one person in the room with this name, if exactly one has it. Two
 * guests called "Nok" can't be told apart by name, so neither is picked.
 */
export function participantNamed(snapshot: RoomSnapshot, name: string): Participant | undefined {
  const key = fold(name);
  if (!key) return undefined;
  const found = others(snapshot).filter((p) => fold(p.displayName) === key);
  return found.length === 1 ? found[0] : undefined;
}

/**
 * Options for addToQueue, and the name the song goes under: none when the
 * singer is the host. Someone in the room is queued by participant (their
 * phone gets "you're up next" and can remove it); any other name is typed
 * text ("Grandma", who has no phone).
 */
export function singerOption(
  snapshot: RoomSnapshot,
  singer: string,
): { options: AddToQueueOptions; name: string } | undefined {
  const name = singer.trim();
  if (!name || fold(name) === fold(snapshot.me.displayName)) return undefined;
  const person = participantNamed(snapshot, name);
  if (person) return { options: { singerParticipantId: person.id }, name: person.displayName };
  return { options: { singerName: name.slice(0, 30) }, name: name.slice(0, 30) };
}

/**
 * The participant who sang `item`, while they are in the room: the one it was
 * queued for, or the device that added it when it went under that device's
 * own name (a guest's song). Not the host who typed "Grandma".
 */
export function singerParticipant(
  snapshot: Pick<RoomSnapshot, "participants">,
  item: Pick<QueueItem, "singerName" | "participantId" | "singerParticipantId">,
): Participant | undefined {
  if (item.singerParticipantId)
    return snapshot.participants.find((p) => p.id === item.singerParticipantId);
  const adder = snapshot.participants.find((p) => p.id === item.participantId);
  return adder && fold(adder.displayName) === fold(unmarkMidnightName(item.singerName))
    ? adder
    : undefined;
}

/**
 * The options that queue a song again for the same singer as `item`: the same
 * participant while they are still in the room, else the same name. None when
 * it was the host's own.
 */
export function sameSingerOptions(
  snapshot: RoomSnapshot,
  item: Pick<QueueItem, "singerName" | "participantId" | "singerParticipantId">,
): AddToQueueOptions | undefined {
  const person = singerParticipant(snapshot, item);
  if (person && person.id !== snapshot.me.id) {
    // Their name, unless it went under another spelling (a midnight mark): keep that.
    return fold(item.singerName) === fold(person.displayName)
      ? { singerParticipantId: person.id }
      : { singerParticipantId: person.id, singerName: item.singerName };
  }
  if (fold(item.singerName) === fold(snapshot.me.displayName)) return undefined;
  return { singerName: item.singerName };
}

/**
 * Host only: who the next songs are for. Defaults to the host; suggests the
 * people in the room, and takes any name ("Grandma", who has no phone).
 * Collapsed to one line on the phone until the host asks for it.
 */
export function SingerPicker({
  snapshot,
  value,
  onChange,
  alwaysOpen,
}: {
  snapshot: RoomSnapshot;
  value: string;
  onChange: (name: string) => void;
  alwaysOpen?: boolean;
}) {
  const ids = useId();
  const [open, setOpen] = useState(false);
  const shown = alwaysOpen || open || value.trim() !== "";
  const people = others(snapshot);
  const forSomeone = value.trim() !== "";
  const person = participantNamed(snapshot, value);
  // The host may use the carol and midnight names; hidden characters never pass.
  const problem = forSomeone ? nameProblem(value, { reservedOk: true }) : null;

  if (!shown) {
    return (
      <p className="flex flex-wrap items-center gap-x-3 text-muted" data-testid="singer-picker">
        <span>
          Songs you add are for <span className="font-bold text-ink">you</span>.
        </span>
        <button
          type="button"
          onClick={() => setOpen(true)}
          className="min-h-11 font-bold text-ink underline decoration-2 underline-offset-4"
        >
          Add for someone else
        </button>
      </p>
    );
  }

  return (
    <div
      className={cx(
        "flex flex-col gap-2 rounded-xl border-2 p-3",
        forSomeone ? "border-spotlight bg-surface" : "border-line/70",
      )}
      data-testid="singer-picker"
    >
      <label htmlFor={`${ids}-singer`} className="font-bold">
        Singer
      </label>
      <div className="flex gap-2">
        <input
          id={`${ids}-singer`}
          value={value}
          onChange={(e) => onChange(e.target.value.slice(0, 30))}
          list={`${ids}-people`}
          autoComplete="off"
          autoCapitalize="words"
          maxLength={30}
          placeholder={`${snapshot.me.displayName} (you)`}
          aria-describedby={`${ids}-hint`}
          aria-invalid={problem ? true : undefined}
          className="min-h-11 w-0 flex-1 rounded-xl border-2 border-line bg-bg px-3 font-bold placeholder:font-normal placeholder:text-muted/80"
        />
        {forSomeone && (
          <Button variant="secondary" onClick={() => onChange("")}>
            Back to me
          </Button>
        )}
      </div>
      <datalist id={`${ids}-people`}>
        {people.map((p) => (
          <option key={p.id} value={p.displayName} />
        ))}
      </datalist>
      {people.length > 0 && (
        <div className="flex flex-wrap gap-2" role="group" aria-label="People in the room">
          {people.slice(0, 12).map((p) => {
            const picked = value.trim().toLowerCase() === p.displayName.trim().toLowerCase();
            return (
              <button
                key={p.id}
                type="button"
                aria-pressed={picked}
                onClick={() => onChange(picked ? "" : p.displayName)}
                className={cx(
                  "inline-flex min-h-11 max-w-full items-center gap-2 rounded-full border-2 py-1 pr-3 pl-1 font-bold",
                  picked ? "border-spotlight bg-raised" : "border-line bg-surface",
                )}
              >
                <Avatar avatar={p.avatar} colour={p.colour} size="sm" />
                <span className="truncate">{p.displayName}</span>
              </button>
            );
          })}
        </div>
      )}
      <p
        id={`${ids}-hint`}
        className={cx("text-sm", problem ? "font-bold text-danger" : "text-muted")}
        aria-live="polite"
        data-testid="singer-hint"
      >
        {problem
          ? SINGER_NAME_PROBLEMS[problem]
          : person
            ? `Songs you add now go under ${person.displayName}. Their phone tells them when it's their turn.`
            : forSomeone
              ? `Songs you add now go under ${value.trim()}.`
              : "Leave it empty to sing yourself, or type any name, like Grandma."}
      </p>
    </div>
  );
}
