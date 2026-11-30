"use client";

import { useState } from "react";
import type { Participant, RoomActions, RoomSnapshot } from "@/lib/room/types";
import { Avatar } from "../avatar";
import { Button, cx } from "../ui";
import type { ShowFlash } from "../phone/use-flash";
import { forgetHostKey } from "@/lib/room/device";
import { errorMessage, toRoomError } from "@/lib/room/errors";
import { useAct } from "./controls";

/** Songs waiting for this person: their own, any queued for them, and any under their name. */
export function waitingFor(snapshot: RoomSnapshot, p: Participant): number {
  const name = p.displayName.trim().toLowerCase();
  return snapshot.queue.filter(
    (i) =>
      i.status === "queued" &&
      (i.singerParticipantId === p.id ||
        (p.role === "guest" && i.participantId === p.id) ||
        (i.singerParticipantId === null && i.singerName.trim().toLowerCase() === name)),
  ).length;
}

/**
 * Waiting songs that go when this host is removed (the server's rule): the ones they
 * queued, for anyone, and the ones queued for them.
 */
export function goingWithHost(snapshot: RoomSnapshot, p: Participant): number {
  return snapshot.queue.filter(
    (i) => i.status === "queued" && (i.participantId === p.id || i.singerParticipantId === p.id),
  ).length;
}

const songs = (n: number) => `${n} waiting ${n === 1 ? "song" : "songs"}`;

const ROLE_LABEL = { tv: "TV", host: "Host", guest: null } as const;

/** What to say when the only host tries to step down (the server refuses: not_allowed). */
export const LAST_HOST_TEXT = "The last host can't step down. The TV can re-issue the host code.";

type Confirming = { id: string; kind: "remove" | "demote" } | null;

/**
 * Everyone in the room, with how many songs they have waiting. The host can
 * queue a song for someone, or remove a guest (asked first, in place): their
 * waiting songs go too and that phone can't rejoin.
 *
 * Host powers (the server's rules): only the TV takes another host's powers
 * away or removes a host from the party (hosts never remove hosts); a host can
 * stop being a host themselves, unless they are the last one. The TV's controls are the host console opened on the TV's own device
 * ("Host from this device"), where this panel runs as the TV. Either way the
 * server changes the host code, so the old host QR and link stop working; the
 * TV page fetches the new one itself (Room.hostKeyRotatedAt).
 */
export function PeoplePanel({
  snapshot,
  actions,
  show,
  onAddFor,
}: {
  snapshot: RoomSnapshot;
  actions: RoomActions;
  show: ShowFlash;
  /** "Add a song for Nok": hands the name to the add pane. */
  onAddFor?: (name: string) => void;
}) {
  const { busy, act } = useAct(show);
  const [confirming, setConfirming] = useState<Confirming>(null);
  const [refusal, setRefusal] = useState<string | null>(null);
  const [demoting, setDemoting] = useState<string | null>(null);
  const people = snapshot.participants.filter((p) => p.role !== "tv");
  const tv = snapshot.participants.find((p) => p.role === "tv");
  const isTv = snapshot.me.role === "tv";
  const code = snapshot.room.code;
  const working = busy !== null || demoting !== null;

  async function demote(p: Participant) {
    const self = p.id === snapshot.me.id;
    setDemoting(p.id);
    setRefusal(null);
    try {
      await actions.demoteHost(p.id);
    } catch (error) {
      const e = toRoomError(error);
      if (e.code === "not_allowed" && self) setRefusal(LAST_HOST_TEXT);
      else show(errorMessage(e), "error");
      setDemoting(null);
      return;
    }
    setConfirming(null);
    setDemoting(null);
    if (self) {
      // This device is a guest now, and the key it had is dead.
      forgetHostKey(code);
      show("You're a guest now. The old host QR and link no longer work.");
    } else {
      show(`${p.displayName} isn't a host any more. The TV's host QR has a new code.`);
    }
  }

  return (
    <section aria-labelledby="h-people" data-testid="people">
      <h2 id="h-people" className="text-lg font-bold">
        People <span className="font-normal text-muted">({people.length})</span>
      </h2>
      {!tv && <p className="text-muted">No TV is connected to this room.</p>}
      <ul className="mt-1 divide-y divide-line/60">
        {people.map((p) => {
          const me = p.id === snapshot.me.id;
          const waiting = waitingFor(snapshot, p);
          const role = ROLE_LABEL[p.role];
          const open = confirming?.id === p.id ? confirming.kind : null;
          // The TV takes another host's powers away; a host steps down themselves.
          const demotable = p.role === "host" && (me ? snapshot.me.role === "host" : isTv);
          // Hosts and the TV remove guests; only the TV removes a host.
          const removable = p.role === "guest" || (p.role === "host" && isTv && !me);
          const removingHost = p.role === "host";
          const rowActions = !open && ((onAddFor && !me) || (onAddFor && removable) || demotable);
          return (
            <li
              key={p.id}
              className="flex flex-col gap-2 py-2.5"
              data-testid="person"
              data-participant-id={p.id}
              data-role={p.role}
            >
              <div className="flex items-center gap-3">
                <Avatar avatar={p.avatar} colour={p.colour} size="md" />
                <div className="min-w-0 flex-1">
                  <p className="flex items-center gap-2">
                    <span className="truncate font-bold">{p.displayName}</span>
                    {me && <span className="shrink-0 text-muted">(you)</span>}
                    {role && (
                      <span className="shrink-0 rounded-full bg-raised px-2 py-0.5 text-sm font-bold">
                        {role}
                      </span>
                    )}
                  </p>
                  <p className="text-sm text-muted" data-testid="person-waiting">
                    {waiting === 0
                      ? "No songs waiting"
                      : `${waiting} ${waiting === 1 ? "song" : "songs"} waiting`}
                  </p>
                </div>
                {!open && !onAddFor && removable && (
                  <Button
                    variant="quiet"
                    className="shrink-0"
                    onClick={() => setConfirming({ id: p.id, kind: "remove" })}
                    aria-label={`Remove ${p.displayName} from the party`}
                  >
                    Remove
                  </Button>
                )}
              </div>
              {rowActions && (
                <div className="flex flex-wrap gap-2 pl-14">
                  {onAddFor && !me && (
                    <Button
                      variant="secondary"
                      onClick={() => onAddFor(p.displayName)}
                      aria-label={`Add a song for ${p.displayName}`}
                    >
                      Add a song
                    </Button>
                  )}
                  {onAddFor && removable && (
                    <Button
                      variant="quiet"
                      onClick={() => setConfirming({ id: p.id, kind: "remove" })}
                      aria-label={`Remove ${p.displayName} from the party`}
                    >
                      Remove
                    </Button>
                  )}
                  {demotable && (
                    <Button
                      variant="quiet"
                      onClick={() => {
                        setRefusal(null);
                        setConfirming({ id: p.id, kind: "demote" });
                      }}
                      aria-label={
                        me ? "Stop being a host" : `Remove host powers from ${p.displayName}`
                      }
                      data-testid="demote-host"
                    >
                      {me ? "Stop being a host" : "Remove host powers"}
                    </Button>
                  )}
                </div>
              )}
              {open === "remove" && (
                <div
                  className="flex flex-col gap-2 rounded-xl border-2 border-danger p-3"
                  role="group"
                  aria-label={`Confirm removing ${p.displayName}`}
                >
                  <p className="font-bold">Remove {p.displayName} from the party?</p>
                  <p className={cx("text-muted")}>
                    {removingHost
                      ? `${
                          goingWithHost(snapshot, p) > 0
                            ? `The ${songs(goingWithHost(snapshot, p))} they queued or that were queued for them go too, and their phone can’t rejoin tonight.`
                            : "Their phone can’t rejoin tonight."
                        } The host code changes too, so the old host QR and link stop working.`
                      : waiting > 0
                        ? `Their ${waiting === 1 ? "waiting song goes" : `${waiting} waiting songs go`} too, and their phone can’t rejoin tonight.`
                        : "Their phone can’t rejoin tonight."}
                  </p>
                  <div className="grid grid-cols-2 gap-2">
                    <Button
                      variant="danger"
                      busy={busy === p.id}
                      disabled={working}
                      onClick={async () => {
                        const ok = await act(
                          p.id,
                          () => actions.removeParticipant(p.id),
                          removingHost
                            ? `Removed ${p.displayName} from the party. The TV's host QR has a new code.`
                            : `Removed ${p.displayName} from the party.`,
                        );
                        if (ok) setConfirming(null);
                      }}
                    >
                      Yes, remove
                    </Button>
                    <Button variant="secondary" onClick={() => setConfirming(null)}>
                      Keep {p.displayName.length > 12 ? "them" : p.displayName}
                    </Button>
                  </div>
                </div>
              )}
              {open === "demote" && (
                <div
                  className="flex flex-col gap-2 rounded-xl border-2 border-danger p-3"
                  role="group"
                  aria-label={
                    me
                      ? "Confirm you stop being a host"
                      : `Confirm removing ${p.displayName}'s host powers`
                  }
                  data-testid="demote-confirm"
                >
                  <p className="font-bold">
                    {me ? "Stop being a host?" : `Take ${p.displayName}’s host powers away?`}
                  </p>
                  <p className="text-muted">
                    {me
                      ? "This device becomes a guest's: no more host controls here."
                      : `${p.displayName} stays in the party as a guest.`}{" "}
                    The host code changes too, so the old host QR and link stop working.
                  </p>
                  {refusal && (
                    <p role="alert" className="font-bold text-danger" data-testid="demote-refused">
                      {refusal}
                    </p>
                  )}
                  <div className="grid grid-cols-2 gap-2">
                    <Button
                      variant="danger"
                      busy={demoting === p.id}
                      disabled={working || refusal !== null}
                      onClick={() => demote(p)}
                    >
                      {me ? "Yes, stop hosting" : "Yes, remove powers"}
                    </Button>
                    <Button
                      variant="secondary"
                      onClick={() => {
                        setRefusal(null);
                        setConfirming(null);
                      }}
                    >
                      {me ? "Stay host" : "Keep them host"}
                    </Button>
                  </div>
                </div>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
