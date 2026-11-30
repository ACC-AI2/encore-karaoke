import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { Participant, QueueItem, RoomSnapshot } from "@/lib/room/types";
import {
  SingerPicker,
  participantNamed,
  sameSingerOptions,
  singerOption,
  singerParticipant,
} from "./singer-picker";

const person = (id: string, displayName: string, role: Participant["role"] = "guest") =>
  ({
    id,
    displayName,
    role,
    avatar: "mic",
    colour: "#ffffff",
    roomId: "r",
    userId: id,
  }) as Participant;

const host = person("host", "Ploy", "host");
const nok = person("nok", "Nok");
const tv = person("tv", "TV", "tv");

function snap(participants: Participant[] = [host, nok, tv]): RoomSnapshot {
  return {
    room: { code: "ABCD" },
    me: host,
    participants,
    queue: [],
    history: [],
  } as unknown as RoomSnapshot;
}

const item = (over: Partial<QueueItem>) =>
  ({ participantId: "host", singerParticipantId: null, singerName: "Ploy", ...over }) as QueueItem;

describe("singerOption", () => {
  it("is nothing for the host's own songs", () => {
    expect(singerOption(snap(), "")).toBeUndefined();
    expect(singerOption(snap(), " ploy ")).toBeUndefined();
  });

  it("queues for the participant when the name is someone in the room", () => {
    expect(singerOption(snap(), "nok")).toEqual({
      options: { singerParticipantId: "nok" },
      name: "Nok",
    });
  });

  it("keeps a typed name for someone without a phone", () => {
    expect(singerOption(snap(), "Grandma")).toEqual({
      options: { singerName: "Grandma" },
      name: "Grandma",
    });
  });

  it("falls back to the name when two people share it, and never picks the TV", () => {
    const twoNoks = snap([host, nok, person("nok2", "NOK"), tv]);
    expect(singerOption(twoNoks, "Nok")?.options).toEqual({ singerName: "Nok" });
    expect(participantNamed(snap(), "TV")).toBeUndefined();
  });
});

describe("singerParticipant and sameSingerOptions (queue again for the same singer)", () => {
  it("finds the participant it was queued for, or a guest's own song", () => {
    expect(
      singerParticipant(snap(), item({ singerParticipantId: "nok", singerName: "Nok" }))?.id,
    ).toBe("nok");
    expect(singerParticipant(snap(), item({ participantId: "nok", singerName: "Nok" }))?.id).toBe(
      "nok",
    );
    expect(
      singerParticipant(snap(), item({ participantId: "nok", singerName: "Nok (midnight)" }))?.id,
    ).toBe("nok");
  });

  it("isn't the host who typed somebody else's name", () => {
    expect(singerParticipant(snap(), item({ singerName: "Grandma" }))).toBeUndefined();
  });

  it("queues again for the participant while they're here, else under the name", () => {
    expect(
      sameSingerOptions(snap(), item({ singerParticipantId: "nok", singerName: "Nok" })),
    ).toEqual({
      singerParticipantId: "nok",
    });
    expect(sameSingerOptions(snap(), item({ participantId: "nok", singerName: "Nok" }))).toEqual({
      singerParticipantId: "nok",
    });
    // Nok has left: the name is all there is.
    expect(
      sameSingerOptions(snap([host, tv]), item({ singerParticipantId: "nok", singerName: "Nok" })),
    ).toEqual({ singerName: "Nok" });
    expect(sameSingerOptions(snap(), item({ singerName: "Grandma" }))).toEqual({
      singerName: "Grandma",
    });
    expect(sameSingerOptions(snap(), item({ singerName: "Ploy" }))).toBeUndefined();
  });
});

describe("SingerPicker", () => {
  it("says a participant's phone will be told", () => {
    render(<SingerPicker snapshot={snap()} value="Nok" onChange={() => {}} />);
    expect(screen.getByTestId("singer-hint")).toHaveTextContent(
      "Songs you add now go under Nok. Their phone tells them when it's their turn.",
    );
  });

  it("explains a hidden character instead of a generic refusal", () => {
    const zwsp = String.fromCharCode(0x200b);
    render(<SingerPicker snapshot={snap()} value={`Gran${zwsp}dma`} onChange={() => {}} />);
    expect(screen.getByTestId("singer-hint")).toHaveTextContent(/hidden character/);
    expect(screen.getByLabelText("Singer")).toHaveAttribute("aria-invalid", "true");
  });
});
