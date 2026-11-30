import { describe, expect, it } from "vitest";
import type { QueueItem, QueueSpecial } from "@/lib/room/types";
import {
  CLOSING_CAROL,
  EVERYONE,
  finishedClosingCarol,
  missedClosingCarol,
  foldName,
  isClosingCarol,
  isEveryone,
  isReservedName,
  singerShown,
} from "./specials";
import { singerLabel } from "./midnight";

const item = (
  singerName: string,
  status: QueueItem["status"],
  special: QueueSpecial | null,
  participantId = "p-host",
) =>
  ({
    id: `${singerName}-${status}-${special}-${participantId}`,
    singerName,
    status,
    special,
    participantId,
  }) as QueueItem;

describe("carol round: the server's stamp decides", () => {
  it("everyone and closing_carol are everyone; the closing carol is only closing_carol", () => {
    expect(isEveryone(item(EVERYONE, "queued", "everyone"))).toBe(true);
    expect(isEveryone(item(CLOSING_CAROL, "queued", "closing_carol"))).toBe(true);
    expect(isEveryone(item("Nok (midnight)", "queued", "midnight"))).toBe(false);
    expect(isClosingCarol(item(CLOSING_CAROL, "queued", "closing_carol"))).toBe(true);
    expect(isClosingCarol(item(EVERYONE, "queued", "everyone"))).toBe(false);
  });

  it("a carol's singer reads Everyone; a guest's own 'Everyone…' song is just its name", () => {
    expect(singerShown(item(CLOSING_CAROL, "done", "closing_carol"))).toBe("Everyone");
    expect(singerShown(item("Carol round", "done", "everyone"))).toBe("Everyone");
    expect(singerShown(item("Nok", "done", null))).toBe("Nok");
    // The TV's running order and the phone's queue use singerLabel.
    expect(singerLabel(item(CLOSING_CAROL, "queued", "closing_carol"))).toBe("Everyone");
  });

  it("the night ends only after a closing carol that is done; not one failed, skipped, removed or waiting", () => {
    const carol = (status: QueueItem["status"]) => item(CLOSING_CAROL, status, "closing_carol");
    expect(finishedClosingCarol([carol("queued")])).toBeNull();
    expect(finishedClosingCarol([carol("playing")])).toBeNull();
    expect(finishedClosingCarol([carol("removed")])).toBeNull();
    expect(finishedClosingCarol([carol("failed")])).toBeNull();
    expect(finishedClosingCarol([carol("skipped")])).toBeNull();
    expect(finishedClosingCarol([item(EVERYONE, "done", "everyone")])).toBeNull();
    expect(finishedClosingCarol([item("Nok", "done", null), carol("done")])?.status).toBe("done");
  });

  it("a failed or skipped closing carol is 'missed' until another closing carol is waiting or playing", () => {
    const carol = (status: QueueItem["status"], id: string = status) => ({
      ...item(CLOSING_CAROL, status, "closing_carol"),
      id,
    });
    for (const status of ["failed", "skipped"] as const) {
      expect(missedClosingCarol({ queue: [], history: [carol(status)] })?.status).toBe(status);
      // The host picked another: it waits, then plays.
      expect(
        missedClosingCarol({ queue: [carol("queued", "c2")], history: [carol(status)] }),
      ).toBeNull();
      expect(
        missedClosingCarol({ queue: [carol("playing", "c2")], history: [carol(status)] }),
      ).toBeNull();
      // Ordinary songs after it don't hide the message.
      expect(
        missedClosingCarol({
          queue: [item("Nok", "queued", null)],
          history: [item("Ploy", "done", null), carol(status)],
        })?.status,
      ).toBe(status);
    }
    expect(missedClosingCarol({ queue: [], history: [carol("done")] })).toBeNull();
    expect(
      missedClosingCarol({ queue: [], history: [item(EVERYONE, "failed", "everyone")] }),
    ).toBeNull();
    // The newest one decides: a second carol that failed after a skipped one is still missed.
    expect(
      missedClosingCarol({ queue: [], history: [carol("failed", "c2"), carol("skipped", "c1")] })
        ?.id,
    ).toBe("c2");
  });
});

describe("a look-alike name without the stamp never counts (security)", () => {
  // Whoever queued it: a guest, the host, the TV. Only `special` makes a carol.
  for (const by of ["p-guest", "p-host", "p-tv"]) {
    it(`"Everyone, last song" queued by ${by} with special null doesn't end the night`, () => {
      const lookAlike = item(CLOSING_CAROL, "done", null, by);
      expect(isClosingCarol(lookAlike)).toBe(false);
      expect(isEveryone(lookAlike)).toBe(false);
      expect(finishedClosingCarol([lookAlike])).toBeNull();
    });

    it(`"Everyone" queued by ${by} with special null isn't shown as Everyone sings`, () => {
      expect(isEveryone(item(EVERYONE, "playing", null, by))).toBe(false);
      expect(isEveryone(item("  everyone ", "playing", null, by))).toBe(false);
    });
  }

  it("the real closing carol still ends it, next to a look-alike", () => {
    const real = item(CLOSING_CAROL, "done", "closing_carol");
    expect(finishedClosingCarol([item(CLOSING_CAROL, "done", null, "p-guest"), real])).toBe(real);
  });
});

describe("reserved names (guests can't take them)", () => {
  it.each([
    "Everyone",
    "everyone",
    "  EVERYONE  ",
    "Évéryone",
    "Everyone, last song",
    "everyone!",
    "everyone sings",
    "Nok (midnight)",
    "nok ( MIDNIGHT )",
    "Ｅｖｅｒｙｏｎｅ", // full-width letters fold too
  ])("%s is reserved", (name) => {
    expect(isReservedName(name)).toBe(true);
  });

  it.each(["Everyoneelse", "Nok", "Midnight Rider", "Nok midnight", "Every one"])(
    "%s is fine",
    (name) => {
      expect(isReservedName(name)).toBe(false);
    },
  );

  it("folds accents, case and whitespace", () => {
    expect(foldName("  Évé́ryone \t Ünder ")).toBe("everyone under");
  });
});
