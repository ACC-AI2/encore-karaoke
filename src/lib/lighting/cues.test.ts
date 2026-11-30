// @vitest-environment node
import { describe, expect, it } from "vitest";
import { getTheme } from "@/themes";
import {
  APPLAUSE_MS,
  decideCues,
  SCORE_GRACE_MS,
  singerColour,
  type Cue,
  type CueState,
} from "./cues";
import { item, playing, ROOM_ID, snap } from "./testing/fixtures";
import type { LightingSnapshot } from "./types";

const xmas = getTheme("christmas");
const newYear = getTheme("new-year");
const OPTS = { interstitialMs: 8000 };
const T0 = new Date(2026, 11, 24, 20, 0, 0).getTime();

/** Feed snapshots and ticks through decideCues; collect every cue with its time. */
function run(
  steps: { at: number; snap?: LightingSnapshot | null }[],
  theme = xmas,
  initial: CueState | null = null,
  until?: number,
) {
  let state = initial;
  let current: LightingSnapshot | null = null;
  let wake: number | null = null;
  const out: { at: number; cue: Cue }[] = [];
  const decide = (now: number, s: LightingSnapshot | null) => {
    const d = decideCues(state, s, theme, now, OPTS);
    state = d.state;
    wake = d.wakeAt;
    for (const cue of d.cues) out.push({ at: now, cue });
  };
  const end = until ?? (steps.at(-1)?.at ?? T0) + 60_000;
  let i = 0;
  let now = steps[0]?.at ?? T0;
  while (now <= end) {
    if (i < steps.length && steps[i].at <= now) {
      const st = steps[i++];
      if (st.snap !== undefined) current = st.snap;
      decide(st.at, current);
    } else if (wake !== null && wake <= now) decide(now, current);
    const nexts = [steps[i]?.at, wake ?? undefined].filter((t): t is number => t !== undefined);
    if (nexts.length === 0) break;
    now = Math.max(now + 1, Math.min(...nexts));
  }
  return { cues: out, state: state as CueState | null };
}

const kinds = (cues: { cue: Cue }[]) => cues.map((c) => c.cue.kind);

describe("decideCues", () => {
  it("lobby: nothing; host starts the party: room_open", () => {
    const { cues } = run([
      { at: T0, snap: snap({ status: "lobby" }) },
      { at: T0 + 5000, snap: snap({ status: "lobby" }) },
      { at: T0 + 9000, snap: snap({ status: "open" }) },
    ]);
    expect(cues).toEqual([{ at: T0 + 9000, cue: { kind: "room_open" } }]);
  });

  it("a song: singer_up at once, song_playing after the interstitial", () => {
    const open = snap();
    const { cues } = run([
      { at: T0, snap: snap({ status: "lobby" }) },
      { at: T0 + 1000, snap: open },
      { at: T0 + 2000, snap: playing("a", T0 + 2000) },
    ]);
    expect(cues.map((c) => [c.at - T0, c.cue.kind])).toEqual([
      [1000, "room_open"],
      [2000, "singer_up"],
      [10_000, "song_playing"],
    ]);
    expect(cues[1].cue).toEqual({
      kind: "singer_up",
      itemId: "a",
      singerName: "Anna",
      singerColour: "#FF7AA2",
    });
  });

  it("song ends: applause (with the score) after the grace, then the next singer, then playing", () => {
    const a = playing("a", T0);
    const next = snap({ currentItemId: "b", playback: "playing" }, [
      item("b", {
        status: "playing",
        startedAt: T0 + 200_000,
        participantId: "p-host",
        singerName: "Grandma",
      }),
      item("a", { status: "done", startedAt: T0, crowdScore: 4.5, ratingCount: 6 }),
    ]);
    const { cues } = run(
      [
        { at: T0 - 1000, snap: snap({ status: "lobby" }) },
        { at: T0, snap: a },
        { at: T0 + 200_000, snap: next },
      ],
      xmas,
    );
    const after = cues.filter((c) => c.at >= T0 + 200_000);
    expect(after.map((c) => [c.at - T0 - 200_000, c.cue.kind])).toEqual([
      [SCORE_GRACE_MS, "song_ends"],
      [SCORE_GRACE_MS + APPLAUSE_MS, "singer_up"],
      [8000, "song_playing"],
    ]);
    expect(after[0].cue).toEqual({ kind: "song_ends", itemId: "a", score: 4.5, ratingCount: 6 });
    // A name the host typed (no singer participant): the theme palette, not the host's colour.
    expect(after[1].cue).toMatchObject({
      kind: "singer_up",
      singerName: "Grandma",
      singerColour: null,
    });
  });

  it("a vote cast during the grace counts", () => {
    const ended = (score: number | null) =>
      snap({}, [
        item("a", { status: "done", startedAt: T0, crowdScore: score, ratingCount: score ? 3 : 0 }),
      ]);
    const { cues } = run([
      { at: T0 - 1, snap: snap({ status: "lobby" }) },
      { at: T0, snap: playing("a", T0 - 100_000) },
      { at: T0 + 1000, snap: ended(null) },
      { at: T0 + 2000, snap: ended(3.7) },
    ]);
    expect(cues.find((c) => c.cue.kind === "song_ends")?.cue).toMatchObject({ score: 3.7 });
  });

  it("a skipped song gets no applause; the queue running dry after a skip goes idle", () => {
    const { cues } = run([
      { at: T0 - 1, snap: snap({ status: "lobby" }) },
      { at: T0, snap: playing("a", T0 - 100_000) },
      { at: T0 + 1000, snap: snap({}, [item("a", { status: "skipped" })]) },
    ]);
    expect(kinds(cues)).toEqual(["room_open", "singer_up", "idle"]);
  });

  it("room ends: house lights with restore, once", () => {
    const { cues } = run([
      { at: T0 - 1, snap: snap({ status: "lobby" }) },
      { at: T0, snap: snap() },
      { at: T0 + 1000, snap: snap({ status: "ended" }) },
      { at: T0 + 2000, snap: snap({ status: "ended" }) },
      { at: T0 + 3000, snap: null },
    ]);
    expect(kinds(cues)).toEqual(["room_open", "house_lights"]);
    expect(cues[1].cue).toEqual({ kind: "house_lights", restore: true });
  });

  it("the followed room disappearing while open is the night ending", () => {
    const { cues } = run([
      { at: T0 - 1, snap: snap({ status: "lobby" }) },
      { at: T0, snap: snap() },
      { at: T0 + 1000, snap: null },
    ]);
    expect(kinds(cues)).toEqual(["room_open", "house_lights"]);
  });

  it("restart mid-song: one resume with the look of the moment, no applause, no singer_up", () => {
    const mid = playing("a", T0 - 60_000);
    expect(decideCues(null, mid, xmas, T0, OPTS).cues).toEqual([
      { kind: "resume", look: "song_playing", singerColour: null },
    ]);
    const intro = playing("a", T0 - 2000);
    const d = decideCues(null, intro, xmas, T0, OPTS);
    expect(d.cues).toEqual([{ kind: "resume", look: "singer_up", singerColour: "#FF7AA2" }]);
    // ...and song_playing follows when the interstitial ends.
    expect(d.wakeAt).toBe(T0 + 6000);
    expect(decideCues(d.state, intro, xmas, T0 + 6000, OPTS).cues).toEqual([
      { kind: "song_playing", itemId: "a" },
    ]);
    expect(decideCues(null, snap(), xmas, T0, OPTS).cues).toEqual([
      { kind: "resume", look: "room_open", singerColour: null },
    ]);
    expect(decideCues(null, snap({ status: "lobby" }), xmas, T0, OPTS).cues).toEqual([]);
  });

  it("switching to another open room: room_open for it", () => {
    const first = decideCues(null, snap(), xmas, T0, OPTS).state;
    const other = snap({}, [], "22222222-2222-4222-8222-222222222222");
    expect(decideCues(first, other, xmas, T0 + 1000, OPTS).cues).toEqual([{ kind: "room_open" }]);
    expect(first?.roomId).toBe(ROOM_ID);
  });

  it("a theme change mid-party re-applies the look", () => {
    const s0 = decideCues(null, snap(), xmas, T0, OPTS).state;
    const d = decideCues(s0, snap({ themeId: "new-year" }), newYear, T0 + 1000, OPTS);
    expect(d.cues).toEqual([{ kind: "resume", look: "room_open", singerColour: null }]);
  });

  it("is idempotent: the same snapshot twice plays nothing new", () => {
    const s = playing("a", T0);
    const d1 = decideCues(decideCues(null, snap(), xmas, T0 - 1, OPTS).state, s, xmas, T0, OPTS);
    const d2 = decideCues(d1.state, s, xmas, T0 + 10, OPTS);
    expect(kinds(d1.cues.map((cue) => ({ cue })))).toEqual(["singer_up"]);
    expect(d2.cues).toEqual([]);
  });

  describe("New Year", () => {
    const midnight = new Date(2027, 0, 1, 0, 0, 0).getTime();

    it("pulses each of the last 10 seconds, bursts at midnight, then takes the night's look back", () => {
      const open = snap({ themeId: "new-year" });
      const { cues } = run(
        [{ at: midnight - 60_000, snap: open }],
        newYear,
        decideCues(null, open, newYear, midnight - 70_000, OPTS).state,
        midnight + 40_000,
      );
      const timed = cues.map((c) => [Math.round((c.at - midnight) / 1000), c.cue]);
      expect(timed).toEqual([
        ...Array.from({ length: 10 }, (_, k) => [
          -10 + k,
          { kind: "countdown", secondsLeft: 10 - k, first: k === 0 },
        ]),
        [0, { kind: "midnight" }],
        [30, { kind: "resume", look: "room_open", singerColour: null }],
      ]);
    });

    it("no countdown for a theme whose countdown light is off", () => {
      const open = snap();
      const { cues } = run(
        [{ at: midnight - 60_000, snap: open }],
        xmas,
        decideCues(null, open, xmas, midnight - 70_000, OPTS).state,
        midnight + 40_000,
      );
      expect(cues).toEqual([]);
    });

    it("song cues wait until the midnight moment is over", () => {
      const open = snap({ themeId: "new-year" });
      const s0 = decideCues(null, open, newYear, midnight - 70_000, OPTS).state;
      const { cues } = run(
        [
          { at: midnight - 60_000, snap: open },
          { at: midnight - 5000, snap: playing("m", midnight - 5000) },
        ],
        newYear,
        s0,
        midnight + 40_000,
      );
      const order = cues.map((c) => c.cue.kind);
      expect(order.indexOf("singer_up")).toBeGreaterThan(order.indexOf("midnight"));
      expect(cues.find((c) => c.cue.kind === "singer_up")!.at).toBeGreaterThanOrEqual(
        midnight + 30_000,
      );
    });
  });

  describe("the singer's colour (migration 0015)", () => {
    const at = (over: Partial<LightingSnapshot["items"][number]>) => {
      const s = playing("a", T0, over);
      return singerColour(s, s.items[0]);
    };

    it("the singer participant's colour when the host queued it for someone in the room", () => {
      // Sam (host) added it for Anna.
      expect(
        at({ participantId: "p-host", singerName: "Anna", singerParticipantId: "p-anna" }),
      ).toBe("#FF7AA2");
    });

    it("otherwise the adder's, only when they sing their own song (also before 0015)", () => {
      expect(at({ participantId: "p-anna", singerName: "Anna" })).toBe("#FF7AA2");
      expect(at({ participantId: "p-anna", singerName: " anna " })).toBe("#FF7AA2");
      expect(at({ participantId: "p-host", singerName: "Sam" })).toBe("#7DF9E0");
      // A name the host typed for someone without a phone: the theme palette, not the host's.
      expect(at({ participantId: "p-host", singerName: "Grandma" })).toBeNull();
      // The singer left the room: no colour to read, so the theme's.
      expect(at({ participantId: "p-host", singerParticipantId: "p-gone" })).toBeNull();
    });

    it("an everyone song and the closing carol take the theme palette, not one person's colour", () => {
      for (const special of ["everyone", "closing_carol"] as const)
        expect(at({ participantId: "p-host", singerName: "Everyone", special })).toBeNull();
    });

    it("the midnight song comes from the flag; names are never read for meaning", () => {
      expect(
        at({
          participantId: "p-host",
          singerName: "Anna (midnight)",
          singerParticipantId: "p-anna",
          special: "midnight",
        }),
      ).toBe("#FF7AA2");
      // A guest named like a marker gets their own colour, nothing special.
      const marker = playing("a", T0, {
        participantId: "p-anna",
        singerName: "Everyone, last song",
      });
      marker.participants = marker.participants.map((p) =>
        p.id === "p-anna" ? { ...p, displayName: "Everyone, last song" } : p,
      );
      expect(singerColour(marker, marker.items[0])).toBe("#FF7AA2");
      // The singer_up cue carries it.
      const d = decideCues(
        decideCues(null, snap(), xmas, T0 - 1, OPTS).state,
        playing("a", T0, { participantId: "p-host", singerName: "Everyone", special: "everyone" }),
        xmas,
        T0,
        OPTS,
      );
      expect(d.cues).toEqual([
        { kind: "singer_up", itemId: "a", singerName: "Everyone", singerColour: null },
      ]);
    });
  });
});
